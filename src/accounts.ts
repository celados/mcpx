import type { OAuthGrant } from './oauth'
import type {
	CredentialState,
	DeclaredServer,
	OAuthServerCredentials,
	RuntimeState,
} from './runtime-stores'
import type { AccountSelection } from './types'

import { DEFAULT_ACCOUNT } from './names'

/** The Accounts a server declares, in order; none for stdio and `none`. */
export function accountsOf(server: DeclaredServer | undefined): string[] {
	if (!server || server.transport === 'stdio' || server.auth.kind === 'none')
		return []
	return server.auth.accounts
}

export function selectionOf(
	server: DeclaredServer | undefined,
): AccountSelection | undefined {
	if (!server || server.transport === 'stdio' || server.auth.kind === 'none')
		return undefined
	return server.auth.selection
}

/**
 * The Account a server uses when nobody chooses: the pinned one, otherwise
 * the first declared, otherwise the one its first sign-in will create.
 */
export function primaryAccount(server: DeclaredServer | undefined): string {
	const selection = selectionOf(server)
	if (selection?.strategy === 'pinned') return selection.account
	return accountsOf(server)[0] ?? DEFAULT_ACCOUNT
}

/** How a server and Account read in messages. */
export function accountLabel(serverName: string, account?: string): string {
	return account ? `${serverName} (account ${account})` : serverName
}

/** The grant one Account presents: its own, plus the server's manual client. */
function oauthGrantOf(
	entry: OAuthServerCredentials | undefined,
	account: string,
): OAuthGrant | undefined {
	const own =
		entry && Object.hasOwn(entry.accounts, account)
			? entry.accounts[account]
			: undefined
	const client = own?.client ?? entry?.client
	if (!own && !client) return undefined
	const grant: OAuthGrant = { ...own }
	if (client) grant.client = client
	return grant
}

export function readOAuthGrant(
	credentials: CredentialState,
	serverName: string,
	account: string,
): OAuthGrant | undefined {
	return oauthGrantOf(
		Object.hasOwn(credentials.oauth, serverName)
			? credentials.oauth[serverName]
			: undefined,
		account,
	)
}

/**
 * Writes one Account's grant back. A manual client is the server's, so every
 * Account reuses it; a dynamic client stays with the Account that registered
 * it (its redirect URI carries that sign-in's loopback port).
 */
export function writeOAuthGrant(
	state: RuntimeState,
	serverName: string,
	account: string,
	next: OAuthGrant | undefined,
	options: { create?: boolean } = {},
): void {
	// Only an explicit add, or a server's first sign-in, may create an Account:
	// a flow that outlived its Account's removal must not bring it back.
	const server = state.registry.servers[serverName]
	const declared = accountsOf(server)
	if (!options.create && declared.length > 0 && !declared.includes(account))
		return
	const credentials = state.credentials
	const entry = (credentials.oauth[serverName] ??= { accounts: {} })
	const current = oauthGrantOf(entry, account)
	if (!next) {
		delete entry.accounts[account]
	} else {
		const { client, ...rest } = next
		if (client?.registration === 'manual') {
			entry.client = client
			entry.accounts[account] = rest
		} else {
			// A refused manual client is gone for every Account.
			if (
				!client &&
				current?.client?.registration === 'manual' &&
				entry.client?.information.client_id ===
					current.client.information.client_id
			)
				delete entry.client
			entry.accounts[account] = next
		}
	}
	if (Object.keys(entry.accounts).length === 0 && !entry.client)
		delete credentials.oauth[serverName]
	if (next?.tokens) declareOAuthAccount(state, serverName, account)
}

/**
 * Earning tokens declares the Account in the same commit, so an abandoned
 * sign-in leaves nothing behind. A `none` server becomes OAuth (ADR 0009).
 */
function declareOAuthAccount(
	state: RuntimeState,
	serverName: string,
	account: string,
): void {
	const server = state.registry.servers[serverName]
	if (!server || server.transport === 'stdio' || server.auth.kind === 'bearer')
		return
	if (server.auth.kind === 'none') {
		state.registry.servers[serverName] = {
			...server,
			auth: {
				kind: 'oauth',
				accounts: [account],
				selection: { strategy: 'pinned', account },
			},
		}
		return
	}
	if (server.auth.accounts.includes(account)) return
	// The first Account is the pinned one, whatever the pin said before.
	if (server.auth.accounts.length === 0)
		server.auth.selection = { strategy: 'pinned', account }
	server.auth.accounts.push(account)
}

/** The OIDC subject of an Account's ID token, when it has one. */
export function oauthSubject(
	grant: OAuthGrant | undefined,
): string | undefined {
	const idToken = (grant?.tokens?.value as { id_token?: unknown } | undefined)
		?.id_token
	if (typeof idToken !== 'string') return undefined
	const payload = idToken.split('.')[1]
	if (!payload) return undefined
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
		return typeof claims?.sub === 'string' ? claims.sub : undefined
	} catch {
		return undefined
	}
}
