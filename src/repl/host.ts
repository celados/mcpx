// The REPL host: each turn confines `mcpx.fs` to the working directory,
// records the server paths the code names (so the dynamic mount can give an
// unknown one a placeholder) and points a tool's failure at `mcpx tool.peek`.
import type { ReplHost } from '@celados/argc-repl'

import type { McpxTurn } from './turn'

import { daemonDir } from '../daemon-paths'
import { turnRoots } from './confine'
import { noteReferences, serverDocHint } from './servers'
import { replTimeoutMs } from './turn'

const host: ReplHost<McpxTurn> = {
	context: () => turnRoots(process.cwd(), daemonDir()),
	lint: ({ ast }) => noteReferences(ast),
	get limits() {
		return { timeoutMs: replTimeoutMs() }
	},
	docHint: serverDocHint,
}

export default host
