/**
 * Oracle suite for `src/names.ts`: server name validation, account name
 * validation, CLI command-name normalization, and tool-to-command collision
 * detection.
 *
 * This suite owns the public naming contracts used across the Declared Registry,
 * Credential Store, and CLI router:
 * - `assertServerName(name)` accepts trimmed ASCII identifiers starting with a
 *   letter and containing only `[A-Za-z0-9_-]`, where every `-` joins two
 *   non-empty segments (no trailing `-`, no `--`): the name must be a valid
 *   argc command key, or the whole CLI router fails to build.
 * - `assertAccountName(name)` normalizes trimmed input to lowercase, requires
 *   1..64 characters starting with `[a-z0-9]` and using `[a-z0-9._@-]`, and
 *   rejects keys present on `Object.prototype` (prototype-shadowing defense).
 * - `toCommandName(toolName)` produces a canonical non-empty lowercase CLI
 *   command slug (falling back to `'tool'` when no `[a-z0-9_-]` survives,
 *   prefixing `t_` when the slug starts with a digit), is idempotent
 *   (`toCommandName(toCommandName(x)) === toCommandName(x)`), and always
 *   yields a valid argc command key.
 * - `assignCommandNames(toolNames)` maps every input tool name to its canonical
 *   command name, allows identical duplicate tool names idempotently, and MUST
 *   reject any two distinct tool names that normalize to the same command name
 *   (including when one of them is the empty string `""` normalizing to `'tool'`).
 *
 * Authority: `GLOSSARY.md` (Account / Declared Registry), `docs/adr/0012-a-server-holds-named-accounts.md`,
 * and `src/names.ts` public API contract.
 *
 * Limits: Covers ASCII and representative Unicode/punctuation/whitespace inputs
 * within bounded lengths (up to 72 chars for account names, up to 24 chars for
 * server/tool names). Error message wording is not asserted beyond throwing an
 * Error on invalid input.
 */
import {
	differs,
	oracleProperty,
	pass,
	violation,
	type ConstructedHistory,
	type Observation,
} from '@tanstack/oracles'
import fc from 'fast-check'

import {
	assertAccountName,
	assertServerName,
	assignCommandNames,
	toCommandName,
} from '../../src/names'

type NameOutcome = { ok: true; value: string } | { ok: false }
type AssignOutcome = { ok: true; entries: [string, string][] } | { ok: false }

const ASCII_LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const ASCII_LOWER = 'abcdefghijklmnopqrstuvwxyz'
const ASCII_DIGITS = '0123456789'

function isAsciiLetter(ch: string): boolean {
	return ASCII_LETTERS.includes(ch)
}

function isAsciiLowerOrDigit(ch: string): boolean {
	return ASCII_LOWER.includes(ch) || ASCII_DIGITS.includes(ch)
}

function isServerChar(ch: string): boolean {
	return (
		isAsciiLetter(ch) || ASCII_DIGITS.includes(ch) || ch === '_' || ch === '-'
	)
}

function isAccountChar(ch: string): boolean {
	return (
		isAsciiLowerOrDigit(ch) ||
		ch === '.' ||
		ch === '_' ||
		ch === '@' ||
		ch === '-'
	)
}

/**
 * Independent reference model for `assertServerName`.
 * Avoids regexes: checks trimmed characters explicitly against the allowed set,
 * and requires every `-` to sit between two non-dash characters.
 */
function expectedServerName(raw: string): NameOutcome {
	const trimmed = raw.trim()
	if (trimmed.length === 0) return { ok: false }
	const first = trimmed[0]
	if (!first || !isAsciiLetter(first)) return { ok: false }
	for (let i = 1; i < trimmed.length; i += 1) {
		const ch = trimmed[i]
		if (!ch || !isServerChar(ch)) return { ok: false }
		if (ch === '-' && (i === trimmed.length - 1 || trimmed[i + 1] === '-'))
			return { ok: false }
	}
	return { ok: true, value: trimmed }
}

/**
 * Independent model of argc's command-key grammar (`@celados/argc`
 * `COMMAND_KEY_BODY_RE`): a head char `[A-Za-z_$]`, then `-`-joined non-empty
 * segments of `[A-Za-z0-9_$]`.
 */
function isArgcCommandKey(key: string): boolean {
	const isBodyChar = (ch: string) =>
		isAsciiLetter(ch) || ASCII_DIGITS.includes(ch) || ch === '_' || ch === '$'
	const head = key[0]
	if (!head || !(isAsciiLetter(head) || head === '_' || head === '$'))
		return false
	return key
		.split('-')
		.every((segment) => segment.length > 0 && [...segment].every(isBodyChar))
}

/**
 * Independent reference model for `assertAccountName`.
 * Normalizes by trim + lowercase, enforces 1..64 length, leading alnum,
 * allowed character set, and excludes any key reachable on `Object.prototype`.
 */
const PROTOTYPE_KEYS = new Set<string>([
	...Object.getOwnPropertyNames(Object.prototype),
	'__proto__',
])

function expectedAccountName(raw: string): NameOutcome {
	const normalized = raw.trim().toLowerCase()
	if (normalized.length < 1 || normalized.length > 64) return { ok: false }
	const first = normalized[0]
	if (!first || !isAsciiLowerOrDigit(first)) return { ok: false }
	for (let i = 1; i < normalized.length; i += 1) {
		const ch = normalized[i]
		if (!ch || !isAccountChar(ch)) return { ok: false }
	}
	if (PROTOTYPE_KEYS.has(normalized)) return { ok: false }
	return { ok: true, value: normalized }
}

/**
 * Independent character-by-character reference model for `toCommandName`.
 * Scans lowercase characters: keeps `[a-z0-9_-]`, collapses any non-matching
 * run or consecutive hyphens into a single `-`, strips leading/trailing `-`,
 * and falls back to `'tool'` when empty.
 */
function expectedCommandName(raw: string): string {
	const slug = commandSlug(raw)
	if (slug.length === 0) return 'tool'
	return ASCII_DIGITS.includes(slug[0]!) ? `t_${slug}` : slug
}

function commandSlug(raw: string): string {
	const lower = raw.trim().toLowerCase()
	const out: string[] = []
	let pendingDash = false
	for (const ch of lower) {
		if (isAsciiLowerOrDigit(ch) || ch === '_') {
			if (pendingDash && out.length > 0) out.push('-')
			pendingDash = false
			out.push(ch)
		} else {
			// Either '-' or any separator/non-ASCII char collapses into a single dash.
			pendingDash = true
		}
	}
	return out.join('')
}

/**
 * Independent reference model for `assignCommandNames`.
 * Uses `Map.has` (not truthiness) to detect collisions between distinct tool
 * names that normalize to the same CLI command, while allowing exact duplicate
 * tool names.
 */
function expectedAssignCommandNames(
	toolNames: readonly string[],
): AssignOutcome {
	const ownerByCommand = new Map<string, string>()
	const assigned = new Map<string, string>()
	for (const name of toolNames) {
		const cmd = expectedCommandName(name)
		if (ownerByCommand.has(cmd)) {
			const owner = ownerByCommand.get(cmd)
			if (owner !== name) return { ok: false }
		} else {
			ownerByCommand.set(cmd, name)
		}
		assigned.set(name, cmd)
	}
	return { ok: true, entries: [...assigned.entries()] }
}

// ---------------------------------------------------------------------------
// Property 1: Server name validation
// ---------------------------------------------------------------------------

const serverNameArb = fc.string({
	unit: fc.constantFrom(
		'a',
		'b',
		'Z',
		'0',
		'9',
		'_',
		'-',
		' ',
		'\t',
		'.',
		'/',
		'@',
		'!',
	),
	minLength: 0,
	maxLength: 16,
})

const serverConstructed: ConstructedHistory<string>[] = [
	{
		name: 'valid-trimmed',
		enters: ['valid', 'trimmed'],
		build: () => '  a_Z-09  ',
	},
	{ name: 'empty', enters: ['empty'], build: () => '' },
	{ name: 'leading-digit', enters: ['leading-digit'], build: () => '9ab' },
	{ name: 'invalid-char', enters: ['invalid-char'], build: () => 'a.b' },
	{ name: 'trailing-dash', enters: ['dangling-dash'], build: () => 'ab-' },
	{ name: 'double-dash', enters: ['dangling-dash'], build: () => 'a--b' },
	{ name: 'inner-dash', enters: ['valid'], build: () => 'a-Z_b' },
]

oracleProperty<string, NameOutcome>({
	id: 'names.assert-server-name',
	owns: ['src/names.ts#assertServerName'],
	law: {
		statement:
			'assertServerName accepts iff trimmed input starts with an ASCII letter, contains only [A-Za-z0-9_-], and has no trailing or doubled "-" (a valid argc command key), returning the trimmed string and throwing otherwise.',
		authority: 'GLOSSARY.md (Declared Registry) & src/names.ts public contract',
		limits:
			'Covers ASCII identifiers and boundary punctuation/whitespace up to length 16.',
	},
	histories: {
		arbitrary: serverNameArb,
		runs: 200,
		fixedSeeds: [42, 1337],
		states: [
			'valid',
			'trimmed',
			'empty',
			'leading-digit',
			'invalid-char',
			'dangling-dash',
		],
		constructed: serverConstructed,
	},
	model: (name) => expectedServerName(name),
	reached: (name) => {
		const states: string[] = []
		const trimmed = name.trim()
		if (trimmed.length === 0) {
			states.push('empty')
		} else {
			if (trimmed !== name) states.push('trimmed')
			if (ASCII_DIGITS.includes(trimmed[0] ?? '')) states.push('leading-digit')
			const res = expectedServerName(name)
			const charsOk = [...trimmed].every(isServerChar)
			if (res.ok) states.push('valid')
			else if (isAsciiLetter(trimmed[0] ?? '') && !charsOk)
				states.push('invalid-char')
			else if (isAsciiLetter(trimmed[0] ?? '') && charsOk)
				states.push('dangling-dash')
		}
		return states
	},
	driver: (name, observe) => {
		try {
			observe('outcome', {
				ok: true,
				value: assertServerName(name),
			} satisfies NameOutcome)
		} catch {
			observe('outcome', { ok: false } satisfies NameOutcome)
		}
	},
	check: (_name, observations: readonly Observation[], expected) => {
		const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
		return (
			differs(
				'outcome',
				'server name validation',
				actual,
				expected,
				'assertServerName acceptance or trimmed value diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'accepts-leading-digit',
			law: 'server name validation',
			difference: 'diverged from contract',
			history: { constructed: 'leading-digit' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'outcome'
						? { ...o, value: { ok: true, value: '9server' } }
						: o,
				),
		},
		{
			name: 'accepts-trailing-dash',
			law: 'server name validation',
			difference: 'diverged from contract',
			history: { constructed: 'trailing-dash' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'outcome'
						? { ...o, value: { ok: true, value: 'ab-' } }
						: o,
				),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 2: Account name validation & prototype-shadowing defense
// ---------------------------------------------------------------------------

const accountNameArb = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.string({
			unit: fc.constantFrom('a', 'Z', '0', '.', '_', '@', '-', ' ', '/', '!'),
			minLength: 0,
			maxLength: 70,
		}),
	},
	{
		weight: 2,
		arbitrary: fc.constantFrom(
			'toString',
			'TOSTRING',
			'constructor',
			'CONSTRUCTOR',
			'valueOf',
			'hasOwnProperty',
			'__proto__',
			'  Work@Example.com  ',
			'a'.repeat(64),
			'a'.repeat(65),
			'.dot',
			'-dash',
			'',
			'   ',
		),
	},
)

const accountConstructed: ConstructedHistory<string>[] = [
	{
		name: 'valid-mixed-case',
		enters: ['valid', 'lowercased'],
		build: () => '  Work@Example.com  ',
	},
	{
		name: 'exact-max-64',
		enters: ['valid', 'max-length-64'],
		build: () => 'a'.repeat(64),
	},
	{
		name: 'over-max-65',
		enters: ['over-max-length'],
		build: () => 'a'.repeat(65),
	},
	{
		name: 'prototype-key',
		enters: ['prototype-shadow'],
		build: () => 'constructor',
	},
	{
		name: 'prototype-key-upper',
		enters: ['prototype-shadow', 'lowercased'],
		build: () => 'CONSTRUCTOR',
	},
	{
		name: 'leading-punctuation',
		enters: ['leading-punctuation'],
		build: () => '.dot',
	},
]

oracleProperty<string, NameOutcome>({
	id: 'names.assert-account-name',
	owns: ['src/names.ts#assertAccountName'],
	law: {
		statement:
			'assertAccountName trims and lowercases input, accepts iff length is 1..64, first char is [a-z0-9], remaining chars are [a-z0-9._@-], and the result does not shadow any Object.prototype key.',
		authority:
			'docs/adr/0012-a-server-holds-named-accounts.md & src/names.ts public contract',
		limits:
			'Covers ASCII characters and prototype keys up to length 70; error message text is not asserted.',
	},
	histories: {
		arbitrary: accountNameArb,
		runs: 250,
		fixedSeeds: [42, 1337],
		states: [
			'valid',
			'lowercased',
			'max-length-64',
			'over-max-length',
			'prototype-shadow',
			'leading-punctuation',
		],
		constructed: accountConstructed,
	},
	model: (name) => expectedAccountName(name),
	reached: (name) => {
		const states: string[] = []
		const trimmed = name.trim()
		const lower = trimmed.toLowerCase()
		if (trimmed !== lower) states.push('lowercased')
		if (lower.length === 64 && expectedAccountName(name).ok)
			states.push('max-length-64')
		if (lower.length > 64) states.push('over-max-length')
		if (PROTOTYPE_KEYS.has(lower)) states.push('prototype-shadow')
		if (
			lower.length > 0 &&
			!isAsciiLowerOrDigit(lower[0] ?? '') &&
			isAccountChar(lower[0] ?? '')
		) {
			states.push('leading-punctuation')
		}
		if (expectedAccountName(name).ok) states.push('valid')
		return states
	},
	driver: (name, observe) => {
		try {
			observe('outcome', {
				ok: true,
				value: assertAccountName(name),
			} satisfies NameOutcome)
		} catch {
			observe('outcome', { ok: false } satisfies NameOutcome)
		}
	},
	check: (_name, observations: readonly Observation[], expected) => {
		const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
		return (
			differs(
				'outcome',
				'account name validation',
				actual,
				expected,
				'assertAccountName acceptance or normalization diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'allows-prototype-key',
			law: 'account name validation',
			difference: 'diverged from contract',
			history: { constructed: 'prototype-key' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'outcome'
						? { ...o, value: { ok: true, value: 'constructor' } }
						: o,
				),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 3: Command name normalization, idempotency, and collision detection
// ---------------------------------------------------------------------------

const toolNameArb = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.string({
			unit: fc.constantFrom('a', 'A', '0', '_', '-', ' ', '.', '/', ':', '!'),
			minLength: 0,
			maxLength: 14,
		}),
	},
	{
		weight: 2,
		arbitrary: fc.constantFrom(
			'',
			'   ',
			'---',
			'tool',
			'Tool',
			'get_user',
			'get-user',
			'get.user',
			'get/user',
			'a--b',
			'-lead-trail-',
			'  --Get::User--  ',
			'list_items',
			'2fa_verify',
			'1password_get',
			'9',
			't_9',
		),
	},
)

const toolListArb = fc.array(toolNameArb, { minLength: 0, maxLength: 6 })

const toolListConstructed: ConstructedHistory<string[]>[] = [
	{ name: 'empty-list', enters: ['empty-list'], build: () => [] },
	{
		name: 'fallback-empty-string-collides-with-tool',
		enters: ['fallback-tool', 'collision-with-empty'],
		build: () => ['', 'tool'],
	},
	{
		name: 'distinct-punctuation-collision',
		enters: ['collision'],
		build: () => ['get.user', 'get/user'],
	},
	{
		name: 'exact-duplicate-idempotent',
		enters: ['exact-duplicate', 'accepted'],
		build: () => ['get_user', 'get_user'],
	},
	{
		name: 'leading-digit-prefixed',
		enters: ['digit-prefixed', 'accepted'],
		build: () => ['2fa_verify', '1password_get'],
	},
	{
		name: 'prefixed-collides-with-literal',
		enters: ['digit-prefixed', 'collision'],
		build: () => ['9', 't_9'],
	},
	{
		name: 'hyphen-collapse-and-trim',
		enters: ['accepted', 'hyphen-normalized'],
		build: () => ['  --Get::User--  ', 'list_items'],
	},
]

oracleProperty<
	string[],
	{
		normalized: string[]
		idempotent: boolean[]
		argcKeys: boolean[]
		assignment: AssignOutcome
	}
>({
	id: 'names.command-normalization-and-assignment',
	owns: ['src/names.ts#toCommandName', 'src/names.ts#assignCommandNames'],
	law: {
		statement:
			'toCommandName normalizes each tool name to its canonical non-empty lowercase slug (fallback "tool", "t_" before a leading digit), is idempotent and always yields a valid argc command key; assignCommandNames maps every tool name to toCommandName(toolName), permits exact duplicates, and throws whenever two distinct tool names map to the same command (including "" vs "tool").',
		authority: 'src/names.ts public contract & CLI router uniqueness invariant',
		limits:
			'Covers tool name arrays up to length 6 over ASCII/punctuation/whitespace.',
	},
	histories: {
		arbitrary: toolListArb,
		runs: 250,
		fixedSeeds: [42, 1337],
		states: [
			'empty-list',
			'fallback-tool',
			'collision-with-empty',
			'collision',
			'exact-duplicate',
			'accepted',
			'hyphen-normalized',
			'digit-prefixed',
		],
		constructed: toolListConstructed,
	},
	model: (toolNames) => ({
		normalized: toolNames.map((t) => expectedCommandName(t)),
		idempotent: toolNames.map(() => true),
		argcKeys: toolNames.map(() => true),
		assignment: expectedAssignCommandNames(toolNames),
	}),
	reached: (toolNames) => {
		const states: string[] = []
		if (toolNames.length === 0) states.push('empty-list')
		const cmds = toolNames.map((t) => expectedCommandName(t))
		if (
			toolNames.some(
				(t, i) => cmds[i] === 'tool' && t.trim().toLowerCase() !== 'tool',
			)
		) {
			states.push('fallback-tool')
		}
		if (
			toolNames.some((t) => t === '') &&
			toolNames.some((t) => t !== '' && expectedCommandName(t) === 'tool')
		) {
			states.push('collision-with-empty')
		}
		if (new Set(toolNames).size < toolNames.length)
			states.push('exact-duplicate')
		if (toolNames.some((t) => ASCII_DIGITS.includes(commandSlug(t)[0] ?? '')))
			states.push('digit-prefixed')
		if (
			toolNames.some(
				(t) =>
					t.includes('--') ||
					t.startsWith('-') ||
					t.endsWith('-') ||
					t.includes('::'),
			)
		) {
			states.push('hyphen-normalized')
		}
		const res = expectedAssignCommandNames(toolNames)
		if (res.ok) states.push('accepted')
		else states.push('collision')
		return states
	},
	driver: (toolNames, observe) => {
		const normalized = toolNames.map((t) => toCommandName(t))
		const idempotent = normalized.map((c) =>
			typeof c === 'string' ? toCommandName(c) === c : false,
		)
		observe('normalized', normalized)
		observe('idempotent', idempotent)
		observe(
			'argcKeys',
			normalized.map((c) => typeof c === 'string' && isArgcCommandKey(c)),
		)
		try {
			const map = assignCommandNames(toolNames)
			observe('assignment', {
				ok: true,
				entries: [...map.entries()],
			} satisfies AssignOutcome)
		} catch {
			observe('assignment', { ok: false } satisfies AssignOutcome)
		}
	},
	check: (_toolNames, observations: readonly Observation[], expected) => {
		const norm = observations.find((o) => o.checkpoint === 'normalized')?.value
		const normDiff = differs(
			'normalized',
			'command normalization',
			norm,
			expected.normalized,
			'toCommandName output diverged from canonical slug contract',
		)
		if (normDiff) return normDiff

		const idem = observations.find((o) => o.checkpoint === 'idempotent')?.value
		const idemDiff = differs(
			'idempotent',
			'command normalization',
			idem,
			expected.idempotent,
			'toCommandName is not idempotent',
		)
		if (idemDiff) return idemDiff

		const keys = observations.find((o) => o.checkpoint === 'argcKeys')?.value
		const keysDiff = differs(
			'argcKeys',
			'command key validity',
			keys,
			expected.argcKeys,
			'toCommandName produced a key argc rejects',
		)
		if (keysDiff) return keysDiff

		const actualAssign = observations.find(
			(o) => o.checkpoint === 'assignment',
		)?.value
		return (
			differs(
				'assignment',
				'command assignment',
				actualAssign,
				expected.assignment,
				'assignCommandNames collision detection or mapping diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'misses-empty-string-collision-with-tool',
			law: 'command assignment',
			difference: 'collision detection or mapping diverged',
			history: { constructed: 'fallback-empty-string-collides-with-tool' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'assignment'
						? {
								...o,
								value: {
									ok: true,
									entries: [
										['', 'tool'],
										['tool', 'tool'],
									],
								},
							}
						: o,
				),
		},
		{
			name: 'emits-invalid-argc-key',
			law: 'command key validity',
			difference: 'argc rejects',
			history: { constructed: 'leading-digit-prefixed' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'argcKeys' ? { ...o, value: [false, false] } : o,
				),
		},
		{
			name: 'breaks-idempotency-of-normalization',
			law: 'command normalization',
			difference: 'not idempotent',
			history: { constructed: 'hyphen-collapse-and-trim' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'idempotent' ? { ...o, value: [false, true] } : o,
				),
		},
	],
})
