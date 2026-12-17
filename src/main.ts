#!/usr/bin/env bun
import { DAEMON_SERVER_ARG } from './daemon-paths.ts'

if (process.argv[2] === DAEMON_SERVER_ARG) {
	const { runDaemonServer } = await import('./daemon-server.ts')
	await runDaemonServer()
} else {
	const { default: app } = await import('./index.ts')
	process.exit(await app.run())
}
