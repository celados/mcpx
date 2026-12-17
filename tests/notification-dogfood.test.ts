import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

const mainPath = path.join(import.meta.dir, '..', 'src', 'main.ts')
const fixturePath = path.join(
	import.meta.dir,
	'fixtures',
	'notification-mcp-server.mjs',
)

let home: string

type Reply = { output?: unknown; $mcpx?: { notices?: string[] } }

describe('notification fixture dogfood', () => {
	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-notification-dogfood-'))
	})

	afterEach(async () => {
		await runMcpx(['daemon.stop']).catch(() => {})
		await fs.rm(home, { recursive: true, force: true })
	})

	// Spawns ~12 CLI processes in sequence: the 5 s default is too tight on a loaded host.
	it('discloses notifications as notices, writes schemas back and reports daemon status', async () => {
		const added = parseYaml(
			(
				await runMcpx([
					'server.add',
					'--server',
					'notification-fixture',
					'--transport',
					'stdio',
					'--command',
					process.execPath,
					'--args',
					fixturePath,
				])
			).stdout,
		)
		expect(added).toMatchObject({
			server: 'notification-fixture',
			transport: 'stdio',
			status: 'ready',
			tools: 5,
		})

		// The value stays the tool's; progress is a notice, collapsed to its last step.
		const progress = await repl(
			'await mcpx.notification_fixture.progress_stream({ count: 4 })',
		)
		expect(progress.output).toEqual({ tool: 'progress-stream', count: 4 })
		expect(progress.$mcpx?.notices).toEqual([
			'notification-fixture.progress-stream: progress 4/4 step 4 (4 updates)',
		])

		// Raw is the MCP result untouched; notifications still go to notices.
		const raw = await repl(
			'await mcpx.notification_fixture.progress_stream({ count: 2 }, { raw: true })',
		)
		expect(raw.output).toEqual({
			content: [{ type: 'text', text: 'progress-stream-ok' }],
			structuredContent: { tool: 'progress-stream', count: 2 },
		})
		expect(raw.$mcpx?.notices).toHaveLength(1)

		const discarded = await repl(
			'await mcpx.notification_fixture.progress_stream({ count: 4 })',
			{ MCPX_NOTIFICATION_MODE: 'discard' },
		)
		expect(discarded.output).toEqual({ tool: 'progress-stream', count: 4 })
		expect(discarded.$mcpx?.notices).toBeUndefined()

		const toolsChanged = await repl(
			'await mcpx.notification_fixture.notify_tools_changed()',
		)
		expect(toolsChanged.$mcpx?.notices).toContain(
			`notification-fixture changed its tools; the cache is refreshed: mcpx tool.list "{ server: 'notification-fixture' }"`,
		)

		const verbatim = await repl(
			'await mcpx.notification_fixture.verbatim_notify()',
		)
		expect(verbatim.$mcpx?.notices).toEqual([
			'notification-fixture.verbatim-notify: notifications/custom/event {"source":"notification-fixture","ok":true}',
		])

		const flood = await repl('await mcpx.notification_fixture.flood_notify()')
		expect(flood.output).toEqual({ tool: 'flood-notify' })
		const oversize = flood.$mcpx?.notices?.[0] ?? ''
		expect(oversize).toMatch(
			/^notification-fixture\.flood-notify: notifications too large, saved to .+mcpx-notifications-.+\.json$/,
		)
		const savedTo = oversize.replace(/^.*saved to /, '')
		const saved = JSON.parse(await fs.readFile(savedTo, 'utf8'))
		expect(saved).toHaveLength(120)
		expect(saved[0]).toMatchObject({
			method: 'notifications/custom/flood',
			params: { index: 0 },
		})

		const beforeIdle = await readDiscoveredAt()
		await repl('await mcpx.notification_fixture.idle_tools_changed()')
		await Bun.sleep(75)
		await repl('await mcpx.notification_fixture.progress_stream({ count: 0 })')
		expect(await readDiscoveredAt()).not.toBe(beforeIdle)

		const status = parseYaml((await runMcpx(['daemon.status'])).stdout)
		expect(status.servers).toContainEqual(
			expect.objectContaining({
				transport: 'stdio',
				labels: ['notification-fixture'],
				activeCalls: 0,
				queuedCalls: 0,
				evictCount: 0,
				hasRetainedSessionId: false,
			}),
		)

		const removed = parseYaml(
			(await runMcpx(['server.remove', '--server', 'notification-fixture']))
				.stdout,
		)
		expect(removed).toEqual({
			server: 'notification-fixture',
			removed: true,
			tokenRemoved: false,
		})
		const registry = JSON.parse(
			await fs.readFile(
				path.join(home, '.agents', 'mcpx', 'state-v2', 'registry.json'),
				'utf8',
			),
		)
		expect(registry.servers).toEqual({})
	}, 30_000)
})

async function repl(
	code: string,
	env: Record<string, string> = {},
): Promise<Reply> {
	const { stdout } = await runMcpx(['repl', '--code', code], env)
	const parsed = parseYaml(stdout) as Reply | string | null
	// Without a `$mcpx` header the output prints bare.
	return parsed &&
		typeof parsed === 'object' &&
		('$mcpx' in parsed || 'output' in parsed)
		? parsed
		: { output: parsed }
}

async function runMcpx(
	args: string[],
	env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
	const proc = Bun.spawn([process.execPath, mainPath, ...args], {
		env: {
			...process.env,
			HOME: home,
			MCPX_HOME: home,
			...env,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	if (exitCode !== 0) {
		throw new Error(
			`mcpx ${args.join(' ')} failed with ${exitCode}\n${stderr}\n${stdout}`,
		)
	}
	return { stdout: stdout.trim(), stderr: stderr.trim() }
}

async function readDiscoveredAt(): Promise<string | undefined> {
	const raw = await fs.readFile(
		path.join(home, '.agents', 'mcpx', 'state-v2', 'schema-cache.json'),
		'utf8',
	)
	return JSON.parse(raw).servers['notification-fixture'].discoveredAt
}
