// `tool.search`'s query language (shared with tap's `lib.search`):
// space-separated AND keywords over identifier-normalized text, or a
// smart-case regex when the query carries regex metacharacters (`/…/flags`
// for explicit flags).
import { inputError } from '@celados/argc'

const MAX_QUERY_LENGTH = 256
const EXPLICIT_REGEX_RE = /^\/(.+)\/([a-z]*)$/
const IMPLICIT_REGEX_META_RE = /[|^$*+?()[\]\\]/
const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 's', 'u'])

type SearchQuery =
	| { mode: 'regex'; regex: RegExp }
	| { mode: 'tokens'; tokens: readonly string[] }

/**
 * Split camelCase / PascalCase / snake_case / kebab-case / dotted / slashed
 * identifiers into lowercase words, so `list_issues`, `listIssues` and
 * `list issues` all match the same tool.
 */
function normalizeIdentifierText(text: string): string {
	return text
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.replace(/[_\-/.:]+/g, ' ')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim()
}

function invalid(message: string): never {
	throw inputError('INVALID_QUERY', message, {
		hint: `mcpx tool.search "{ q: 'list issues' }"`,
	})
}

function regex(pattern: string, flags: string, raw: string): SearchQuery {
	try {
		return { mode: 'regex', regex: new RegExp(pattern, flags) }
	} catch (error) {
		return invalid(
			`Invalid regular expression "${raw}": ${(error as Error).message}. Escape regex characters with \\ or use plain keywords.`,
		)
	}
}

export function compileSearchQuery(rawQuery: string): SearchQuery {
	const trimmed = rawQuery.trim()
	if (!trimmed) invalid('Search query `q` must not be empty.')
	if (trimmed.length > MAX_QUERY_LENGTH)
		invalid(
			`Search query \`q\` is too long (${trimmed.length} chars; max ${MAX_QUERY_LENGTH}).`,
		)
	const explicit = EXPLICIT_REGEX_RE.exec(trimmed)
	if (explicit) {
		const flags = explicit[2]!
		const seen = new Set<string>()
		for (const ch of flags) {
			if (!ALLOWED_REGEX_FLAGS.has(ch) || seen.has(ch))
				invalid(
					`Unsupported regex flag "${ch}" in "${trimmed}". Allowed flags: i, m, s, u.`,
				)
			seen.add(ch)
		}
		return regex(explicit[1]!, flags, trimmed)
	}
	// Smart-case: case-insensitive unless the query has an upper-case letter.
	if (IMPLICIT_REGEX_META_RE.test(trimmed))
		return regex(trimmed, /[A-Z]/.test(trimmed) ? '' : 'i', trimmed)
	const normalized = normalizeIdentifierText(trimmed)
	const words = normalized || trimmed.toLowerCase()
	return { mode: 'tokens', tokens: [...new Set(words.split(/\s+/))] }
}

/** Whether `text` matches: every token (normalized), or the regex on the raw text. */
export function matchesQuery(query: SearchQuery, text: string): boolean {
	if (query.mode === 'regex') return query.regex.test(text)
	const haystack = normalizeIdentifierText(text)
	return query.tokens.every((token) => haystack.includes(token))
}
