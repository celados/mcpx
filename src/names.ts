import { inputError } from '@celados/argc'

/**
 * A server name is the registry key users type: a letter, then letters,
 * digits or `_`, with single `-` only between them. Its REPL spelling is
 * `toJsName(name, 'server')`.
 */
const SERVER_NAME_RE = /^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*$/i

/** Whether `name` is a valid server name. */
function isServerName(name: string): boolean {
	return SERVER_NAME_RE.test(name)
}

export function assertServerName(name: string): string {
	const trimmed = name.trim()
	if (!isServerName(trimmed)) {
		throw inputError(
			'INVALID_SERVER_NAME',
			`Invalid server name "${name}": start with a letter, then letters, digits or "_", with single "-" only between them (no trailing or doubled "-").`,
			{ hint: `mcpx server.add "{ server: 'my-server', url: '<url>' }"` },
		)
	}
	return trimmed
}

/** A guest property name: what `mcpx.<server>.<tool>` can spell. */
const JS_IDENT_RE = /^[A-Za-z_$][\w$]*$/
/** A REPL module key (`mcpx.<server>`): argc-repl's dynamic module grammar. */
const MODULE_KEY_RE = /^[a-z][A-Za-z0-9_]{0,47}$/
const MODULE_KEY_MAX = 48

export type JsNameKind = 'server' | 'tool'

/**
 * The JS identifier a name reads as in the REPL, before collisions: every
 * character outside the kind's alphabet becomes `_`; a tool that would start
 * with a digit gets `t_`; a server key starts lower-case (`s_` before a
 * non-letter) and is at most 48 characters.
 */
export function toJsName(name: string, kind: JsNameKind = 'tool'): string {
	if (kind === 'tool') {
		const mapped = name.replace(/[^A-Za-z0-9_$]/g, '_')
		return mapped === '' || /^[0-9]/.test(mapped) ? `t_${mapped}` : mapped
	}
	let mapped = name.replace(/[^A-Za-z0-9_]/g, '_')
	mapped = /^[A-Za-z]/.test(mapped)
		? mapped[0]!.toLowerCase() + mapped.slice(1)
		: `s_${mapped}`
	return mapped.slice(0, MODULE_KEY_MAX)
}

/** Whether `name` is a valid JS name of its kind. */
export function isJsName(name: string, kind: JsNameKind = 'tool'): boolean {
	return (kind === 'tool' ? JS_IDENT_RE : MODULE_KEY_RE).test(name)
}

/**
 * Every name's JS identifier, unique within the set. A name that already is a
 * free identifier keeps itself; the rest, in code-unit order, take their
 * `toJsName` or the first free `_2`, `_3`, … suffix. Reserved names and
 * `Object.prototype` keys are never assigned. The result depends only on the
 * set of names, never on their order.
 */
export function assignJsNames(
	names: readonly string[],
	options: { kind?: JsNameKind; reserved?: Iterable<string> } = {},
): Map<string, string> {
	const kind = options.kind ?? 'tool'
	const reserved = new Set(options.reserved ?? [])
	const taken = new Set<string>()
	const free = (candidate: string) =>
		!taken.has(candidate) &&
		!reserved.has(candidate) &&
		!(candidate in Object.prototype)
	// Default sort is code-unit order, so the result ignores input order.
	const unique = [...new Set(names)].sort()
	const result = new Map<string, string>()
	for (const name of unique) {
		if (toJsName(name, kind) === name && free(name)) {
			taken.add(name)
			result.set(name, name)
		}
	}
	for (const name of unique) {
		if (result.has(name)) continue
		const base = toJsName(name, kind)
		let candidate = base
		for (let n = 2; !free(candidate); n++) {
			const suffix = `_${n}`
			candidate =
				(kind === 'server'
					? base.slice(0, MODULE_KEY_MAX - suffix.length)
					: base) + suffix
		}
		taken.add(candidate)
		result.set(name, candidate)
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
			{ hint: 'mcpx account.list' },
		)
	}
	return normalized
}
