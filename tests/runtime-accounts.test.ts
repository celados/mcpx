import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { RuntimeFrame, RuntimeIntent } from '../src/runtime-protocol'

import { writeOAuthGrant } from '../src/accounts'
import { McpRuntime } from '../src/runtime'
import { createInMemoryRuntimeCaller } from '../src/runtime-caller'
import { openRuntimeStores } from '../src/runtime-stores'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
	? Omit<T, K>
	: never

describe('Runtime accounts', () => {
	const roots: string[] = []
	const runtimes: McpRuntime[] = []

	afterEach(async () => {
		// Pinning re-lists the schema in the background (ADR 0011); stop first.
		await Promise.all(
			runtimes
				.splice(0)
				.map((runtime) =>
					runtime.handle(
						{ requestId: 'stop', op: 'stop' },
						createInMemoryRuntimeCaller('stop'),
					),
				),
		)
		await Promise.all(
			roots
				.splice(0)
				.map((root) =>
					fs.rm(root, { recursive: true, force: true, maxRetries: 5 }),
				),
		)
	})

	it('adds, lists, selects and removes bearer Accounts', async () => {
		const runtime = await bearerRuntime()

		expect(
			await run(runtime, {
				op: 'addAccount',
				serverName: 'posthog',
				account: 'Personal',
				bearer: 'env:MCPX_TEST_UNSET_TOKEN',
			}),
		).toMatchObject({
			result: {
				server: 'posthog',
				account: 'personal',
				selection: 'pinned (default)',
				accounts: {
					default: 'ready',
					personal: 'missing env MCPX_TEST_UNSET_TOKEN',
				},
			},
		})

		expect(
			await run(runtime, {
				op: 'selectAccount',
				serverName: 'posthog',
				strategy: 'round-robin',
			}),
		).toMatchObject({ result: { selection: 'round-robin' } })
		expect(
			await run(runtime, {
				op: 'selectAccount',
				serverName: 'posthog',
				account: 'personal',
			}),
		).toMatchObject({ result: { selection: 'pinned (personal)' } })

		// The pinned Account cannot go; another one can.
		expect(
			await run(runtime, {
				op: 'removeAccount',
				serverName: 'posthog',
				account: 'personal',
			}),
		).toMatchObject({
			error: { message: expect.stringContaining('pinned account') },
		})
		expect(
			await run(runtime, {
				op: 'removeAccount',
				serverName: 'posthog',
				account: 'default',
			}),
		).toMatchObject({
			result: { server: 'posthog', account: 'default', removed: true },
		})
		// Nor can the last one.
		expect(
			await run(runtime, {
				op: 'removeAccount',
				serverName: 'posthog',
				account: 'personal',
			}),
		).toMatchObject({
			error: { message: expect.stringContaining('last account') },
		})
		expect(await run(runtime, { op: 'listAccounts' })).toMatchObject({
			result: {
				posthog: {
					auth: 'bearer',
					selection: 'pinned (personal)',
					accounts: { personal: 'missing env MCPX_TEST_UNSET_TOKEN' },
				},
			},
		})
	})

	it('refuses ambiguous or impossible account operations', async () => {
		const runtime = await bearerRuntime()
		const failures: Array<
			[DistributiveOmit<RuntimeIntent, 'requestId'>, string]
		> = [
			[
				{
					op: 'addAccount',
					serverName: 'posthog',
					account: 'default',
					bearer: 'x',
				},
				'already has account default',
			],
			[
				{ op: 'addAccount', serverName: 'posthog', account: 'b' },
				'uses bearer credentials',
			],
			[
				{
					op: 'addAccount',
					serverName: 'posthog',
					account: 'constructor',
					bearer: 'x',
				},
				'Invalid account name',
			],
			[
				{ op: 'selectAccount', serverName: 'posthog', account: 'nope' },
				'has no account nope',
			],
			[
				{ op: 'selectAccount', serverName: 'posthog' },
				'Pass account to pin it',
			],
			[
				{ op: 'loginAccount', serverName: 'posthog' },
				'does not sign in through OAuth',
			],
			[{ op: 'listAccounts', serverName: 'plain' }, 'has no accounts'],
		]
		for (const [intent, message] of failures)
			expect(await run(runtime, intent)).toMatchObject({
				error: { message: expect.stringContaining(message) },
			})
	})

	it('names the Account to sign in when a rotating server has several', async () => {
		const root = await tempRoot()
		const stores = await openRuntimeStores(root)
		await stores.updateState((state) => {
			state.registry.servers.higgsfield = {
				url: 'http://127.0.0.1:1/mcp',
				auth: {
					kind: 'oauth',
					accounts: ['default', 'b'],
					selection: { strategy: 'round-robin' },
				},
			}
		})
		const runtime = new McpRuntime(stores)
		expect(
			await run(runtime, { op: 'loginAccount', serverName: 'higgsfield' }),
		).toMatchObject({
			error: { message: expect.stringContaining("account: '<default|b>'") },
		})
		expect(
			await run(runtime, {
				op: 'loginAccount',
				serverName: 'higgsfield',
				account: 'c',
			}),
		).toMatchObject({
			error: { message: expect.stringContaining('mcpx account.add') },
		})
		expect(
			await run(runtime, { op: 'listAccounts', serverName: 'higgsfield' }),
		).toMatchObject({
			result: {
				higgsfield: {
					selection: 'round-robin',
					accounts: { default: 'reauth-required', b: 'reauth-required' },
				},
			},
		})
	})

	it('refuses a schema resync for an unknown Account before signing in', async () => {
		const runtime = await bearerRuntime()
		expect(
			await run(runtime, {
				op: 'syncSchemas',
				serverNames: ['posthog'],
				account: 'typo',
			}),
		).toMatchObject({
			kind: 'error',
			error: {
				code: 'operation-failed',
				message: expect.stringContaining('Unknown account "typo"'),
			},
		})
		// The caller's typo is not the server's health.
		expect(await run(runtime, { op: 'registrySnapshot' })).not.toMatchObject({
			result: {
				servers: { posthog: { refreshStatus: { status: 'unreachable' } } },
			},
		})
	})

	it('drops a grant for an Account removed while its sign-in ran', async () => {
		const root = await tempRoot()
		const stores = await openRuntimeStores(root)
		await stores.updateState((state) => {
			state.registry.servers.h = {
				url: 'http://127.0.0.1:1/mcp',
				auth: {
					kind: 'oauth',
					accounts: ['default'],
					selection: { strategy: 'pinned', account: 'default' },
				},
			}
		})
		const tokens = {
			tokens: { value: { access_token: 'late', token_type: 'Bearer' } },
		}
		await stores.updateState((state) => {
			writeOAuthGrant(state, 'h', 'gone', tokens)
		})
		let state = await stores.readState()
		expect(state.registry.servers.h).toMatchObject({
			auth: { accounts: ['default'] },
		})
		expect(state.credentials.oauth.h).toBeUndefined()

		// An explicit add may create it.
		await stores.updateState((state) => {
			writeOAuthGrant(state, 'h', 'new', tokens, { create: true })
		})
		state = await stores.readState()
		expect(state.registry.servers.h).toMatchObject({
			auth: { accounts: ['default', 'new'] },
		})
	})

	async function bearerRuntime(): Promise<McpRuntime> {
		const root = await tempRoot()
		const stores = await openRuntimeStores(root)
		await stores.upsertServer('posthog', {
			url: 'http://127.0.0.1:1/mcp',
			auth: {
				kind: 'bearer',
				accounts: [
					{ name: 'default', credential: { kind: 'literal', value: 'sk' } },
				],
				selection: { strategy: 'pinned', account: 'default' },
			},
		})
		await stores.upsertServer('plain', {
			url: 'http://127.0.0.1:2/mcp',
			auth: { kind: 'none' },
		})
		const runtime = new McpRuntime(stores)
		runtimes.push(runtime)
		return runtime
	}

	async function tempRoot(): Promise<string> {
		const root = await fs.mkdtemp(path.join(tmpdir(), 'mcpx-accounts-'))
		roots.push(root)
		return root
	}
})

async function run(
	runtime: McpRuntime,
	intent: DistributiveOmit<RuntimeIntent, 'requestId'>,
): Promise<RuntimeFrame | undefined> {
	const caller = createInMemoryRuntimeCaller('op')
	await runtime.handle({ ...intent, requestId: 'op' } as RuntimeIntent, caller)
	return caller.frames.find((frame) => frame.kind !== 'event')
}
