// The REPL host: each turn confines `mcpx.fs` to the working directory,
// records the server paths the code names (so the dynamic mount can refresh
// a stale cache first) and points a tool's failure at `mcpx tool.peek`.
import type { ReplHost } from '@celados/argc-repl'

import type { McpxTurn } from './turn'

import { daemonDir } from '../daemon-paths'
import { turnRoots } from './confine'
import { noteReferences, serverDocHint } from './servers'

/** MCP calls wait on servers and on browser sign-in (up to 5 minutes). */
const DEFAULT_TIMEOUT_MS = 600_000

function timeoutMs(): number {
	const raw = Number(process.env.MCPX_REPL_TIMEOUT_MS)
	return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS
}

const host: ReplHost<McpxTurn> = {
	context: () => turnRoots(process.cwd(), daemonDir()),
	lint: ({ ast }) => noteReferences(ast),
	get limits() {
		return { timeoutMs: timeoutMs() }
	},
	docHint: serverDocHint,
}

export default host
