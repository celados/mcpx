/** What every REPL host call carries for one turn. */
export type McpxTurn = {
	/** The working directory `mcpx.fs` is confined to (realpath). */
	root: string
	/** mcpx's own state (credentials, sockets): never readable through `mcpx.fs`. */
	denied: string
}

/** MCP calls wait on servers and on browser sign-in (up to 5 minutes). */
const DEFAULT_TIMEOUT_MS = 600_000

/** A turn's deadline: `MCPX_REPL_TIMEOUT_MS`, else 10 minutes. */
export function replTimeoutMs(): number {
	const raw = Number(process.env.MCPX_REPL_TIMEOUT_MS)
	return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS
}
