/**
 * Oracle suite for `src/names.ts`: server name validation, account name
 * validation, and REPL JS-name normalization and collision-free assignment.
 *
 * This suite owns the public naming contracts used across the Declared Registry,
 * Credential Store, and REPL mount:
 * - `assertServerName(name)` accepts trimmed ASCII identifiers starting with a
 *   letter and containing only `[A-Za-z0-9_-]`, where every `-` joins two
 *   non-empty segments (no trailing `-`, no `--`).
 * - `assertAccountName(name)` normalizes trimmed input to lowercase, requires
 *   1..64 characters starting with `[a-z0-9]` and using `[a-z0-9._@-]`, and
 *   rejects keys present on `Object.prototype` (prototype-shadowing defense).
 * - `toJsName(name, kind)` maps a tool or server name to the JS identifier
 *   it has in the REPL (`mcpx.<server>.<tool>`); `assignJsNames(names)` makes
 *   those identifiers unique within a set (literal identifiers keep their name,
 *   the rest take ordered `_2`, `_3` suffixes), never assigns a reserved or
 *   `Object.prototype` key, and does not depend on input order.
 *
 * Authority: `GLOSSARY.md` (Account / Declared Registry), `docs/adr/0012-a-server-holds-named-accounts.md`,
 * and `src/names.ts` public API contract.
 *
 * Limits: Covers ASCII and representative Unicode/punctuation/whitespace inputs
 * within bounded lengths (up to 72 chars for account names, up to 24 chars for
 * server/tool names). Rejections are asserted by error code and the presence of
 * an `mcpx …` hint; message wording is not asserted. `assignJsNames` resolves in
 * default `sort()` code-unit order; a comparator `<=`/`>=` mutant is equivalent
 * on distinct strings.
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
	assignJsNames,
	isJsName,
	toJsName,
	type JsNameKind,
} from '../../src/names'

type NameOutcome =
	| { ok: true; value: string }
	| { ok: false; code: unknown; hinted: boolean }

/** Rejections are input errors that name their code and carry an `mcpx …` recovery hint. */
const SERVER_REJECTED: NameOutcome = {
	ok: false,
	code: 'INVALID_SERVER_NAME',
	hinted: true,
}
const ACCOUNT_REJECTED: NameOutcome = {
	ok: false,
	code: 'INVALID_ACCOUNT_NAME',
	hinted: true,
}

/** Observes a thrown value as a rejection outcome without trusting its shape. */
function rejection(error: unknown): NameOutcome {
	const body =
		error && typeof error === 'object' && 'body' in error
			? (error.body as { code?: unknown; hint?: unknown } | undefined)
			: undefined
	return {
		ok: false,
		code: body?.code,
		hinted: typeof body?.hint === 'string' && body.hint.startsWith('mcpx '),
	}
}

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
	if (trimmed.length === 0) return SERVER_REJECTED
	const first = trimmed[0]
	if (!first || !isAsciiLetter(first)) return SERVER_REJECTED
	for (let i = 1; i < trimmed.length; i += 1) {
		const ch = trimmed[i]
		if (!ch || !isServerChar(ch)) return SERVER_REJECTED
		if (ch === '-' && (i === trimmed.length - 1 || trimmed[i + 1] === '-'))
			return SERVER_REJECTED
	}
	return { ok: true, value: trimmed }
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
	if (normalized.length < 1 || normalized.length > 64) return ACCOUNT_REJECTED
	const first = normalized[0]
	if (!first || !isAsciiLowerOrDigit(first)) return ACCOUNT_REJECTED
	for (let i = 1; i < normalized.length; i += 1) {
		const ch = normalized[i]
		if (!ch || !isAccountChar(ch)) return ACCOUNT_REJECTED
	}
	if (PROTOTYPE_KEYS.has(normalized)) return ACCOUNT_REJECTED
	return { ok: true, value: normalized }
}

/**
 * Independent reference model for `toJsName`, one UTF-16 code unit at a time.
 * Tool: every unit outside `[A-Za-z0-9_$]` becomes `_`; an empty result or
 * one starting with a digit gets `t_`. Server: every unit outside
 * `[A-Za-z0-9_]` becomes `_`; a leading ASCII letter is lower-cased, anything
 * else gets `s_`; the key is cut to 48 units.
 */
function expectedJsName(raw: string, kind: JsNameKind): string {
	let out = ''
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!
		const keep =
			isAsciiLetter(ch) ||
			ASCII_DIGITS.includes(ch) ||
			ch === '_' ||
			(kind === 'tool' && ch === '$')
		out += keep ? ch : '_'
	}
	if (kind === 'tool')
		return out === '' || ASCII_DIGITS.includes(out[0]!) ? `t_${out}` : out
	const head = out[0]
	out =
		head !== undefined && isAsciiLetter(head)
			? head.toLowerCase() + out.slice(1)
			: `s_${out}`
	return out.slice(0, 48)
}

/** Independent model of the two JS grammars the REPL accepts. */
function expectedValidJs(name: string, kind: JsNameKind): boolean {
	if (kind === 'server') {
		if (name.length < 1 || name.length > 48) return false
		if (!ASCII_LOWER.includes(name[0]!)) return false
		return [...name].every(
			(ch) => isAsciiLetter(ch) || ASCII_DIGITS.includes(ch) || ch === '_',
		)
	}
	const head = name[0]
	if (!head || !(isAsciiLetter(head) || head === '_' || head === '$'))
		return false
	return [...name].every(
		(ch) =>
			isAsciiLetter(ch) ||
			ASCII_DIGITS.includes(ch) ||
			ch === '_' ||
			ch === '$',
	)
}

/**
 * Independent reference model for `assignJsNames`: distinct names in
 * code-unit order; names that already are their own free JS name claim
 * themselves first; every other name takes its base or the first free
 * `_2`, `_3`, … (server keys cut so base + suffix fits 48 units).
 */
function expectedAssign(
	names: readonly string[],
	kind: JsNameKind,
	reserved: readonly string[],
): [string, string][] {
	const unique = [...new Set(names)].sort((a, b) =>
		a < b ? -1 : a > b ? 1 : 0,
	)
	const taken = new Set<string>()
	const isFree = (candidate: string) =>
		!taken.has(candidate) &&
		!reserved.includes(candidate) &&
		!PROTOTYPE_KEYS.has(candidate)
	const out = new Map<string, string>()
	for (const name of unique)
		if (expectedJsName(name, kind) === name && isFree(name)) {
			taken.add(name)
			out.set(name, name)
		}
	for (const name of unique) {
		if (out.has(name)) continue
		const base = expectedJsName(name, kind)
		let n = 1
		let candidate = base
		while (!isFree(candidate)) {
			n += 1
			const suffix = `_${n}`
			candidate =
				(kind === 'server' ? base.slice(0, 48 - suffix.length) : base) + suffix
		}
		taken.add(candidate)
		out.set(name, candidate)
	}
	return unique.map((name) => [name, out.get(name)!])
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
			'assertServerName accepts iff trimmed input starts with an ASCII letter, contains only [A-Za-z0-9_-], and has no trailing or doubled "-" returning the trimmed string; otherwise it throws an INVALID_SERVER_NAME input error with an `mcpx …` hint.',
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
		} catch (error) {
			observe('outcome', rejection(error))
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
			'assertAccountName trims and lowercases input, accepts iff length is 1..64, first char is [a-z0-9], remaining chars are [a-z0-9._@-], and the result does not shadow any Object.prototype key; rejections are INVALID_ACCOUNT_NAME input errors with an `mcpx …` hint.',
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
		} catch (error) {
			observe('outcome', rejection(error))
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
// Property 3: REPL JS names — normalization, uniqueness and order independence
// ---------------------------------------------------------------------------

type JsCase = { kind: JsNameKind; names: string[] }
type JsObserved = {
	normalized: string[]
	assigned: [string, string][]
	valid: boolean
	injective: boolean
	orderIndependent: boolean
}

const RESERVED_SERVER_KEYS = ['fs']

const jsNameArb = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.string({
			unit: fc.constantFrom('a', 'A', '0', '_', '-', '.', '$', ' ', '/', 'é'),
			minLength: 0,
			maxLength: 12,
		}),
	},
	{
		weight: 2,
		arbitrary: fc.constantFrom(
			'',
			'-',
			'get-user',
			'get_user',
			'get.user',
			'get_user_2',
			'2fa',
			't_2fa',
			'fs',
			'fs_2',
			'constructor',
			'__proto__',
			'Sentry',
			'sentry',
			`${'a'.repeat(47)}-x`,
			`${'a'.repeat(47)}_y`,
			'a'.repeat(49),
		),
	},
)

const jsCaseArb: fc.Arbitrary<JsCase> = fc.record({
	kind: fc.constantFrom<JsNameKind>('tool', 'server'),
	names: fc.array(jsNameArb, { minLength: 0, maxLength: 6 }),
})

const jsConstructed: ConstructedHistory<JsCase>[] = [
	{
		name: 'tool-collision-literal-wins',
		enters: ['collision', 'literal-kept'],
		build: () => ({
			kind: 'tool',
			names: ['get-user', 'get_user', 'get.user'],
		}),
	},
	{
		name: 'suffix-taken-by-literal',
		enters: ['collision', 'literal-kept'],
		build: () => ({
			kind: 'tool',
			names: ['get-user', 'get_user', 'get_user_2'],
		}),
	},
	{
		name: 'digit-and-empty',
		enters: ['prefixed'],
		build: () => ({ kind: 'tool', names: ['2fa', '', 't_2fa'] }),
	},
	{
		name: 'reserved-and-prototype-servers',
		enters: ['reserved', 'collision'],
		build: () => ({ kind: 'server', names: ['fs', 'constructor', 'fs_2'] }),
	},
	{
		name: 'long-server-keys',
		enters: ['truncated', 'collision'],
		build: () => ({
			kind: 'server',
			names: [`${'a'.repeat(47)}-x`, `${'a'.repeat(47)}_y`, 'a'.repeat(49)],
		}),
	},
	{
		name: 'case-folded-server',
		enters: ['collision', 'literal-kept'],
		build: () => ({ kind: 'server', names: ['Sentry', 'sentry'] }),
	},
]

oracleProperty<JsCase, JsObserved>({
	id: 'names.js-name-assignment',
	owns: [
		'src/names.ts#toJsName',
		'src/names.ts#isJsName',
		'src/names.ts#assignJsNames',
	],
	law: {
		statement:
			'toJsName maps each code unit outside the kind alphabet to "_" (tool: t_ before an empty or digit-leading result; server: lower-cased leading letter or s_, at most 48 units); assignJsNames gives every distinct name exactly one valid JS name of its kind, never a reserved or Object.prototype key, keeps names that already are free JS names, resolves the rest in code-unit order with the first free _2, _3, … suffix, is injective and independent of input order.',
		authority:
			'src/names.ts public contract; argc-repl dynamic module grammar (module key /^[a-z][A-Za-z0-9_]{0,47}$/, export path identifiers); `mcpx.fs` is a static module',
		limits:
			'Up to 6 names of up to 12 units over ASCII, punctuation and one non-ASCII letter, plus 49-unit server names; reserved set fixed to ["fs"] for servers.',
	},
	histories: {
		arbitrary: jsCaseArb,
		runs: 300,
		fixedSeeds: [42, 1337],
		states: ['collision', 'literal-kept', 'prefixed', 'reserved', 'truncated'],
		constructed: jsConstructed,
	},
	model: ({ kind, names }) => ({
		normalized: names.map((name) => expectedJsName(name, kind)),
		assigned: expectedAssign(
			names,
			kind,
			kind === 'server' ? RESERVED_SERVER_KEYS : [],
		),
		valid: true,
		injective: true,
		orderIndependent: true,
	}),
	reached: ({ kind, names }) => {
		const states: string[] = []
		const reserved = kind === 'server' ? RESERVED_SERVER_KEYS : []
		const assigned = expectedAssign(names, kind, reserved)
		if (assigned.some(([name, js]) => js !== expectedJsName(name, kind)))
			states.push('collision')
		if (assigned.some(([name, js]) => name === js)) states.push('literal-kept')
		if (
			kind === 'tool' &&
			names.some(
				(name) =>
					expectedJsName(name, kind).startsWith('t_') && !name.startsWith('t_'),
			)
		)
			states.push('prefixed')
		if (
			names.some((name) => reserved.includes(name) || PROTOTYPE_KEYS.has(name))
		)
			states.push('reserved')
		if (kind === 'server' && names.some((name) => name.length > 48))
			states.push('truncated')
		return states
	},
	driver: ({ kind, names }, observe) => {
		const reserved = kind === 'server' ? RESERVED_SERVER_KEYS : []
		// A throw is an observation: every law below then judges it.
		const attempt = <T>(work: () => T): T | { threw: string } => {
			try {
				return work()
			} catch (error) {
				return { threw: String(error) }
			}
		}
		observe(
			'normalized',
			names.map((name) => attempt(() => toJsName(name, kind))),
		)
		const forward = attempt(() => assignJsNames(names, { kind, reserved }))
		const backward = attempt(() =>
			assignJsNames([...names].reverse(), { kind, reserved }),
		)
		if (!(forward instanceof Map) || !(backward instanceof Map)) {
			for (const checkpoint of [
				'assigned',
				'valid',
				'injective',
				'orderIndependent',
			])
				observe(checkpoint, { forward, backward })
			return
		}
		const entries = [...forward.entries()].sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		)
		observe('assigned', entries)
		const values = entries.map(([, js]) => js)
		observe(
			'valid',
			values.every(
				(js) =>
					typeof js === 'string' &&
					isJsName(js, kind) &&
					expectedValidJs(js, kind) &&
					!reserved.includes(js) &&
					!PROTOTYPE_KEYS.has(js),
			) && names.every((name) => forward.has(name)),
		)
		observe('injective', new Set(values).size === values.length)
		observe(
			'orderIndependent',
			entries.every(([name, js]) => backward.get(name) === js) &&
				backward.size === forward.size,
		)
	},
	check: (_case, observations: readonly Observation[], expected) => {
		const get = (checkpoint: string) =>
			observations.find((o) => o.checkpoint === checkpoint)?.value
		return (
			differs(
				'normalized',
				'js normalization',
				get('normalized'),
				expected.normalized,
				'toJsName diverged from the per-unit mapping',
			) ??
			differs(
				'valid',
				'js validity',
				get('valid'),
				expected.valid,
				'an assigned name is not a valid, free JS name of its kind',
			) ??
			differs(
				'injective',
				'js uniqueness',
				get('injective'),
				expected.injective,
				'two names share one JS name',
			) ??
			differs(
				'orderIndependent',
				'js determinism',
				get('orderIndependent'),
				expected.orderIndependent,
				'the assignment depends on input order',
			) ??
			differs(
				'assigned',
				'js assignment',
				get('assigned'),
				expected.assigned,
				'assignJsNames diverged from literal-first, ordered suffix assignment',
			) ??
			pass
		)
	},
	calibrations: [
		{
			name: 'suffix-steals-literal',
			law: 'js assignment',
			difference: 'literal-first',
			history: { constructed: 'tool-collision-literal-wins' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'assigned'
						? {
								...o,
								value: [
									['get-user', 'get_user'],
									['get.user', 'get_user_3'],
									['get_user', 'get_user_2'],
								],
							}
						: o,
				),
		},
		{
			name: 'reserved-key-assigned',
			law: 'js validity',
			difference: 'not a valid, free JS name',
			history: { constructed: 'reserved-and-prototype-servers' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'valid' ? { ...o, value: false } : o,
				),
		},
		{
			name: 'duplicate-js-name',
			law: 'js uniqueness',
			difference: 'share one JS name',
			history: { constructed: 'long-server-keys' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'injective' ? { ...o, value: false } : o,
				),
		},
	],
})
