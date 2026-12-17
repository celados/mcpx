/** What every REPL host call carries for one turn. */
export type McpxTurn = {
	/** The working directory `mcpx.fs` is confined to (realpath). */
	root: string
	/** mcpx's own state (credentials, sockets): never readable through `mcpx.fs`. */
	denied: string
}
