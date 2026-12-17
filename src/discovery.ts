import type { ServerSchemaState } from './runtime-stores'
import type {
	AuthDiscovery,
	DiscoveryResult,
	McpTool,
	ServerConfig,
	ServerListing,
	ServerRefreshStatus,
	ToolDefinition,
} from './types'

import { authFromBearerValues } from './bearer'
import { authorizationChallenge, listMcpServer } from './mcp-client'

type DiscoverServerOptions = {
	name: string
} & (
	| {
			transport?: 'http'
			url: string
			bearer?: string | string[] | Record<string, string>
			/** The first bearer Account's name, for a single value. */
			account?: string | undefined
			headers?: Record<string, string>
	  }
	| {
			transport: 'stdio'
			command: string
			args?: string[]
			env?: Record<string, string>
	  }
)

/**
 * The server's first listing. Its outcome is recorded as the server's
 * `refreshStatus`, exactly as a later refresh records it, so a server whose
 * first listing failed never reads as `ok`.
 */
export async function discoverServer(
	options: DiscoverServerOptions,
): Promise<DiscoveryResult> {
	const result =
		options.transport === 'stdio'
			? await discoverStdioServer(options)
			: await discoverHttpServer(options)
	result.server.refreshStatus = refreshStatus(
		DISCOVERY_STATUS[result.status],
		result.server.discoveredAt ?? new Date().toISOString(),
		result.status === 'ready' ? undefined : result.message,
	)
	return result
}

const DISCOVERY_STATUS: Record<
	DiscoveryResult['status'],
	ServerRefreshStatus['status']
> = {
	ready: 'ok',
	'auth-required': 'reauth-required',
	unreachable: 'unreachable',
}

/** A listing that failed: a refused credential, or anything else. */
export function failedStatus(code: string): 'reauth-required' | 'unreachable' {
	return code === 'reauth-required' ? 'reauth-required' : 'unreachable'
}

/** The `refreshStatus` every listing — first or later — leaves behind. */
export function refreshStatus(
	status: ServerRefreshStatus['status'],
	checkedAt: string,
	message?: string,
): ServerRefreshStatus {
	return {
		checkedAt,
		status,
		...(status !== 'ok' && message ? { message } : {}),
	}
}

async function discoverHttpServer(
	options: DiscoverServerOptions & { transport?: 'http' },
): Promise<DiscoveryResult> {
	const url = new URL(options.url)
	const configuredAuth = authFromBearerValues(options.bearer, options.account)
	const server: ServerConfig = {
		transport: 'http',
		url: url.toString(),
		auth: configuredAuth ?? { kind: 'none' },
		discoveredAt: new Date().toISOString(),
	}
	if (options.headers) server.headers = options.headers

	try {
		const listing = await listMcpServer(server)
		server.tools = normalizeTools(listing.tools)
		if (listing.description) server.description = listing.description
		return {
			server,
			status: 'ready',
			message: `Discovered ${server.tools.length} tool(s).`,
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		// The challenge, not a probe, says the server wants OAuth (ADR 0009); the
		// Runtime's server.add goes on to sign in (ADR 0010).
		if (!configuredAuth && authorizationChallenge(error)) {
			server.auth = { kind: 'oauth' }
			return {
				server,
				status: 'auth-required',
				message:
					'Authentication is required before tool schemas can be listed. Run `mcpx account.login` to sign in.',
			}
		}
		if (configuredAuth && authorizationChallenge(error)) {
			return {
				server,
				status: 'auth-required',
				message: `The configured bearer credential was rejected. ${message}`,
			}
		}
		return { server, status: 'unreachable', message }
	}
}

async function discoverStdioServer(
	options: DiscoverServerOptions & { transport: 'stdio' },
): Promise<DiscoveryResult> {
	const seedServer: ServerConfig = {
		transport: 'stdio',
		command: options.command,
	}
	if (options.args) seedServer.args = options.args
	if (options.env) seedServer.env = options.env

	const server: ServerConfig = {
		...seedServer,
		discoveredAt: new Date().toISOString(),
	}

	try {
		const listing = await listMcpServer(server)
		server.tools = normalizeTools(listing.tools)
		if (listing.description) server.description = listing.description
		return {
			server,
			status: 'ready',
			message: `Discovered ${server.tools.length} tool(s).`,
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { server, status: 'unreachable', message }
	}
}

/** The Schema Cache entry a successful listing leaves behind (ADR 0011). */
export function observedSchema(
	listing: ServerListing,
	checkedAt: string,
): ServerSchemaState {
	const schema: ServerSchemaState = {
		tools: normalizeTools(listing.tools),
		discoveredAt: checkedAt,
		refreshStatus: refreshStatus('ok', checkedAt),
	}
	if (listing.description) schema.description = listing.description
	return schema
}

function normalizeTools(tools: McpTool[]): ToolDefinition[] {
	return tools.map((tool) => {
		const normalized: ToolDefinition = { name: tool.name }
		if (tool.title) normalized.title = tool.title
		if (tool.description) normalized.description = tool.description
		if (isJsonSchema(tool.inputSchema))
			normalized.inputSchema = tool.inputSchema
		if (tool.annotations) normalized.annotations = tool.annotations
		if (tool._meta) normalized._meta = tool._meta
		return normalized
	})
}

function isJsonSchema(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}
