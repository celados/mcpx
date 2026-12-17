import { describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'

import { notificationNotices, toolResultValue } from '../src/tool-result'

const meta = { server: 's', tool: 't' }

describe('toolResultValue', () => {
	it('prefers structuredContent', async () => {
		expect(
			await toolResultValue(
				{
					content: [{ type: 'text', text: 'ignored' }],
					structuredContent: { a: 1 },
				},
				meta,
			),
		).toEqual({ a: 1 })
	})

	it('parses JSON text, keeps plain text and returns several parts as a list', async () => {
		expect(
			await toolResultValue(
				{ content: [{ type: 'text', text: ' [1, 2] ' }] },
				meta,
			),
		).toEqual([1, 2])
		expect(
			await toolResultValue(
				{
					content: [
						{ type: 'text', text: '{not json' },
						{ type: 'resource_link', uri: 'file:///a', name: 'a' },
						{ type: 'resource', resource: { uri: 'mem://x', text: '{"k":1}' } },
					],
				},
				meta,
			),
		).toEqual([
			'{not json',
			{ kind: 'link', uri: 'file:///a', name: 'a' },
			{ kind: 'resource', uri: 'mem://x', text: { k: 1 } },
		])
		expect(await toolResultValue({ content: [] }, meta)).toBeUndefined()
	})

	it('saves media and returns a file reference', async () => {
		const value = (await toolResultValue(
			{
				content: [
					{
						type: 'audio',
						data: Buffer.from('abc').toString('base64'),
						mimeType: 'audio/wav',
					},
				],
			},
			meta,
		)) as { kind: string; path: string; bytes: number; mimeType: string }
		expect(value).toMatchObject({
			kind: 'file',
			bytes: 3,
			mimeType: 'audio/wav',
		})
		expect(value.path).toEndWith('.wav')
		expect(await fs.readFile(value.path, 'utf8')).toBe('abc')
	})

	it('throws MCP_TOOL_ERROR with the server text and account', async () => {
		const error = await toolResultValue(
			{ isError: true, content: [{ type: 'text', text: 'nope' }] },
			{ ...meta, account: 'bob' },
		).catch((e: { body?: unknown }) => e.body)
		expect(error).toMatchObject({
			code: 'MCP_TOOL_ERROR',
			message: '[account bob] nope',
			server: 's',
			tool: 't',
			account: 'bob',
		})
	})
})

describe('notificationNotices', () => {
	it('collapses progress, passes other methods through and names oversize files', () => {
		expect(
			notificationNotices('s.t', [
				{
					method: 'notifications/progress',
					params: { progressToken: 1, progress: 1, total: 5 },
				},
				{
					method: 'notifications/progress',
					params: { progressToken: 1, progress: 5, total: 5, message: 'done' },
					aggregatedCount: 3,
				},
				{ method: 'notifications/tools/list_changed' },
				{ method: 'notifications/message', params: { level: 'info' } },
				{ method: '$oversize', params: { savedTo: '/tmp/n.json' } },
			]),
		).toEqual([
			's.t: progress 5/5 done (5 updates)',
			's.t: notifications/message {"level":"info"}',
			's.t: notifications too large, saved to /tmp/n.json',
		])
	})
})
