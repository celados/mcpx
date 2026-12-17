import { createHash } from 'node:crypto'

import type { McpConnection } from './mcp-client'
import type { OAuthChallenge } from './oauth'
import type { RuntimeCaller } from './runtime-caller'
import type {
	NotificationMode,
	RuntimeError,
	RuntimeFrame,
} from './runtime-protocol'
import type { DeclaredServer, RuntimeStores } from './runtime-stores'
import type { ServerConfig, ServerListing } from './types'

import {
	accountLabel,
	accountsOf,
	primaryAccount,
	readOAuthGrant,
	selectionOf,
} from './accounts'
import { observedSchema } from './discovery'
import {
	authorizationChallenge,
	connectMcpClient,
	listServer,
	toolCallRequestOptions,
} from './mcp-client'
import {
	createNotificationBuffer,
	flushNotificationBuffer,
} from './notifications'
import { oauthAccessToken } from './oauth'
import {
	progressEvent,
	reauthRequired,
	RuntimeAuthentication,
} from './runtime-authentication'
import {
	AuthorizationUnavailable,
	CancelableFifo,
	RuntimeCall,
	RuntimeOperationError,
} from './runtime-call'

type Connect = typeof connectMcpClient

const INVALID_PARAMS = -32602
/** How long an Account that could not be reached sits out of rotation. */
const UNREACHABLE_COOLDOWN_MS = 30_000

type ResolvedServer = {
	key: string
	account: string | undefined
	config: ServerConfig
}

/** What one attempt presents to an HTTP server; `undefined` for stdio. */
type AttemptCredential =
	| { headers: Record<string, string>; token: string | undefined }
	| undefined

type ManagedRuntimeSession = {
	key: string
	account: string | undefined
	serverNames: Set<string>
	config: ServerConfig
	connection?: McpConnection
	connecting?: Promise<McpConnection>
	queue: CancelableFifo
	lastSessionId?: string
	currentBuffer?: ReturnType<typeof createNotificationBuffer>
	pendingToolsChanged: boolean
	lastUsedAt: number
	evictCount: number
	closing: boolean
}

type RuntimeCallInput = {
	serverName: string
	toolName: string
	input: Record<string, unknown>
	notificationMode?: NotificationMode
	/** Use this Account for this Call only, whatever the Selection says. */
	account?: string
}

type RuntimeSessionStatus = {
	serverKey: string
	labels: string[]
	account?: string
	transport: 'stdio' | 'http'
	pid?: number | null
	url?: string
	activeCalls: number
	queuedCalls: number
	idleMs: number
	evictCount: number
	hasRetainedSessionId: boolean
}

/**
 * Evidence that a server's cached tool schemas may be out of date: a session
 * was (re)connected, the server rejected a call as an unknown tool or with
 * invalid params, or the user pinned another Account.
 */
export type SchemaSignal = {
	serverName: string
	reason: 'connected' | 'rejected' | 'selected'
}

type ListToolsOptions = {
	/**
	 * `false` for background work: authorization may only refresh silently; a
	 * listing that needs the browser fails with `reauth-required`.
	 */
	interactive?: boolean
	/** List as this Account; the server's listing Account when omitted. */
	account?: string
}

/** What Active State knows about an Account's recent failures. */
type AccountHealth = 'reauth-required' | 'cooling'

/**
 * Why a rotated attempt moves on to the next Account. Each is evidence the
 * server never executed the request.
 */
type FailoverReason = 'reauth' | 'scope' | 'unreachable'

class AccountFailover extends RuntimeOperationError {
	readonly reason: FailoverReason

	constructor(
		reason: FailoverReason,
		code: RuntimeError['code'],
		message: string,
	) {
		super(code, message)
		this.name = 'AccountFailover'
		this.reason = reason
	}
}

type AccountPlan =
	| { kind: 'single'; account: string | undefined }
	| { kind: 'rotate'; accounts: string[] }

type AttemptOutcome =
	| { kind: 'result'; result: unknown }
	| { kind: 'error'; error: RuntimeError }
	| { kind: 'failover'; error: AccountFailover }
	| { kind: 'left' }

export class RuntimeSessionPool {
	readonly #stores: RuntimeStores
	readonly #connect: Connect
	readonly #authentication: RuntimeAuthentication
	readonly #onSchemaSignal: ((signal: SchemaSignal) => void) | undefined
	readonly #sessions = new Map<string, ManagedRuntimeSession>()
	readonly #cursors = new Map<string, number>()
	readonly #health = new Map<string, { reauth?: boolean; coolUntil?: number }>()
	#accepting = true

	constructor(
		stores: RuntimeStores,
		options: {
			connect?: Connect
			authentication?: RuntimeAuthentication
			onSchemaSignal?: (signal: SchemaSignal) => void
		} = {},
	) {
		this.#stores = stores
		this.#onSchemaSignal = options.onSchemaSignal
		this.#connect = options.connect ?? connectMcpClient
		this.#authentication =
			options.authentication ?? new RuntimeAuthentication(stores)
	}

	async call(call: RuntimeCall, input: RuntimeCallInput): Promise<void> {
		this.#assertAccepting()
		const declared = await this.#declared(input.serverName)
		const plan = this.#plan(input.serverName, declared, input.account)
		const shown = accountsOf(declared).length > 1
		if (plan.kind === 'rotate') {
			await this.#callRotating(call, input, plan.accounts)
			return
		}
		const { account } = plan
		const resolved = await this.#resolveServer(input.serverName, account)
		// Waiting for authorization happens before queueing so it neither consumes
		// the tool timeout nor blocks unrelated work queued on this session.
		if (
			(await this.#authorize(input.serverName, call, { account })) ===
			'disconnected'
		)
			return
		if (call.state === 'terminal') return
		this.#assertAccepting()
		const session = this.#sessionFor(input.serverName, resolved)
		session.queue.enqueue(call, async (signal) => {
			try {
				return await this.#runAuthorized(
					session,
					input.serverName,
					account,
					call,
					signal,
					'interactive',
					(credential) =>
						this.#callTool(
							session,
							call,
							input,
							credential,
							signal,
							shown ? account : undefined,
						),
				)
			} catch (error) {
				throw shown ? withAccount(error, account) : error
			}
		})
		await call.settled
	}

	/**
	 * Rotation never opens a browser: each Account is authorized refresh-only,
	 * and one whose attempt the server rejected before executing it hands the
	 * Call to the next. At most one attempt per Account.
	 */
	async #callRotating(
		call: RuntimeCall,
		input: RuntimeCallInput,
		accounts: string[],
	): Promise<void> {
		const { serverName } = input
		const failures: string[] = []
		for (const account of accounts) {
			if (call.state === 'terminal') return
			this.#assertAccepting()
			try {
				const authorized = await this.#authorize(serverName, call, {
					account,
					interactive: false,
				})
				if (authorized === 'disconnected') return
			} catch (error) {
				const unavailable = error instanceof AuthorizationUnavailable
				if (
					!unavailable &&
					(!(error instanceof RuntimeOperationError) ||
						error.code !== 'reauth-required')
				)
					throw withAccount(error, account)
				this.#markHealth(
					serverName,
					account,
					unavailable ? 'unreachable' : 'reauth',
				)
				failures.push(`${account}: ${error.message}`)
				continue
			}
			const outcome = await this.#attempt(call, input, account)
			switch (outcome.kind) {
				case 'left':
					return
				case 'result':
					this.#clearHealth(serverName, account)
					await call.complete(outcome.result)
					return
				case 'error':
					await call.fail({
						code: outcome.error.code,
						message: `[account ${account}] ${outcome.error.message}`,
					})
					return
				case 'failover':
					if (outcome.error.reason !== 'scope')
						this.#markHealth(serverName, account, outcome.error.reason)
					failures.push(`${account}: ${outcome.error.message}`)
			}
		}
		throw new RuntimeOperationError(
			'reauth-required',
			`No account of ${serverName} could take the call. ${failures.join('; ')}. Sign one in again with mcpx account.login "{ server: '${serverName}', account: '<account>' }", or check mcpx account.list "{ server: '${serverName}' }".`,
		)
	}

	/** One rotated attempt, queued on its Account's session as a child Call. */
	async #attempt(
		call: RuntimeCall,
		input: RuntimeCallInput,
		account: string,
	): Promise<AttemptOutcome> {
		const resolved = await this.#resolveServer(input.serverName, account)
		const session = this.#sessionFor(input.serverName, resolved)
		let thrown: unknown
		let terminal: RuntimeFrame | undefined
		const child = new RuntimeCall({
			id: `${call.id}:${account}`,
			onDisconnect: call.caller.onDisconnect,
			requestInput: call.caller.requestInput,
			send: async (frame) => {
				if (frame.kind === 'event') call.emit(frame.event)
				else terminal = frame
			},
		})
		session.queue.enqueue(child, async (signal) => {
			try {
				return await this.#runAuthorized(
					session,
					input.serverName,
					account,
					child,
					signal,
					'refresh',
					(credential) =>
						this.#callTool(session, child, input, credential, signal, account),
				)
			} catch (error) {
				thrown = error
				throw error
			}
		})
		await child.settled
		const frame = terminal as RuntimeFrame | undefined
		if (!frame) return { kind: 'left' }
		if (thrown instanceof AccountFailover)
			return { kind: 'failover', error: thrown }
		if (frame.kind === 'result') return { kind: 'result', result: frame.result }
		if (frame.kind === 'error') return { kind: 'error', error: frame.error }
		return { kind: 'left' }
	}

	async listServer(
		serverName: string,
		caller: RuntimeCaller,
		options: ListToolsOptions = {},
	): Promise<ServerListing> {
		this.#assertAccepting()
		const declared = await this.#declared(serverName)
		const account = options.account ?? this.listingAccount(serverName, declared)
		const resolved = await this.#resolveServer(serverName, account)
		this.#assertAccepting()
		const session = this.#sessionFor(serverName, resolved)
		let listing: ServerListing | undefined
		let failure: RuntimeOperationError | undefined
		const childCaller: RuntimeCaller = {
			id: `${caller.id}:schema:${serverName}`,
			onDisconnect: caller.onDisconnect,
			requestInput: caller.requestInput,
			send: async (frame) => {
				if (frame.kind === 'result') listing = frame.result as ServerListing
				else if (frame.kind === 'error')
					failure = new RuntimeOperationError(
						frame.error.code,
						frame.error.message,
					)
				else await caller.send({ ...frame, requestId: caller.id })
			},
		}
		const call = new RuntimeCall(childCaller)
		session.queue.enqueue(call, (signal) =>
			this.#runAuthorized(
				session,
				serverName,
				account,
				call,
				signal,
				options.interactive !== false ? 'interactive' : 'refresh',
				async (credential) => {
					const timeout = setTimeout(() => {
						void call.cancel('timeout')
					}, toolCallRequestOptions().timeout)
					timeout.unref()
					try {
						return await listServer(
							(await this.#ensureConnected(session, credential)).client,
						)
					} finally {
						clearTimeout(timeout)
						session.lastUsedAt = Date.now()
					}
				},
			),
		)
		await call.settled
		if (failure) throw failure
		if (!listing) {
			throw new RuntimeOperationError(
				call.cancellationCause === 'timeout' ? 'timeout' : 'cancelled',
				call.cancellationCause === 'timeout'
					? `Listing tools for ${serverName} timed out.`
					: `Listing tools for ${serverName} was cancelled.`,
			)
		}
		if (account) this.#clearHealth(serverName, account)
		return listing
	}

	/** What Active State remembers about an Account; nothing when it is fine. */
	accountHealth(
		serverName: string,
		account: string,
	): AccountHealth | undefined {
		const health = this.#health.get(healthKey(serverName, account))
		if (health?.reauth) return 'reauth-required'
		if (health?.coolUntil && health.coolUntil > Date.now()) return 'cooling'
		return undefined
	}

	/**
	 * Closes the sessions of a server, or of one of its Accounts, and forgets
	 * that Account's health: its credential was replaced or removed.
	 */
	async evict(serverName: string, account?: string): Promise<void> {
		const sessions = [...this.#sessions.values()].filter(
			(session) =>
				session.serverNames.has(serverName) &&
				(account === undefined || session.account === account),
		)
		for (const session of sessions) this.#sessions.delete(session.key)
		for (const key of [...this.#health.keys()])
			if (
				account === undefined
					? key.startsWith(`${serverName}/`)
					: key === healthKey(serverName, account)
			)
				this.#health.delete(key)
		await Promise.all(
			sessions.map(async (session) => {
				await session.queue.cancelAll('runtime-stopping')
				await this.#closeSession(session, false, true)
			}),
		)
	}

	#authorize(
		serverName: string,
		call: RuntimeCall,
		options: {
			account: string | undefined
			challenge?: OAuthChallenge
			interactive?: boolean
		},
	): ReturnType<RuntimeAuthentication['authorize']> {
		const authorizeOptions: Parameters<RuntimeAuthentication['authorize']>[2] =
			{
				challenge: options.challenge,
				interactive: options.interactive,
				signal: call.signal,
				onProgress: (progress) => call.emit(progressEvent(progress)),
			}
		if (options.account) authorizeOptions.account = options.account
		return this.#authentication.authorize(
			serverName,
			call.caller,
			authorizeOptions,
		)
	}

	/**
	 * Runs one attempt with the current credential. A 401 or 403 challenge means
	 * the server never executed the request, so it is safe to authorize as the
	 * challenge asks — even on a server added without auth — and retry once.
	 * In `refresh` mode the repair is silent only, and a challenge that cannot
	 * be repaired becomes an `AccountFailover`.
	 */
	async #runAuthorized<T>(
		session: ManagedRuntimeSession,
		serverName: string,
		account: string | undefined,
		call: RuntimeCall,
		signal: AbortSignal,
		mode: 'interactive' | 'refresh',
		run: (credential: AttemptCredential) => Promise<T>,
	): Promise<T> {
		const label = await this.#label(serverName, account)
		for (let retried = false; ; retried = true) {
			let credential: AttemptCredential
			try {
				credential = await this.#resolveCredential(serverName, account)
			} catch (error) {
				// Nothing was sent: in rotation another Account may take the Call.
				if (
					mode === 'refresh' &&
					error instanceof RuntimeOperationError &&
					error.code === 'reauth-required'
				)
					throw new AccountFailover('reauth', error.code, error.message)
				throw error
			}
			signal.throwIfAborted()
			if (session.closing) {
				throw new RuntimeOperationError(
					'cancelled',
					'MCP Runtime session is closing.',
				)
			}
			let challenge: OAuthChallenge | undefined
			try {
				return await run(credential)
			} catch (error) {
				challenge = authorizationChallenge(error)
				if (!challenge) throw error
				session.evictCount += 1
				await this.#closeSession(session, false)
				if (retried) throw rejected(mode, challenge, reauthRequired(label))
			}
			let authorized: Awaited<ReturnType<RuntimeAuthentication['authorize']>>
			try {
				authorized = await this.#authorize(serverName, call, {
					account,
					challenge,
					interactive: mode === 'interactive',
				})
			} catch (error) {
				throw rejected(mode, challenge, error)
			}
			if (authorized === 'disconnected')
				throw new RuntimeOperationError('cancelled', 'Runtime caller left.')
			signal.throwIfAborted()
		}
	}

	async #callTool(
		session: ManagedRuntimeSession,
		call: RuntimeCall,
		input: RuntimeCallInput,
		credential: AttemptCredential,
		signal: AbortSignal,
		shownAccount: string | undefined,
	) {
		const buffer = createNotificationBuffer()
		const requestOptions = toolCallRequestOptions()
		if (input.notificationMode !== 'discard') {
			requestOptions.onprogress = (progress) => {
				buffer.add({
					method: 'notifications/progress',
					params: { progressToken: call.id, ...progress },
				})
			}
		}
		const timeout = setTimeout(() => {
			void call.cancel('timeout')
		}, requestOptions.timeout)
		timeout.unref()
		session.currentBuffer =
			input.notificationMode === 'discard' ? undefined : buffer
		try {
			const connection = await this.#ensureConnected(session, credential).catch(
				(error: unknown) => {
					// Nothing reached the tool yet, so another Account may take the Call.
					if (
						authorizationChallenge(error) ||
						error instanceof RuntimeOperationError
					)
						throw error
					throw new AccountFailover(
						'unreachable',
						'operation-failed',
						error instanceof Error ? error.message : String(error),
					)
				},
			)
			const result = await connection.client
				.callTool(
					{ name: input.toolName, arguments: input.input },
					{ ...requestOptions, signal },
				)
				.catch((error: unknown) => {
					// Servers answer an unknown tool or a stale argument shape with
					// JSON-RPC Invalid Params; either way our cached schema may be stale.
					if ((error as { code?: unknown })?.code === INVALID_PARAMS)
						this.#signal(input.serverName, 'rejected')
					throw error
				})
			const notifications = await flushNotificationBuffer(buffer)
			const toolsChanged = buffer.toolsChanged() || session.pendingToolsChanged
			session.pendingToolsChanged = false
			// The tool ran: nothing after this line may fail the Call, or a 401 or
			// 403 here would retry it, possibly on another Account.
			let toolsRefreshed = false
			if (toolsChanged) {
				try {
					const listing = await listServer(connection.client)
					await this.#stores.updateState((state) => {
						state.schemas.servers[input.serverName] = observedSchema(
							listing,
							new Date().toISOString(),
						)
					})
					toolsRefreshed = true
				} catch {
					this.#signal(input.serverName, 'rejected')
				}
			}
			const response: {
				result: unknown
				notifications: typeof notifications
				toolsChanged: boolean
				/** The re-list after `toolsChanged` reached the Schema Cache. */
				toolsRefreshed: boolean
				account?: string
			} = { result, notifications, toolsChanged, toolsRefreshed }
			if (shownAccount) response.account = shownAccount
			return response
		} finally {
			clearTimeout(timeout)
			delete session.currentBuffer
			session.lastUsedAt = Date.now()
		}
	}

	status(): RuntimeSessionStatus[] {
		const now = Date.now()
		return [...this.#sessions.values()].map((session) => {
			const item: RuntimeSessionStatus = {
				serverKey: session.key,
				labels: [...session.serverNames].sort(),
				transport: session.config.transport === 'stdio' ? 'stdio' : 'http',
				...session.queue.status(),
				idleMs: now - session.lastUsedAt,
				evictCount: session.evictCount,
				hasRetainedSessionId: session.lastSessionId !== undefined,
			}
			if (session.account) item.account = session.account
			if (session.config.transport === 'stdio') {
				item.pid = session.connection?.pid() ?? null
			} else {
				const url = new URL(session.config.url)
				item.url = `${url.host}${url.pathname}`
			}
			return item
		})
	}

	async cleanupIdle(maxIdleMs: number): Promise<void> {
		const cutoff = Date.now() - maxIdleMs
		const idle = [...this.#sessions.values()].filter((session) => {
			const status = session.queue.status()
			return (
				status.activeCalls === 0 &&
				status.queuedCalls === 0 &&
				session.lastUsedAt <= cutoff
			)
		})
		for (const session of idle) this.#sessions.delete(session.key)
		await Promise.all(
			idle.map((session) => this.#closeSession(session, false, true)),
		)
	}

	sessionCount(): number {
		return this.#sessions.size
	}

	async close(): Promise<void> {
		this.#accepting = false
		await Promise.all(
			[...this.#sessions.values()].map((session) =>
				session.queue.cancelAll('runtime-stopping'),
			),
		)
		const sessions = [...this.#sessions.values()]
		this.#sessions.clear()
		await Promise.all(
			sessions.map(async (session) => {
				await session.queue.idle()
				await this.#closeSession(session, false, true)
			}),
		)
	}

	async #declared(serverName: string): Promise<DeclaredServer> {
		const declared = (await this.#stores.registry.read()).servers[serverName]
		if (!declared) {
			throw new RuntimeOperationError(
				'operation-failed',
				`Unknown MCP server: ${serverName}.`,
			)
		}
		return declared
	}

	async #label(
		serverName: string,
		account: string | undefined,
	): Promise<string> {
		const declared = (await this.#stores.registry.read()).servers[serverName]
		return accountLabel(
			serverName,
			accountsOf(declared).length > 1 ? account : undefined,
		)
	}

	/**
	 * Chooses the Account(s) for a Call (ADR 0012): an explicit Account, else
	 * the pinned one, else every Account in rotation order, usable ones only —
	 * or all of them, refresh-only, when none is usable.
	 */
	#plan(
		serverName: string,
		declared: DeclaredServer,
		override: string | undefined,
	): AccountPlan {
		const accounts = accountsOf(declared)
		if (override !== undefined) {
			if (!accounts.includes(override))
				throw new RuntimeOperationError(
					'operation-failed',
					`Unknown account "${override}" for ${serverName}. Accounts: ${accounts.join(', ') || 'none'}.`,
				)
			return { kind: 'single', account: override }
		}
		const selection = selectionOf(declared)
		if (!selection) return { kind: 'single', account: undefined }
		// Rotation is refresh-only even over one Account; only a pin may open a
		// browser. A server that never signed in has nothing to rotate yet.
		if (selection.strategy === 'pinned' || accounts.length === 0)
			return { kind: 'single', account: primaryAccount(declared) }
		const usable = accounts.filter(
			(account) => !this.accountHealth(serverName, account),
		)
		// The cursor walks the usable Accounts, so a broken one is not a hole
		// that sends two Calls in a row to its neighbour.
		const pool = usable.length > 0 ? usable : accounts
		let order: string[]
		if (selection.strategy === 'round-robin') {
			const cursor = (this.#cursors.get(serverName) ?? 0) % pool.length
			this.#cursors.set(serverName, cursor + 1)
			order = [...pool.slice(cursor), ...pool.slice(0, cursor)]
		} else {
			order = shuffle(pool)
		}
		return { kind: 'rotate', accounts: order }
	}

	/** The Account background and schema listings use; never advances rotation. */
	listingAccount(
		serverName: string,
		declared: DeclaredServer | undefined,
	): string | undefined {
		if (!declared) return undefined
		const selection = selectionOf(declared)
		if (!selection) return undefined
		if (selection.strategy === 'pinned') return selection.account
		const accounts = accountsOf(declared)
		return (
			accounts.find((account) => !this.accountHealth(serverName, account)) ??
			primaryAccount(declared)
		)
	}

	#markHealth(
		serverName: string,
		account: string,
		reason: 'reauth' | 'unreachable',
	): void {
		const key = healthKey(serverName, account)
		const health = this.#health.get(key) ?? {}
		if (reason === 'reauth') health.reauth = true
		else health.coolUntil = Date.now() + UNREACHABLE_COOLDOWN_MS
		this.#health.set(key, health)
	}

	#clearHealth(serverName: string, account: string): void {
		this.#health.delete(healthKey(serverName, account))
	}

	async #resolveServer(
		serverName: string,
		account: string | undefined,
	): Promise<ResolvedServer> {
		const { registry, credentials } = await this.#stores.readState()
		const declared = registry.servers[serverName]
		if (!declared) {
			throw new RuntimeOperationError(
				'operation-failed',
				`Unknown MCP server: ${serverName}.`,
			)
		}
		if (declared.transport === 'stdio') {
			return {
				key: stableServerKey({ name: serverName, ...declared }),
				account: undefined,
				config: { ...declared, env: credentials.stdioEnv[serverName] },
			}
		}
		const config: ServerConfig = { url: declared.url, auth: { kind: 'none' } }
		if (declared.auth.kind === 'none')
			return { key: stableServerKey(declared), account: undefined, config }
		// Each Account carries its own credential, so it never shares a session.
		// Selection and the Account list stay out of the key: re-selecting must
		// not orphan warm sessions.
		return {
			key: stableServerKey({ name: serverName, account, url: declared.url }),
			account,
			config,
		}
	}

	async #resolveCredential(
		serverName: string,
		account: string | undefined,
	): Promise<AttemptCredential> {
		const { registry, credentials } = await this.#stores.readState()
		const declared = registry.servers[serverName]
		if (!declared)
			throw new RuntimeOperationError(
				'operation-failed',
				`Unknown MCP server: ${serverName}.`,
			)
		if (declared.transport === 'stdio') return undefined

		const headers: Record<string, string> = {
			Accept: 'application/json, text/event-stream',
			...(credentials.headers[serverName] ?? {}),
		}
		const label = accountLabel(
			serverName,
			accountsOf(declared).length > 1 ? account : undefined,
		)
		let token: string | undefined
		const name = account ?? primaryAccount(declared)
		if (declared.auth.kind === 'bearer') {
			const source = Object.hasOwn(declared.auth.sources, name)
				? declared.auth.sources[name]
				: undefined
			const value =
				source?.kind === 'env'
					? process.env[source.name]
					: source?.kind === 'stored'
						? credentials.bearer[serverName]?.[name]
						: undefined
			if (!value)
				throw reauthRequired(
					label,
					source?.kind === 'env'
						? `environment variable ${source.name} is not set`
						: undefined,
				)
			token = value.replace(/^Bearer /, '')
		} else if (declared.auth.kind === 'oauth') {
			token = oauthAccessToken(readOAuthGrant(credentials, serverName, name))
			// Authorization already ran before queueing; this only catches a credential
			// that expired or vanished while the Call waited for its turn.
			if (!token) throw reauthRequired(label)
		}

		return { headers, token }
	}

	#sessionFor(
		serverName: string,
		resolved: ResolvedServer,
	): ManagedRuntimeSession {
		const existing = this.#sessions.get(resolved.key)
		if (existing) {
			existing.serverNames.add(serverName)
			return existing
		}

		const session: ManagedRuntimeSession = {
			key: resolved.key,
			account: resolved.account,
			serverNames: new Set([serverName]),
			config: resolved.config,
			queue: new CancelableFifo(),
			pendingToolsChanged: false,
			lastUsedAt: Date.now(),
			evictCount: 0,
			closing: false,
		}
		this.#sessions.set(resolved.key, session)
		return session
	}

	async #ensureConnected(
		session: ManagedRuntimeSession,
		credential?: AttemptCredential,
	): Promise<McpConnection> {
		if (session.closing) {
			throw new RuntimeOperationError(
				'cancelled',
				'MCP Runtime session is closing.',
			)
		}
		if (session.connection) {
			if (credential) {
				session.connection.updateHeaders(credential.headers)
				session.connection.updateToken(credential.token)
			}
			return session.connection
		}
		if (!session.connecting) {
			session.connecting = this.#connect(session.config, {
				headers: credential?.headers,
				token: credential?.token,
				sessionId: session.lastSessionId,
				onNotification: (notification) => {
					if (session.currentBuffer) {
						session.currentBuffer.add(notification)
					} else if (
						notification.method === 'notifications/tools/list_changed'
					) {
						session.pendingToolsChanged = true
					}
				},
			})
				.then(async (connection) => {
					if (session.closing) {
						await connection.close().catch(() => {})
						throw new RuntimeOperationError(
							'cancelled',
							'MCP Runtime session closed while connecting.',
						)
					}
					session.connection = connection
					for (const serverName of session.serverNames)
						this.#signal(serverName, 'connected')
					return connection
				})
				.finally(() => {
					delete session.connecting
				})
		}
		return session.connecting
	}

	async #closeSession(
		session: ManagedRuntimeSession,
		retainSessionId: boolean,
		retire = false,
	): Promise<void> {
		session.closing = true
		if (retainSessionId && session.config.transport !== 'stdio') {
			session.lastSessionId =
				session.connection?.sessionId() ?? session.lastSessionId
		}
		const connection =
			session.connection ?? (await session.connecting?.catch(() => undefined))
		await connection?.close().catch(() => {})
		delete session.connection
		delete session.connecting
		if (!retainSessionId) delete session.lastSessionId
		if (!retire) session.closing = false
	}

	#signal(serverName: string, reason: SchemaSignal['reason']): void {
		try {
			this.#onSchemaSignal?.({ serverName, reason })
		} catch {
			// Schema upkeep is advisory; it must never fail the call that hinted it.
		}
	}

	#assertAccepting(): void {
		if (!this.#accepting) {
			throw new RuntimeOperationError('cancelled', 'MCP Runtime is stopping.')
		}
	}
}

function stableServerKey(server: unknown): string {
	return createHash('sha256')
		.update(JSON.stringify(sortValue(server)))
		.digest('hex')
		.slice(0, 16)
}

function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue)
	if (!value || typeof value !== 'object') return value
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => [key, sortValue(item)]),
	)
}

function healthKey(serverName: string, account: string): string {
	return `${serverName}/${account}`
}

function shuffle<T>(items: T[]): T[] {
	const result = [...items]
	for (let index = result.length - 1; index > 0; index--) {
		const other = Math.floor(Math.random() * (index + 1))
		;[result[index], result[other]] = [result[other]!, result[index]!]
	}
	return result
}

/** A challenge the attempt could not repair: fail over in rotation. */
function rejected(
	mode: 'interactive' | 'refresh',
	challenge: OAuthChallenge,
	error: unknown,
): unknown {
	if (mode === 'interactive') return error
	const message = error instanceof Error ? error.message : String(error)
	return new AccountFailover(
		error instanceof AuthorizationUnavailable
			? 'unreachable'
			: challenge.status === 403
				? 'scope'
				: 'reauth',
		'reauth-required',
		challenge.status === 403 && challenge.scope
			? `${message} (requires scope "${challenge.scope}")`
			: message,
	)
}

/** Names the Account in a failure on a multi-account server. */
function withAccount(error: unknown, account: string | undefined): unknown {
	if (!account) return error
	const message = error instanceof Error ? error.message : String(error)
	if (message.includes(`account ${account}`)) return error
	return new RuntimeOperationError(
		error instanceof RuntimeOperationError ? error.code : 'operation-failed',
		`[account ${account}] ${message}`,
	)
}
