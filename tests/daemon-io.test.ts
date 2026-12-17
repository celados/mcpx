import { describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { requestJsonLine } from '../src/daemon-io'

/** A socket peer that accepts and never answers: a stuck daemon. */
async function silentPeer() {
	const dir = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-io-'))
	const socketPath = path.join(dir, 's.sock')
	const peers = new Set<net.Socket>()
	const server = net.createServer((conn) => {
		peers.add(conn)
		conn.on('close', () => peers.delete(conn))
	})
	await new Promise<void>((resolve) => server.listen(socketPath, resolve))
	const socket = await new Promise<net.Socket>((resolve) => {
		const client = net.createConnection(socketPath, () => resolve(client))
	})
	return {
		socket,
		close: async () => {
			socket.destroy()
			for (const conn of peers) conn.destroy()
			await new Promise((resolve) => server.close(resolve))
			await fs.rm(dir, { recursive: true, force: true })
		},
	}
}

describe('requestJsonLine bounds (P1-7)', () => {
	it('fails with a timeout when the peer never replies', async () => {
		const peer = await silentPeer()
		const started = Date.now()
		await expect(
			requestJsonLine(peer.socket, { op: 'hello' }, { timeoutMs: 100 }),
		).rejects.toMatchObject({ code: 'timeout' })
		expect(Date.now() - started).toBeLessThan(2_000)
		expect(peer.socket.destroyed).toBe(true)
		await peer.close()
	})

	it('fails as cancelled when the signal aborts', async () => {
		const peer = await silentPeer()
		const controller = new AbortController()
		setTimeout(() => controller.abort(), 50)
		await expect(
			requestJsonLine(
				peer.socket,
				{ op: 'hello' },
				{ signal: controller.signal },
			),
		).rejects.toMatchObject({ code: 'cancelled' })
		await peer.close()
	})
})
