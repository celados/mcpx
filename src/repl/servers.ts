// Every registered server as one dynamic pack, rebuilt from the registry
// snapshot each turn: `mcpx.<jsServer>.<jsTool>(input?, opts?)`. Bindings are
// plain data built from the cached tool list — no compilation: the input is
// checked against the tool's own JSON Schema here, and `tool.peek` is its
// documentation (`host.docHint`).
//
// `host.lint` runs first and records the `mcpx.<server>.<tool>` paths the code
// names; a path the cache does not know triggers one schema refresh, and a
// path still unknown mounts a stub that fails with the right error
// (`SERVER_NOT_FOUND`, `UNKNOWN_TOOL`, `REAUTH_REQUIRED`, `NO_TOOLS`) instead
// of a bare "not a function".
import type {
	Call,
	DynamicPack,
	OpBinding,
	Signature,
} from '@celados/argc-repl'

import { ReplError } from '@celados/argc-repl'
import { createHash } from 'node:crypto'

import type { McpxTurn } from './turn'

import {
	buildCatalog,
	findTool,
	noToolsError,
	serverNotFound,
	unknownTool,
	type Catalog,
	type CatalogServer,
	type CatalogTool,
} from '../catalog'
import { notificationModeFromEnv } from '../daemon-protocol'
import { validateInput, type SchemaIssue } from '../json-schema'
import { assertAccountName, isJsName } from '../names'
import { fetchRegistry, refreshSchemas, runtime } from '../runtime-access'
import {
	isMcpToolResult,
	isRuntimeCallResponse,
	notificationNotices,
	toolResultValue,
	type RuntimeCallResponse,
} from '../tool-result'

/** `mcpx.<server>.<tool>` (or just `mcpx.<server>`) paths the code names. */
const referenced = new Map<string, Set<string>>()
/** Refreshes that failed this turn, by server: what its stubs report. */
const refreshFailures = new Map<string, Error>()

type Node = Record<string, unknown> & { type?: string }

/** `host.lint`: remember the static `mcpx.<a>.<b>` paths in the program. */
export function noteReferences(ast: unknown): void {
	const visit = (node: unknown, depth: number): void => {
		if (!node || typeof node !== 'object' || depth > 400) return
		if (Array.isArray(node)) {
			for (const item of node) visit(item, depth + 1)
			return
		}
		const record = node as Node
		if (record.type === 'MemberExpression') note(record)
		for (const [key, value] of Object.entries(record))
			if (key !== 'loc' && key !== 'range') visit(value, depth + 1)
	}
	visit(ast, 0)
}

function propertyName(member: Node): string | undefined {
	const property = member.property as Node | undefined
	if (!member.computed && property?.type === 'Identifier')
		return property.name as string
	if (member.computed && property?.type === 'Literal')
		return typeof property.value === 'string' ? property.value : undefined
	return undefined
}

function note(member: Node): void {
	const object = member.object as Node | undefined
	if (object?.type === 'Identifier' && object.name === 'mcpx') {
		const server = propertyName(member)
		if (server && server !== 'fs' && !referenced.has(server))
			referenced.set(server, new Set())
		return
	}
	if (object?.type !== 'MemberExpression') return
	const root = object.object as Node | undefined
	if (root?.type !== 'Identifier' || root.name !== 'mcpx') return
	const server = propertyName(object)
	const tool = propertyName(member)
	if (!server || !tool || server === 'fs') return
	const tools = referenced.get(server) ?? new Set<string>()
	tools.add(tool)
	referenced.set(server, tools)
}

/** `{ account?, raw? }` — closed, so a typo fails before the call. */
const CALL_SIGNATURE: Signature = {
	params: [
		{ name: 'input', optional: true, shape: { kind: 'unknown' } },
		{
			name: 'opts',
			optional: true,
			shape: {
				kind: 'object',
				exact: true,
				fields: {
					account: { optional: true, shape: { kind: 'string' } },
					raw: { optional: true, shape: { kind: 'boolean' } },
				},
			},
		},
	],
}
const OPEN_SIGNATURE: Signature = {
	params: [],
	rest: { name: 'args', shape: { kind: 'unknown' } },
}

type CallOptions = { account?: string; raw?: boolean }

type Tree = Record<string, Record<string, unknown>>

/** The `dynamicModules` loader: every registered server in one pack. */
export async function mountServers(): Promise<{ packs: DynamicPack[] }> {
	const catalog = await resolveCatalog()
	const modules: Tree = {}
	const ops: OpBinding[] = []
	const mount = (
		key: string,
		name: string,
		fn: (call: Call<McpxTurn>, ...args: unknown[]) => unknown,
		binding: Pick<OpBinding, 'signature' | 'ref'> & { effect?: 'write' },
	) => {
		const module = (modules[key] ??= {})
		if (Object.hasOwn(module, name) || !isJsName(name)) return
		module[name] = fn
		ops.push({
			op: `${key}.${name}`,
			module: key,
			path: [name],
			inject: true,
			...binding,
		})
	}
	for (const server of catalog.servers)
		for (const tool of server.tools)
			mount(
				server.jsName,
				tool.jsName,
				(call, input, opts) =>
					callTool(call, tool, input, opts as CallOptions | undefined),
				{
					signature: CALL_SIGNATURE,
					ref: refOf(tool),
					...(tool.effect === 'read' ? {} : { effect: 'write' as const }),
				},
			)
	// Named but unknown even after the refresh: fail with the reason.
	for (const [name, tools] of referenced) {
		const server = catalog.server(name)
		const key = server?.jsName ?? name
		if (!isJsName(key, 'server')) continue
		if (!server && catalog.servers.some((s) => s.jsName === key)) continue
		for (const tool of tools) {
			if (server && findTool(server, tool)) continue
			// A failed refresh is a failure to report, not a verdict on the tool;
			// a server that must sign in cannot say whether the tool exists.
			const error = () => {
				if (!server) return serverNotFound(catalog, name)
				const failure = refreshFailures.get(server.name)
				if (failure) return failure
				return server.status === 'reauth-required' || !server.tools.length
					? noToolsError(server)
					: unknownTool(server, tool)
			}
			mount(
				key,
				tool,
				() => {
					throw error()
				},
				{ signature: OPEN_SIGNATURE, ref: `${server?.name ?? name}::${tool}` },
			)
		}
	}
	if (!ops.length) return { packs: [] }
	const fingerprint = createHash('sha256')
		.update(JSON.stringify(ops.map((op) => [op.op, op.effect ?? 'read'])))
		.digest('hex')
		.slice(0, 16)
	return {
		packs: [
			{
				prefix: 'servers/',
				modules,
				bindings: { version: 1, fingerprint, ops, handles: [] },
			},
		],
	}
}

/** `<server>::<tool>`: what `host.docHint` turns into a `tool.peek`. */
function refOf(tool: CatalogTool): string {
	return `${tool.server}::${tool.name}`
}

/**
 * The registry, refreshed once for servers whose referenced tools the cache
 * does not know (ADR 0011: the cache is a hint). A refresh that fails keeps
 * the cached verdict; the stub reports it.
 */
async function resolveCatalog(): Promise<Catalog> {
	let catalog = buildCatalog(await fetchRegistry())
	const stale = [...referenced]
		.map(([name, tools]) => ({ server: catalog.server(name), tools }))
		.filter(
			(entry): entry is { server: CatalogServer; tools: Set<string> } =>
				!!entry.server &&
				[...entry.tools].some((tool) => !findTool(entry.server!, tool)),
		)
		.map((entry) => entry.server.name)
	if (stale.length) {
		try {
			catalog = buildCatalog(await refreshSchemas(stale))
		} catch (error) {
			for (const server of stale) refreshFailures.set(server, error as Error)
		}
	}
	return catalog
}

/** Servers already refreshed this turn after a schema mismatch. */
const resynced = new Map<string, Promise<Catalog | undefined>>()

/**
 * The input's issues under the tool's schema — judged again against a fresh
 * listing when the cached schema rejects it, so a stale cache never refuses a
 * call the server would take.
 */
async function inputIssues(
	tool: CatalogTool,
	input: Record<string, unknown>,
	signal: AbortSignal,
): Promise<SchemaIssue[]> {
	const issues = validateInput(tool.inputSchema, input)
	if (!issues.length) return issues
	let fresh = resynced.get(tool.server)
	if (!fresh) {
		fresh = refreshSchemas([tool.server], { signal }).then(
			(registry) => buildCatalog(registry),
			() => undefined,
		)
		resynced.set(tool.server, fresh)
	}
	const server = (await fresh)?.server(tool.server)
	const current = server && findTool(server, tool.name)
	return current ? validateInput(current.inputSchema, input) : issues
}

async function callTool(
	call: Call<McpxTurn>,
	tool: CatalogTool,
	input: unknown,
	opts: CallOptions | undefined,
): Promise<unknown> {
	call.check()
	const label = `${tool.server}.${tool.name}`
	const account =
		opts?.account === undefined ? undefined : assertAccountName(opts.account)
	const args = (input ?? {}) as Record<string, unknown>
	const issues = await inputIssues(tool, args, call.signal)
	if (issues.length)
		throw new ReplError(
			'INVALID_ARGUMENTS',
			`Invalid input for ${label}: ${issues
				.slice(0, 5)
				.map((issue) => `${issue.at} ${issue.message}`)
				.join(
					'; ',
				)}${issues.length > 5 ? ` (+${issues.length - 5} more)` : ''}`,
			{ ref: refOf(tool), data: { issues } },
		)
	call.check()
	const meta = {
		server: tool.server,
		tool: tool.name,
		...(account ? { account } : {}),
	}
	const send = async () => {
		const response = await runtime(
			{
				op: 'call',
				serverName: tool.server,
				toolName: tool.name,
				input: args,
				notificationMode: notificationModeFromEnv(),
				...(account ? { account } : {}),
			},
			{ signal: call.signal, meta, fallback: 'MCP_CALL_FAILED' },
		)
		if (!isRuntimeCallResponse(response))
			throw new ReplError(
				'MCP_CALL_FAILED',
				`${label}: unexpected Runtime reply.`,
			)
		return response
	}
	let response: RuntimeCallResponse
	if (tool.effect === 'read') response = await send()
	else {
		const reservation = call.effect({
			op: label,
			summary: {
				server: tool.server,
				tool: tool.name,
				...(account ? { account } : {}),
			},
		})
		try {
			response = await reservation.dispatch(send)
		} catch (error) {
			// The server refused the credential: the tool never ran.
			if (
				(error as { body?: { code?: string } }).body?.code === 'REAUTH_REQUIRED'
			)
				reservation.prove({ kind: 'rejected', reason: 'not_sent' })
			throw error
		}
		const failed =
			isMcpToolResult(response.result) && response.result.isError === true
		reservation.prove(
			failed ? { kind: 'unknown', reason: 'unverified' } : { kind: 'applied' },
		)
	}
	disclose(call, label, response)
	const ran = response.account ?? account
	return opts?.raw === true
		? response.result
		: toolResultValue(response.result, {
				...meta,
				...(ran ? { account: ran } : {}),
			})
}

function disclose(
	call: Call<McpxTurn>,
	label: string,
	response: RuntimeCallResponse,
): void {
	if (response.account)
		call.notice(`${label} ran as account ${response.account}`)
	for (const line of notificationNotices(label, response.notifications))
		call.notice(line)
	if (response.toolsChanged) {
		const server = label.slice(0, label.indexOf('.'))
		call.notice(
			`${server} changed its tools; the cache is refreshed: mcpx tool.list "{ server: '${server}' }"`,
		)
	}
}

/**
 * `host.docHint`: a server tool's contract is `tool.peek`. Static module refs
 * (`fs.d.ts::writeFile`) keep `@doc.peek`.
 */
export function serverDocHint(ref: string): string | undefined {
	const match = /^(.+?)::(.+)$/.exec(ref)
	if (!match || /\.(?:d\.ts|md)$/.test(match[1]!)) return undefined
	return `mcpx tool.peek "{ server: '${match[1]}', tools: ['${match[2]}'] }"`
}
