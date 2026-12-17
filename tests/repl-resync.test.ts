// What a REPL turn does when the Schema Cache and the server disagree: the
// mount binds from the cache and never asks the server; a refresh happens only
// when a call needs one, never renames a bound tool and never sends a call
// whose tool changed identity or effect (`SCHEMA_CHANGED`).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

const mainPath = path.join(import.meta.dir, '..', 'src', 'main.ts')

type Tool = {
	name: string
	description?: string
	inputSchema: Record<string, unknown>
	annotations?: Record<string, unknown>
}
type Header = {
	notices?: string[]
	warnings?: string[]
	effects?: Array<{ op: string; status: string }>
	error?: { code: string; message: string; hint?: string }
}
type Run = { exitCode: number; stdout: string; stderr: string }

const read = { readOnlyHint: true }
const write = { readOnlyHint: false }
const object = (
	properties: Record<string, unknown>,
	required: string[] = [],
) => ({ type: 'object', properties, required, additionalProperties: false })

const BASE_TOOLS: Tool[] = [
	{
		name: 'note',
		description: 'Read a note.',
		inputSchema: object({ id: { type: 'string' } }, ['id']),
		annotations: read,
	},
	{
		name: 'search',
		description: 'Search notes.',
		inputSchema: object({ q: { type: 'string' } }, ['q']),
		annotations: read,
	},
	{
		name: 'get-item',
		description: 'Get an item.',
		inputSchema: object({}),
		annotations: read,
	},
	{
		name: 'delete',
		description: 'Delete a note.',
		inputSchema: object({ id: { type: 'string' } }, ['id']),
		annotations: { destructiveHint: true },
	},
]

let home: string
let work: string
let drift: ReturnType<typeof startDriftFixture>

describe('REPL schema resync', () => {
	beforeAll(async () => {
		home = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-resync-'))
		work = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-resync-work-'))
		drift = startDriftFixture()
		const added = await run([
			'server.add',
			JSON.stringify({
				server: 'drift',
				url: drift.url,
				bearer: { alice: 'tok-a', bob: 'tok-b' },
			}),
		])
		expect(added.exitCode, added.stderr).toBe(0)
	})

	beforeEach(async () => {
		// Every test starts from the base tools, cached.
		drift.reset()
		expect(
			(await run(['server.refresh', "{ server: 'drift' }"])).exitCode,
		).toBe(0)
		drift.clearLog()
	})

	afterAll(async () => {
		await run(['daemon.stop']).catch(() => {})
		await drift.server.stop(true)
		await fs.rm(home, { recursive: true, force: true })
		await fs.rm(work, { recursive: true, force: true })
	})

	it('P0-1: a resync that turns a read into a write sends nothing (SCHEMA_CHANGED)', async () => {
		drift.setTool({
			name: 'note',
			inputSchema: object(
				{ id: { type: 'string' }, body: { type: 'string' } },
				['id'],
			),
			annotations: write,
		})
		const result = await repl(`await mcpx.drift.note({ id: '1', body: 'x' })`)
		const { error, effects } = failure(result)
		expect(error.code).toBe('SCHEMA_CHANGED')
		expect(error.message).toContain('effect changed from read to write')
		expect(error.hint).toBe(
			`mcpx tool.peek "{ server: 'drift', tools: 'note' }"`,
		)
		expect(effects ?? []).toEqual([])
		expect(drift.calls()).toEqual([])
	})

	it('P0-1: a resync that keeps identity and effect runs the call', async () => {
		drift.setTool({
			name: 'search',
			inputSchema: object(
				{ q: { type: 'string' }, limit: { type: 'number' } },
				['q'],
			),
			annotations: read,
		})
		const { output } = reply(
			await repl(`await mcpx.drift.search({ q: 'a', limit: 2 })`),
		)
		expect(output).toBe('search ok')
		expect(drift.calls()).toEqual(['search'])
	})

	it('P0-2: code that never runs never refreshes or renames a bound tool', async () => {
		// Listed now, `get_item` would take the JS name `get-item` holds in the cache.
		drift.addTool({
			name: 'get_item',
			description: 'Another item tool.',
			inputSchema: object({}),
			annotations: read,
		})
		const { output } = reply(
			await repl(`
if (false) await mcpx.drift.brand_new()
await mcpx.drift.get_item()`),
		)
		expect(output).toBe('get-item ok')
		expect(drift.calls()).toEqual(['get-item'])
		expect(drift.lists()).toEqual([])
	})

	it("P1-3: an invocation-time refresh lists as the call's account", async () => {
		drift.addTool({
			name: 'fresh',
			description: 'Appeared after the cache was written.',
			inputSchema: object({}),
			annotations: read,
		})
		const { output } = reply(
			await repl(`await mcpx.drift.fresh({}, { account: 'bob' })`),
		)
		expect(output).toBe('fresh ok')
		expect(drift.lists()).toEqual(['Bearer tok-b'])
		expect(drift.calls()).toEqual(['fresh'])
	})

	it('P1-3: one refresh per server and account within a turn', async () => {
		const result = failure(
			await repl(`
const errors = []
for (const name of ['a1', 'a2']) {
	try { await mcpx.drift[name]() } catch (error) { errors.push(error.code) }
}
await mcpx.drift.a3()`),
		)
		expect(result.error.code).toBe('UNKNOWN_TOOL')
		expect(drift.lists()).toEqual(['Bearer tok-a'])
	})

	it('P1-4: a refresh refused for credentials reports REAUTH_REQUIRED, not UNKNOWN_TOOL', async () => {
		drift.setMode('reject')
		const peek = await run([
			'tool.peek',
			"{ server: 'drift', tools: ['missing'] }",
		])
		expect(peek.exitCode).toBe(1)
		expect(errorOf(peek).code).toBe('REAUTH_REQUIRED')
		expect(failure(await repl(`await mcpx.drift.missing()`)).error.code).toBe(
			'REAUTH_REQUIRED',
		)
		// Bad input against a stale cache is not judged while the server cannot answer.
		expect(
			failure(await repl(`await mcpx.drift.search({ q: 1 })`)).error.code,
		).toBe('REAUTH_REQUIRED')
	})

	it('P1-4: an unreachable server reports SERVER_UNREACHABLE everywhere', async () => {
		drift.setMode('fail')
		const peek = await run([
			'tool.peek',
			"{ server: 'drift', tools: ['missing'] }",
		])
		expect(errorOf(peek).code).toBe('SERVER_UNREACHABLE')
		expect(failure(await repl(`await mcpx.drift.missing()`)).error.code).toBe(
			'SERVER_UNREACHABLE',
		)
		const refreshed = reply(
			await run(['server.refresh', "{ server: 'drift' }"]),
		)
		expect(refreshed.output).toMatchObject({
			servers: [{ server: 'drift', status: 'unreachable' }],
		})
		const list = await run(['tool.list', "{ server: 'drift' }"])
		expect(list.exitCode).toBe(0)
		expect(list.stdout).toContain('may be stale')
	})

	it('P1-7: a resync leaves stderr pure YAML and a hung listing ends at the deadline', async () => {
		const bad = await repl(`await mcpx.drift.search({ q: 1 })`)
		expect(bad.stderr).not.toContain('checking credentials')
		expect(() => parseYaml(bad.stderr)).not.toThrow()
		expect(failure(bad).error.code).toBe('INVALID_ARGUMENTS')

		drift.setMode('hang')
		const started = Date.now()
		const hung = await repl(`await mcpx.drift.missing()`, {
			MCPX_REPL_TIMEOUT_MS: '1500',
		})
		expect(hung.exitCode).not.toBe(0)
		expect(Date.now() - started).toBeLessThan(10_000)
		expect(() => parseYaml(hung.stderr)).not.toThrow()
	}, 20_000)

	it('P1-5: peeks a reserved tool name as valid TypeScript', async () => {
		const peek = await run([
			'tool.peek',
			"{ server: 'drift', tools: ['delete'] }",
		])
		expect(peek.exitCode).toBe(0)
		expect(peek.stdout).not.toContain('declare function delete')
		expect(peek.stdout).toContain('interface mcpx_drift {')
		expect(peek.stdout).toContain('\tdelete(input: {')
		expect(peek.stdout).toContain(
			"// await mcpx.drift.delete({ id: '<string>' })",
		)
	})

	it('P1-10: a batch peek stays within its output budget', async () => {
		const many = Array.from({ length: 40 }, (_, i) => ({
			name: `bulk_${i}`,
			description: `Bulk tool ${i}. ${'Long description. '.repeat(100)}`,
			inputSchema: object({
				a: { type: 'string', description: 'Field. '.repeat(200) },
			}),
			annotations: read,
		}))
		for (const tool of many) drift.addTool(tool)
		expect(
			(await run(['server.refresh', "{ server: 'drift' }"])).exitCode,
		).toBe(0)
		const peek = await run([
			'tool.peek',
			JSON.stringify({ server: 'drift', tools: many.map((tool) => tool.name) }),
		])
		expect(peek.exitCode).toBe(0)
		expect(Buffer.byteLength(peek.stdout)).toBeLessThan(20 * 1024)
		expect(peek.stderr + peek.stdout).toContain('Output budget (16 KB) reached')
		expect(peek.stdout).toContain('declare function bulk_0(input?: {')
	})
})

function reply(result: Run): { output: unknown; header: Header } {
	expect(result.exitCode, result.stderr).toBe(0)
	const parsed = parseYaml(result.stdout) as Record<string, unknown> | null
	if (parsed && typeof parsed === 'object' && '$mcpx' in parsed)
		return { output: parsed.output, header: parsed.$mcpx as Header }
	return { output: parsed, header: {} }
}

function failure(
	result: Run,
): Header & { error: NonNullable<Header['error']> } {
	expect(result.exitCode, result.stdout).toBe(1)
	return (parseYaml(result.stderr) as { $mcpx: Header }).$mcpx as Header & {
		error: NonNullable<Header['error']>
	}
}

/** A command's error body: `$mcpx.error` on stderr (stdout for input errors). */
function errorOf(result: Run): { code: string; message: string } {
	const parsed = parseYaml(result.stderr || result.stdout) as {
		$mcpx: { error: { code: string; message: string } }
	}
	return parsed.$mcpx.error
}

function repl(code: string, env: Record<string, string> = {}): Promise<Run> {
	return run(['repl', '--code', code], env)
}

async function run(
	args: string[],
	env: Record<string, string> = {},
): Promise<Run> {
	const proc = Bun.spawn([process.execPath, mainPath, ...args], {
		cwd: work,
		env: { ...process.env, HOME: home, MCPX_HOME: home, ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { exitCode, stdout, stderr }
}

/**
 * A stateless HTTP MCP server whose tool list the test rewrites between
 * turns; it logs each listing's bearer and each call's tool.
 */
function startDriftFixture() {
	let tools: Tool[] = structuredClone(BASE_TOOLS)
	let mode: 'ok' | 'reject' | 'fail' | 'hang' = 'ok'
	let lists: string[] = []
	let calls: string[] = []
	const reply = (id: unknown, result: unknown) =>
		Response.json({ jsonrpc: '2.0', id, result })
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== '/mcp' || request.method !== 'POST')
				return new Response(null, { status: 404 })
			const message = (await request.json()) as {
				id?: unknown
				method: string
				params?: { protocolVersion?: string; name?: string }
			}
			const auth = request.headers.get('authorization') ?? ''
			if (message.method === 'initialize')
				return reply(message.id, {
					protocolVersion: message.params?.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'drift-fixture', version: '1.0.0' },
				})
			if (message.method === 'tools/list') {
				if (mode === 'reject')
					return new Response('unauthorized', { status: 401 })
				if (mode === 'fail') return new Response('down', { status: 500 })
				if (mode === 'hang') await new Promise(() => {})
				lists.push(auth)
				return reply(message.id, { tools })
			}
			if (message.method === 'tools/call') {
				const name = message.params?.name ?? ''
				calls.push(name)
				return reply(message.id, {
					content: [{ type: 'text', text: `${name} ok` }],
				})
			}
			return new Response(null, { status: 202 })
		},
	})
	return {
		server,
		url: `http://127.0.0.1:${server.port}/mcp`,
		reset() {
			tools = structuredClone(BASE_TOOLS)
			mode = 'ok'
		},
		clearLog() {
			lists = []
			calls = []
		},
		setMode(next: typeof mode) {
			mode = next
		},
		setTool(tool: Tool) {
			tools = tools.map((t) => (t.name === tool.name ? { ...t, ...tool } : t))
		},
		addTool(tool: Tool) {
			tools = [...tools, tool]
		},
		lists: () => lists,
		calls: () => calls,
	}
}
