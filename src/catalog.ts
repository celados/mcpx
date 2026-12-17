// The registry snapshot as agents discover it: each server and tool with the
// JS name it has in the REPL (`mcpx.<jsServer>.<jsTool>`), its effect and a
// one-line summary. `server.list`, `tool.*` and the REPL mount all read this
// one projection, so a name `tool.peek` prints is the name the REPL binds.
import { domainError } from '@celados/argc'

import type { RuntimeRegistrySnapshot } from './runtime-stores'
import type { ToolAnnotations, ToolDefinition } from './types'

import { accountsOf, selectionOf } from './accounts'
import { assignJsNames } from './names'

/** The Runtime's registry snapshot: declarations merged with cached schemas. */
export type RegistryView = Pick<RuntimeRegistrySnapshot, 'servers'>

type RegisteredServer = RegistryView['servers'][string]

/** What an MCP tool says about its side effects, read honestly. */
type ToolEffect = 'read' | 'write' | 'unknown'

export type CatalogTool = {
	server: string
	jsServer: string
	name: string
	jsName: string
	title?: string
	description?: string
	inputSchema?: Record<string, unknown>
	effect: ToolEffect
}

export type CatalogServer = {
	name: string
	jsName: string
	description?: string
	status: 'ok' | 'reauth-required' | 'unreachable'
	statusMessage?: string
	declaration: RegisteredServer
	tools: CatalogTool[]
}

export type Catalog = {
	servers: CatalogServer[]
	server(name: string): CatalogServer | undefined
}

/** `mcpx.fs` is a static module; no server may shadow it. */
const STATIC_REPL_MODULES = ['fs'] as const

/**
 * `readOnlyHint: true` is a read; `readOnlyHint: false` or
 * `destructiveHint: true` a write; a tool that says neither is unknown.
 */
function toolEffect(annotations: ToolAnnotations | undefined): ToolEffect {
	if (annotations?.readOnlyHint === true) return 'read'
	if (
		annotations?.readOnlyHint === false ||
		annotations?.destructiveHint === true
	)
		return 'write'
	return 'unknown'
}

export function buildCatalog(registry: RegistryView): Catalog {
	const names = Object.keys(registry.servers).sort()
	const serverKeys = assignJsNames(names, {
		kind: 'server',
		reserved: STATIC_REPL_MODULES,
	})
	const servers = names.map((name): CatalogServer => {
		const declaration = registry.servers[name]!
		const jsServer = serverKeys.get(name)!
		const cached = declaration.tools ?? []
		const toolKeys = assignJsNames(cached.map((tool) => tool.name))
		const tools = cached.map((tool) =>
			catalogTool(name, jsServer, toolKeys.get(tool.name)!, tool),
		)
		const server: CatalogServer = {
			name,
			jsName: jsServer,
			status: declaration.refreshStatus?.status ?? 'ok',
			declaration,
			tools,
		}
		if (declaration.description) server.description = declaration.description
		if (declaration.refreshStatus?.message)
			server.statusMessage = declaration.refreshStatus.message
		return server
	})
	const byName = new Map(servers.map((server) => [server.name, server]))
	const byJs = new Map(servers.map((server) => [server.jsName, server]))
	return {
		servers,
		server: (name) => byName.get(name) ?? byJs.get(name),
	}
}

function catalogTool(
	server: string,
	jsServer: string,
	jsName: string,
	tool: ToolDefinition,
): CatalogTool {
	const entry: CatalogTool = {
		server,
		jsServer,
		name: tool.name,
		jsName,
		effect: toolEffect(tool.annotations),
	}
	const title = tool.title ?? tool.annotations?.title
	if (title) entry.title = title
	if (tool.description) entry.description = tool.description
	if (tool.inputSchema) entry.inputSchema = tool.inputSchema
	return entry
}

/** A tool by its MCP name or its JS name. */
export function findTool(
	server: CatalogServer,
	name: string,
): CatalogTool | undefined {
	return (
		server.tools.find((tool) => tool.name === name) ??
		server.tools.find((tool) => tool.jsName === name)
	)
}

/** The guest call path: `mcpx.sentry.list_issues`. */
export function jsPath(tool: CatalogTool): string {
	return `mcpx.${tool.jsServer}.${tool.jsName}`
}

/** The first sentence (or line) of a tool's description, at most ~120 chars. */
function summarize(tool: CatalogTool): string {
	const text = (tool.description ?? tool.title ?? '').trim()
	const first = /^(.+?[.!?。])(?:\s|$)/s.exec(text)?.[1] ?? text
	const line = first.split('\n')[0]!.trim()
	return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

/** `list_issues [read] List issues…` — one tool on one line. */
export function toolLine(tool: CatalogTool, qualified = false): string {
	const name = qualified ? `${tool.server}.${tool.name}` : tool.name
	const js = tool.jsName === tool.name ? '' : ` (js: ${tool.jsName})`
	const summary = summarize(tool)
	return `${name}${js} [${tool.effect}]${summary ? ` ${summary}` : ''}`
}

/** How a server authenticates and which account a call uses. */
export function authSummary(server: RegisteredServer): string {
	if (server.transport === 'stdio') return 'stdio'
	const accounts = accountsOf(server)
	const selection = selectionOf(server)
	if (!accounts.length) return server.auth.kind
	const chosen =
		selection?.strategy === 'pinned'
			? `pinned ${selection.account}`
			: (selection?.strategy ?? 'pinned')
	return accounts.length > 1
		? `${server.auth.kind} (${chosen}; accounts: ${accounts.join(', ')})`
		: `${server.auth.kind} (${accounts[0]})`
}

/** Close server names for a miss, by edit distance. */
function didYouMean(name: string, candidates: readonly string[]): string[] {
	const lower = name.toLowerCase()
	return candidates
		.map((candidate) => ({
			candidate,
			distance: editDistance(lower, candidate.toLowerCase()),
		}))
		.filter(
			({ candidate, distance }) =>
				distance <= Math.max(2, Math.floor(name.length / 3)) ||
				candidate.toLowerCase().includes(lower),
		)
		.sort((a, b) => a.distance - b.distance)
		.slice(0, 3)
		.map(({ candidate }) => candidate)
}

function editDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i)
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0]!
		row[0] = i
		for (let j = 1; j <= b.length; j++) {
			const current = row[j]!
			row[j] = Math.min(
				row[j]! + 1,
				row[j - 1]! + 1,
				previous + (a[i - 1] === b[j - 1] ? 0 : 1),
			)
			previous = current
		}
	}
	return row[b.length]!
}

/** `SERVER_NOT_FOUND`, naming close servers. */
export function serverNotFound(catalog: Catalog, name: string): Error {
	const near = didYouMean(
		name,
		catalog.servers.map((server) => server.name),
	)
	return domainError(
		'SERVER_NOT_FOUND',
		`No MCP server named "${name}" is registered.`,
		{
			hint: 'mcpx server.list',
			...(near.length ? { did_you_mean: near.join(', ') } : {}),
		},
	)
}

/**
 * The error for a server whose cache lists no tool: it must sign in again,
 * could not be reached, or has not been listed yet.
 */
export function noToolsError(server: CatalogServer): Error {
	const quoted = `{ server: '${server.name}' }`
	if (server.status === 'reauth-required')
		return domainError(
			'REAUTH_REQUIRED',
			server.statusMessage ??
				`${server.name} must sign in again before its tools can be listed.`,
			{ server: server.name, hint: `mcpx account.login "${quoted}"` },
		)
	return domainError(
		'NO_TOOLS',
		server.status === 'unreachable'
			? `${server.name} was unreachable when its tools were last listed${server.statusMessage ? `: ${server.statusMessage}` : '.'}`
			: `${server.name} has no cached tools.`,
		{ server: server.name, hint: `mcpx server.refresh "${quoted}"` },
	)
}

/** `UNKNOWN_TOOL`, naming close tools of the server. */
export function unknownTool(server: CatalogServer, name: string): Error {
	const near = didYouMean(
		name,
		server.tools.map((tool) => tool.name),
	)
	return domainError('UNKNOWN_TOOL', `${server.name} has no tool "${name}".`, {
		server: server.name,
		hint: `mcpx tool.search "{ server: '${server.name}', q: '${name.replace(/[_-]+/g, ' ').replaceAll("'", '')}' }"`,
		...(near.length ? { did_you_mean: near.join(', ') } : {}),
	})
}
