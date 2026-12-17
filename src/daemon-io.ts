import type { Socket } from 'node:net'

export function writeJsonLine(socket: Socket, value: unknown): void {
	socket.write(`${JSON.stringify(value)}\n`)
}

export function readJsonLines(
	socket: Socket,
	onMessage: (message: unknown) => void,
	onInvalid: (error: Error) => void,
): () => void {
	let buffer = ''

	const onData = (chunk: Buffer) => {
		buffer += chunk.toString('utf8')
		while (true) {
			const newline = buffer.indexOf('\n')
			if (newline === -1) return

			const line = buffer.slice(0, newline)
			buffer = buffer.slice(newline + 1)
			if (line.length === 0) continue

			try {
				onMessage(JSON.parse(line))
			} catch (error) {
				onInvalid(error instanceof Error ? error : new Error(String(error)))
			}
		}
	}

	socket.on('data', onData)
	return () => {
		socket.off('data', onData)
	}
}

type RequestOptions = {
	/** Aborting destroys the socket and rejects with a `cancelled` error. */
	signal?: AbortSignal
	/** No reply within this many ms destroys the socket: a `timeout` error. */
	timeoutMs?: number
}

/** An `Error` carrying a Runtime error code (`cancelled`, `timeout`). */
export function codedError(
	code: 'cancelled' | 'timeout',
	message: string,
	cause?: unknown,
): Error {
	const error = new Error(message) as Error & { code?: string }
	error.code = code
	if (cause !== undefined) error.cause = cause
	return error
}

/** The `cancelled` error an aborted signal stands for. */
export function abortError(signal: AbortSignal | undefined): Error {
	return codedError('cancelled', 'The call was cancelled.', signal?.reason)
}

/** Write one line and wait for the first line back — bounded by `options`. */
export async function requestJsonLine(
	socket: Socket,
	value: unknown,
	options: RequestOptions = {},
): Promise<unknown> {
	options.signal?.throwIfAborted()
	return new Promise((resolve, reject) => {
		let unsubscribe = () => {}
		let timer: ReturnType<typeof setTimeout> | undefined
		const cleanup = () => {
			socket.off('error', onError)
			socket.off('close', onClose)
			options.signal?.removeEventListener('abort', onAbort)
			if (timer) clearTimeout(timer)
			unsubscribe()
		}
		const fail = (error: Error) => {
			cleanup()
			socket.destroy()
			reject(error)
		}
		const onError = (error: Error) => {
			cleanup()
			reject(error)
		}
		const onClose = () => {
			cleanup()
			reject(new Error('mcpxd closed the connection before it replied.'))
		}
		const onAbort = () => fail(abortError(options.signal))

		socket.once('error', onError)
		socket.once('close', onClose)
		options.signal?.addEventListener('abort', onAbort, { once: true })
		if (options.timeoutMs !== undefined)
			timer = setTimeout(
				() =>
					fail(
						codedError(
							'timeout',
							`mcpxd did not reply within ${options.timeoutMs} ms.`,
						),
					),
				options.timeoutMs,
			)
		unsubscribe = readJsonLines(
			socket,
			(message) => {
				cleanup()
				resolve(message)
			},
			(error) => {
				cleanup()
				reject(error)
			},
		)
		writeJsonLine(socket, value)
	})
}
