import type { RuntimeCaller } from './runtime-caller'
import type {
	RuntimeError,
	RuntimeIntent,
	RuntimeSyncResult,
} from './runtime-protocol'
import type { RuntimeStores } from './runtime-stores'

import { accountsOf, selectionOf } from './accounts'
import {
	discoverServer,
	failedStatus,
	observedSchema,
	refreshStatus,
} from './discovery'
import { RuntimeAccounts } from './runtime-accounts'
import { progressEvent, RuntimeAuthentication } from './runtime-authentication'
import { RuntimeCall, RuntimeOperationError } from './runtime-call'
import { DAEMON_PROTOCOL_VERSION } from './runtime-protocol'
import { RuntimeSessionPool } from './runtime-session-pool'
import { SchemaUpkeep } from './schema-upkeep'
import { MCPX_VERSION } from './version'

export class McpRuntime {
	readonly #stores: RuntimeStores
	readonly #sessions: RuntimeSessionPool
	readonly #authentication: RuntimeAuthentication
	readonly #upkeep: SchemaUpkeep
	readonly #accounts: RuntimeAccounts

	constructor(
		stores: RuntimeStores,
		options: {
			sessions?: RuntimeSessionPool
			authentication?: RuntimeAuthentication
		} = {},
	) {
		this.#stores = stores
		this.#authentication =
			options.authentication ?? new RuntimeAuthentication(stores)
		this.#upkeep = new SchemaUpkeep(stores, () => this.#sessions)
		this.#sessions =
			options.sessions ??
			new RuntimeSessionPool(stores, {
				authentication: this.#authentication,
				onSchemaSignal: this.#upkeep.signal,
			})
		this.#accounts = new RuntimeAccounts({
			stores,
			sessions: () => this.#sessions,
			authentication: this.#authentication,
			signal: this.#upkeep.signal,
		})
	}

	/** Background re-listing of stale schemas; never opens a browser. */
	sweepSchemas(staleMs?: number): Promise<void> {
		return this.#upkeep.sweep(staleMs)
	}

	async cleanupIdleSessions(maxIdleMs: number): Promise<void> {
		await this.#sessions.cleanupIdle(maxIdleMs)
	}

	activeSessionCount(): number {
		return this.#sessions.sessionCount()
	}

	activeAuthenticationFlows(): number {
		return this.#authentication.activeFlows()
	}

	async handle(intent: RuntimeIntent, caller: RuntimeCaller): Promise<void> {
		switch (intent.op) {
			case 'registrySnapshot':
				await caller.send({
					requestId: intent.requestId,
					kind: 'result',
					result: await this.#stores.readSnapshot(),
				})
				return
			case 'call': {
				const call = new RuntimeCall(caller)
				try {
					await this.#sessions.call(call, intent)
				} catch (error) {
					await call.fail(runtimeError(error))
				}
				return
			}
			case 'status': {
				const sessions = this.#sessions.status()
				await caller.send({
					requestId: intent.requestId,
					kind: 'result',
					result: {
						pid: process.pid,
						protocolVersion: DAEMON_PROTOCOL_VERSION,
						version: MCPX_VERSION,
						activeServers: sessions.length,
						servers: sessions,
					},
				})
				return
			}
			case 'stop':
				this.#upkeep.close()
				await Promise.all([
					this.#sessions.close(),
					this.#authentication.close(),
				])
				await caller.send({
					requestId: intent.requestId,
					kind: 'result',
					result: { stopping: true },
				})
				return
			case 'syncSchemas':
				try {
					const outcome = await this.#syncSchemas(intent.serverNames, caller, {
						account: intent.account,
					})
					if (outcome.status === 'disconnected') return
					await caller.send({
						requestId: intent.requestId,
						kind: 'result',
						result: outcome,
					})
				} catch (error) {
					await caller.send({
						requestId: intent.requestId,
						kind: 'error',
						error: runtimeError(error),
					})
				}
				return
			case 'addServer': {
				try {
					const result = await discoverServer(discoveryOptions(intent))
					const upsert: { account?: string } = {}
					if (intent.account) upsert.account = intent.account
					await this.#stores.upsertServer(
						intent.serverName,
						result.server,
						upsert,
					)
					// A re-added server's sessions belong to its old credentials.
					await this.#sessions.evict(intent.serverName)
					const added: Record<string, unknown> = {
						server: intent.serverName,
						transport: result.server.transport ?? 'http',
						status: result.status,
						tools: result.server.tools?.length ?? 0,
						message: result.message,
					}
					if (result.server.transport !== 'stdio') {
						added.auth = result.server.auth.kind
						if (result.server.auth.kind === 'bearer')
							added.accounts = result.server.auth.accounts.map(
								(account) => account.name,
							)
					}
					// Adding is the user asking to use the server: a challenged listing
					// goes straight on to browser sign-in, then lists the tools (ADR 0010).
					if (
						result.status === 'auth-required' &&
						result.server.transport !== 'stdio' &&
						result.server.auth.kind === 'oauth'
					) {
						const outcome = await this.#syncSchemas(
							[intent.serverName],
							caller,
							{},
						)
						if (outcome.status === 'disconnected') return
						const failure = outcome.failed[0]
						const snapshot = await this.#stores.readSnapshot()
						Object.assign(
							added,
							failure
								? { message: failure.message }
								: {
										status: 'ready',
										tools:
											snapshot.servers[intent.serverName]?.tools?.length ?? 0,
										message: 'Signed in and discovered tools.',
									},
						)
					}
					await caller.send({
						requestId: intent.requestId,
						kind: 'result',
						result: added,
					})
				} catch (error) {
					await caller.send({
						requestId: intent.requestId,
						kind: 'error',
						error: runtimeError(error),
					})
				}
				return
			}
			case 'listAccounts':
			case 'addAccount':
			case 'loginAccount':
			case 'selectAccount':
			case 'removeAccount':
				try {
					const result = await this.#accountOperation(intent, caller)
					if (result === undefined) return
					await caller.send({
						requestId: intent.requestId,
						kind: 'result',
						result,
					})
				} catch (error) {
					await caller.send({
						requestId: intent.requestId,
						kind: 'error',
						error: runtimeError(error),
					})
				}
				return
			case 'removeServers': {
				const snapshot = await this.#stores.readSnapshot()
				const missing = intent.serverNames.filter(
					(name) => !snapshot.servers[name],
				)
				if (missing.length > 0) {
					await caller.send({
						requestId: intent.requestId,
						kind: 'error',
						error: {
							code: 'operation-failed',
							message: `Unknown MCP server(s): ${missing.join(', ')}.`,
						},
					})
					return
				}
				const removed = await this.#stores.removeServers(intent.serverNames)
				await Promise.all(
					intent.serverNames.map((name) => this.#sessions.evict(name)),
				)
				await caller.send({
					requestId: intent.requestId,
					kind: 'result',
					result:
						removed.length === 1
							? { ...removed[0], removed: true }
							: {
									removed: removed.map((item) => ({
										...item,
										removed: true,
									})),
								},
				})
			}
		}
	}
	#accountOperation(
		intent: Extract<
			RuntimeIntent,
			{
				op:
					| 'listAccounts'
					| 'addAccount'
					| 'loginAccount'
					| 'selectAccount'
					| 'removeAccount'
			}
		>,
		caller: RuntimeCaller,
	): Promise<unknown> {
		switch (intent.op) {
			case 'listAccounts':
				return this.#accounts.list(intent.serverName)
			case 'addAccount':
				return this.#accounts.add(intent, caller)
			case 'loginAccount':
				return this.#accounts.login(intent, caller)
			case 'selectAccount':
				return this.#accounts.select(intent)
			case 'removeAccount':
				return this.#accounts.remove(intent)
		}
	}

	/**
	 * Makes each server's credential usable — interactively, since someone is
	 * waiting — and lists its tools into the Schema Cache. Used by
	 * `server.add` and a CLI that met a tool or field its cache did not know.
	 * `account` lists as that Account (a Call overriding its Selection).
	 */
	async #syncSchemas(
		names: string[],
		caller: RuntimeCaller,
		options: { account?: string | undefined },
	): Promise<RuntimeSyncOutcome> {
		const registry = await this.#stores.registry.read()
		const missing = names.filter((name) => !registry.servers[name])
		if (missing.length > 0) {
			throw new RuntimeOperationError(
				'operation-failed',
				`Unknown MCP server(s): ${missing.join(', ')}.`,
			)
		}
		// A wrong account is the caller's mistake, not the server's health: it
		// fails the request and never marks a server unreachable.
		if (options.account !== undefined)
			for (const name of names) {
				const accounts = accountsOf(registry.servers[name])
				if (!accounts.includes(options.account))
					throw new RuntimeOperationError(
						'operation-failed',
						`Unknown account "${options.account}" for ${name}. Accounts: ${accounts.join(', ') || 'none'}.`,
					)
			}

		let disconnected = false
		let stopped = false
		const unsubscribe = caller.onDisconnect(() => {
			disconnected = true
		})
		const report = (
			serverName: string,
			phase: string,
			message: string,
			url?: string,
		) => {
			if (disconnected) return
			const progress: Parameters<typeof progressEvent>[0] = {
				serverName,
				phase,
				message,
			}
			if (url) progress.url = url
			void caller
				.send({
					requestId: caller.id,
					kind: 'event',
					event: progressEvent(progress),
				})
				.catch(() => {})
		}
		const synced = new Set<string>()
		const failed = new Map<string, RuntimeSyncResult['failed'][number]>()

		try {
			await forEachConcurrent(names, SYNC_CONCURRENCY, async (name) => {
				if (disconnected || stopped) return
				try {
					report(name, 'checking', 'checking credentials')
					const declared = (await this.#stores.registry.read()).servers[name]
					const accounts = accountsOf(declared)
					const account =
						options.account ?? this.#sessions.listingAccount(name, declared)
					// Like the Call it precedes, a rotating server lists refresh-only.
					const strategy = selectionOf(declared)?.strategy
					const interactive =
						options.account !== undefined ||
						accounts.length === 0 ||
						strategy === undefined ||
						strategy === 'pinned'
					const authorize: Parameters<RuntimeAuthentication['authorize']>[2] = {
						interactive,
						onProgress: (progress) =>
							report(
								progress.serverName,
								progress.phase,
								progress.message,
								progress.url,
							),
					}
					if (account) authorize.account = account
					const authorized = await this.#authentication.authorize(
						name,
						caller,
						authorize,
					)
					if (authorized === 'disconnected') return
					report(name, 'listing-tools', 'listing tools')
					const listing = await this.#sessions.listServer(
						name,
						caller,
						account ? { account, interactive } : { interactive },
					)
					const tools = listing.tools
					await this.#stores.updateState((state) => {
						state.schemas.servers[name] = observedSchema(
							listing,
							new Date().toISOString(),
						)
					})
					synced.add(name)
					report(
						name,
						'ok',
						`ok (${tools.length} tool${tools.length === 1 ? '' : 's'})`,
					)
				} catch (error) {
					if (disconnected || stopped) return
					const failure = runtimeError(error)
					// Cancellation (Runtime stop, declined prompt) ends the whole operation;
					// provider failures only mark their own server.
					if (failure.code === 'cancelled') {
						stopped = true
						throw error
					}
					const status = failedStatus(failure.code)
					failed.set(name, {
						serverName: name,
						status,
						message: failure.message,
					})
					await this.#stores
						.updateState((state) => {
							const current = state.schemas.servers[name]
							state.schemas.servers[name] = {
								...current,
								refreshStatus: refreshStatus(
									status,
									new Date().toISOString(),
									failure.message,
								),
							}
						})
						.catch(() => {})
					report(name, 'failed', failure.message)
				}
			})
		} finally {
			unsubscribe()
		}

		if (disconnected) return { status: 'disconnected' }
		return {
			status: 'completed',
			synced: names.filter((name) => synced.has(name)),
			failed: names.flatMap((name) => {
				const failure = failed.get(name)
				return failure ? [failure] : []
			}),
		}
	}
}

type RuntimeSyncOutcome = RuntimeSyncResult | { status: 'disconnected' }

// Servers are independent; a bounded fan-out keeps one slow browser flow from
// holding every other server hostage without opening a page per server at once.
const SYNC_CONCURRENCY = 4

async function forEachConcurrent<T>(
	items: T[],
	limit: number,
	run: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const item = items[next++] as T
				await run(item)
			}
		}),
	)
}

function discoveryOptions(intent: Extract<RuntimeIntent, { op: 'addServer' }>) {
	if (intent.transport === 'stdio') {
		if (!intent.command) throw new Error('Stdio MCP servers require a command.')
		return {
			name: intent.serverName,
			transport: 'stdio' as const,
			command: intent.command,
			args: intent.args,
			env: intent.env,
		}
	}
	if (!intent.url) throw new Error('HTTP MCP servers require a URL.')
	return {
		name: intent.serverName,
		transport: 'http' as const,
		url: intent.url,
		bearer: intent.bearer,
		account: intent.account,
	}
}

function runtimeError(error: unknown): RuntimeError {
	if (error instanceof RuntimeOperationError) {
		return { code: error.code, message: error.message }
	}
	return {
		code: 'operation-failed',
		message: error instanceof Error ? error.message : String(error),
	}
}
