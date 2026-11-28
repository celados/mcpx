import type { AuthDiscovery, BearerCredential } from './types'

import { DEFAULT_ACCOUNT, assertAccountName } from './names'

/**
 * Bearer values become Accounts (ADR 0012): one value is Account `default`
 * (or `account`), pinned; an array names them `1..n` and rotates round-robin;
 * a record names each Account and pins the first.
 */
export function authFromBearerValues(
	values: string | string[] | Record<string, string> | undefined,
	account: string = DEFAULT_ACCOUNT,
): AuthDiscovery | undefined {
	if (values === undefined) return undefined
	let entries: Array<[string, string]>
	if (typeof values === 'string') entries = [[account, values]]
	else if (Array.isArray(values))
		entries =
			values.length === 1
				? [[account, values[0]!]]
				: values.map((value, index) => [String(index + 1), value])
	else entries = Object.entries(values)
	if (entries.length === 0) return undefined
	const accounts = entries.map(([name, value]) => ({
		name: assertAccountName(name),
		credential: parseBearerCredential(value),
	}))
	if (new Set(accounts.map((item) => item.name)).size !== accounts.length)
		throw new Error('Bearer account names must be unique.')
	return {
		kind: 'bearer',
		accounts,
		selection:
			Array.isArray(values) && values.length > 1
				? { strategy: 'round-robin' }
				: { strategy: 'pinned', account: accounts[0]!.name },
	}
}

/** Discovery probes with one Account; the Runtime owns selection. */
export async function resolveBearerHeader(
	_serverUrl: string,
	auth: Extract<AuthDiscovery, { kind: 'bearer' }>,
): Promise<string> {
	const first = auth.accounts[0]
	if (!first) throw new Error('Bearer auth requires at least one credential.')
	return normalizeBearerToken(resolveBearerCredential(first.credential))
}

export function parseBearerValue(value: string): BearerCredential {
	return parseBearerCredential(value)
}

function parseBearerCredential(value: string): BearerCredential {
	const trimmed = value.trim()
	if (!trimmed) throw new Error('Bearer credential cannot be empty.')
	const envName = parseEnvReference(trimmed)
	if (envName) return { kind: 'env', name: envName }
	return { kind: 'literal', value: trimmed }
}

function parseEnvReference(value: string): string | undefined {
	if (value.startsWith('env:')) {
		const name = value.slice('env:'.length)
		if (!isEnvName(name))
			throw new Error(`Invalid bearer env reference: ${value}`)
		return name
	}

	const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)
	return match?.[1]
}

function resolveBearerCredential(credential: BearerCredential): string {
	if (credential.kind === 'literal') return credential.value
	const value = process.env[credential.name]
	if (!value)
		throw new Error(`Bearer env reference "${credential.name}" is not set.`)
	return value
}

function normalizeBearerToken(value: string): string {
	return value.startsWith('Bearer ') ? value : `Bearer ${value}`
}

function isEnvName(value: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
}
