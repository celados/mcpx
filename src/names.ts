export function assertServerName(name: string): string {
	const trimmed = name.trim()
	if (!/^[a-z][a-z0-9_-]*$/i.test(trimmed)) {
		throw new Error(
			'Server name must start with a letter and contain only letters, numbers, "_" or "-".',
		)
	}
	return trimmed
}

export function toCommandName(toolName: string): string {
	const normalized = toolName
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/-{2,}/g, '-')

	return normalized || 'tool'
}

export function assignCommandNames(toolNames: string[]): Map<string, string> {
	const seen = new Map<string, string>()
	const result = new Map<string, string>()

	for (const toolName of toolNames) {
		const base = toCommandName(toolName)
		const existing = seen.get(base)
		if (!existing) {
			seen.set(base, toolName)
			result.set(toolName, base)
			continue
		}

		if (existing === toolName) {
			result.set(toolName, base)
			continue
		}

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
		throw new Error(
			`Invalid account name "${name}": use 1-64 of a-z, 0-9, ".", "_", "@" or "-", starting with a letter or digit.`,
		)
	}
	return normalized
}
