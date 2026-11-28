import { c, cli, domainError, group, type Router } from '@celados/argc'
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
import { notificationModeFromEnv } from './daemon-protocol'
import { daemonOutputEnvelope } from './daemon-result'
import { runDaemonServer } from './daemon-server'
import { jsonSchemaToStandardSchema } from './json-schema-standard'
import { assertAccountName, assertServerName } from './names'
import { renderOutput, type McpxContext } from './output'
import { requestRuntime } from './runtime-client'
import { runSkillCommand } from './skill-command'
import { embedSkill } from './skill.embed.ts' with { type: 'macro' }
import { MCPX_VERSION } from './version'

const s = toStandardJsonSchema

type HandlerOptions<TInput extends Record<string, unknown>> = {
	input: TInput
	context: McpxContext
}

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

const outputContext = s(
	v.object({
		output: v.optional(v.picklist(['optimized', 'raw']), 'optimized'),
		account: v.optional(
			v.pipe(
				v.string(),
				v.description(
					'Tool calls only: use this account for this one call, whatever the account selection says',
				),
			),
		),
	}),
)

const serverField = v.pipe(v.string(), v.description('Global server name'))
const accountField = v.pipe(
	v.string(),
	v.description('Account name: a-z, 0-9, ".", "_", "@", "-"'),
)

const serverAddInput = s(
	v.object({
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
	}),
)

const serverRemoveInput = s(
	v.object({
		server: v.optional(
			v.pipe(
				v.string(),
				v.description(
					'Global server name(s). Comma-separated for multiple. Omit to pick interactively.',
				),
			),
		),
	}),
)

const accountListInput = s(
	v.object({
		server: v.optional(
			v.pipe(
				v.string(),
				v.description('Server name; omit for every server with accounts'),
			),
		),
	}),
)

const accountAddInput = s(
	v.object({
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
	}),
)

const accountLoginInput = s(
	v.object({
		server: serverField,
		account: v.optional(
			v.pipe(
				v.string(),
				v.description(
					'Existing account to sign in again; omit for the only or pinned account',
				),
			),
		),
	}),
)

const accountSelectInput = s(
	v.object({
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
	}),
)

const accountRemoveInput = s(
	v.object({
		server: serverField,
		account: accountField,
	}),
)

const skillInput = s(
	v.object({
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
	}),
)

export async function runMcpx(
	argv: string[],
	cwd: string,
	mainPath: string,
): Promise<void> {
	const moved = argv[0] ? MOVED_COMMANDS[argv[0]] : undefined
	if (moved) {
		process.stderr.write(
			`mcpx: ${argv[0]} moved to ${moved}, and its "name" field is now "server". See mcpx @schema '${moved.split('.')[0]}.*'.\n`,
		)
		process.exitCode = 2
		return
	}
	const contextAccount = accountFromContext(argv)
	if (contextAccount && argv[0]?.startsWith('@')) {
		process.stderr.write(
			'mcpx: --context account applies to tool calls only; manage accounts with mcpx @account.*.\n',
		)
		process.exitCode = 2
		return
	}
	const schemas = new SchemaResync(mainPath, contextAccount)
	let registry = await schemas.registry()
	// A tool the cache has never seen may be one the server added since: ask
	// the server before calling it unknown (ADR 0011).
	const target = toolTarget(argv[0], registry)
	if (target) {
		const current = registry
		// An unreachable server leaves the cached verdict standing.
		registry = await schemas.resync(target.serverName).catch(() => current)
	}

	const app = cli(buildRouter(registry, schemas), {
		name: 'mcpx',
		version: MCPX_VERSION,
		description: 'Global MCP registry and agent-facing command surface.',
		context: outputContext,
		skill: embedSkill(),
	})

	await app.run(
		{ handlers: buildHandlers(registry, cwd, mainPath) } as never,
		argv,
	)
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
	if (!server || !commandName) return undefined
	if (server.tools?.some((tool) => tool.commandName === commandName))
		return undefined
	return { serverName, commandName }
}

function buildRouter(registry: RegistryView, schemas?: SchemaResync): Router {
	return {
		...buildServerRouter(registry, schemas),
		'@server': group(
			{ description: 'Register and remove global MCP servers.' },
			{
				add: c
					.meta({
						description:
							'Add a global MCP server, discover its auth and tool schema, and sign in when it asks for OAuth.',
						examples: [
							`mcpx @server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: 'env:POSTHOG_AUTH_HEADER' }"`,
							`mcpx @server.add "{ server: 'open-design', transport: 'stdio', command: 'node', args: ['/path/to/open-design/apps/daemon/dist/cli.js', 'mcp'] }"`,
						],
					})
					.input(serverAddInput),
				remove: c
					.meta({
						description:
							'Remove a global MCP server with all its accounts and credentials.',
					})
					.input(serverRemoveInput),
			},
		),
		'@account': group(
			{
				description:
					'Manage the accounts (credentials) of a server and which one each call uses.',
			},
			{
				list: c
					.meta({
						description:
							'Show each account, its health, and the account selection.',
					})
					.input(accountListInput),
				add: c
					.meta({
						description:
							'Add a named account: OAuth signs it in through the browser, bearer stores its value. Fails if it exists.',
						examples: [
							`mcpx @account.add "{ server: 'higgsfield', account: 'b' }"`,
							`mcpx @account.add "{ server: 'posthog', account: 'personal', bearer: 'env:POSTHOG_PERSONAL' }"`,
						],
					})
					.input(accountAddInput),
				login: c
					.meta({
						description:
							'Sign an existing OAuth account in again in the browser. Its old grant stays until the new sign-in succeeds.',
					})
					.input(accountLoginInput),
				select: c
					.meta({
						description:
							'Choose the account calls use: pin one, or rotate over all (round-robin, random). Global to the user; for one call prefer --context "{ account }".',
						examples: [
							`mcpx @account.select "{ server: 'sentry', account: 'celados' }"`,
							`mcpx @account.select "{ server: 'higgsfield', strategy: 'round-robin' }"`,
						],
					})
					.input(accountSelectInput),
				remove: c
					.meta({
						description:
							'Remove one account and its credential. Not the last one (use @server.remove) or the pinned one (pin another first).',
					})
					.input(accountRemoveInput),
			},
		),
		'@daemon': group(
			{ description: 'Inspect or stop the local mcpxd daemon.' },
			{
				status: c.meta({
					description: 'Show local mcpxd daemon status.',
				}),
				stop: c.meta({
					description: 'Stop local mcpxd and its managed stdio MCP processes.',
				}),
				server: c.meta({
					description: 'Run the local mcpxd daemon server.',
					hidden: true,
				}),
			},
		),
		'@skill-install': c
			.meta({
				description:
					'Generate a project mcpx-servers skill or print a temporary server skill for agents.',
			})
			.input(skillInput),
	}
}

function buildServerRouter(
	registry: RegistryView,
	schemas?: SchemaResync,
): Record<string, Router> {
	const servers: Record<string, Router> = {}
	for (const [serverName, server] of Object.entries(registry.servers)) {
		const tools = server.tools ?? []
		const children: Record<string, Router> = {}
		for (const tool of tools) {
			children[tool.commandName] = c
				.meta({
					description: describeTool(tool, serverName),
				})
				.input(
					jsonSchemaToStandardSchema(
						tool.inputSchema,
						schemas
							? {
									resync: () => schemas.inputSchema(serverName, tool.name),
								}
							: {},
					),
				)
		}
		servers[serverName] = group(
			{ description: describeServer(serverName, server) },
			children,
		)
	}
	return servers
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

function buildHandlers(
	registry: RegistryView,
	cwd: string,
	mainPath = process.argv[1] ?? '',
): Record<string, unknown> {
	const handlers: Record<string, unknown> = {}

	for (const [serverName, server] of Object.entries(registry.servers)) {
		const serverHandlers: Record<string, unknown> = {}
		for (const tool of server.tools ?? []) {
			serverHandlers[tool.commandName] = async (
				options: HandlerOptions<Record<string, unknown>>,
			) => {
				let result: unknown
				try {
					result = await requestRuntime(
						{
							requestId: crypto.randomUUID(),
							op: 'call',
							serverName,
							toolName: tool.name,
							input: options.input,
							notificationMode: notificationModeFromEnv(),
							...(options.context.account
								? { account: options.context.account }
								: {}),
						},
						mainPath,
						{ onEvent: renderRuntimeProgress, onInput: promptForRuntimeInput },
					)
				} catch (error) {
					throw domainError(
						'MCP_CALL_FAILED',
						error instanceof Error ? error.message : String(error),
						{
							server: serverName,
							tool: tool.name,
							...(options.context.account
								? { account: options.context.account }
								: {}),
						},
					)
				}
				return await renderOutput(runtimeCallOutput(result), options.context)
			}
		}
		handlers[serverName] = serverHandlers
	}

	const runtime = (intent: RuntimeIntent, context: McpxContext) =>
		requestRuntime(intent, mainPath, {
			onEvent: renderRuntimeProgress,
			onInput: promptForRuntimeInput,
		}).then((result) => renderOutput(result, context))

	handlers['@server'] = {
		add: async (options: HandlerOptions<AddServerInput>) => {
			const input = options.input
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
			return runtime(intent, options.context)
		},
		remove: async (options: HandlerOptions<{ server?: string }>) => {
			const rawName = options.input.server
			const names =
				rawName === undefined
					? await promptForServersToRemove(registry)
					: parseRemoveNames(rawName)
			return runtime(
				{
					requestId: crypto.randomUUID(),
					op: 'removeServers',
					serverNames: names,
				},
				options.context,
			)
		},
	}

	handlers['@account'] = {
		list: async (options: HandlerOptions<{ server?: string }>) => {
			const intent: Extract<RuntimeIntent, { op: 'listAccounts' }> = {
				requestId: crypto.randomUUID(),
				op: 'listAccounts',
			}
			if (options.input.server)
				intent.serverName = assertServerName(options.input.server)
			return runtime(intent, options.context)
		},
		add: async (
			options: HandlerOptions<{
				server: string
				account: string
				bearer?: string
			}>,
		) => {
			const intent: Extract<RuntimeIntent, { op: 'addAccount' }> = {
				requestId: crypto.randomUUID(),
				op: 'addAccount',
				serverName: assertServerName(options.input.server),
				account: assertAccountName(options.input.account),
			}
			if (options.input.bearer) intent.bearer = options.input.bearer
			return runtime(intent, options.context)
		},
		login: async (
			options: HandlerOptions<{ server: string; account?: string }>,
		) => {
			const serverName = assertServerName(options.input.server)
			const account =
				options.input.account === undefined
					? await promptForRotatingAccount(registry, serverName)
					: assertAccountName(options.input.account)
			const intent: Extract<RuntimeIntent, { op: 'loginAccount' }> = {
				requestId: crypto.randomUUID(),
				op: 'loginAccount',
				serverName,
			}
			if (account) intent.account = account
			return runtime(intent, options.context)
		},
		select: async (
			options: HandlerOptions<{
				server: string
				account?: string
				strategy?: 'round-robin' | 'random'
			}>,
		) => {
			const intent: Extract<RuntimeIntent, { op: 'selectAccount' }> = {
				requestId: crypto.randomUUID(),
				op: 'selectAccount',
				serverName: assertServerName(options.input.server),
			}
			if (options.input.account)
				intent.account = assertAccountName(options.input.account)
			if (options.input.strategy) intent.strategy = options.input.strategy
			return runtime(intent, options.context)
		},
		remove: async (
			options: HandlerOptions<{ server: string; account: string }>,
		) =>
			runtime(
				{
					requestId: crypto.randomUUID(),
					op: 'removeAccount',
					serverName: assertServerName(options.input.server),
					account: assertAccountName(options.input.account),
				},
				options.context,
			),
	}

	handlers['@daemon'] = {
		status: async (options: HandlerOptions<Record<string, never>>) => {
			return await renderOutput(
				await requestRuntime(
					{ requestId: crypto.randomUUID(), op: 'status' },
					mainPath,
				),
				options.context,
			)
		},
		stop: async (options: HandlerOptions<Record<string, never>>) => {
			return await renderOutput(
				await requestRuntime(
					{ requestId: crypto.randomUUID(), op: 'stop' },
					mainPath,
					{ start: false },
				),
				options.context,
			)
		},
		server: async (_options: HandlerOptions<Record<string, never>>) => {
			await runDaemonServer()
		},
	}

	handlers['@skill-install'] = async (
		options: HandlerOptions<{ servers?: string; show?: string }>,
	) => {
		return await runSkillCommand(registry, cwd, options.input)
	}

	return handlers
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

/** The old flat registry commands; they moved under `@server` and `@account`. */
const MOVED_COMMANDS: Record<string, string> = {
	'@add': '@server.add',
	'@remove': '@server.remove',
	'@login': '@account.login',
}

/** The `account` a tool call's `--context` (or ARGC_CTX) names, if any. */
function accountFromContext(argv: string[]): string | undefined {
	let raw: string | undefined = process.env.ARGC_CTX
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index]!
		if (token === '--context') raw = argv[index + 1]
		else if (token.startsWith('--context=')) raw = token.slice(10)
	}
	if (!raw) return undefined
	try {
		const parsed = JSON5.parse(raw) as { account?: unknown }
		return typeof parsed?.account === 'string' && parsed.account
			? parsed.account
			: undefined
	} catch {
		return undefined
	}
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
		process.exit(1)
	}
	return choice
}

function addDiscoverOptions(name: string, input: AddServerInput) {
	if (input.transport === 'stdio' || input.command) {
		if (!input.command) {
			throw new Error('Stdio MCP servers require "--command".')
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
		throw new Error('HTTP MCP servers require "--url".')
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
	buildServerRouter,
	buildRouter,
	buildHandlers,
	describeServer,
	describeTool,
	addDiscoverOptions,
}

async function promptForServersToRemove(
	registry: RegistryView,
): Promise<string[]> {
	const names = Object.keys(registry.servers).sort()
	if (names.length === 0) {
		throw new Error('No MCP servers are registered. Nothing to remove.')
	}

	if (!process.stdin.isTTY) {
		throw new Error(
			'mcpx @server.remove requires server when not running in an interactive terminal.',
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
		process.exit(1)
	}

	return result.map((name) => assertServerName(name))
}

function parseRemoveNames(value: string): string[] {
	const names = value
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean)
	if (names.length === 0) {
		throw new Error('Provide at least one server name to remove.')
	}
	const seen = new Set<string>()
	const result: string[] = []
	for (const name of names) {
		const normalized = assertServerName(name)
		if (seen.has(normalized)) continue
		seen.add(normalized)
		result.push(normalized)
	}
	return result
}
