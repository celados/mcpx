import net from 'node:net'

import { abortError, codedError, requestJsonLine } from './daemon-io'
import {
	DAEMON_SERVER_ARG,
	ensureDaemonDir,
	daemonSocketPath,
} from './daemon-paths'
import {
	DAEMON_PROTOCOL_VERSION,
	helloMessage,
	type DaemonMessage,
} from './daemon-protocol'
import { MCPX_VERSION } from './version'

const START_TIMEOUT_MS = 3_000
const CONNECT_RETRY_MS = 50
/** A live daemon answers `hello` at once; one that does not is stuck. */
export const HELLO_TIMEOUT_MS = 5_000

/**
 * A compatible mcpxd is listening, started from `mainPath` if need be.
 * `signal` bounds every step: probe, stop, spawn and the wait for it.
 */
export async function ensureDaemon(
	mainPath: string,
	signal?: AbortSignal,
): Promise<void> {
	const state = await probeDaemon(signal)
	if (state === 'compatible') return
	if (state === 'incompatible') {
		try {
			await stopIncompatibleDaemon(signal)
		} catch (error) {
			if (signal?.aborted) throw abortError(signal)
			const message = error instanceof Error ? error.message : String(error)
			throw new Error(`Failed to stop incompatible mcpxd: ${message}`)
		}
	}

	await ensureDaemonDir()
	Bun.spawn([process.execPath, mainPath, DAEMON_SERVER_ARG], {
		env: { ...process.env, MCPX_DAEMON_SERVER: '1' },
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
	}).unref()

	const deadline = Date.now() + START_TIMEOUT_MS
	while (Date.now() < deadline) {
		if ((await probeDaemon(signal)) === 'compatible') return
		await pause(CONNECT_RETRY_MS, signal)
	}
	throw codedError('timeout', 'mcpxd did not start before the startup timeout.')
}

async function pause(ms: number, signal: AbortSignal | undefined) {
	if (signal?.aborted) throw abortError(signal)
	await Bun.sleep(ms)
	if (signal?.aborted) throw abortError(signal)
}

/** Connect to mcpxd's socket; aborting destroys the attempt. */
export async function connectDaemonSocket(
	signal?: AbortSignal,
): Promise<net.Socket> {
	if (signal?.aborted) throw abortError(signal)
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(daemonSocketPath())
		const onAbort = () => {
			socket.destroy()
			reject(abortError(signal))
		}
		signal?.addEventListener('abort', onAbort, { once: true })
		socket.once('connect', () => {
			signal?.removeEventListener('abort', onAbort)
			resolve(socket)
		})
		socket.once('error', (error) => {
			signal?.removeEventListener('abort', onAbort)
			reject(error)
		})
	})
}

/**
 * `missing` when nothing listens; a daemon that accepts but never answers
 * `hello` fails with a `timeout` instead of being taken for missing (a second
 * daemon could not bind the socket it holds).
 */
async function probeDaemon(
	signal?: AbortSignal,
): Promise<'compatible' | 'incompatible' | 'missing'> {
	let socket: net.Socket | undefined
	try {
		try {
			socket = await connectDaemonSocket(signal)
		} catch (error) {
			if (signal?.aborted) throw abortError(signal)
			if (isMissingSocket(error)) return 'missing'
			throw error
		}
		const response = await requestJsonLine(socket, helloMessage(), {
			timeoutMs: HELLO_TIMEOUT_MS,
			...(signal ? { signal } : {}),
		})
		if (!isDaemonMessage(response) || !response.ok) return 'incompatible'
		const result = response.result as
			| { protocolVersion?: unknown; version?: unknown }
			| undefined
		return response.protocolVersion === DAEMON_PROTOCOL_VERSION &&
			result?.protocolVersion === DAEMON_PROTOCOL_VERSION &&
			result.version === MCPX_VERSION
			? 'compatible'
			: 'incompatible'
	} catch (error) {
		const code = (error as { code?: unknown }).code
		if (code === 'cancelled' || code === 'timeout') throw error
		// The daemon went away mid-handshake (it was stopping): start a new one.
		return 'missing'
	} finally {
		socket?.destroy()
	}
}

/** Nothing listens on the socket path: no file, or a stale one. */
export function isMissingSocket(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code
	return code === 'ENOENT' || code === 'ECONNREFUSED'
}

async function stopIncompatibleDaemon(signal?: AbortSignal): Promise<void> {
	const bounded = { timeoutMs: HELLO_TIMEOUT_MS, ...(signal ? { signal } : {}) }
	const socket = await connectDaemonSocket(signal)
	let daemonProtocol: number | undefined
	try {
		const hello = await requestJsonLine(socket, helloMessage(), bounded)
		if (
			isDaemonMessage(hello) &&
			hello.ok &&
			hello.protocolVersion === DAEMON_PROTOCOL_VERSION
		) {
			await requestJsonLine(
				socket,
				{ requestId: crypto.randomUUID(), op: 'stop' },
				bounded,
			)
		} else {
			daemonProtocol = mismatchedProtocol(hello)
			// V2 accepts its stop command after returning protocol-mismatch.
			if (daemonProtocol === undefined)
				await requestJsonLine(socket, { op: 'stop' }, bounded)
		}
	} finally {
		socket.end()
	}
	// V3 and later end the connection on a mismatch; speak their protocol on a
	// new one, whose `hello` and `stop` every version keeps unchanged.
	if (daemonProtocol !== undefined) {
		const legacy = await connectDaemonSocket(signal)
		try {
			await requestJsonLine(legacy, helloMessage(daemonProtocol), bounded)
			await requestJsonLine(
				legacy,
				{ requestId: crypto.randomUUID(), op: 'stop' },
				bounded,
			)
		} finally {
			legacy.end()
		}
	}

	const deadline = Date.now() + START_TIMEOUT_MS
	while (Date.now() < deadline) {
		if ((await probeDaemon(signal)) === 'missing') return
		await pause(CONNECT_RETRY_MS, signal)
	}
	throw new Error('Incompatible mcpxd did not stop before the timeout.')
}

/** The protocol an older daemon named when it refused our handshake. */
function mismatchedProtocol(message: unknown): number | undefined {
	if (!isDaemonMessage(message) || message.ok) return undefined
	if (message.error.code !== 'protocol-mismatch') return undefined
	if (typeof message.protocolVersion === 'number')
		return message.protocolVersion
	// V3 named its protocol only in the message text.
	const named = /expected (\d+)\./.exec(message.error.message)?.[1]
	return named === undefined ? undefined : Number(named)
}

function isDaemonMessage(value: unknown): value is DaemonMessage {
	return !!value && typeof value === 'object' && 'ok' in value
}
