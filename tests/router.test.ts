import { verify } from '@celados/argc'
import { describe, expect, it } from 'bun:test'

import type { RegistryView } from '../src/skill-command'

import { __test, buildRouter, createMcpxCli } from '../src/router'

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
	// argc 14+ writes usage errors through the write callback: call it.
	const capture =
		(append: (text: string) => void) =>
		(chunk: string | Uint8Array, ...rest: unknown[]) => {
			append(
				typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
			)
			const callback = rest.find((arg) => typeof arg === 'function') as
				| (() => void)
				| undefined
			callback?.()
			return true
		}
	process.stdout.write = capture((text) => {
		stdout += text
	}) as typeof process.stdout.write
	process.stderr.write = capture((text) => {
		stderr += text
	}) as typeof process.stderr.write
	try {
		const exitCode = await createMcpxCli(router).run(argv)
		return { exitCode, stdout, stderr }
	} finally {
		process.stdout.write = origStdout
		process.stderr.write = origStderr
	}
}

type RuntimeRequest = NonNullable<Parameters<typeof buildRouter>[1]>['request']

/** A Runtime transport that records intents and answers with `respond`. */
function fakeRuntime(respond: (intent: { op: string }) => unknown) {
	const intents: Array<Record<string, unknown>> = []
	const request = (async (intent: Record<string, unknown>) => {
		intents.push(intent)
		return respond(intent as { op: string })
	}) as unknown as RuntimeRequest
	return { intents, request }
}

function runtimeFailure(code: string, message: string): Error {
	return Object.assign(new Error(message), { code })
}

const echoServer = (tools: Array<{ name: string; commandName: string }>) => ({
	url: 'https://srv.example.test/mcp',
	auth: { kind: 'none' as const },
	tools: tools.map((tool) => ({ ...tool, inputSchema: { type: 'object' } })),
})

describe('router error contract', () => {
	it('rejects a server name argc cannot route before any side effect', async () => {
		const runtime = fakeRuntime(() => ({}))
		for (const server of ['foo-', 'a--b']) {
			const result = await captureCliRun(
				buildRouter({ servers: {} }, { request: runtime.request }),
				[
					'@server.add',
					`{ server: '${server}', url: 'https://x.example.test/mcp' }`,
				],
			)
			expect(result.exitCode).toBe(64)
			expect(result.stdout).toContain('code: INVALID_SERVER_NAME')
		}
		expect(runtime.intents).toEqual([])
	})

	it('reports missing @server.add fields as input errors (exit 64, stdout)', async () => {
		const result = await captureCliRun(buildRouter({ servers: {} }), [
			'@server.add',
			"{ server: 'posthog' }",
		])
		expect(result.exitCode).toBe(64)
		expect(result.stdout).toContain('code: URL_REQUIRED')
	})

	it('keeps a dirty cache from locking the CLI and lets @server.remove clear it', async () => {
		const runtime = fakeRuntime(() => ({ server: 'foo-', removed: true }))
		const registry = {
			servers: {
				'foo-': echoServer([]),
				ok: echoServer([
					// Cached before tool command keys had to start with a letter.
					{ name: '2fa_verify', commandName: '2fa_verify' },
					{ name: 'echo', commandName: 'echo' },
				]),
			},
		} as unknown as RegistryView
		let warnings = ''
		const origStderr = process.stderr.write.bind(process.stderr)
		process.stderr.write = ((chunk: string) => {
			warnings += chunk
			return true
		}) as typeof process.stderr.write
		let router: ReturnType<typeof buildRouter>
		try {
			router = buildRouter(registry, { request: runtime.request })
		} finally {
			process.stderr.write = origStderr
		}
		expect(warnings).toContain('server "foo-" is hidden')

		const help = await captureCliRun(router, ['--help'])
		expect(help.exitCode).toBe(0)

		const tools = await captureCliRun(router, ['ok', '--help'])
		expect(tools.exitCode).toBe(0)
		expect(tools.stdout).toContain('t_2fa_verify')

		const removed = await captureCliRun(router, [
			'@server.remove',
			"{ server: 'foo-' }",
		])
		expect(removed.exitCode).toBe(0)
		expect(runtime.intents).toMatchObject([
			{ op: 'removeServers', serverNames: ['foo-'] },
		])
	})

	it('maps a reauth-required tool call to REAUTH_REQUIRED with a sign-in hint', async () => {
		const runtime = fakeRuntime(() => {
			throw runtimeFailure('reauth-required', 'Sign in to srv again.')
		})
		const router = buildRouter(
			{ servers: { srv: echoServer([{ name: 'echo', commandName: 'echo' }]) } },
			{ request: runtime.request },
		)
		const result = await captureCliRun(router, ['srv.echo'])
		expect(result.exitCode).toBe(1)
		expect(result.stderr).toContain('code: REAUTH_REQUIRED')
		expect(result.stderr).toContain('server: srv')
		// The hint is the runnable command (YAML-quoted on the error header).
		expect(result.stderr).toContain(
			`hint: "mcpx @account.login \\"{ server: 'srv' }\\""`,
		)
	})

	it('maps a Runtime timeout to a retryable MCP_TIMEOUT', async () => {
		const runtime = fakeRuntime(() => {
			throw runtimeFailure('timeout', 'The call timed out.')
		})
		const router = buildRouter(
			{ servers: { srv: echoServer([{ name: 'echo', commandName: 'echo' }]) } },
			{ request: runtime.request },
		)
		const result = await captureCliRun(router, ['srv.echo'])
		expect(result.exitCode).toBe(1)
		expect(result.stderr).toContain('code: MCP_TIMEOUT')
		expect(result.stderr).toContain('retryable: true')
	})

	it('reports an unresolved tool as its resync failure, not UNKNOWN_COMMAND', async () => {
		const router = buildRouter(
			{ servers: { srv: echoServer([]) } },
			{
				unresolved: {
					serverName: 'srv',
					commandName: 'fresh',
					error: Object.assign(new Error('MCP Runtime is stopping.'), {
						code: 'cancelled',
					}),
				},
			},
		)
		const result = await captureCliRun(router, ['srv.fresh'])
		expect(result.exitCode).toBe(1)
		expect(result.stdout).not.toContain('UNKNOWN_COMMAND')
		expect(result.stderr).toContain('MCP Runtime is stopping.')
		// The placeholder never shows up in discovery.
		const listing = await captureCliRun(router, ['srv', '--help'])
		expect(listing.stdout).not.toContain('fresh')
	})
})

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

	it('folds low-frequency control groups and hides @daemon.server in commands.md', async () => {
		const router = () =>
			buildRouter({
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

		const toc = await captureCliRun(router(), ['@doc.toc', 'commands.md'])
		expect(toc.exitCode).toBe(0)
		expect(toc.stdout).toContain('`sentry.list_issues`')
		expect(toc.stdout).toContain('`@server.*` (2)')
		expect(toc.stdout).toContain('`@account.*` (5)')
		expect(toc.stdout).toContain('`@daemon.*` (2)')
		expect(toc.stdout).toContain('`@skill-install`')
		expect(toc.stdout).not.toContain('@daemon.server')

		const daemon = await captureCliRun(router(), [
			'@doc.peek',
			'commands.md::@daemon',
		])
		expect(daemon.exitCode).toBe(0)
		expect(daemon.stdout).toContain('`@daemon.status`')
		expect(daemon.stdout).toContain('`@daemon.stop`')
		expect(daemon.stdout).not.toContain('@daemon.server')

		const skill = await captureCliRun(router(), ['@skill-install', '--help'])
		expect(skill.exitCode).toBe(0)
		expect(skill.stdout).toContain('`mcpx @skill-install`')
		expect(skill.stdout).not.toContain('_output')
	})

	it('serves the static guides beside the projected commands.md', async () => {
		const router = () =>
			buildRouter({
				servers: {
					sentry: {
						url: 'https://mcp.sentry.dev/mcp',
						auth: { kind: 'none' },
						tools: [
							{
								name: 'list_issues',
								commandName: 'list_issues',
								inputSchema: { type: 'object' },
							},
						],
					},
				},
			})

		const help = await captureCliRun(router(), ['--help'])
		expect(help.exitCode).toBe(0)
		expect(help.stdout).toContain("mcpx @doc.peek 'commands.md::<server>'")
		expect(help.stdout).toContain('`sentry.list_issues`')

		const list = await captureCliRun(router(), ['@doc.list'])
		expect(list.exitCode).toBe(0)
		for (const doc of [
			'guide.md',
			'daemon.md',
			'notifications.md',
			'commands.md',
		])
			expect(list.stdout).toContain(`\`${doc}\``)

		const guide = await captureCliRun(router(), ['@doc.peek', 'guide.md::0'])
		expect(guide.exitCode).toBe(0)
		expect(guide.stdout).toContain('mcpx @doc.toc commands.md')

		const all = [help, list, guide].map((run) => run.stdout).join('\n')
		expect(all).not.toMatch(/@schema|@search|mcpx @skill\b(?!-)/)
	})

	it('scales cleanly to 600+ commands for cold --help, @doc and verify', async () => {
		const registry = buildLargeRegistry(15, 45)
		const startBuild = performance.now()
		const coldTocRouter = buildRouter(registry)
		const buildMs = performance.now() - startBuild

		const startToc = performance.now()
		const toc = await captureCliRun(coldTocRouter, ['@doc.toc', 'commands.md'])
		const tocMs = performance.now() - startToc
		expect(toc.exitCode).toBe(0)
		expect(toc.stdout).toContain('srv-1')
		expect(toc.stdout).toContain('srv-15')
		expect(toc.stdout).toContain('@server')

		const coldHelpRouter = buildRouter(registry)
		const startHelp = performance.now()
		const help = await captureCliRun(coldHelpRouter, [
			'srv-7.tool_42',
			'--help',
		])
		const helpMs = performance.now() - startHelp
		expect(help.exitCode).toBe(0)
		expect(help.stdout).toContain('`mcpx srv-7.tool_42`')
		expect(help.stdout).toContain('_output')
		expect(help.stdout).toContain('_account')

		const coldPeekRouter = buildRouter(registry)
		const startPeek = performance.now()
		const peek = await captureCliRun(coldPeekRouter, [
			'@doc.peek',
			'commands.md::srv-7',
		])
		const peekMs = performance.now() - startPeek
		expect(peek.exitCode).toBe(0)
		expect(peek.stdout).toContain('srv-7.tool_42')

		const verifyRouter = buildRouter(registry)
		const startVerify = performance.now()
		const verified = await verify(verifyRouter, { name: 'mcpx' })
		const verifyMs = performance.now() - startVerify
		expect(verified.commands).toBe(15 * 45 + 10)

		// Generous sanity bounds so CI noise never flakes while catching regressions.
		expect(buildMs).toBeLessThan(2_000)
		expect(verifyMs).toBeLessThan(5_000)
		expect(tocMs).toBeLessThan(2_000)
		expect(helpMs).toBeLessThan(2_000)
		expect(peekMs).toBeLessThan(2_000)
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
