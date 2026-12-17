import { group } from '@celados/argc'
import { rm } from 'node:fs/promises'

import { mapRuntimeError } from '../cli-errors'
import { connectDaemonSocket, isMissingSocket } from '../daemon-client'
import { daemonSocketPath } from '../daemon-paths'
import { runtime } from '../runtime-access'
import { base } from './base'

export default group(
	{
		description: 'The local mcpxd daemon that keeps MCP sessions warm.',
		visibility: 'fold',
	},
	{
		status: base.command(
			{ description: 'Show mcpxd: pid, version and each pooled MCP session.' },
			async ({ io }) => runtime({ op: 'status' }, { signal: io.signal }),
		),
		stop: base.command(
			{
				description:
					'Stop mcpxd and its stdio MCP processes; the next call starts a fresh one.',
			},
			async ({ io }) => {
				// Never start a daemon just to stop it; a socket nobody listens on
				// (a crashed daemon) is removed, not reported as a failure.
				try {
					;(await connectDaemonSocket(io.signal)).destroy()
				} catch (error) {
					if (!isMissingSocket(error)) throw mapRuntimeError(error)
					await rm(daemonSocketPath(), { force: true })
					return { running: false }
				}
				return runtime({ op: 'stop' }, { signal: io.signal, start: false })
			},
		),
	},
)
