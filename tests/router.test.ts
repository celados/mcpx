import { createCli, inspect, verify } from '@celados/argc'
import { describe, expect, it } from 'bun:test'

import type { RegistryView } from '../src/skill-command'

import { __test, buildRouter } from '../src/router'

function buildLargeRegistry(
	serverCount: number,
	toolsPerServer: number,
): RegistryView {
	const servers: RegistryView['servers'] = {}
	for (let s = 1; s <= serverCount; s++) {
		const serverName = `srv-${s}`
		const tools = Array.from({ length: toolsPerServer }, (_, index) => {
			const n = index + 1
			return {
				name: `tool_${n}`,
				commandName: `tool_${n}`,
				description: `Run tool ${n} on ${serverName}`,
				inputSchema: {
					type: 'object',
					properties: {
						query: { type: 'string', description: 'Search query' },
						limit: { type: 'integer', description: 'Max rows' },
					},
					required: n % 2 === 0 ? ['query'] : [],
				},
			}
		})
		servers[serverName] = {
			url: `https://${serverName}.example.test/mcp`,
			description: `Synthetic MCP server ${s}.`,
			auth: { kind: 'none' },
			tools,
		}
	}
	return { servers }
}

async function captureCliRun(
	router: ReturnType<typeof buildRouter>,
	argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	let stdout = ''
	let stderr = ''
	const origStdout = process.stdout.write.bind(process.stdout)
	const origStderr = process.stderr.write.bind(process.stderr)
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout +=
			typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
		return true
	}) as typeof process.stdout.write
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr +=
			typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
		return true
	}) as typeof process.stderr.write
	try {
		const app = createCli(router, {
			name: 'mcpx',
			version: '0.0.0-test',
		})
		const exitCode = await app.run(argv)
		return { exitCode, stdout, stderr }
	} finally {
		process.stdout.write = origStdout
		process.stderr.write = origStderr
	}
}

describe('router', () => {
	it('keeps mcpx control commands under the @ namespace', () => {
		const router = __test.buildRouter({
			servers: {},
		})

		expect(Object.keys(router).sort()).toEqual([
			'@account',
			'@daemon',
			'@server',
			'@skill-install',
		])
	})

	it('passes argc verify() for static control commands and dynamic MCP tools', async () => {
		const emptyRouter = buildRouter({ servers: {} })
		const emptyResult = await verify(emptyRouter, { name: 'mcpx' })
		// 10 declarative control commands (@server.* 2 + @account.* 5 + @daemon.{status,stop} 2 + @skill-install 1); @daemon.server is raw.
		expect(emptyResult.commands).toBe(10)

		const registry: RegistryView = {
			servers: {
				posthog: {
					url: 'https://mcp.posthog.com/mcp',
					description: 'PostHog analytics.',
					auth: { kind: 'none' },
					tools: [
						{
							name: 'query-run',
							commandName: 'query-run',
							description: 'Run a HogQL query',
							inputSchema: {
								type: 'object',
								properties: {
									query: { type: 'string' },
								},
								required: ['query'],
							},
						},
					],
				},
			},
		}
		const dynamicRouter = buildRouter(registry)
		const dynamicResult = await verify(dynamicRouter, { name: 'mcpx' })
		expect(dynamicResult.commands).toBe(11)
	})

	it('folds low-frequency control groups and hides @daemon.server in bare @schema', () => {
		const router = buildRouter({
			servers: {
				sentry: {
					url: 'https://mcp.sentry.dev/mcp',
					description: 'Search and triage Sentry issues.',
					auth: { kind: 'none' },
					tools: [
						{
							name: 'list_issues',
							commandName: 'list_issues',
							description: 'List recent issues',
							inputSchema: {
								type: 'object',
								properties: {
									project: { type: 'string' },
								},
							},
						},
					],
				},
			},
		})

		const bare = inspect(router, undefined, { name: 'mcpx' })
		expect(bare).toContain('### sentry.list_issues')
		expect(bare).toContain('### @server.* 2')
		expect(bare).toContain('### @account.* 5')
		expect(bare).toContain('### @daemon.* 2')
		expect(bare).toContain('@skill-install')
		expect(bare).not.toContain('@daemon.server')

		const daemonSlice = inspect(router, '@daemon.*', { name: 'mcpx' })
		expect(daemonSlice).toContain('### @daemon.status')
		expect(daemonSlice).toContain('### @daemon.stop')
		expect(daemonSlice).not.toContain('@daemon.server')

		const exactHidden = inspect(router, '@daemon.server', { name: 'mcpx' })
		expect(exactHidden).toContain('### @daemon.server')

		const skillSlice = inspect(router, '@skill-install', { name: 'mcpx' })
		expect(skillSlice).toContain('### @skill-install')
		expect(skillSlice).not.toContain('_output')
	})

	it('scales cleanly to 600+ commands for cold @schema, @search, and verify', async () => {
		const registry = buildLargeRegistry(15, 45)
		const startBuild = performance.now()
		const coldSchemaRouter = buildRouter(registry)
		const buildMs = performance.now() - startBuild

		const startBare = performance.now()
		const bare = await captureCliRun(coldSchemaRouter, ['@schema'])
		const bareMs = performance.now() - startBare
		expect(bare.exitCode).toBe(0)
		expect(bare.stdout).toContain('srv-1')
		expect(bare.stdout).toContain('srv-15')
		expect(bare.stdout).toContain('@server')

		const coldSliceRouter = buildRouter(registry)
		const startSlice = performance.now()
		const slice = await captureCliRun(coldSliceRouter, [
			'@schema',
			'srv-7.tool_42',
		])
		const sliceMs = performance.now() - startSlice
		expect(slice.exitCode).toBe(0)
		expect(slice.stdout).toContain('### srv-7.tool_42')
		expect(slice.stdout).toContain('_output')
		expect(slice.stdout).toContain('_account')

		const coldSearchRouter = buildRouter(registry)
		const startSearch = performance.now()
		const search = await captureCliRun(coldSearchRouter, [
			'@search',
			'tool_42',
			'--in',
			'srv-7',
		])
		const searchMs = performance.now() - startSearch
		expect(search.exitCode).toBe(0)
		expect(search.stdout).toContain('srv-7.tool_42')

		const verifyRouter = buildRouter(registry)
		const startVerify = performance.now()
		const verified = await verify(verifyRouter, { name: 'mcpx' })
		const verifyMs = performance.now() - startVerify
		expect(verified.commands).toBe(15 * 45 + 10)

		// Generous sanity bounds so CI noise never flakes while catching regressions.
		expect(buildMs).toBeLessThan(2_000)
		expect(verifyMs).toBeLessThan(5_000)
		expect(bareMs).toBeLessThan(2_000)
		expect(sliceMs).toBeLessThan(2_000)
		expect(searchMs).toBeLessThan(2_000)
	})

	it('extracts _account overrides from JSON5 and flag argv tokens', () => {
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				"{ prompt: 'cat', _account: 'b' }",
			]),
		).toBe('b')
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				"  { prompt: 'cat', _account: 'padded' }",
			]),
		).toBe('padded')
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				'--_account',
				'work',
			]),
		).toBe('work')
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				'--_account=personal',
			]),
		).toBe('personal')
		// Repeated flags: last wins, matching argc's flag parser.
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				'--_account',
				'first',
				'--_account=second',
			]),
		).toBe('second')
		// A JSON-looking flag value is not treated as the top-level object payload.
		expect(
			__test.accountOverrideFromArgv([
				'higgsfield.generate',
				'--query',
				"{ _account: 'work' }",
			]),
		).toBeUndefined()
		expect(
			__test.accountOverrideFromArgv(['higgsfield.generate', '{ malformed']),
		).toBeUndefined()
		expect(__test.accountOverrideFromArgv(['@daemon.status'])).toBeUndefined()
	})

	it('describes server groups by what the server says it is for', () => {
		expect(
			__test.describeServer('sentry', {
				description: 'Search and triage Sentry issues.',
			}),
		).toBe('Search and triage Sentry issues.')
		// An older cache entry has no description until its next listing.
		expect(__test.describeServer('sentry', {})).toBe('sentry')
		expect(__test.describeServer('sentry', { description: '' })).toBe('sentry')
		const oauth = (selection: object) => ({
			url: 'https://h.example/mcp',
			description: 'Higgsfield.',
			auth: { kind: 'oauth' as const, accounts: ['default', 'b'], selection },
		})
		expect(
			__test.describeServer(
				'higgsfield',
				oauth({ strategy: 'pinned', account: 'b' }) as never,
			),
		).toBe('Higgsfield. [accounts: default, b*]')
		expect(
			__test.describeServer(
				'higgsfield',
				oauth({ strategy: 'round-robin' }) as never,
			),
		).toBe('Higgsfield. [accounts: default, b (round-robin)]')
	})

	it('includes title and safety annotations in tool descriptions', () => {
		expect(
			__test.describeTool(
				{
					name: 'close_page',
					title: 'Close Page',
					description: 'Close a browser page',
					annotations: { destructiveHint: true, idempotentHint: true },
				},
				'browser',
			),
		).toBe('Close Page — Close a browser page — [destructive, idempotent]')
	})

	it('builds stdio discovery options from @server.add input', () => {
		expect(
			__test.addDiscoverOptions('open-design', {
				server: 'open-design',
				transport: 'stdio',
				command: 'node',
				args: ['/path/to/cli.js', 'mcp'],
				env: { OPEN_DESIGN_TOKEN: 'test' },
			}),
		).toEqual({
			name: 'open-design',
			transport: 'stdio',
			command: 'node',
			args: ['/path/to/cli.js', 'mcp'],
			env: { OPEN_DESIGN_TOKEN: 'test' },
		})
	})

	it('keeps @server.add HTTP as the default transport', () => {
		expect(
			__test.addDiscoverOptions('posthog', {
				server: 'posthog',
				url: 'https://mcp.posthog.com/mcp',
			}),
		).toEqual({
			name: 'posthog',
			transport: 'http',
			url: 'https://mcp.posthog.com/mcp',
		})
	})

	it('builds HTTP discovery options with repeatable bearer credentials', () => {
		expect(
			__test.addDiscoverOptions('posthog', {
				server: 'posthog',
				url: 'https://mcp.posthog.com/mcp',
				bearer: ['env:POSTHOG_TOKEN_A', 'env:POSTHOG_TOKEN_B'],
			}),
		).toEqual({
			name: 'posthog',
			transport: 'http',
			url: 'https://mcp.posthog.com/mcp',
			bearer: ['env:POSTHOG_TOKEN_A', 'env:POSTHOG_TOKEN_B'],
		})
	})
})
