// Every registered server as one dynamic pack, built from the cached registry
// snapshot each turn: `mcpx.<jsServer>.<jsTool>(input?, opts?)`. Bindings are
// plain data built from the cached tool list — no compilation: the input is
// checked against the tool's own JSON Schema here, and `tool.peek` is its
// documentation (`host.docHint`).
//
// The mount never asks a server anything: what the code names is bound from
// the cache as it stands, so a line that never runs (`if (false) …`) never
// signs in, refreshes or renames a tool. `host.lint` records the
// `mcpx.<server>.<tool>` paths the code names; one the cache does not know
// gets a placeholder that refreshes the server when — and only when — it is
// called, then runs the tool or fails with the reason (`SERVER_NOT_FOUND`,
// `UNKNOWN_TOOL`, `REAUTH_REQUIRED`, `SERVER_UNREACHABLE`, `NO_TOOLS`).
//
// A refresh never changes what a bound name does: a call whose cached schema
// rejects the input is judged again against a fresh listing, but only if the
// name still reaches the same MCP tool with the same effect; otherwise it
// stops with `SCHEMA_CHANGED` before anything is sent.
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
import {
	fetchRegistry,
	refreshFailureError,
	refreshSchemas,
	runtime,
	type Refreshed,
} from '../runtime-access'
import {
	isMcpToolResult,
	isRuntimeCallResponse,
	notificationNotices,
	toolResultValue,
	type RuntimeCallResponse,
} from '../tool-result'
import { replTimeoutMs } from './turn'

/** `mcpx.<server>.<tool>` (or just `mcpx.<server>`) paths the code names. */
type References = Map<string, Set<string>>

/**
 * The hand-off from `host.lint` to the mount of the same turn: lint runs just
 * before the surface is assembled, and the mount takes (and clears) it, so no
 * turn sees another's references.
 */
let pending: References | undefined

type Node = Record<string, unknown> & { type?: string }

/** `host.lint`: remember the static `mcpx.<a>.<b>` paths in the program. */
export function noteReferences(ast: unknown): void {
	const references: References = new Map()
	const visit = (node: unknown, depth: number): void => {
		if (!node || typeof node !== 'object' || depth > 400) return
		if (Array.isArray(node)) {
			for (const item of node) visit(item, depth + 1)
			return
		}
		const record = node as Node
		if (record.type === 'MemberExpression') note(references, record)
		for (const [key, value] of Object.entries(record))
			if (key !== 'loc' && key !== 'range') visit(value, depth + 1)
	}
	visit(ast, 0)
	pending = references
}

function propertyName(member: Node): string | undefined {
	const property = member.property as Node | undefined
	if (!member.computed && property?.type === 'Identifier')
		return property.name as string
	if (member.computed && property?.type === 'Literal')
		return typeof property.value === 'string' ? property.value : undefined
	return undefined
}

function note(references: References, member: Node): void {
	const object = member.object as Node | undefined
	if (object?.type === 'Identifier' && object.name === 'mcpx') {
		const server = propertyName(member)
		if (server && server !== 'fs' && !references.has(server))
			references.set(server, new Set())
		return
	}
	if (object?.type !== 'MemberExpression') return
	const root = object.object as Node | undefined
	if (root?.type !== 'Identifier' || root.name !== 'mcpx') return
	const server = propertyName(object)
	const tool = propertyName(member)
	if (!server || !tool || server === 'fs') return
	const tools = references.get(server) ?? new Set<string>()
	tools.add(tool)
	references.set(server, tools)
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

type CallOptions = { account?: string; raw?: boolean }

type Tree = Record<string, Record<string, unknown>>

/**
 * What one turn learns from servers: each `(server, account)` is listed at
 * most once, however many calls ask.
 */
class TurnSchemas {
	readonly #listings = new Map<string, Promise<Refreshed>>()

	refresh(
		server: string,
		account: string | undefined,
		signal: AbortSignal,
	): Promise<Refreshed> {
		const key = `${server}\u0000${account ?? ''}`
		let listing = this.#listings.get(key)
		if (!listing) {
			listing = refreshSchemas([server], { account, signal })
			this.#listings.set(key, listing)
		}
		return listing
	}

	/** The server after one listing, or the error its failed listing means. */
	async server(
		name: string,
		account: string | undefined,
		signal: AbortSignal,
	): Promise<CatalogServer | undefined> {
		const refreshed = await this.refresh(name, account, signal)
		const failure = refreshed.failed.get(name)
		if (failure) throw refreshFailureError(failure, account)
		return buildCatalog(refreshed.registry).server(name)
	}
}

/** The `dynamicModules` loader: every registered server in one pack. */
export async function mountServers(): Promise<{ packs: DynamicPack[] }> {
	const references = pending ?? new Map()
	pending = undefined
	const catalog = buildCatalog(
		await fetchRegistry(AbortSignal.timeout(replTimeoutMs())),
	)
	const turn = new TurnSchemas()
	const modules: Tree = {}
	const ops: OpBinding[] = []
	const mount = (
		key: string,
		name: string,
		fn: (call: Call<McpxTurn>, ...args: unknown[]) => unknown,
		binding: Pick<OpBinding, 'ref'> & { effect?: 'write' },
	) => {
		const module = (modules[key] ??= {})
		if (Object.hasOwn(module, name) || !isJsName(name)) return
		module[name] = fn
		ops.push({
			op: `${key}.${name}`,
			module: key,
			path: [name],
			inject: true,
			signature: CALL_SIGNATURE,
			...binding,
		})
	}
	for (const server of catalog.servers)
		for (const tool of server.tools)
			mount(
				server.jsName,
				tool.jsName,
				(call, input, opts) =>
					callBound(call, turn, tool, input, opts as CallOptions | undefined),
				{
					ref: refOf(tool),
					...(tool.effect === 'read' ? {} : { effect: 'write' as const }),
				},
			)
	// Named but not in the cache: a placeholder that asks the server when called.
	for (const [name, tools] of references) {
		const server = catalog.server(name)
		const key = server?.jsName ?? name
		if (!isJsName(key, 'server')) continue
		if (!server && catalog.servers.some((s) => s.jsName === key)) continue
		for (const tool of tools) {
			if (server && findTool(server, tool)) continue
			mount(
				key,
				tool,
				(call, input, opts) => {
					if (!server) throw serverNotFound(catalog, name)
					return callUnknown(
						call,
						turn,
						server.name,
						tool,
						input,
						opts as CallOptions | undefined,
					)
				},
				// Its effect is unknown until the server answers: it may journal one.
				{
					ref: `servers/${server?.name ?? name}.d.ts::${tool}`,
					effect: 'write',
				},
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
				bindings: {
					version: 2,
					root: 'mcpx',
					docPrefix: 'servers/',
					fingerprint,
					ops,
					handles: [],
				},
			},
		],
	}
}

/** `servers/<server>.d.ts::<tool>`: what `host.docHint` turns into a `tool.peek`. */
function refOf(tool: CatalogTool): string {
	return `servers/${tool.server}.d.ts::${tool.name}`
}

function accountOf(opts: CallOptions | undefined): string | undefined {
	return opts?.account === undefined
		? undefined
		: assertAccountName(opts.account)
}

/** A tool the cache knew when the turn began. */
async function callBound(
	call: Call<McpxTurn>,
	turn: TurnSchemas,
	bound: CatalogTool,
	input: unknown,
	opts: CallOptions | undefined,
): Promise<unknown> {
	call.check()
	const account = accountOf(opts)
	const args = (input ?? {}) as Record<string, unknown>
	let tool = bound
	let issues = validateInput(bound.inputSchema, args)
	// The cache is a hint (ADR 0011): ask the server before refusing the input.
	if (issues.length) {
		const server = await turn.server(bound.server, account, call.signal)
		tool = sameTool(bound, server)
		issues = validateInput(tool.inputSchema, args)
	}
	if (issues.length) throw invalidArguments(tool, issues)
	return dispatch(call, tool, args, account, opts)
}

/**
 * The refreshed tool, if the bound name still reaches the same MCP tool with
 * the same effect. Anything else is a different call than the code was
 * written against: never send it, least of all a write without its receipt.
 */
function sameTool(
	bound: CatalogTool,
	server: CatalogServer | undefined,
): CatalogTool {
	const current = server?.tools.find((tool) => tool.name === bound.name)
	const named = server?.tools.find((tool) => tool.jsName === bound.jsName)
	const change = !current
		? `the server no longer lists ${bound.name}`
		: named?.name !== bound.name
			? `${bound.jsServer}.${bound.jsName} now names ${named ? named.name : 'no tool'}`
			: current.effect !== bound.effect
				? `its effect changed from ${bound.effect} to ${current.effect}`
				: undefined
	if (!change) return current!
	throw new ReplError(
		'SCHEMA_CHANGED',
		`${bound.server}.${bound.name} changed while this turn ran (${change}); nothing was sent. Read its signature again and rerun.`,
		{
			ref: refOf(bound),
			hint: `mcpx tool.peek "{ server: '${bound.server}', tools: '${bound.name}' }"`,
			data: {
				server: bound.server,
				tool: bound.name,
				...(current
					? { effect: { was: bound.effect, now: current.effect } }
					: {}),
			},
		},
	)
}

/** A tool the cache did not know: list the server now, then call it. */
async function callUnknown(
	call: Call<McpxTurn>,
	turn: TurnSchemas,
	serverName: string,
	name: string,
	input: unknown,
	opts: CallOptions | undefined,
): Promise<unknown> {
	call.check()
	const account = accountOf(opts)
	const server = await turn.server(serverName, account, call.signal)
	if (!server)
		throw new ReplError('SERVER_NOT_FOUND', `${serverName} was removed.`)
	const tool = findTool(server, name)
	if (!tool)
		throw server.status === 'reauth-required' || !server.tools.length
			? noToolsError(server)
			: unknownTool(server, name)
	const args = (input ?? {}) as Record<string, unknown>
	const issues = validateInput(tool.inputSchema, args)
	if (issues.length) throw invalidArguments(tool, issues)
	return dispatch(call, tool, args, account, opts)
}

function invalidArguments(tool: CatalogTool, issues: SchemaIssue[]): ReplError {
	return new ReplError(
		'INVALID_ARGUMENTS',
		`Invalid input for ${tool.server}.${tool.name}: ${issues
			.slice(0, 5)
			.map((issue) => `${issue.at} ${issue.message}`)
			.join('; ')}${issues.length > 5 ? ` (+${issues.length - 5} more)` : ''}`,
		{ ref: refOf(tool), data: { issues } },
	)
}

/** Send the call; a write or unannotated tool goes through the effect journal. */
async function dispatch(
	call: Call<McpxTurn>,
	tool: CatalogTool,
	args: Record<string, unknown>,
	account: string | undefined,
	opts: CallOptions | undefined,
): Promise<unknown> {
	call.check()
	const label = `${tool.server}.${tool.name}`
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
		const reservation = call.effect({ op: label, summary: meta })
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
	disclose(call, tool, response)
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
	tool: CatalogTool,
	response: RuntimeCallResponse,
): void {
	const label = `${tool.server}.${tool.name}`
	if (response.account)
		call.notice(`${label} ran as account ${response.account}`)
	for (const line of notificationNotices(label, response.notifications))
		call.notice(line)
	if (response.toolsChanged) {
		const quoted = `{ server: '${tool.server}' }`
		call.notice(
			response.toolsRefreshed
				? `${tool.server} changed its tools; the cache is refreshed: mcpx tool.list "${quoted}"`
				: `${tool.server} changed its tools; the cache could not be refreshed: mcpx server.refresh "${quoted}"`,
		)
	}
}

/**
 * `host.docHint`: a server tool's contract is `tool.peek`. Static module refs
 * (`fs.d.ts::writeFile`) keep `@doc.peek`.
 */
export function serverDocHint(ref: string): string | undefined {
	const match = /^(servers\/)?(.+?)::(.+)$/.exec(ref)
	if (!match) return undefined
	const module = match[2]!
	if (!match[1] && /\.(?:d\.ts|md)$/.test(module)) return undefined
	const server = module.replace(/\.d\.ts$/, '')
	return `mcpx tool.peek "{ server: '${server}', tools: ['${match[3]}'] }"`
}
