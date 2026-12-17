import { domainError, group, inputError } from '@celados/argc'
import { cancel, isCancel, multiselect } from '@clack/prompts'
import * as v from 'valibot'

import type { RuntimeIntent } from '../runtime-protocol'

import {
	authSummary,
	buildCatalog,
	serverNotFound,
	type Catalog,
	type RegistryView,
} from '../catalog'
import { assertAccountName, assertServerName } from '../names'
import {
	cancelled,
	fetchRegistry,
	refreshSchemas,
	runtime,
} from '../runtime-access'
import { asList, base, serverField, serverListField } from './base'

const addInput = v.object({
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

type AddInput = v.InferOutput<typeof addInput>

export default group(
	{
		description:
			'Registered MCP servers: list, add, remove, refresh their tools.',
	},
	{
		list: base.command(
			{
				description:
					'List registered servers from the cache (no MCP traffic): tool count, auth and health.',
			},
			async ({ io }) => {
				const catalog = buildCatalog(await fetchRegistry(io.signal))
				if (!catalog.servers.length) {
					io.notice(
						`No servers yet; the user registers one: mcpx server.add "{ server: '<name>', url: '<url>' }"`,
					)
					return { servers: [] }
				}
				const servers = catalog.servers.map((server) => ({
					server: server.name,
					...(server.jsName === server.name ? {} : { jsName: server.jsName }),
					...(server.description ? { description: server.description } : {}),
					tools: server.tools.length,
					auth: authSummary(server.declaration),
					status: server.status,
					...(server.status !== 'ok' && server.statusMessage
						? { message: server.statusMessage }
						: {}),
				}))
				io.notice(
					`Tools of a server: mcpx tool.list "{ server: '${catalog.servers[0]!.name}' }"; across servers: mcpx tool.search "{ q: '<keywords>' }"`,
				)
				for (const server of catalog.servers)
					if (server.status === 'reauth-required')
						io.notice(
							`${server.name} must sign in again (the user runs it): mcpx account.login "{ server: '${server.name}' }"`,
						)
				return { servers }
			},
		),

		add: base.command(
			{
				description:
					'Add a global MCP server, discover its auth and tools, and sign in when it asks for OAuth.',
				examples: [
					`mcpx server.add "{ server: 'posthog', url: 'https://mcp.posthog.com/mcp', bearer: 'env:POSTHOG_AUTH_HEADER' }"`,
					`mcpx server.add "{ server: 'open-design', transport: 'stdio', command: 'node', args: ['/path/to/cli.js', 'mcp'] }"`,
				],
				input: addInput,
			},
			async ({ input, io }) => runtime(addIntent(input), { signal: io.signal }),
		),

		remove: base.command(
			{
				description:
					'Remove global MCP servers with all their accounts and credentials.',
				examples: [`mcpx server.remove "{ server: 'posthog' }"`],
				input: v.object({
					server: v.optional(
						v.pipe(
							serverListField,
							v.description(
								'Server name(s); omit to pick interactively (TTY only)',
							),
						),
					),
				}),
			},
			async ({ input, io }) => {
				const registry = await fetchRegistry(io.signal)
				const names =
					input.server === undefined
						? await promptForServers(registry)
						: removeNames(asList(input.server), registry)
				return runtime(
					{ op: 'removeServers', serverNames: names },
					{ signal: io.signal },
				)
			},
		),

		refresh: base.command(
			{
				description:
					'List the tools of servers again now and update the cached schemas (every server when omitted).',
				examples: [`mcpx server.refresh "{ server: 'sentry' }"`],
				input: v.object({
					server: v.optional(
						v.pipe(
							serverListField,
							v.description('Server name(s); omit for every server'),
						),
					),
				}),
			},
			async ({ input, io }) => {
				const before = buildCatalog(await fetchRegistry(io.signal))
				const names =
					input.server === undefined
						? before.servers.map((server) => server.name)
						: asList(input.server).map((name) => known(before, name))
				if (!names.length) return { servers: [] }
				// The user asked for this listing: show its progress.
				const refreshed = await refreshSchemas(names, {
					signal: io.signal,
					progress: 'all',
				})
				const after = buildCatalog(refreshed.registry)
				return {
					servers: names.map((name) => {
						const server = after.server(name)!
						// This listing's outcome, not whatever the cache last recorded.
						const failure = refreshed.failed.get(name)
						return {
							server: name,
							tools: server.tools.length,
							status: failure?.status ?? 'ok',
							...(failure ? { message: failure.message } : {}),
						}
					}),
				}
			},
		),
	},
)

function known(catalog: Catalog, name: string): string {
	const server = catalog.server(name)
	if (!server) throw serverNotFound(catalog, name)
	return server.name
}

function addIntent(
	input: AddInput,
): Omit<Extract<RuntimeIntent, { op: 'addServer' }>, 'requestId'> {
	const serverName = assertServerName(input.server)
	const account = input.account ? assertAccountName(input.account) : undefined
	if (input.transport === 'stdio' || input.command) {
		if (!input.command)
			throw inputError(
				'COMMAND_REQUIRED',
				'Stdio MCP servers require "command".',
				{
					hint: 'mcpx server.add --help',
				},
			)
		return {
			op: 'addServer',
			serverName,
			transport: 'stdio',
			command: input.command,
			...(input.args === undefined
				? {}
				: { args: typeof input.args === 'string' ? [input.args] : input.args }),
			...(input.env ? { env: input.env } : {}),
			...(account ? { account } : {}),
		}
	}
	if (!input.url)
		throw inputError('URL_REQUIRED', 'HTTP MCP servers require "url".', {
			hint: 'mcpx server.add --help',
		})
	const bearer = input.bearer
	return {
		op: 'addServer',
		serverName,
		transport: 'http',
		url: input.url,
		...(bearer === undefined
			? {}
			: { bearer: typeof bearer === 'string' ? [bearer] : bearer }),
		...(account ? { account } : {}),
	}
}

function removeNames(names: string[], registry: RegistryView): string[] {
	if (!names.length)
		throw inputError('SERVER_REQUIRED', 'Name at least one server to remove.', {
			hint: `mcpx server.remove "{ server: '<server>' }"`,
		})
	// A registered name that predates the name grammar can still be removed.
	return names.map((name) =>
		name in registry.servers ? name : assertServerName(name),
	)
}

async function promptForServers(registry: RegistryView): Promise<string[]> {
	const names = Object.keys(registry.servers).sort()
	if (!names.length)
		throw domainError(
			'NO_SERVERS',
			'No MCP servers are registered. Nothing to remove.',
		)
	if (!process.stdin.isTTY)
		throw inputError(
			'SERVER_REQUIRED',
			'server.remove needs server when not running in an interactive terminal.',
			{ hint: `mcpx server.remove "{ server: '<server>' }"` },
		)
	const result = await multiselect({
		message:
			'Select MCP server(s) to remove (space to toggle, enter to confirm)',
		options: names.map((name) => {
			const server = registry.servers[name]!
			const tools = server.tools?.length ?? 0
			const transport =
				server.transport === 'stdio' ? 'stdio' : `http (${server.auth.kind})`
			return {
				value: name,
				label: name,
				hint: `${transport} · ${tools} tool${tools === 1 ? '' : 's'}`,
			}
		}),
		required: true,
	})
	if (isCancel(result)) {
		cancel('Removal cancelled.')
		throw cancelled('Removal cancelled.')
	}
	return result
}
