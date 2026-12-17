import { group } from '@celados/argc'
import { existsSync } from 'node:fs'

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
			async ({ io }) =>
				existsSync(daemonSocketPath())
					? runtime({ op: 'stop' }, { signal: io.signal, start: false })
					: { running: false },
		),
	},
)
