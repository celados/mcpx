import type { ServerSchemaState } from './runtime-stores'
import type {
	AuthDiscovery,
	DiscoveryResult,
	McpTool,
	ServerConfig,
	ServerListing,
	ToolDefinition,
} from './types'

import { authFromBearerValues } from './bearer'
import { authorizationChallenge, listMcpServer } from './mcp-client'
import { assignCommandNames } from './names'

export type DiscoverServerOptions = {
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

export async function discoverServer(
	options: DiscoverServerOptions,
): Promise<DiscoveryResult> {
	if (options.transport === 'stdio') return discoverStdioServer(options)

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
		// Runtime's @server.add goes on to sign in (ADR 0010).
		if (!configuredAuth && authorizationChallenge(error)) {
			server.auth = { kind: 'oauth' }
			return {
				server,
				status: 'auth-required',
				message:
					'Authentication is required before tool schemas can be listed. Run `mcpx @account.login` to sign in.',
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
		refreshStatus: { checkedAt, status: 'ok' },
	}
	if (listing.description) schema.description = listing.description
	return schema
}

function normalizeTools(tools: McpTool[]): ToolDefinition[] {
	const names = tools.map((tool) => tool.name)
	const commandNames = assignCommandNames(names)
	return tools.map((tool) => {
		const normalized: ToolDefinition = {
			name: tool.name,
			commandName: commandNames.get(tool.name) ?? tool.name,
		}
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
