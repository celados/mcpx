import type { RuntimeCaller } from './runtime-caller'
import type { RuntimeIntent } from './runtime-protocol'
import type { RuntimeSessionPool, SchemaSignal } from './runtime-session-pool'
import type { DeclaredServer, RuntimeStores } from './runtime-stores'
import type { AccountSelection } from './types'

import {
	accountsOf,
	primaryAccount,
	readOAuthGrant,
	selectionOf,
} from './accounts'
import { parseBearerValue } from './bearer'
import { observedSchema } from './discovery'
import { assertAccountName } from './names'
import { oauthAccessToken } from './oauth'
import {
	progressEvent,
	type RuntimeAuthentication,
} from './runtime-authentication'
import { RuntimeOperationError } from './runtime-call'

type AccountStatus = 'ready' | 'reauth-required' | 'cooling' | string

/** One server's Accounts as `@account.list` shows them. */
export type AccountListing = {
	auth: 'oauth' | 'bearer'
	selection: string
	accounts: Record<string, AccountStatus>
}

/**
 * The Runtime's `@account.*` operations (ADR 0012). Accounts and Selection
 * are declared; health comes from the session pool's Active State.
 */
export class RuntimeAccounts {
	readonly #stores: RuntimeStores
	readonly #sessions: () => RuntimeSessionPool
	readonly #authentication: RuntimeAuthentication
	readonly #signal: (signal: SchemaSignal) => void

	constructor(options: {
		stores: RuntimeStores
		sessions: () => RuntimeSessionPool
		authentication: RuntimeAuthentication
		signal: (signal: SchemaSignal) => void
	}) {
		this.#stores = options.stores
		this.#sessions = options.sessions
		this.#authentication = options.authentication
		this.#signal = options.signal
	}

	async list(serverName?: string): Promise<Record<string, AccountListing>> {
		const { registry, credentials } = await this.#stores.readState()
		const names = serverName
			? [serverName]
			: Object.keys(registry.servers).sort()
		const result: Record<string, AccountListing> = {}
		for (const name of names) {
			const server = registry.servers[name]
			if (!server) throw unknownServer(name)
			if (server.transport === 'stdio' || server.auth.kind === 'none') {
				if (serverName) throw noAccounts(name)
				continue
			}
			const accounts: Record<string, AccountStatus> = {}
			for (const account of server.auth.accounts) {
				const health = this.#sessions().accountHealth(name, account)
				if (health) {
					accounts[account] = health
				} else if (server.auth.kind === 'bearer') {
					const source = server.auth.sources[account]
					accounts[account] =
						source?.kind === 'env' && !process.env[source.name]
							? `missing env ${source.name}`
							: 'ready'
				} else {
					const grant = readOAuthGrant(credentials, name, account)
					accounts[account] =
						oauthAccessToken(grant) || grant?.tokens?.value.refresh_token
							? 'ready'
							: 'reauth-required'
				}
			}
			result[name] = {
				auth: server.auth.kind,
				selection: describeSelection(server.auth.selection),
				accounts,
			}
		}
		return result
	}

	/**
	 * Adds a named Account: OAuth signs it in through the browser and declares
	 * it with its first tokens; bearer stores its value.
	 */
	async add(
		intent: Extract<RuntimeIntent, { op: 'addAccount' }>,
		caller: RuntimeCaller,
	): Promise<unknown> {
		const serverName = intent.serverName
		const account = assertAccountName(intent.account)
		const server = await this.#server(serverName)
		if (server.transport === 'stdio') throw noAccounts(serverName)
		if (accountsOf(server).includes(account))
			throw new RuntimeOperationError(
				'operation-failed',
				server.auth.kind === 'bearer'
					? `${serverName} already has account ${account}; remove it with mcpx @account.remove first to replace its value.`
					: `${serverName} already has account ${account}; sign it in again with mcpx @account.login "{ server: '${serverName}', account: '${account}' }".`,
			)
		if (server.auth.kind === 'bearer') {
			if (!intent.bearer)
				throw new RuntimeOperationError(
					'operation-failed',
					`${serverName} uses bearer credentials; pass bearer: 'env:NAME' or the token.`,
				)
			const credential = parseBearerValue(intent.bearer)
			await this.#stores.updateState((state) => {
				const current = state.registry.servers[serverName]
				if (current?.transport === 'stdio' || current?.auth.kind !== 'bearer')
					throw noAccounts(serverName)
				if (current.auth.accounts.includes(account))
					throw new RuntimeOperationError(
						'operation-failed',
						`${serverName} already has account ${account}.`,
					)
				current.auth.accounts.push(account)
				if (credential.kind === 'env') {
					current.auth.sources[account] = credential
				} else {
					current.auth.sources[account] = { kind: 'stored' }
					;(state.credentials.bearer[serverName] ??= {})[account] =
						credential.value
				}
			})
			return this.#summary(serverName, account, 'added')
		}
		if (intent.bearer)
			throw new RuntimeOperationError(
				'operation-failed',
				`${serverName} signs in through OAuth; omit bearer.`,
			)
		const outcome = await this.#signIn(serverName, account, caller, true)
		if (outcome === 'disconnected') return undefined
		return this.#summary(serverName, account, 'signed-in')
	}

	/** A new browser sign-in for an existing OAuth Account (ADR 0010). */
	async login(
		intent: Extract<RuntimeIntent, { op: 'loginAccount' }>,
		caller: RuntimeCaller,
	): Promise<unknown> {
		const serverName = intent.serverName
		const server = await this.#server(serverName)
		if (server.transport === 'stdio' || server.auth.kind === 'bearer')
			throw new RuntimeOperationError(
				'operation-failed',
				`${serverName} does not sign in through OAuth; add or replace a bearer Account with mcpx @account.add.`,
			)
		const accounts = accountsOf(server)
		let account: string
		if (intent.account !== undefined) {
			account = assertAccountName(intent.account)
			// A server that never signed in creates its first Account here.
			if (accounts.length > 0 && !accounts.includes(account))
				throw new RuntimeOperationError(
					'operation-failed',
					`${serverName} has no account ${account} (accounts: ${accounts.join(', ')}). Add it with mcpx @account.add "{ server: '${serverName}', account: '${account}' }".`,
				)
		} else {
			const selection = selectionOf(server)
			if (accounts.length > 1 && selection?.strategy !== 'pinned')
				throw new RuntimeOperationError(
					'operation-failed',
					`${serverName} rotates over ${accounts.length} accounts; name one: mcpx @account.login "{ server: '${serverName}', account: '<${accounts.join('|')}>' }".`,
				)
			account = primaryAccount(server)
		}
		const outcome = await this.#signIn(serverName, account, caller)
		if (outcome === 'disconnected') return undefined
		return this.#summary(serverName, account, 'signed-in')
	}

	async select(
		intent: Extract<RuntimeIntent, { op: 'selectAccount' }>,
	): Promise<unknown> {
		const serverName = intent.serverName
		const strategy = intent.strategy ?? (intent.account ? 'pinned' : undefined)
		if (!strategy)
			throw new RuntimeOperationError(
				'operation-failed',
				"Pass account to pin it, or strategy: 'round-robin' | 'random'.",
			)
		if (strategy !== 'pinned' && intent.account !== undefined)
			throw new RuntimeOperationError(
				'operation-failed',
				`strategy ${strategy} rotates over every account; omit account.`,
			)
		let selection: AccountSelection
		if (strategy === 'pinned') {
			if (!intent.account)
				throw new RuntimeOperationError(
					'operation-failed',
					'Pinning needs the account to pin.',
				)
			selection = { strategy, account: assertAccountName(intent.account) }
		} else {
			selection = { strategy }
		}
		const previous = await this.#stores.updateState((state) => {
			const server = state.registry.servers[serverName]
			if (!server) throw unknownServer(serverName)
			if (server.transport === 'stdio' || server.auth.kind === 'none')
				throw noAccounts(serverName)
			if (
				selection.strategy === 'pinned' &&
				!server.auth.accounts.includes(selection.account)
			)
				throw unknownAccount(
					serverName,
					selection.account,
					server.auth.accounts,
				)
			const before = primaryAccount(server)
			server.auth.selection = selection
			return before
		})
		// The pinned Account may see other tools; refresh the hint (ADR 0011).
		if (selection.strategy === 'pinned' && selection.account !== previous)
			this.#signal({ serverName, reason: 'selected' })
		return (await this.list(serverName))[serverName]
	}

	/**
	 * Forgets one Account and its credential. The last Account goes with the
	 * server (`@server.remove`); the pinned one only after another is pinned.
	 */
	async remove(
		intent: Extract<RuntimeIntent, { op: 'removeAccount' }>,
	): Promise<unknown> {
		const serverName = intent.serverName
		const account = assertAccountName(intent.account)
		await this.#stores.updateState((state) => {
			const server = state.registry.servers[serverName]
			if (!server) throw unknownServer(serverName)
			if (server.transport === 'stdio' || server.auth.kind === 'none')
				throw noAccounts(serverName)
			const accounts = server.auth.accounts
			if (!accounts.includes(account))
				throw unknownAccount(serverName, account, accounts)
			if (accounts.length === 1)
				throw new RuntimeOperationError(
					'operation-failed',
					`${account} is the last account of ${serverName}; remove the server with mcpx @server.remove "{ server: '${serverName}' }".`,
				)
			const selection = server.auth.selection
			if (selection.strategy === 'pinned' && selection.account === account)
				throw new RuntimeOperationError(
					'operation-failed',
					`${account} is the pinned account of ${serverName}; pin another first with mcpx @account.select "{ server: '${serverName}', account: '<account>' }".`,
				)
			server.auth.accounts = accounts.filter((name) => name !== account)
			if (server.auth.kind === 'bearer') {
				delete server.auth.sources[account]
				delete state.credentials.bearer[serverName]?.[account]
			} else {
				delete state.credentials.oauth[serverName]?.accounts[account]
			}
		})
		await this.#sessions().evict(serverName, account)
		return { server: serverName, account, removed: true }
	}

	async #signIn(
		serverName: string,
		account: string,
		caller: RuntimeCaller,
		create = false,
	): Promise<'ready' | 'disconnected'> {
		const report = (progress: Parameters<typeof progressEvent>[0]) =>
			void caller
				.send({
					requestId: caller.id,
					kind: 'event',
					event: progressEvent(progress),
				})
				.catch(() => {})
		const outcome = await this.#authentication.authorize(serverName, caller, {
			account,
			signIn: true,
			create,
			onProgress: report,
		})
		if (outcome === 'disconnected') return outcome
		// The old credential's sessions must not outlive it.
		await this.#sessions().evict(serverName, account)
		// Listing as the new Account refreshes the hint; a failure here is not the
		// sign-in's (ADR 0011).
		try {
			const listing = await this.#sessions().listServer(serverName, caller, {
				account,
			})
			await this.#stores.updateState((state) => {
				if (!state.registry.servers[serverName]) return
				state.schemas.servers[serverName] = observedSchema(
					listing,
					new Date().toISOString(),
				)
			})
		} catch {}
		return outcome
	}

	async #summary(
		serverName: string,
		account: string,
		status: string,
	): Promise<unknown> {
		const listing = (await this.list(serverName))[serverName]
		return { server: serverName, account, status, ...listing }
	}

	async #server(serverName: string): Promise<DeclaredServer> {
		const server = (await this.#stores.registry.read()).servers[serverName]
		if (!server) throw unknownServer(serverName)
		return server
	}
}

function describeSelection(selection: AccountSelection): string {
	return selection.strategy === 'pinned'
		? `pinned (${selection.account})`
		: selection.strategy
}

function unknownServer(serverName: string): RuntimeOperationError {
	return new RuntimeOperationError(
		'operation-failed',
		`Unknown MCP server: ${serverName}.`,
	)
}

function noAccounts(serverName: string): RuntimeOperationError {
	return new RuntimeOperationError(
		'operation-failed',
		`${serverName} holds no credentials, so it has no accounts.`,
	)
}

function unknownAccount(
	serverName: string,
	account: string,
	accounts: string[],
): RuntimeOperationError {
	return new RuntimeOperationError(
		'operation-failed',
		`${serverName} has no account ${account} (accounts: ${accounts.join(', ') || 'none'}).`,
	)
}
