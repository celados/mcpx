import type {
	AuthenticationFlow,
	AuthenticationMode,
	AuthenticationProgress,
} from './authentication-coordinator'
import type {
	AuthorizeOAuthOptions,
	ManualOAuthClient,
	OAuthChallenge,
	OAuthGrantStore,
} from './oauth'
import type { RuntimeCaller } from './runtime-caller'
import type { RuntimeEvent } from './runtime-protocol'
import type { RuntimeStores } from './runtime-stores'

import {
	accountLabel,
	accountsOf,
	oauthSubject,
	primaryAccount,
	readOAuthGrant,
	writeOAuthGrant,
} from './accounts'
import { AuthenticationCoordinator } from './authentication-coordinator'
import { authorizeOAuth, InteractionRequired, oauthAccessToken } from './oauth'
import { AuthorizationUnavailable, RuntimeOperationError } from './runtime-call'

export type AuthorizationProgress = AuthenticationProgress & {
	serverName: string
}

export type AuthorizeOptions = {
	/**
	 * The Account to make usable; the server's primary Account when omitted.
	 * On a server with no grant yet, the Account its first sign-in creates.
	 */
	account?: string
	/** The server rejected a request; its challenge says what it wants. */
	challenge?: OAuthChallenge | undefined
	/** Replace the grant with a new browser sign-in, even if it still works. */
	signIn?: boolean
	/**
	 * `false` for rotation and background work: refresh silently or fail with
	 * `reauth-required`; never open a browser. Defaults to `true`.
	 */
	interactive?: boolean
	/** `@account.add`: the sign-in may declare a new Account. */
	create?: boolean
	signal?: AbortSignal
	onProgress?: (progress: AuthorizationProgress) => void
}

export type AuthorizeOutcome = 'ready' | 'disconnected'

export class RuntimeAuthentication {
	readonly #stores: RuntimeStores
	readonly #coordinator: AuthenticationCoordinator
	readonly #authorizeOAuth: typeof authorizeOAuth
	readonly #openBrowser: AuthorizeOAuthOptions['openBrowser']

	constructor(
		stores: RuntimeStores,
		options: {
			coordinator?: AuthenticationCoordinator
			authorizeOAuth?: typeof authorizeOAuth
			openBrowser?: AuthorizeOAuthOptions['openBrowser']
		} = {},
	) {
		this.#stores = stores
		this.#coordinator = options.coordinator ?? new AuthenticationCoordinator()
		this.#authorizeOAuth = options.authorizeOAuth ?? authorizeOAuth
		this.#openBrowser = options.openBrowser
	}

	async close(): Promise<void> {
		await this.#coordinator.close()
	}

	activeFlows(): number {
		return this.#coordinator.activeFlows()
	}

	/**
	 * Makes one Account's credential usable, joining the single shared flow for
	 * its Credential Identity `(server, account)`: a silent token refresh first,
	 * then browser authorization when no refresh is possible and the caller is
	 * interactive. A 401 challenge on a server declared without auth is how
	 * OAuth is discovered after `@server.add`.
	 */
	async authorize(
		serverName: string,
		caller: RuntimeCaller,
		options: AuthorizeOptions = {},
	): Promise<AuthorizeOutcome> {
		const { registry, credentials } = await this.#stores.readState()
		const server = registry.servers[serverName]
		if (!server) {
			throw new RuntimeOperationError(
				'operation-failed',
				`Unknown MCP server: ${serverName}.`,
			)
		}
		const { challenge, signIn } = options
		const account = options.account ?? primaryAccount(server)
		const label = accountLabel(
			serverName,
			accountsOf(server).length > 1 ? account : undefined,
		)
		if (
			signIn &&
			(server.transport === 'stdio' || server.auth.kind === 'bearer')
		)
			throw new RuntimeOperationError(
				'operation-failed',
				`${serverName} does not sign in through OAuth; add or replace a bearer Account with mcpx @account.add.`,
			)
		if (server.transport === 'stdio') return 'ready'

		if (server.auth.kind === 'bearer') {
			// Static credentials cannot be repaired by the Runtime.
			if (challenge) throw reauthRequired(label)
			return 'ready'
		}
		if (server.auth.kind === 'none' && !challenge && !signIn) return 'ready'

		const observed = readOAuthGrant(credentials, serverName, account)
		if (
			server.auth.kind === 'oauth' &&
			!challenge &&
			!signIn &&
			oauthAccessToken(observed)
		)
			return 'ready'
		const interactive = options.interactive !== false
		const identity = `oauth:${serverName}/${account}`
		const siblings = accountsOf(server).filter((name) => name !== account)
		const flow = (mode: AuthenticationMode): AuthenticationFlow<void> => ({
			start: async (signal, requestInput, report) => {
				const current = readOAuthGrant(
					await this.#stores.credentials.read(),
					serverName,
					account,
				)
				// A caller can arrive after a shared flow persisted but before it observed
				// completion; reuse that rotation instead of authorizing again.
				// A sign-in wants a new grant, never one that merely rotated.
				if (
					!signIn &&
					current?.tokens?.value.access_token !==
						observed?.tokens?.value.access_token &&
					oauthAccessToken(current)
				)
					return
				if (signIn && mode === 'interactive' && siblings.length > 0)
					report({
						phase: 'notice',
						message: `signing in account ${account}; if the browser is still signed in to another account, sign out or open the URL in a private window`,
					})
				const siblingGrants = siblings.map((name) =>
					readOAuthGrant(credentials, serverName, name),
				)
				try {
					await this.#authorizeOAuth({
						serverName,
						serverUrl: new URL(server.url),
						grants: this.#grantStore(
							serverName,
							account,
							options.create,
							signal,
						),
						challenge,
						signIn,
						interactive: mode === 'interactive',
						defaultScope: siblingGrants.find((grant) => grant?.tokens)?.tokens
							?.value.scope,
						signal,
						report,
						openBrowser: this.#openBrowser,
						requestManualClient: async (request) =>
							parseManualClient(
								serverName,
								await requestInput({ type: 'oauth-client', ...request }),
							),
					})
				} catch (error) {
					if (error instanceof InteractionRequired)
						throw reauthRequired(label, 'browser sign-in required')
					if (mode === 'refresh' && !signal.aborted)
						throw new AuthorizationUnavailable(
							`token refresh for ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
						)
					throw error
				}
				if (mode === 'interactive')
					await this.#warnDuplicateSubject(
						serverName,
						account,
						siblings,
						report,
					)
			},
			persist: async () => {},
		})

		const mode: AuthenticationMode = interactive ? 'interactive' : 'refresh'
		// A sign-in asks for a new grant: a refresh already running cannot be it.
		if (signIn && this.#coordinator.modeOf(identity) === 'refresh')
			await this.#coordinator.settled(identity)
		const joined = this.#coordinator.modeOf(identity) ?? mode
		try {
			return await this.#join(
				label,
				identity,
				caller,
				options,
				flow(mode),
				mode,
			)
		} catch (error) {
			// An interactive caller that waited on a refresh-only flow takes over
			// when that refresh ends needing the browser.
			if (
				mode === 'interactive' &&
				joined === 'refresh' &&
				error instanceof RuntimeOperationError &&
				error.code === 'reauth-required'
			)
				return this.#join(label, identity, caller, options, flow(mode), mode)
			throw error
		}
	}

	async #join(
		label: string,
		identity: string,
		caller: RuntimeCaller,
		options: AuthorizeOptions,
		flow: AuthenticationFlow<void>,
		mode: AuthenticationMode,
	): Promise<AuthorizeOutcome> {
		try {
			const waiting = this.#coordinator.join(
				identity,
				caller,
				flow,
				(progress) => options.onProgress?.({ serverName: label, ...progress }),
				mode,
			)
			const outcome = await abortable(waiting, options.signal)
			return outcome.status === 'completed' ? 'ready' : 'disconnected'
		} catch (error) {
			throw authorizationFailure(label, error)
		}
	}

	/** Two Accounts on one identity provider subject are one account twice. */
	async #warnDuplicateSubject(
		serverName: string,
		account: string,
		siblings: string[],
		report: (progress: AuthenticationProgress) => void,
	): Promise<void> {
		const credentials = await this.#stores.credentials.read()
		const subject = oauthSubject(
			readOAuthGrant(credentials, serverName, account),
		)
		if (!subject) return
		const twin = siblings.find(
			(name) =>
				oauthSubject(readOAuthGrant(credentials, serverName, name)) === subject,
		)
		if (twin)
			report({
				phase: 'notice',
				message: `account ${account} signed in as the same identity as account ${twin}; sign in again with mcpx @account.login in a private window to use a different account`,
			})
	}

	/**
	 * Writes each credential the SDK produces as it arrives. Earning tokens
	 * declares the Account (and an unauthenticated server as OAuth) in the same
	 * commit.
	 */
	#grantStore(
		serverName: string,
		account: string,
		create = false,
		signal?: AbortSignal,
	): OAuthGrantStore {
		return {
			read: async () =>
				readOAuthGrant(
					await this.#stores.credentials.read(),
					serverName,
					account,
				),
			update: (change) =>
				this.#stores.updateState((state) => {
					if (signal?.aborted) {
						throw (
							signal.reason ??
							new RuntimeOperationError(
								'cancelled',
								'Authentication Flow was cancelled.',
							)
						)
					}
					const next = change(
						readOAuthGrant(state.credentials, serverName, account),
					)
					writeOAuthGrant(state, serverName, account, next, { create })
				}),
		}
	}
}

export function progressEvent(progress: {
	serverName: string
	phase: string
	message: string
	url?: string
}): RuntimeEvent {
	return {
		type: 'progress',
		message: `${progress.serverName}: ${progress.message}`,
		data: progress,
	}
}

/** `label` is the server, or `server (account a)` on multi-account servers. */
export function reauthRequired(
	label: string,
	detail?: string,
): RuntimeOperationError {
	return new RuntimeOperationError(
		'reauth-required',
		detail
			? `Credentials for ${label} must be refreshed: ${detail}`
			: `Credentials for ${label} must be refreshed.`,
	)
}

function authorizationFailure(serverName: string, error: unknown): Error {
	if (error instanceof AuthorizationUnavailable) return error
	if (error instanceof RuntimeOperationError) {
		if (error.code === 'timeout') {
			return new RuntimeOperationError(
				'timeout',
				`Authorization for ${serverName} was not completed within 5 minutes. Retry the command, or run mcpx @account.login.`,
			)
		}
		if (error.code === 'operation-failed')
			return reauthRequired(serverName, error.message)
		return error
	}
	if (error instanceof Error && error.name === 'RuntimeCallCancelled')
		return error
	return reauthRequired(serverName, errorMessage(error))
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise
	// Leaving the race must not leave the shared flow's rejection unhandled.
	void promise.catch(() => {})
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason)
		if (signal.aborted) {
			onAbort()
			return
		}
		signal.addEventListener('abort', onAbort, { once: true })
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort)
				resolve(value)
			},
			(error) => {
				signal.removeEventListener('abort', onAbort)
				reject(error)
			},
		)
	})
}

function parseManualClient(
	serverName: string,
	value: unknown,
): ManualOAuthClient {
	if (!value || typeof value !== 'object')
		throw new RuntimeOperationError(
			'cancelled',
			'OAuth authentication cancelled.',
		)
	const input = value as {
		cancelled?: unknown
		reason?: unknown
		clientId?: unknown
		clientSecret?: unknown
	}
	if (input.cancelled === true) {
		// The adapter could not prompt (no terminal) rather than the user declining.
		if (typeof input.reason === 'string' && input.reason) {
			throw reauthRequired(
				serverName,
				`OAuth client credentials must be entered interactively (${input.reason}). Run mcpx @account.login in a terminal`,
			)
		}
		throw new RuntimeOperationError(
			'cancelled',
			'OAuth authentication cancelled.',
		)
	}
	if (
		typeof input.clientId !== 'string' ||
		!input.clientId.trim() ||
		typeof input.clientSecret !== 'string' ||
		!input.clientSecret.trim()
	) {
		throw new RuntimeOperationError(
			'operation-failed',
			'OAuth client credentials were invalid.',
		)
	}
	return {
		clientId: input.clientId.trim(),
		clientSecret: input.clientSecret.trim(),
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
