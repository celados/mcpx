import { inputError } from '@celados/argc'

/**
 * A server name is a root command key of the CLI, so it must satisfy argc's
 * command-key grammar (a `-` joins two non-empty segments): one bad key fails
 * the whole router build and locks every command, `@server.remove` included.
 */
const SERVER_NAME_RE = /^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*$/i

/** Whether `name` is a server name the CLI can route to. */
export function isServerName(name: string): boolean {
	return SERVER_NAME_RE.test(name)
}

export function assertServerName(name: string): string {
	const trimmed = name.trim()
	if (!isServerName(trimmed)) {
		throw inputError(
			'INVALID_SERVER_NAME',
			`Invalid server name "${name}": start with a letter, then letters, digits or "_", with single "-" only between them (no trailing or doubled "-").`,
			{ hint: `mcpx @server.add "{ server: 'my-server', url: '<url>' }"` },
		)
	}
	return trimmed
}

/** argc's command-key grammar for a tool's command under its server group. */
const COMMAND_NAME_RE = /^[a-z_][a-z0-9_]*(?:-[a-z0-9_]+)*$/

/** Whether `name` is a tool command key the CLI can route to. */
export function isCommandName(name: string): boolean {
	return COMMAND_NAME_RE.test(name)
}

export function toCommandName(toolName: string): string {
	const normalized = toolName
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/-{2,}/g, '-')

	if (!normalized) return 'tool'
	// A command key cannot start with a digit (`2fa_verify`, `1password_get`).
	return /^[0-9]/.test(normalized) ? `t_${normalized}` : normalized
}

export function assignCommandNames(toolNames: string[]): Map<string, string> {
	const seen = new Map<string, string>()
	const result = new Map<string, string>()

	for (const toolName of toolNames) {
		const base = toCommandName(toolName)
		const existing = seen.get(base)
		if (existing === undefined) {
			seen.set(base, toolName)
			result.set(toolName, base)
			continue
		}

		if (existing === toolName) continue

		throw new Error(
			`Tool names "${existing}" and "${toolName}" both map to CLI command "${base}". Rename or filter one of them before adding this server.`,
		)
	}

	return result
}

/** The first Account of a server, unless the user names it. */
export const DEFAULT_ACCOUNT = 'default'

/** Account names key credential records, so none may shadow a prototype key. */
export function assertAccountName(name: string): string {
	const normalized = name.trim().toLowerCase()
	if (
		!/^[a-z0-9][a-z0-9._@-]{0,63}$/.test(normalized) ||
		normalized in Object.prototype
	) {
		throw inputError(
			'INVALID_ACCOUNT_NAME',
			`Invalid account name "${name}": use 1-64 of a-z, 0-9, ".", "_", "@" or "-", starting with a letter or digit.`,
			{ hint: 'mcpx @account.list' },
		)
	}
	return normalized
}
