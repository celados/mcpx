import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { __test, openRuntimeStores } from '../src/runtime-stores'

describe('Runtime state stores', () => {
	const roots: string[] = []

	afterEach(async () => {
		await Promise.all(
			roots.splice(0).map((root) => fs.rm(root, { recursive: true })),
		)
	})

	it('migrates declarations, credentials, and cached schemas into separate stores', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		await fs.writeFile(
			path.join(root, 'servers.json'),
			JSON.stringify({
				version: 1,
				servers: {
					fixture: {
						url: 'https://fixture.example/mcp',
						headers: { 'x-api-key': 'header-secret' },
						auth: {
							kind: 'bearer',
							strategy: 'round-robin',
							confidence: 'configured',
							credentials: [
								{ kind: 'literal', value: 'bearer-secret' },
								{ kind: 'env', name: 'FIXTURE_TOKEN' },
							],
						},
						discoveredAt: '2026-08-01T00:00:00.000Z',
						refreshStatus: {
							checkedAt: '2026-08-02T00:00:00.000Z',
							status: 'ok',
						},
						tools: [
							{
								name: 'search.items',
								commandName: 'search-items',
								description: 'Search items',
							},
						],
					},
					stdio: {
						transport: 'stdio',
						command: 'fixture-command',
						env: { FIXTURE_SECRET: 'stdio-secret' },
					},
					manual: {
						url: 'https://manual.example/mcp',
						auth: {
							kind: 'oauth-token',
							tokenKey: 'manual:https://manual.example',
							confidence: 'confirmed',
						},
					},
					guessed: {
						url: 'https://guessed.example/mcp',
						auth: { kind: 'unknown', reason: '401 without metadata' },
					},
				},
			}),
		)
		await fs.writeFile(
			path.join(root, 'tokens.json'),
			JSON.stringify({
				version: 1,
				oauth: {
					'manual:https://manual.example': {
						accessToken: 'oauth-secret',
						tokenType: 'user',
						clientId: 'manual-client',
						clientSecretKey: 'oauth-client:manual-client',
						refreshToken: 'refresh-secret',
						expiresAt: '2026-08-03T00:00:00.000Z',
					},
					'orphan:issuer': { accessToken: 'orphan', tokenType: 'bearer' },
				},
				oauthClientSecrets: { 'oauth-client:manual-client': 'client-secret' },
			}),
		)

		const stores = await openRuntimeStores(root)

		expect(await stores.registry.read()).toEqual({
			version: 3,
			servers: {
				fixture: {
					url: 'https://fixture.example/mcp',
					auth: {
						kind: 'bearer',
						accounts: ['1', '2'],
						sources: {
							'1': { kind: 'stored' },
							'2': { kind: 'env', name: 'FIXTURE_TOKEN' },
						},
						selection: { strategy: 'round-robin' },
					},
				},
				stdio: { transport: 'stdio', command: 'fixture-command' },
				manual: {
					url: 'https://manual.example/mcp',
					auth: {
						kind: 'oauth',
						accounts: ['default'],
						selection: { strategy: 'pinned', account: 'default' },
					},
				},
				guessed: { url: 'https://guessed.example/mcp', auth: { kind: 'none' } },
			},
		})
		expect(await stores.credentials.read()).toEqual({
			version: 4,
			oauth: {
				manual: {
					// A manual client belongs to the server, shared by its Accounts.
					client: {
						registration: 'manual',
						redirectUri: 'http://127.0.0.1:65245/callback',
						information: {
							client_id: 'manual-client',
							client_secret: 'client-secret',
						},
					},
					accounts: {
						default: {
							tokens: {
								value: {
									access_token: 'oauth-secret',
									token_type: 'user',
									refresh_token: 'refresh-secret',
								},
								expiresAt: '2026-08-03T00:00:00.000Z',
							},
						},
					},
				},
			},
			bearer: { fixture: { '1': 'bearer-secret' } },
			headers: { fixture: { 'x-api-key': 'header-secret' } },
			stdioEnv: { stdio: { FIXTURE_SECRET: 'stdio-secret' } },
		})
		expect(await stores.schemas.read()).toEqual({
			version: 1,
			servers: {
				fixture: {
					discoveredAt: '2026-08-01T00:00:00.000Z',
					refreshStatus: {
						checkedAt: '2026-08-02T00:00:00.000Z',
						status: 'ok',
					},
					tools: [
						{
							name: 'search.items',
							description: 'Search items',
						},
					],
				},
			},
		})

		const snapshot = await stores.readSnapshot()
		// The pre-1.0 CLI routing key is not carried forward.
		expect(snapshot.servers.fixture?.tools?.[0]).not.toHaveProperty(
			'commandName',
		)
		expect(JSON.stringify(snapshot)).not.toContain('secret')
	})

	it('serializes concurrent state updates without losing identities', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		const stores = await openRuntimeStores(root)

		await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				stores.updateState(async (state) => {
					await Bun.sleep(index % 3)
					state.credentials.headers[`identity-${index}`] = {
						value: `value-${index}`,
					}
				}),
			),
		)

		expect(Object.keys((await stores.credentials.read()).headers)).toHaveLength(
			12,
		)
	})

	it('drops an OAuth grant with its declaration and on re-add', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		const stores = await openRuntimeStores(root)
		const grant = {
			tokens: { value: { access_token: 'secret', token_type: 'Bearer' } },
		}
		await stores.updateState((state) => {
			for (const name of ['first', 'second']) {
				state.registry.servers[name] = {
					url: 'http://127.0.0.1:1/mcp',
					auth: {
						kind: 'oauth',
						accounts: ['default'],
						selection: { strategy: 'pinned', account: 'default' },
					},
				}
				state.credentials.oauth[name] = { accounts: { default: grant } }
			}
		})

		expect(await stores.removeServers(['first'])).toEqual([
			{ server: 'first', tokenRemoved: true },
		])
		expect((await stores.credentials.read()).oauth).toEqual({
			second: { accounts: { default: grant } },
		})
		await stores.upsertServer('second', {
			url: 'http://127.0.0.1:1/mcp',
			auth: { kind: 'oauth' },
		})
		expect((await stores.credentials.read()).oauth).toEqual({})
	})

	it('gives published single-credential state its Accounts in one commit', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		const stateDir = path.join(root, 'state-v2')
		await fs.mkdir(stateDir)
		const grant = {
			client: {
				registration: 'dynamic' as const,
				information: { client_id: 'dcr' },
			},
			tokens: { value: { access_token: 'oauth-secret', token_type: 'Bearer' } },
		}
		await fs.writeFile(
			path.join(stateDir, 'registry.json'),
			JSON.stringify({
				version: 2,
				servers: {
					higgsfield: { url: 'https://h.example/mcp', auth: { kind: 'oauth' } },
					fresh: { url: 'https://f.example/mcp', auth: { kind: 'oauth' } },
					promoted: { url: 'https://p.example/mcp', auth: { kind: 'none' } },
					posthog: {
						url: 'https://ph.example/mcp',
						auth: {
							kind: 'bearer',
							strategy: 'round-robin',
							confidence: 'configured',
							credentials: [{ kind: 'stored', key: 'posthog:bearer:0' }],
						},
					},
				},
			}),
		)
		await fs.writeFile(
			path.join(stateDir, 'credentials.json'),
			JSON.stringify({
				version: 3,
				oauth: { higgsfield: grant, promoted: grant },
				bearer: { 'posthog:bearer:0': 'ph-secret' },
				headers: {},
				stdioEnv: {},
			}),
		)
		await fs.writeFile(
			path.join(stateDir, 'schema-cache.json'),
			JSON.stringify({ version: 1, servers: {} }),
		)

		const stores = await openRuntimeStores(root)
		const pinned = { strategy: 'pinned', account: 'default' } as const
		expect((await stores.registry.read()).servers).toEqual({
			higgsfield: {
				url: 'https://h.example/mcp',
				auth: { kind: 'oauth', accounts: ['default'], selection: pinned },
			},
			fresh: {
				url: 'https://f.example/mcp',
				auth: { kind: 'oauth', accounts: [], selection: pinned },
			},
			promoted: {
				url: 'https://p.example/mcp',
				auth: { kind: 'oauth', accounts: ['default'], selection: pinned },
			},
			posthog: {
				url: 'https://ph.example/mcp',
				auth: {
					kind: 'bearer',
					accounts: ['default'],
					sources: { default: { kind: 'stored' } },
					selection: pinned,
				},
			},
		})
		expect(await stores.credentials.read()).toEqual({
			version: 4,
			oauth: {
				higgsfield: { accounts: { default: grant } },
				promoted: { accounts: { default: grant } },
			},
			bearer: { posthog: { default: 'ph-secret' } },
			headers: {},
			stdioEnv: {},
		})
	})

	it('keeps a server description in the Schema Cache, not the declaration', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		const stores = await openRuntimeStores(root)
		await stores.upsertServer('sentry', {
			url: 'http://127.0.0.1:1/mcp',
			auth: { kind: 'none' },
			description: 'Search and triage Sentry issues.',
			discoveredAt: '2026-08-01T00:00:00.000Z',
			tools: [{ name: 'search' }],
		})

		const reopened = await openRuntimeStores(root)
		expect((await reopened.schemas.read()).servers.sentry).toMatchObject({
			description: 'Search and triage Sentry issues.',
		})
		expect((await reopened.registry.read()).servers.sentry).not.toHaveProperty(
			'description',
		)
		expect((await reopened.readSnapshot()).servers.sentry?.description).toBe(
			'Search and triage Sentry issues.',
		)
	})

	it('reopens the published state without reviving a legacy registry', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		await fs.writeFile(
			path.join(root, 'servers.json'),
			JSON.stringify({
				version: 1,
				servers: {
					original: {
						url: 'https://original.example/mcp',
						auth: { kind: 'none' },
					},
				},
			}),
		)
		await openRuntimeStores(root)
		await fs.writeFile(
			path.join(root, 'servers.json'),
			JSON.stringify({
				version: 1,
				servers: {
					stale: {
						url: 'https://stale.example/mcp',
						auth: { kind: 'none' },
					},
				},
			}),
		)

		const reopened = await openRuntimeStores(root)

		expect(Object.keys((await reopened.registry.read()).servers)).toEqual([
			'original',
		])
		expect(await fileExists(path.join(root, 'servers.json'))).toBe(false)
		expect(await fileExists(path.join(root, 'servers.v1.backup.json'))).toBe(
			true,
		)
	})

	it('recovers from an unpublished migration staging directory', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		await fs.writeFile(
			path.join(root, 'servers.json'),
			JSON.stringify({
				version: 1,
				servers: {
					fixture: {
						url: 'https://fixture.example/mcp',
						auth: { kind: 'none' },
					},
				},
			}),
		)
		const interrupted = path.join(root, '.state-v2.interrupted')
		await fs.mkdir(interrupted)
		await fs.writeFile(
			path.join(interrupted, 'registry.json'),
			'{"partial":true}',
		)

		const stores = await openRuntimeStores(root)

		expect(Object.keys((await stores.registry.read()).servers)).toEqual([
			'fixture',
		])
		expect(await fileExists(interrupted)).toBe(false)
	})

	it('finishes a journaled multi-store commit after an interrupted publication', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		await openRuntimeStores(root)
		const stateDir = path.join(root, 'state-v2')
		await fs.writeFile(
			path.join(stateDir, 'transaction.json'),
			JSON.stringify({
				registry: {
					version: 2,
					servers: { recovered: { transport: 'stdio', command: 'fixture' } },
				},
				credentials: {
					version: 2,
					oauth: {},
					oauthClientSecrets: {},
					bearer: {},
					headers: {},
					stdioEnv: { recovered: { LOCAL_SECRET: 'secret' } },
				},
				schemas: { version: 1, servers: {} },
			}),
		)
		await fs.writeFile(
			path.join(stateDir, 'registry.json'),
			JSON.stringify({ version: 2, servers: {} }),
		)

		const recovered = await openRuntimeStores(root)

		expect((await recovered.registry.read()).servers.recovered).toBeDefined()
		expect((await recovered.credentials.read()).stdioEnv.recovered).toEqual({
			LOCAL_SECRET: 'secret',
		})
		expect(await fileExists(path.join(stateDir, 'transaction.json'))).toBe(
			false,
		)
	})

	it('replays a publication failure before allowing another state generation', async () => {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-runtime-stores-'))
		roots.push(root)
		const stores = await openRuntimeStores(root)
		const state = await stores.readState()
		state.registry.servers.replayed = { transport: 'stdio', command: 'fixture' }
		state.credentials.stdioEnv.replayed = { LOCAL_SECRET: 'secret' }
		const stateDir = path.join(root, 'state-v2')
		const paths = {
			registry: path.join(stateDir, 'registry.json'),
			credentials: path.join(stateDir, 'credentials.json'),
			schemas: path.join(stateDir, 'schema-cache.json'),
			transaction: path.join(stateDir, 'transaction.json'),
		}
		let attempts = 0

		await __test.commitRuntimeState(paths, state, async (target, value) => {
			attempts += 1
			await fs.writeFile(target.registry, JSON.stringify(value.registry))
			if (attempts === 1) throw new Error('injected publication failure')
			await Promise.all([
				fs.writeFile(target.credentials, JSON.stringify(value.credentials)),
				fs.writeFile(target.schemas, JSON.stringify(value.schemas)),
			])
		})

		expect(attempts).toBe(2)
		const reopened = await openRuntimeStores(root)
		expect((await reopened.registry.read()).servers.replayed).toBeDefined()
		expect((await reopened.credentials.read()).stdioEnv.replayed).toEqual({
			LOCAL_SECRET: 'secret',
		})
		expect(await fileExists(paths.transaction)).toBe(false)
	})
})

async function fileExists(filePath: string): Promise<boolean> {
	return fs
		.access(filePath)
		.then(() => true)
		.catch(() => false)
}
