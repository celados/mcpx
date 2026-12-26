import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

const mainPath = path.join(import.meta.dir, '..', 'src', 'main.ts')
const fixturePath = path.join(import.meta.dir, 'fixtures', 'repl-server.mjs')

type Header = {
	notices?: string[]
	warnings?: string[]
	effects?: string[]
	error?: { code: string; message: string; hint?: string; data?: unknown }
}
type Run = { exitCode: number; stdout: string; stderr: string }

let home: string
let work: string
let bearer: ReturnType<typeof Bun.serve>

describe('mcpx 1.0 surface over a live fixture', () => {
	beforeAll(async () => {
		home = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-repl-cli-'))
		work = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-repl-work-'))
		bearer = startBearerFixture()
		expect(
			(
				await run([
					'server.add',
					JSON.stringify({
						server: 'shapes',
						transport: 'stdio',
						command: process.execPath,
						args: [fixturePath],
					}),
				])
			).exitCode,
		).toBe(0)
		expect(
			(
				await run([
					'server.add',
					JSON.stringify({
						server: 'team-api',
						url: `http://127.0.0.1:${bearer.port}/mcp`,
						bearer: { alice: 'tok-a', bob: 'tok-b' },
					}),
				])
			).exitCode,
		).toBe(0)
	})

	afterAll(async () => {
		await run(['daemon.stop']).catch(() => {})
		await bearer.stop(true)
		await fs.rm(home, { recursive: true, force: true })
		await fs.rm(work, { recursive: true, force: true })
	})

	it('lists servers from the cache with JS names, auth and health', async () => {
		const { output } = reply(await run(['server.list']))
		expect(output).toEqual({
			servers: [
				{
					server: 'shapes',
					description: 'Result shapes for mcpx REPL tests.',
					tools: 8,
					auth: 'stdio',
					status: 'ok',
				},
				{
					server: 'team-api',
					jsName: 'team_api',
					tools: 1,
					auth: 'bearer (pinned alice; accounts: alice, bob)',
					status: 'ok',
				},
			],
		})
	})

	it('lists, pages, searches and peeks tools', async () => {
		const all = reply(await run(['tool.list', "{ server: 'shapes' }"]))
		expect(all.output).toMatchObject({ server: 'shapes', total: 8 })
		expect((all.output as { tools: string[] }).tools).toContain(
			'get-user (js: get_user_2) [read] Fetch one user by id.',
		)
		expect((all.output as { tools: string[] }).tools).toContain(
			'delete_item [write] Delete an item.',
		)

		const page = reply(
			await run(['tool.list', "{ server: 'shapes', limit: 3, offset: 3 }"]),
		)
		expect(page.output).toMatchObject({ total: 8, showing: '4-6' })
		expect(page.header.notices?.[0]).toContain(
			`mcpx tool.list "{ server: 'shapes', offset: 6, limit: 3 }"`,
		)

		const search = reply(await run(['tool.search', "{ q: 'fetch user' }"]))
		expect(search.output).toEqual({
			matches: [
				'shapes.get-user (js: get_user_2) [read] Fetch one user by id.',
			],
		})
		// Input field names are searchable too.
		const byField = reply(await run(['tool.search', "{ q: 'steps' }"]))
		expect(byField.output).toEqual({
			matches: ['shapes.progress [read] Report progress, then finish.'],
		})

		const peek = await run([
			'tool.peek',
			"{ server: 'shapes', tools: ['get_user_2', 'delete_item'] }",
		])
		expect(peek.exitCode).toBe(0)
		expect(peek.stdout).toContain('declare function get_user_2(input: {')
		expect(peek.stdout).toContain('\t/** User id */\n\tid: string')
		expect(peek.stdout).toContain("fields?: Array<'name' | 'email'>")
		expect(peek.stdout).toContain(' * @effect read\n * @mcp get-user')
		expect(peek.stdout).toContain(
			"// await mcpx.shapes.get_user_2({ id: '<string>' })",
		)
		expect(peek.stdout).toContain(' * @effect write\n')
	})

	it('returns tool results as data', async () => {
		const { output, header } = reply(
			await repl(`
const user = await mcpx.shapes.get_user_2({ id: '7' })
const json = await mcpx.shapes.json_text()
const text = await mcpx.shapes.get_user()
const [caption, image] = await mcpx.shapes.image()
const digits = await mcpx.shapes.t_2fa()
;({ user, json, text, caption, image, digits })`),
		)
		expect(output).toMatchObject({
			user: { id: '7', name: 'user 7' },
			json: { items: [1, 2, 3] },
			text: 'literal get_user',
			caption: 'a pixel',
			image: { kind: 'file', mimeType: 'image/png', bytes: 68 },
			digits: 'digits ok',
		})
		const image = (output as { image: { path: string } }).image
		expect((await fs.readFile(image.path)).subarray(1, 4).toString()).toBe(
			'PNG',
		)
		// Reads journal nothing; the unannotated get_user counts as a write.
		expect(header.effects).toBeUndefined()
		expect((await receipts()).map((e) => [e.op, e.status])).toEqual([
			['shapes.get_user', 'applied'],
		])
	})

	it('returns the raw MCP result on request', async () => {
		const { output } = reply(
			await repl(`await mcpx.shapes.get_user_2({ id: '8' }, { raw: true })`),
		)
		expect(output).toEqual({
			content: [{ type: 'text', text: '{"id":"8","name":"user 8"}' }],
			structuredContent: { id: '8', name: 'user 8' },
		})
	})

	it('runs one call as the named account and says which one ran', async () => {
		const { output, header } = reply(
			await repl(`
const pinned = await mcpx.team_api.whoami()
const other = await mcpx.team_api.whoami({}, { account: 'bob' })
;({ pinned, other })`),
		)
		expect(output).toEqual({ pinned: 'Bearer tok-a', other: 'Bearer tok-b' })
		expect(header.notices).toEqual([
			'team-api.whoami ran as account alice',
			'team-api.whoami ran as account bob',
		])
	})

	it('rejects input the schema refuses, pointing at tool.peek', async () => {
		const bad = await repl(`await mcpx.shapes.get_user_2({ id: 7 })`)
		expect(bad.exitCode).toBe(1)
		const { error } = failure(bad)
		expect(error.code).toBe('INVALID_ARGUMENTS')
		expect(error.message).toContain('input.id expected string, got integer')
		expect(error.hint).toBe(
			`mcpx tool.peek "{ server: 'shapes', tools: ['get-user'] }"`,
		)

		const typo = failure(
			await repl(`await mcpx.shapes.json_text({}, { acount: 'bob' })`),
		)
		expect(typo.error.code).toBe('INVALID_ARGUMENTS')
		expect(typo.error.message).toContain('opts.acount: unknown field')
	})

	it('names unknown tools and servers instead of failing as a TypeError', async () => {
		const tool = failure(await repl(`await mcpx.shapes.get_usr()`))
		expect(tool.error).toMatchObject({
			code: 'UNKNOWN_TOOL',
			hint: `mcpx tool.search "{ server: 'shapes', q: 'get usr' }"`,
		})
		const server = failure(await repl(`await mcpx.shape.get_user()`))
		expect(server.error).toMatchObject({
			code: 'SERVER_NOT_FOUND',
			hint: 'mcpx server.list',
		})
	})

	it('keeps an unverified write unknown when the tool reports an error', async () => {
		const failed = failure(await repl(`await mcpx.shapes.fail()`))
		expect(failed.error).toMatchObject({
			code: 'MCP_TOOL_ERROR',
			message: 'boom',
		})
		expect(failed.effects).toEqual([
			'unknown shapes.fail server=shapes tool=fail',
		])
		expect(failed.warnings?.[0]).toContain('1 write(s) unknown')
	})

	it('confines mcpx.fs to the working directory and journals writes', async () => {
		const { output, header } = reply(
			await repl(`
await mcpx.fs.writeJson('out/a.json', { a: 1 })
await mcpx.fs.writeFile('out/b.bin', 'AAEC', { encoding: 'base64' })
;({
	a: await mcpx.fs.readJson('out/a.json'),
	list: (await mcpx.fs.list('out')).sort((a, b) => a.name.localeCompare(b.name)),
	exists: await mcpx.fs.exists('out/missing'),
})`),
		)
		expect(output).toEqual({
			a: { a: 1 },
			list: [
				{ name: 'a.json', type: 'file' },
				{ name: 'b.bin', type: 'file' },
			],
			exists: false,
		})
		expect(header.effects).toBeUndefined()
		expect((await receipts()).map((e) => [e.op, e.summary])).toEqual([
			['fs.writeJson', { path: 'out/a.json', bytes: 13 }],
			['fs.writeFile', { path: 'out/b.bin', bytes: 3 }],
		])

		for (const data of [
			'AAEC*',
			'data:image/png;base64,AAEC',
			'AAECA',
			'AAE==',
		])
			expect(
				failure(
					await repl(
						`await mcpx.fs.writeFile('out/b.bin', ${JSON.stringify(data)}, { encoding: 'base64' })`,
					),
				).error.code,
			).toBe('INVALID_BASE64')
		expect([...(await fs.readFile(path.join(work, 'out/b.bin')))]).toEqual([
			0, 1, 2,
		])
		reply(
			await repl(`await mcpx.fs.writeFile('out/url.bin', '-_\\n8=', { encoding: 'base64' })
await mcpx.fs.writeFile('out/empty.bin', '', { encoding: 'base64' })`),
		)
		expect([...(await fs.readFile(path.join(work, 'out/url.bin')))]).toEqual([
			0xfb, 0xff,
		])
		expect((await fs.readFile(path.join(work, 'out/empty.bin'))).length).toBe(0)

		await fs.symlink('/etc', path.join(work, 'escape'))
		for (const target of ['/etc/hosts', '../x', 'escape/hosts'])
			expect(
				failure(await repl(`await mcpx.fs.readText(${JSON.stringify(target)})`))
					.error.code,
			).toBe('PATH_DENIED')
	})
	it('caps mcpx.fs reads at 2 MB (P1-10)', async () => {
		await fs.writeFile(
			path.join(work, 'big.txt'),
			'x'.repeat(2 * 1024 * 1024 + 1),
		)
		for (const fn of ['readText', 'readJson'])
			expect(
				failure(await repl(`await mcpx.fs.${fn}('big.txt')`)).error.code,
			).toBe('FILE_TOO_LARGE')
		await fs.rm(path.join(work, 'big.txt'))
	})

	it('refuses a blank tool name as input, not a TypeError (P2)', async () => {
		const blank = await run(['tool.peek', "{ server: 'shapes', tools: '   ' }"])
		expect(blank.exitCode).toBe(64)
		expect(blank.stdout).toContain('TOOLS_REQUIRED')
	})

	it('pages past the end cleanly (P2)', async () => {
		const past = reply(
			await run(['tool.list', "{ server: 'shapes', offset: 333 }"]),
		)
		expect(past.output).toMatchObject({ total: 8, showing: 'none', tools: [] })
		expect(past.header.notices?.[0]).toContain('past the last of 8 tools')
	})

	it('records a failed first listing as the server status (P1-8)', async () => {
		const added = await run([
			'server.add',
			JSON.stringify({
				server: 'broken',
				transport: 'stdio',
				command: process.execPath,
				args: ['-e', 'process.exit(3)'],
			}),
		])
		expect(added.exitCode).toBe(0)
		const { output } = reply(await run(['server.list']))
		expect(
			(output as { servers: Array<{ server: string; status: string }> })
				.servers,
		).toContainEqual(
			expect.objectContaining({ server: 'broken', status: 'unreachable' }),
		)
		expect(
			(await run(['server.remove', "{ server: 'broken' }"])).exitCode,
		).toBe(0)
	})

	it('stops cleanly over a stale daemon socket (P2)', async () => {
		const stale = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-stale-'))
		const socket = path.join(stale, '.agents', 'mcpx', 'mcpxd.sock')
		await fs.mkdir(path.dirname(socket), { recursive: true })
		// A listener killed without cleanup leaves its socket file behind.
		const holder = Bun.spawn(
			[
				process.execPath,
				'-e',
				`require('node:net').createServer().listen(${JSON.stringify(socket)}, () => console.log('up'))`,
			],
			{ stdout: 'pipe' },
		)
		const reader = holder.stdout.getReader()
		await reader.read()
		holder.kill('SIGKILL')
		await holder.exited
		expect(await fs.exists(socket)).toBe(true)
		const stopped = await run(['daemon.stop'], {
			HOME: stale,
			MCPX_HOME: stale,
		})
		expect(stopped.exitCode, stopped.stderr).toBe(0)
		expect(parseYaml(stopped.stdout)).toEqual({ running: false })
		expect(await fs.exists(socket)).toBe(false)
		await fs.rm(stale, { recursive: true, force: true })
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
	expect(result.exitCode).toBe(1)
	// stderr is the machine-readable reply alone: no progress lines to strip.
	const header = (parseYaml(result.stderr) as { $mcpx: Header }).$mcpx
	return header as Header & { error: NonNullable<Header['error']> }
}

/** The receipts of the last program, from its record: a success does not print them. */
async function receipts(): Promise<
	Array<{ op: string; status: string; summary?: unknown }>
> {
	const dir = path.join(home, '.cache', 'mcpx', 'repl')
	const last = Math.max(
		...(await fs.readdir(dir)).map((name) => Number(/\d+/.exec(name)?.[0])),
	)
	const text = await fs.readFile(path.join(dir, `exec_${last}.yaml`), 'utf8')
	return parseYaml(text).effects ?? []
}

function repl(code: string): Promise<Run> {
	return run(['repl', '--code', code])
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

/** A stateless HTTP MCP server that answers with the bearer it was sent. */
function startBearerFixture() {
	const reply = (id: unknown, result: unknown) =>
		Response.json({ jsonrpc: '2.0', id, result })
	return Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== '/mcp' || request.method !== 'POST')
				return new Response(null, { status: 404 })
			const message = (await request.json()) as {
				id?: unknown
				method: string
				params?: { protocolVersion?: string }
			}
			if (message.method === 'initialize')
				return reply(message.id, {
					protocolVersion: message.params?.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'bearer-fixture', version: '1.0.0' },
				})
			if (message.method === 'tools/list')
				return reply(message.id, {
					tools: [
						{
							name: 'whoami',
							description: 'The bearer this call carried.',
							inputSchema: { type: 'object', properties: {} },
							annotations: { readOnlyHint: true },
						},
					],
				})
			if (message.method === 'tools/call')
				return reply(message.id, {
					content: [
						{ type: 'text', text: request.headers.get('authorization') ?? '' },
					],
				})
			return new Response(null, { status: 202 })
		},
	})
}
