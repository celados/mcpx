// The 401 challenge, not this declaration, decides whether a server needs OAuth;
// `none` is promoted to `oauth` once a Call is challenged and authorized.
export type AuthDiscovery =
	| { kind: 'none' }
	| { kind: 'oauth' }
	| {
			kind: 'bearer'
			/** One Account per credential, in declared order. */
			accounts: Array<{ name: string; credential: BearerCredential }>
			selection: AccountSelection
	  }

/**
 * The declared rule that chooses the Account for a Call (ADR 0012). Only
 * `pinned` names an Account; rotation picks among usable ones.
 */
export type AccountSelection =
	| { strategy: 'pinned'; account: string }
	| { strategy: 'round-robin' }
	| { strategy: 'random' }

export type BearerCredential =
	| { kind: 'env'; name: string }
	| { kind: 'literal'; value: string }

export type ToolDefinition = {
	name: string
	commandName: string
	title?: string
	description?: string
	inputSchema?: JsonSchema
	annotations?: ToolAnnotations
	_meta?: Record<string, unknown>
}

export type HttpServerConfig = {
	transport?: 'http'
	url: string
	headers?: Record<string, string>
	auth: AuthDiscovery
	discoveredAt?: string
	description?: string
	tools?: ToolDefinition[]
	refreshStatus?: ServerRefreshStatus
}

export type StdioServerConfig = {
	transport: 'stdio'
	command: string
	args?: string[]
	env?: Record<string, string>
	cwd?: string
	discoveredAt?: string
	description?: string
	tools?: ToolDefinition[]
	refreshStatus?: ServerRefreshStatus
}

export type ServerConfig = HttpServerConfig | StdioServerConfig

export type ServerRefreshStatus = {
	checkedAt: string
	status: 'ok' | 'reauth-required' | 'unreachable'
	message?: string
}

export type JsonSchema = Record<string, unknown>

export type DiscoveryResult = {
	server: ServerConfig
	status: 'ready' | 'auth-required' | 'unreachable'
	message?: string
}

/** What one listing observes about a server: its tools and what it is for. */
export type ServerListing = {
	tools: McpTool[]
	/** One line from the server's own initialize handshake, never a count. */
	description?: string
}

export type McpTool = {
	name: string
	title?: string
	description?: string
	inputSchema?: unknown
	annotations?: ToolAnnotations
	_meta?: Record<string, unknown>
}

export type ToolAnnotations = {
	title?: string
	readOnlyHint?: boolean
	destructiveHint?: boolean
	idempotentHint?: boolean
	openWorldHint?: boolean
}
