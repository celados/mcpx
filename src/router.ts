import {
	createCli,
	defineBase,
	defineRouter,
	domainError,
	group,
	inputError,
	raw,
	type AnyCommand,
	type Router,
	type RouterTree,
	type StandardJSONSchemaV1,
	type StandardSchemaV1,
} from '@celados/argc'
import {
	cancel,
	confirm,
	isCancel,
	multiselect,
	note,
	password,
	select,
	text,
} from '@clack/prompts'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { JSON5 } from 'bun'
import * as v from 'valibot'

import type {
	RuntimeFrame,
	RuntimeInputRequest,
	RuntimeIntent,
} from './runtime-protocol'
import type { RuntimeRegistrySnapshot } from './runtime-stores'
import type { RegistryView } from './skill-command'

import { accountsOf, selectionOf } from './accounts'
import { mapRuntimeError, type RuntimeErrorMeta } from './cli-errors'
import { notificationModeFromEnv } from './daemon-protocol'
import { daemonOutputEnvelope } from './daemon-result'
import { runDaemonServer } from './daemon-server'
import { embedDocs } from './docs.embed.ts' with { type: 'macro' }
import { jsonSchemaToStandardSchema } from './json-schema-standard'
import {
	assertAccountName,
	assertServerName,
	isCommandName,
	isServerName,
	toCommandName,
} from './names'
import { renderOutput, type McpxContext } from './output'
import { requestRuntime } from './runtime-client'
import { runSkillCommand } from './skill-command'
import { MCPX_VERSION } from './version'

type AddServerInput = {
	server: string
	transport?: 'http' | 'stdio'
	url?: string
	bearer?: string | string[] | Record<string, string>
	account?: string
	command?: string
	args?: string | string[]
	env?: Record<string, string>
}

type RuntimeRequester = typeof requestRuntime

export type BuildRouterOptions = {
	cwd?: string
	mainPath?: string
	schemas?: SchemaResync
	/** The Runtime transport; tests inject a fake. */
	request?: RuntimeRequester
	/**
	 * A tool the cache did not know whose resync failed: the command reports
	 * that failure instead of an unknown-command verdict the server never gave.
	 */
	unresolved?: UnresolvedTool
}

type UnresolvedTool = {
	serverName: string
	commandName: string
	error: Error
}

function hasStandardJsonSchema(
	schema: StandardSchemaV1,
): schema is StandardSchemaV1 & StandardJSONSchemaV1 {
	return 'jsonSchema' in schema['~standard']
}

function convertToJsonSchema(
	schema: StandardSchemaV1,
): StandardJSONSchemaV1 | object {
	if (hasStandardJsonSchema(schema)) {
		return schema
	}
	return toStandardJsonSchema(schema as v.GenericSchema)
}

const outputField = v.optional(
	v.pipe(
		v.picklist(['optimized', 'raw']),
		v.description(
			'Output format: optimized (agent YAML) or raw (exact server JSON)',
		),
	),
	'optimized',
)

const accountOverrideField = v.optional(
	v.pipe(
		v.string(),
		v.description(
			'Tool calls only: use this account for this one call, whatever the account selection says',
		),
	),
)

const serverField = v.pipe(v.string(), v.description('Global server name'))
const accountField = v.pipe(
	v.string(),
	v.description('Account name: a-z, 0-9, ".", "_", "@", "-"'),
)

const serverAddInput = v.object({
	server: serverField,
	transport: v.optional(
		v.pipe(
			v.picklist(['http', 'stdio']),
			v.description('Default http; stdio needs command'),
		),
	),
	url: v.optional(
		v.pipe(
			v.string(),
			v.url(),
			v.description('MCP Streamable HTTP endpoint URL'),
		),
	),
	bearer: v.optional(
		v.pipe(
			v.union([
				v.string(),
				v.array(v.string()),
				v.record(v.string(), v.string()),
			]),
			v.description(
				"Token or env reference ('env:NAME', kept live). An array makes accounts 1..n that rotate round-robin; { name: value } names the accounts. Prefer env:NAME, or pass the object via stdin so a literal stays off argv",
			),
		),
	),
	account: v.optional(
		v.pipe(
			v.string(),
			v.description("The first account's name (default 'default')"),
		),
	),
	command: v.optional(
		v.pipe(v.string(), v.description('Stdio MCP server command')),
	),
	args: v.optional(
		v.pipe(
			v.union([v.string(), v.array(v.string())]),
			v.description('Stdio command arguments'),
		),
	),
	env: v.optional(
		v.pipe(
			v.record(v.string(), v.string()),
			v.description('Environment for the stdio process'),
		),
	),
})

const serverRemoveInput = v.object({
	server: v.optional(
		v.pipe(
			v.string(),
			v.description(
				'Global server name(s). Comma-separated for multiple. Omit to pick interactively.',
			),
		),
	),
})

const accountListInput = v.object({
	server: v.optional(
		v.pipe(
			v.string(),
			v.description('Server name; omit for every server with accounts'),
		),
	),
})

const accountAddInput = v.object({
	server: serverField,
	account: accountField,
	bearer: v.optional(
		v.pipe(
			v.string(),
			v.description(
				"Bearer servers: the token or 'env:NAME'. OAuth servers sign in through the browser instead",
			),
		),
	),
})

const accountLoginInput = v.object({
	server: serverField,
	account: v.optional(
		v.pipe(
			v.string(),
			v.description(
				'Existing account to sign in again; omit for the only or pinned account',
			),
		),
	),
})

const accountSelectInput = v.object({
	server: serverField,
	account: v.optional(
		v.pipe(v.string(), v.description('Pin this account for every call')),
	),
	strategy: v.optional(
		v.pipe(
			v.picklist(['round-robin', 'random']),
			v.description('Rotate every call over all usable accounts'),
		),
	),
})

const accountRemoveInput = v.object({
	server: serverField,
	account: accountField,
})

const skillInput = v.object({
	servers: v.optional(
		v.pipe(
			v.string(),
			v.description(
				'Comma-separated MCP server names, for example posthog,sentry',
			),
		),
	),
	show: v.optional(
		v.pipe(
			v.string(),
			v.description(
				'Print a temporary skill for one MCP server without writing files',
			),
		),
	),
})

// The world view under the `--help` title (argc caps it at 1.5 KB). Everything
// longer lives in `src/docs/*.md`, served by `@doc.*`.
const MCPX_SUMMARY = `Every MCP server the user registered (~/.agents/mcpx/state-v2/) is a command group <server>; each MCP tool is <server>.<tool>.
- Find a tool: \`mcpx @doc.toc commands.md\` (one line per server/command), \`mcpx @doc.peek 'commands.md::<server>'\` (a server's tools), \`mcpx <server>.<tool> --help\` (one tool's input).
- Call: \`mcpx <server>.<tool> "<object>"\` (YAML/JSON5; \`@file\` or \`-\` for stdin). Omit the object when the tool takes no input.
- Registration, OAuth sign-in and account selection are the user's: when a server is missing or unauthenticated, stop and ask. Per-call account: \`_account: '<name>'\`.
- Exact server output: \`_output: 'raw'\`. Results may carry \`$notifications\`; ignore unless the task needs them.
- Full guide: \`mcpx @doc.toc guide.md\`.`

/**
 * The mcpx CLI over a router built from the registry: static guides compiled
 * at build time (`embedDocs`) plus `commands.md`, which argc projects from this
 * router at run time because the tool tree is per-user.
 */
export function createMcpxCli(router: RouterTree) {
	return createCli(router, {
		name: 'mcpx',
		version: MCPX_VERSION,
		description: 'Global MCP registry and agent-facing command surface.',
		summary: MCPX_SUMMARY,
		docs: embedDocs(),
	})
}

export async function runMcpx(
	argv: string[],
	cwd: string,
	mainPath: string,
): Promise<number> {
	const accountOverride = accountOverrideFromArgv(argv)
	const schemas = new SchemaResync(mainPath, accountOverride)
	let registry = await schemas.registry()
	// A tool the cache has never seen may be one the server added since: ask
	// the server before calling it unknown (ADR 0011).
	const target = toolTarget(argv[0], registry)
	let unresolved: UnresolvedTool | undefined
	if (target) {
		const meta: RuntimeErrorMeta = { server: target.serverName }
		if (accountOverride) meta.account = accountOverride
		try {
			registry = await schemas.resync(target.serverName)
			// A completed resync records an unreachable server and keeps its cached
			// verdict; a server that needs sign-in cannot say whether the tool exists.
			const status = registry.servers[target.serverName]?.refreshStatus
			if (status?.status === 'reauth-required' && toolTarget(argv[0], registry))
				unresolved = {
					...target,
					error: mapRuntimeError(
						Object.assign(
							new Error(
								status.message ??
									`${target.serverName} must sign in again before its tools can be listed.`,
							),
							{ code: 'reauth-required' },
						),
						meta,
					),
				}
		} catch (error) {
			// Cancelled, timed out, or the Runtime went away: a failure to report,
			// not a verdict on the tool.
			unresolved = { ...target, error: mapRuntimeError(error, meta) }
		}
	}

	const app = createMcpxCli(
		buildRouter(registry, {
			cwd,
			mainPath,
			schemas,
			...(unresolved ? { unresolved } : {}),
		}),
	)

	return await app.run(argv)
}

/**
 * The CLI's one way back to the server when its cached schema looks stale: at
 * most one `syncSchemas` per server per invocation.
 */
class SchemaResync {
	readonly #mainPath: string
	readonly #account: string | undefined
	readonly #synced = new Map<string, Promise<RegistryView>>()

	/** `account`: the Call's override, so a resync lists what it will see. */
	constructor(mainPath: string, account?: string) {
		this.#mainPath = mainPath
		this.#account = account
	}

	async registry(): Promise<RegistryView> {
		const snapshot = (await requestRuntime(
			{ requestId: crypto.randomUUID(), op: 'registrySnapshot' },
			this.#mainPath,
		)) as RuntimeRegistrySnapshot
		return { servers: snapshot.servers }
	}

	resync(serverName: string): Promise<RegistryView> {
		let synced = this.#synced.get(serverName)
		if (!synced) {
			const intent: Extract<RuntimeIntent, { op: 'syncSchemas' }> = {
				requestId: crypto.randomUUID(),
				op: 'syncSchemas',
				serverNames: [serverName],
			}
			if (this.#account) intent.account = this.#account
			synced = requestRuntime(intent, this.#mainPath, {
				onEvent: renderRuntimeProgress,
				onInput: promptForRuntimeInput,
			}).then(() => this.registry())
			this.#synced.set(serverName, synced)
		}
		return synced
	}

	/** The server's current input schema for a tool, if it still has one. */
	async inputSchema(serverName: string, toolName: string): Promise<unknown> {
		const registry = await this.resync(serverName).catch(() => undefined)
		const tool = registry?.servers[serverName]?.tools?.find(
			(item) => item.name === toolName,
		)
		return tool ? (tool.inputSchema ?? {}) : undefined
	}
}

function toolTarget(
	arg: string | undefined,
	registry: RegistryView,
): { serverName: string; commandName: string } | undefined {
	if (!arg || arg.startsWith('@') || arg.startsWith('-')) return undefined
	const dot = arg.indexOf('.')
	if (dot <= 0) return undefined
	const serverName = arg.slice(0, dot)
	const commandName = arg.slice(dot + 1)
	const server = registry.servers[serverName]
	// No tool can ever answer to a key argc cannot route.
	if (!server || !isServerName(serverName) || !isCommandName(commandName))
		return undefined
	if (server.tools?.some((tool) => tool.commandName === commandName))
		return undefined
	return { serverName, commandName }
}

export function buildRouter(
	registry: RegistryView,
	options: BuildRouterOptions = {},
): RouterTree {
	const cwd = options.cwd ?? process.cwd()
	const mainPath = options.mainPath ?? process.argv[1] ?? ''
	const schemas = options.schemas
	const request = options.request ?? requestRuntime

	const plainBase = defineBase({
		jsonSchema: convertToJsonSchema,
	})

	const base = plainBase
		.input({
			_output: outputField,
		})
		.provide(({ input }) => ({
			output: input._output as McpxContext['output'],
			runRuntime: (intent: RuntimeIntent, context: McpxContext) =>
				request(intent, mainPath, {
					onEvent: renderRuntimeProgress,
					onInput: promptForRuntimeInput,
				}).then(
					(result) => renderOutput(result, context),
					(error: unknown) => {
						throw mapRuntimeError(error, intentMeta(intent))
					},
				),
		}))

	const toolBase = base
		.input({
			_account: accountOverrideField,
		})
		.provide(({ input }) => ({
			account: input._account as string | undefined,
		}))

	return defineRouter({
		...buildServerRouter(registry, toolBase, {
			mainPath,
			request,
			schemas,
			unresolved: options.unresolved,
		}),
		'@server': group(
			{
				description: 'Register and remove global MCP servers.',
				visibility: 'fold',
			},
			{
				add: base.command(
					{
						description:
							'Add a global MCP server, discover its auth and tool schema, and sign in when it asks for OAuth.',
						examples: [
							`mcpx @server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: 'env:POSTHOG_AUTH_HEADER' }"`,
							`mcpx @server.add "{ server: 'open-design', transport: 'stdio', command: 'node', args: ['/path/to/open-design/apps/daemon/dist/cli.js', 'mcp'] }"`,
						],
						input: serverAddInput,
					},
					async ({ input, ctx }) => {
						const name = assertServerName(input.server)
						const discovered = addDiscoverOptions(name, input)
						const intent: Extract<RuntimeIntent, { op: 'addServer' }> = {
							requestId: crypto.randomUUID(),
							op: 'addServer',
							serverName: name,
							transport: discovered.transport,
						}
						if (input.account) intent.account = assertAccountName(input.account)
						if (discovered.transport === 'stdio') {
							intent.command = discovered.command
							if (discovered.args) intent.args = discovered.args
							if (discovered.env) intent.env = discovered.env
						} else {
							intent.url = discovered.url
							const bearer = discovered.bearer
							if (bearer !== undefined)
								intent.bearer = typeof bearer === 'string' ? [bearer] : bearer
						}
						return ctx.runRuntime(intent, { output: ctx.output })
					},
				),
				remove: base.command(
					{
						description:
							'Remove a global MCP server with all its accounts and credentials.',
						input: serverRemoveInput,
					},
					async ({ input, ctx }) => {
						const rawName = input.server
						const names =
							rawName === undefined
								? await promptForServersToRemove(registry)
								: parseRemoveNames(rawName, registry)
						return ctx.runRuntime(
							{
								requestId: crypto.randomUUID(),
								op: 'removeServers',
								serverNames: names,
							},
							{ output: ctx.output },
						)
					},
				),
			},
		),
		'@account': group(
			{
				description:
					'Manage the accounts (credentials) of a server and which one each call uses.',
				visibility: 'fold',
			},
			{
				list: base.command(
					{
						description:
							'Show each account, its health, and the account selection.',
						input: accountListInput,
					},
					async ({ input, ctx }) => {
						const intent: Extract<RuntimeIntent, { op: 'listAccounts' }> = {
							requestId: crypto.randomUUID(),
							op: 'listAccounts',
						}
						if (input.server) intent.serverName = assertServerName(input.server)
						return ctx.runRuntime(intent, { output: ctx.output })
					},
				),
				add: base.command(
					{
						description:
							'Add a named account: OAuth signs it in through the browser, bearer stores its value. Fails if it exists.',
						examples: [
							`mcpx @account.add "{ server: 'higgsfield', account: 'b' }"`,
							`mcpx @account.add "{ server: 'posthog', account: 'personal', bearer: 'env:POSTHOG_PERSONAL' }"`,
						],
						input: accountAddInput,
					},
					async ({ input, ctx }) => {
						const intent: Extract<RuntimeIntent, { op: 'addAccount' }> = {
							requestId: crypto.randomUUID(),
							op: 'addAccount',
							serverName: assertServerName(input.server),
							account: assertAccountName(input.account),
						}
						if (input.bearer) intent.bearer = input.bearer
						return ctx.runRuntime(intent, { output: ctx.output })
					},
				),
				login: base.command(
					{
						description:
							'Sign an existing OAuth account in again in the browser. Its old grant stays until the new sign-in succeeds.',
						input: accountLoginInput,
					},
					async ({ input, ctx }) => {
						const serverName = assertServerName(input.server)
						const account =
							input.account === undefined
								? await promptForRotatingAccount(registry, serverName)
								: assertAccountName(input.account)
						const intent: Extract<RuntimeIntent, { op: 'loginAccount' }> = {
							requestId: crypto.randomUUID(),
							op: 'loginAccount',
							serverName,
						}
						if (account) intent.account = account
						return ctx.runRuntime(intent, { output: ctx.output })
					},
				),
				select: base.command(
					{
						description:
							'Choose the account calls use: pin one, or rotate over all (round-robin, random). Global to the user; for one call prefer { _account }.',
						examples: [
							`mcpx @account.select "{ server: 'sentry', account: 'celados' }"`,
							`mcpx @account.select "{ server: 'higgsfield', strategy: 'round-robin' }"`,
						],
						input: accountSelectInput,
					},
					async ({ input, ctx }) => {
						const intent: Extract<RuntimeIntent, { op: 'selectAccount' }> = {
							requestId: crypto.randomUUID(),
							op: 'selectAccount',
							serverName: assertServerName(input.server),
						}
						if (input.account) intent.account = assertAccountName(input.account)
						if (input.strategy) intent.strategy = input.strategy
						return ctx.runRuntime(intent, { output: ctx.output })
					},
				),
				remove: base.command(
					{
						description:
							'Remove one account and its credential. Not the last one (use @server.remove) or the pinned one (pin another first).',
						input: accountRemoveInput,
					},
					async ({ input, ctx }) =>
						ctx.runRuntime(
							{
								requestId: crypto.randomUUID(),
								op: 'removeAccount',
								serverName: assertServerName(input.server),
								account: assertAccountName(input.account),
							},
							{ output: ctx.output },
						),
				),
			},
		),
		'@daemon': group(
			{
				description: 'Inspect or stop the local mcpxd daemon.',
				visibility: 'fold',
			},
			{
				status: base.command(
					{
						description: 'Show local mcpxd daemon status.',
					},
					async ({ ctx }) =>
						await renderOutput(
							await request(
								{ requestId: crypto.randomUUID(), op: 'status' },
								mainPath,
							),
							{ output: ctx.output },
						),
				),
				stop: base.command(
					{
						description:
							'Stop local mcpxd and its managed stdio MCP processes.',
					},
					async ({ ctx }) =>
						await renderOutput(
							await request(
								{ requestId: crypto.randomUUID(), op: 'stop' },
								mainPath,
								{ start: false },
							),
							{ output: ctx.output },
						),
				),
				server: raw(
					{
						description: 'Run the local mcpxd daemon server.',
						visibility: 'hidden',
					},
					async () => {
						await runDaemonServer()
					},
				),
			},
		),
		'@skill-install': plainBase.command(
			{
				description:
					'Generate a project mcpx-servers skill or print a temporary server skill for agents.',
				input: skillInput,
			},
			async ({ input }) => await runSkillCommand(registry, cwd, input),
		),
	})
}

type ToolBuilder = {
	command(
		spec: {
			description?: string
			input: StandardSchemaV1<Record<string, unknown>, Record<string, unknown>>
		},
		handler: (args: {
			input: Record<string, unknown>
			ctx: { output: McpxContext['output']; account: string | undefined }
		}) => Promise<string | undefined>,
	): AnyCommand
}

function buildServerRouter(
	registry: RegistryView,
	toolBase: ToolBuilder,
	options: {
		mainPath: string
		request: RuntimeRequester
		schemas: SchemaResync | undefined
		unresolved: UnresolvedTool | undefined
	},
): Record<string, Router> {
	const { mainPath, request, schemas, unresolved } = options
	const servers: Record<string, Router> = {}
	for (const [serverName, server] of Object.entries(registry.servers)) {
		// One key argc rejects fails the whole router, `@server.remove` included:
		// a name written before the grammar tightened is left out, not fatal.
		if (!isServerName(serverName)) {
			warn(
				`server "${serverName}" is hidden: not a valid command name. Remove it: mcpx @server.remove "{ server: '${serverName}' }"`,
			)
			continue
		}
		const tools = server.tools ?? []
		const children: Record<string, Router> = {}
		for (const tool of tools) {
			const commandName = routableCommandName(tool, children)
			if (!commandName) {
				warn(
					`tool "${serverName}.${tool.name}" is hidden: no free valid command name.`,
				)
				continue
			}
			children[commandName] = toolBase.command(
				{
					description: describeTool(tool, serverName),
					input: jsonSchemaToStandardSchema(
						tool.inputSchema,
						schemas
							? {
									resync: () => schemas.inputSchema(serverName, tool.name),
								}
							: {},
					),
				},
				async ({ input, ctx }) => {
					const ownProps = schemaPropertyNames(tool.inputSchema)
					const toolInput: Record<string, unknown> = {}
					for (const [key, value] of Object.entries(input)) {
						if (
							(key === '_output' || key === '_account') &&
							!ownProps.has(key)
						) {
							continue
						}
						toolInput[key] = value
					}
					const account = ctx.account
					const context: McpxContext = {
						output: ctx.output,
						...(account ? { account } : {}),
					}
					let result: unknown
					try {
						result = await request(
							{
								requestId: crypto.randomUUID(),
								op: 'call',
								serverName,
								toolName: tool.name,
								input: toolInput,
								notificationMode: notificationModeFromEnv(),
								...(account ? { account } : {}),
							},
							mainPath,
							{
								onEvent: renderRuntimeProgress,
								onInput: promptForRuntimeInput,
							},
						)
					} catch (error) {
						throw mapRuntimeError(
							error,
							{ server: serverName, tool: tool.name, account },
							'MCP_CALL_FAILED',
						)
					}
					return await renderOutput(runtimeCallOutput(result), context)
				},
			)
		}
		if (
			unresolved?.serverName === serverName &&
			!(unresolved.commandName in children)
		) {
			const { error } = unresolved
			children[unresolved.commandName] = raw(
				{ description: 'Unresolved tool', visibility: 'hidden' },
				async () => {
					throw error
				},
			)
		}
		servers[serverName] = group(
			{ description: describeServer(serverName, server) },
			children,
		)
	}
	return servers
}

/**
 * The cached command key, or — for a cache written before the key grammar
 * tightened — the key the next refresh will assign, when it is free.
 */
function routableCommandName(
	tool: { name: string; commandName: string },
	taken: Record<string, Router>,
): string | undefined {
	if (isCommandName(tool.commandName) && !(tool.commandName in taken))
		return tool.commandName
	const renamed = toCommandName(tool.name)
	return isCommandName(renamed) && !(renamed in taken) ? renamed : undefined
}

function warn(message: string): void {
	process.stderr.write(`mcpx: warning: ${message}\n`)
}

function intentMeta(intent: RuntimeIntent): RuntimeErrorMeta {
	const meta: RuntimeErrorMeta = {}
	if ('serverName' in intent && typeof intent.serverName === 'string')
		meta.server = intent.serverName
	if ('account' in intent && typeof intent.account === 'string')
		meta.account = intent.account
	return meta
}

// argc already prints the tool count beside the group; this line says what the
// server is for, from its own handshake (cached with its schema), and which
// accounts it holds when it has more than one. Health is `@account.list`'s.
function describeServer(
	serverName: string,
	server: RegistryView['servers'][string] | { description?: string },
): string {
	const description = server.description || serverName
	const accounts = 'auth' in server ? accountsOf(server) : []
	if (accounts.length < 2) return description
	const selection = selectionOf(server as RegistryView['servers'][string])
	const listed =
		selection?.strategy === 'pinned'
			? accounts
					.map((account) =>
						account === selection.account ? `${account}*` : account,
					)
					.join(', ')
			: `${accounts.join(', ')} (${selection?.strategy})`
	return `${description} [accounts: ${listed}]`
}

function describeTool(
	tool: {
		name: string
		title?: string
		description?: string
		annotations?: {
			readOnlyHint?: boolean
			destructiveHint?: boolean
			idempotentHint?: boolean
			openWorldHint?: boolean
		}
	},
	serverName: string,
): string {
	const parts: string[] = []
	if (tool.title) parts.push(tool.title)
	parts.push(tool.description ?? `Call ${serverName}.${tool.name}`)

	const hints = toolAnnotationHints(tool.annotations)
	if (hints.length > 0) parts.push(`[${hints.join(', ')}]`)
	return parts.join(' — ')
}

function toolAnnotationHints(
	annotations:
		| {
				readOnlyHint?: boolean
				destructiveHint?: boolean
				idempotentHint?: boolean
				openWorldHint?: boolean
		  }
		| undefined,
): string[] {
	if (!annotations) return []
	const hints: string[] = []
	if (annotations.readOnlyHint) hints.push('read-only')
	if (annotations.destructiveHint) hints.push('destructive')
	if (annotations.idempotentHint) hints.push('idempotent')
	if (annotations.openWorldHint === false) hints.push('closed-world')
	return hints
}

// Progress goes to stderr so stdout stays the command's machine-readable result.
function renderRuntimeProgress(frame: RuntimeFrame): void {
	if (frame.kind !== 'event' || frame.event.type !== 'progress') return
	if (!frame.event.message) return
	process.stderr.write(`mcpx: ${frame.event.message}\n`)
}

async function promptForRuntimeInput(
	request: RuntimeInputRequest,
	signal: AbortSignal,
): Promise<unknown> {
	if (request.type !== 'oauth-client') {
		return { cancelled: true, reason: 'Unsupported Runtime input request.' }
	}
	if (!process.stdin.isTTY) {
		return { cancelled: true, reason: 'Interactive terminal required.' }
	}
	note(
		[
			'This OAuth server does not support dynamic client registration.',
			'Add and save this exact Redirect URL in the provider app settings.',
			`Redirect URL: ${request.redirectUri}`,
			`Authorization server: ${request.issuer}`,
			request.scopes.length
				? `Requested scopes: ${request.scopes.join(', ')}`
				: '',
		]
			.filter(Boolean)
			.join('\n'),
		`${request.serverName} OAuth client`,
	)
	const configured = await confirm({
		message: 'I have added and saved this exact Redirect URL',
		initialValue: false,
		signal,
	})
	if (isCancel(configured) || !configured) return { cancelled: true }
	const clientId = await text({
		message: 'OAuth client_id',
		signal,
		validate: (value) => (value?.trim() ? undefined : 'client_id is required.'),
	})
	if (isCancel(clientId)) return { cancelled: true }
	const clientSecret = await password({
		message: 'OAuth client_secret',
		signal,
		validate: (value) =>
			value?.trim() ? undefined : 'client_secret is required.',
	})
	if (isCancel(clientSecret)) return { cancelled: true }
	return { clientId: clientId.trim(), clientSecret: clientSecret.trim() }
}

function runtimeCallOutput(value: unknown): unknown {
	if (!value || typeof value !== 'object' || !('result' in value)) return value
	const response = value as {
		result: unknown
		notifications?: Parameters<typeof daemonOutputEnvelope>[0]['notifications']
		toolsChanged?: boolean
		account?: string
	}
	if (
		response.notifications?.length ||
		response.toolsChanged ||
		response.account
	) {
		return daemonOutputEnvelope({
			result: response.result,
			notifications: response.notifications ?? [],
			toolsChanged: response.toolsChanged === true,
			account: response.account,
		})
	}
	return response.result
}

/** Extract `_account` before dispatch so an unknown-tool resync uses the same account. */
function accountOverrideFromArgv(argv: string[]): string | undefined {
	const first = argv[1]
	if (!first) return undefined
	const trimmed = first.trim()
	if (trimmed.startsWith('{')) {
		try {
			const parsed = JSON5.parse(trimmed) as { _account?: unknown }
			return typeof parsed?._account === 'string' && parsed._account
				? parsed._account
				: undefined
		} catch {
			// Let argc report malformed payload errors.
			return undefined
		}
	}
	let account: string | undefined
	for (let index = 1; index < argv.length; index++) {
		const token = argv[index]!
		if (token === '--') break
		if (token === '--_account') {
			const next = argv[index + 1]
			if (next) account = next
			index += 1
		} else if (token.startsWith('--_account=')) {
			const value = token.slice('--_account='.length)
			if (value) account = value
		}
	}
	return account
}

function schemaPropertyNames(schema: unknown): Set<string> {
	if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
		return new Set()
	}
	const props = (schema as { properties?: unknown }).properties
	if (!props || typeof props !== 'object' || Array.isArray(props)) {
		return new Set()
	}
	return new Set(Object.keys(props))
}

/**
 * `@account.login` without an account on a rotating multi-account server:
 * pick one on a TTY; otherwise let the Runtime explain the choice.
 */
async function promptForRotatingAccount(
	registry: RegistryView,
	serverName: string,
): Promise<string | undefined> {
	const server = registry.servers[serverName]
	const accounts = accountsOf(server)
	if (
		accounts.length < 2 ||
		selectionOf(server)?.strategy === 'pinned' ||
		!process.stdin.isTTY
	)
		return undefined
	const choice = await select({
		message: `Sign in which ${serverName} account?`,
		options: accounts.map((account) => ({ value: account, label: account })),
	})
	if (isCancel(choice)) {
		cancel('Sign-in cancelled.')
		throw domainError('CANCELLED', 'Sign-in cancelled.')
	}
	return choice
}

function addDiscoverOptions(name: string, input: AddServerInput) {
	if (input.transport === 'stdio' || input.command) {
		if (!input.command) {
			throw inputError(
				'COMMAND_REQUIRED',
				'Stdio MCP servers require "command".',
				{ hint: 'mcpx @server.add --help' },
			)
		}
		const options: {
			name: string
			transport: 'stdio'
			command: string
			args?: string[]
			env?: Record<string, string>
		} = {
			name,
			transport: 'stdio' as const,
			command: input.command,
		}
		const args = normalizeStringList(input.args)
		if (args) options.args = args
		if (input.env) options.env = input.env
		return options
	}

	if (!input.url) {
		throw inputError('URL_REQUIRED', 'HTTP MCP servers require "url".', {
			hint: 'mcpx @server.add --help',
		})
	}

	const options: {
		name: string
		transport: 'http'
		url: string
		bearer?: string | string[] | Record<string, string>
	} = {
		name,
		transport: 'http',
		url: input.url,
	}
	if (input.bearer) options.bearer = input.bearer
	return options
}

function normalizeStringList(
	value: string | string[] | undefined,
): string[] | undefined {
	if (value === undefined) return undefined
	return Array.isArray(value) ? value : [value]
}

export const __test = {
	buildRouter,
	describeServer,
	describeTool,
	addDiscoverOptions,
	accountOverrideFromArgv,
}

async function promptForServersToRemove(
	registry: RegistryView,
): Promise<string[]> {
	const names = Object.keys(registry.servers).sort()
	if (names.length === 0) {
		throw domainError(
			'NO_SERVERS',
			'No MCP servers are registered. Nothing to remove.',
		)
	}

	if (!process.stdin.isTTY) {
		throw inputError(
			'SERVER_REQUIRED',
			'mcpx @server.remove requires server when not running in an interactive terminal.',
			{ hint: `mcpx @server.remove "{ server: '<server>' }"` },
		)
	}

	const result = await multiselect({
		message:
			'Select MCP server(s) to remove (space to toggle, enter to confirm)',
		options: names.map((name) => {
			const server = registry.servers[name]!
			const toolCount = server.tools?.length ?? 0
			const transport =
				server.transport === 'stdio' ? 'stdio' : `http (${server.auth.kind})`
			return {
				value: name,
				label: name,
				hint: `${transport} · ${toolCount} tool${toolCount === 1 ? '' : 's'}`,
			}
		}),
		required: true,
	})

	if (isCancel(result)) {
		cancel('Removal cancelled.')
		throw domainError('CANCELLED', 'Removal cancelled.')
	}

	return result
}

function parseRemoveNames(value: string, registry: RegistryView): string[] {
	const names = value
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean)
	if (names.length === 0) {
		throw inputError(
			'SERVER_REQUIRED',
			'Provide at least one server name to remove.',
			{ hint: `mcpx @server.remove "{ server: '<server>' }"` },
		)
	}
	const seen = new Set<string>()
	const result: string[] = []
	for (const name of names) {
		// A registered name that predates the key grammar can still be removed.
		const normalized = name in registry.servers ? name : assertServerName(name)
		if (seen.has(normalized)) continue
		seen.add(normalized)
		result.push(normalized)
	}
	return result
}
