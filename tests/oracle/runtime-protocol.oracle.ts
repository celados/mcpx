/**
 * Oracle suite for `src/runtime-protocol.ts`: connection handshake/single-operation
 * state machine (`RuntimeConnectionState`), intent frame validation (`parseRuntimeIntent`),
 * input frame validation (`isRuntimeInputFrame`), and handshake factory (`createHello`).
 *
 * This suite owns the wire trust boundary between CLI Adapter and MCP Runtime:
 * 1. `RuntimeConnectionState` is a 3-state machine (`awaiting-hello` -> `ready` -> `complete`):
 *    - In `awaiting-hello`: non-hello frames yield `handshake-required` without leaving
 *      `awaiting-hello`; hello with wrong `protocolVersion` yields `protocol-mismatch`
 *      and transitions to `complete`; valid hello with matching version yields `hello`
 *      and transitions to `ready`.
 *    - In `ready`: invalid intent frames yield `invalid-frame` without leaving `ready`;
 *      valid intent frames yield `{ kind: 'intent', intent }` and transition to `complete`.
 *    - In `complete`: every subsequent frame yields `connection-complete` forever.
 * 2. `parseRuntimeIntent` enforces exact/allowed keys, required fields, non-empty string
 *    constraints, and enum values for all 12 runtime operations, rejecting arrays,
 *    primitives, extra keys, empty strings, and invalid enums with `invalid-frame`.
 * 3. `isRuntimeInputFrame` accepts iff the value is a plain object with exact keys
 *    `kind`, `requestId`, `inputId`, `value`, where `kind === 'input'` and `requestId`
 *    and `inputId` are non-empty strings.
 *
 * Authority: `GLOSSARY.md` (CLI Adapter / Caller Input), `docs/adr/0001-mcpxd-is-the-user-local-mcp-runtime.md`,
 * and `src/runtime-protocol.ts` wire contract.
 *
 * Limits: Covers structured symbolic frames and targeted malformed mutations (missing key,
 * extra key, wrong type, empty string, wrong enum, array-as-object). Error message prose
 * is not asserted beyond the canonical `RuntimeErrorCode`.
 */
import {
	differs,
	oracleProperty,
	pass,
	type ConstructedHistory,
	type Observation,
} from '@tanstack/oracles'
import fc from 'fast-check'

import {
	createHello,
	DAEMON_PROTOCOL_VERSION,
	isRuntimeInputFrame,
	parseRuntimeIntent,
	RuntimeConnectionState,
	type RuntimeErrorCode,
} from '../../src/runtime-protocol'

// ---------------------------------------------------------------------------
// Symbolic frame grammar (shrink-safe, no .map without unmapper)
// ---------------------------------------------------------------------------

type ValidOp =
	| 'registrySnapshot'
	| 'status'
	| 'stop'
	| 'call'
	| 'addServer'
	| 'removeServers'
	| 'syncSchemas'
	| 'listAccounts'
	| 'addAccount'
	| 'loginAccount'
	| 'selectAccount'
	| 'removeAccount'

type IntentDefect =
	| 'none'
	| 'missing-requestId'
	| 'empty-requestId'
	| 'extra-key'
	| 'not-object'
	| 'array-input'
	| 'bad-op'
	| 'bad-required-field'
	| 'bad-optional-field'

interface SymbolicIntentSpec {
	op: ValidOp
	includeOptionals: boolean
	includeAccount: boolean
	includeUrl: boolean
	includeBearer: boolean
	nonEmptyServerNames: boolean
	notificationMode: 'omitted' | 'buffer' | 'discard'
	strategy: 'omitted' | 'pinned' | 'round-robin' | 'random'
	transport: 'http' | 'stdio'
	bearerAsRecord: boolean
	defect: IntentDefect
}

type ConnectionStep =
	| { kind: 'valid-hello' }
	| { kind: 'wrong-version-hello'; version: number }
	| {
			kind: 'malformed-hello'
			reason: 'extra-key' | 'empty-client' | 'bad-version-type' | 'not-object'
	  }
	| { kind: 'valid-intent'; op: ValidOp; includeAccount: boolean }
	| { kind: 'invalid-intent'; defect: Exclude<IntentDefect, 'none'> }

type ConnectionPhase = 'awaiting-hello' | 'ready' | 'complete'

type StepProjection =
	| { kind: 'hello' }
	| { kind: 'intent'; intent: Record<string, unknown> }
	| { kind: 'error'; code: RuntimeErrorCode; hasMessage: boolean }
	| { kind: 'malformed-return' }

function buildValidIntent(spec: SymbolicIntentSpec): Record<string, unknown> {
	const base = { requestId: 'req-1', op: spec.op }
	switch (spec.op) {
		case 'registrySnapshot':
		case 'status':
		case 'stop':
			return base
		case 'call': {
			const frame: Record<string, unknown> = {
				...base,
				serverName: 'srv',
				toolName: 'run',
				input: spec.includeOptionals ? { a: 1 } : {},
			}
			if (spec.notificationMode !== 'omitted') {
				frame.notificationMode = spec.notificationMode
			}
			if (spec.includeAccount) {
				frame.account = 'work'
			}
			return frame
		}
		case 'addServer': {
			const frame: Record<string, unknown> = {
				...base,
				serverName: 'srv',
				transport: spec.transport,
			}
			if (spec.includeUrl) frame.url = 'https://example.com/mcp'
			if (spec.includeBearer) {
				frame.bearer = spec.bearerAsRecord ? { work: 'tok' } : ['tok']
			}
			if (spec.includeAccount) frame.account = 'work'
			if (spec.includeOptionals) {
				frame.command = 'node'
				frame.args = ['server.js']
				frame.env = { KEY: 'val' }
			}
			return frame
		}
		case 'removeServers':
			return { ...base, serverNames: spec.nonEmptyServerNames ? ['srv'] : [] }
		case 'syncSchemas': {
			const frame: Record<string, unknown> = {
				...base,
				serverNames: spec.nonEmptyServerNames ? ['srv'] : [],
			}
			if (spec.includeAccount) frame.account = 'work'
			return frame
		}
		case 'listAccounts':
			return spec.includeOptionals ? { ...base, serverName: 'srv' } : base
		case 'addAccount':
			return spec.includeOptionals
				? { ...base, serverName: 'srv', account: 'work', bearer: 'tok' }
				: { ...base, serverName: 'srv', account: 'work' }
		case 'loginAccount':
			return spec.includeAccount
				? { ...base, serverName: 'srv', account: 'work' }
				: { ...base, serverName: 'srv' }
		case 'selectAccount': {
			const frame: Record<string, unknown> = {
				...base,
				serverName: 'srv',
			}
			if (spec.includeAccount) frame.account = 'work'
			if (spec.strategy !== 'omitted') frame.strategy = spec.strategy
			return frame
		}
		case 'removeAccount':
			return { ...base, serverName: 'srv', account: 'work' }
	}
}

function materializeIntent(spec: SymbolicIntentSpec): unknown {
	if (spec.defect === 'not-object') return 'not-a-frame'
	if (spec.defect === 'array-input') return ['req-1', spec.op]

	const frame = buildValidIntent(spec)
	switch (spec.defect) {
		case 'none':
			return frame
		case 'missing-requestId': {
			const { requestId: _omit, ...rest } = frame
			return rest
		}
		case 'empty-requestId':
			return { ...frame, requestId: '' }
		case 'extra-key':
			return { ...frame, unexpected: 1 }
		case 'bad-op':
			return { ...frame, op: 'unknownOp' }
		case 'bad-required-field':
			switch (spec.op) {
				case 'registrySnapshot':
				case 'status':
				case 'stop':
					// No extra required field beyond requestId/op; omit op instead.
					return { requestId: 'req-1' }
				case 'call':
					return { ...frame, input: ['not-a-record'] }
				case 'addServer':
					return { ...frame, transport: 'ws' }
				case 'removeServers':
				case 'syncSchemas':
					return { ...frame, serverNames: ['ok', ''] }
				case 'listAccounts':
					return { ...frame, serverName: '' }
				case 'addAccount':
				case 'removeAccount':
					return { ...frame, account: '' }
				case 'loginAccount':
				case 'selectAccount':
					return { ...frame, serverName: '' }
			}
			break
		case 'bad-optional-field':
			switch (spec.op) {
				case 'registrySnapshot':
				case 'status':
				case 'stop':
				case 'removeServers':
				case 'removeAccount':
					// Exact-key ops have no optionals; add an extra key.
					return { ...frame, extra: true }
				case 'call':
					return { ...frame, notificationMode: 'stream' }
				case 'addServer':
					return { ...frame, bearer: { a: '' } }
				case 'syncSchemas':
				case 'loginAccount':
					return { ...frame, account: '' }
				case 'listAccounts':
					return { ...frame, serverName: 123 }
				case 'addAccount':
					return { ...frame, bearer: '' }
				case 'selectAccount':
					return { ...frame, strategy: 'least-used' }
			}
			break
	}
	return frame
}

function materializeConnectionStep(step: ConnectionStep): unknown {
	switch (step.kind) {
		case 'valid-hello':
			return createHello()
		case 'wrong-version-hello':
			return {
				kind: 'hello',
				protocolVersion: step.version,
				clientVersion: '0.1.0',
			}
		case 'malformed-hello':
			switch (step.reason) {
				case 'extra-key':
					return {
						kind: 'hello',
						protocolVersion: DAEMON_PROTOCOL_VERSION,
						clientVersion: '0.1.0',
						extra: true,
					}
				case 'empty-client':
					return {
						kind: 'hello',
						protocolVersion: DAEMON_PROTOCOL_VERSION,
						clientVersion: '',
					}
				case 'bad-version-type':
					return {
						kind: 'hello',
						protocolVersion: String(DAEMON_PROTOCOL_VERSION),
						clientVersion: '0.1.0',
					}
				case 'not-object':
					return null
			}
			break
		case 'valid-intent':
			return buildValidIntent({
				op: step.op,
				includeOptionals: false,
				includeAccount: step.includeAccount,
				includeUrl: false,
				includeBearer: false,
				nonEmptyServerNames: true,
				notificationMode: 'omitted',
				strategy: 'omitted',
				transport: 'http',
				bearerAsRecord: false,
				defect: 'none',
			})
		case 'invalid-intent':
			return materializeIntent({
				op: 'call',
				includeOptionals: false,
				includeAccount: false,
				includeUrl: false,
				includeBearer: false,
				nonEmptyServerNames: false,
				notificationMode: 'omitted',
				strategy: 'omitted',
				transport: 'http',
				bearerAsRecord: false,
				defect: step.defect,
			})
	}
}

// ---------------------------------------------------------------------------
// Property 1: RuntimeConnectionState lifecycle state machine (Style 3)
// ---------------------------------------------------------------------------

/**
 * Independent 3-state transition model for `RuntimeConnectionState`.
 * Maps `(phase, step) -> { nextPhase, expected }`.
 */
function modelConnectionSteps(steps: readonly ConnectionStep[]): {
	outcomes: StepProjection[]
	transitions: string[]
} {
	let phase: ConnectionPhase = 'awaiting-hello'
	const outcomes: StepProjection[] = []
	const transitions: string[] = []

	for (const step of steps) {
		if (phase === 'complete') {
			outcomes.push({
				kind: 'error',
				code: 'connection-complete',
				hasMessage: true,
			})
			transitions.push('complete->complete')
			continue
		}
		if (phase === 'awaiting-hello') {
			if (step.kind === 'valid-hello') {
				phase = 'ready'
				outcomes.push({ kind: 'hello' })
				transitions.push('awaiting-hello->ready')
			} else if (step.kind === 'wrong-version-hello') {
				if (step.version === DAEMON_PROTOCOL_VERSION) {
					phase = 'ready'
					outcomes.push({ kind: 'hello' })
					transitions.push('awaiting-hello->ready')
				} else {
					phase = 'complete'
					outcomes.push({
						kind: 'error',
						code: 'protocol-mismatch',
						hasMessage: true,
					})
					transitions.push('awaiting-hello->complete:mismatch')
				}
			} else {
				outcomes.push({
					kind: 'error',
					code: 'handshake-required',
					hasMessage: true,
				})
				transitions.push('awaiting-hello->awaiting-hello')
			}
			continue
		}
		// phase === 'ready'
		if (step.kind === 'valid-intent') {
			phase = 'complete'
			outcomes.push({
				kind: 'intent',
				intent: buildValidIntent({
					op: step.op,
					includeOptionals: false,
					includeAccount: step.includeAccount,
					includeUrl: false,
					includeBearer: false,
					nonEmptyServerNames: true,
					notificationMode: 'omitted',
					strategy: 'omitted',
					transport: 'http',
					bearerAsRecord: false,
					defect: 'none',
				}),
			})
			transitions.push('ready->complete')
		} else {
			outcomes.push({
				kind: 'error',
				code: 'invalid-frame',
				hasMessage: true,
			})
			transitions.push('ready->ready:invalid')
		}
	}

	return { outcomes, transitions }
}

const validOpArb = fc.constantFrom<ValidOp>(
	'registrySnapshot',
	'status',
	'stop',
	'call',
	'addServer',
	'removeServers',
	'syncSchemas',
	'listAccounts',
	'addAccount',
	'loginAccount',
	'selectAccount',
	'removeAccount',
)

const connectionStepArb: fc.Arbitrary<ConnectionStep> = fc.oneof(
	fc.record({ kind: fc.constant<'valid-hello'>('valid-hello') }),
	fc.record({
		kind: fc.constant<'wrong-version-hello'>('wrong-version-hello'),
		version: fc.constantFrom(0, 1, 4, 6, 99),
	}),
	fc.record({
		kind: fc.constant<'malformed-hello'>('malformed-hello'),
		reason: fc.constantFrom<
			'extra-key' | 'empty-client' | 'bad-version-type' | 'not-object'
		>('extra-key', 'empty-client', 'bad-version-type', 'not-object'),
	}),
	fc.record({
		kind: fc.constant<'valid-intent'>('valid-intent'),
		op: validOpArb,
		includeAccount: fc.boolean(),
	}),
	fc.record({
		kind: fc.constant<'invalid-intent'>('invalid-intent'),
		defect: fc.constantFrom<Exclude<IntentDefect, 'none'>>(
			'missing-requestId',
			'empty-requestId',
			'extra-key',
			'not-object',
			'array-input',
			'bad-op',
			'bad-required-field',
			'bad-optional-field',
		),
	}),
)

const connectionHistoryArb = fc.array(connectionStepArb, {
	minLength: 1,
	maxLength: 7,
})

const connectionConstructed: ConstructedHistory<ConnectionStep[]>[] = [
	{
		name: 'handshake-recover-then-complete-then-reject',
		enters: [
			'awaiting-hello->awaiting-hello',
			'awaiting-hello->ready',
			'ready->ready:invalid',
			'ready->complete',
			'complete->complete',
		],
		build: () => [
			{ kind: 'malformed-hello', reason: 'extra-key' },
			{ kind: 'valid-hello' },
			{ kind: 'invalid-intent', defect: 'bad-op' },
			{ kind: 'valid-intent', op: 'call', includeAccount: true },
			{ kind: 'valid-intent', op: 'stop', includeAccount: false },
		],
	},
	{
		name: 'protocol-mismatch-seals-connection',
		enters: ['awaiting-hello->complete:mismatch', 'complete->complete'],
		build: () => [
			{ kind: 'wrong-version-hello', version: 4 },
			{ kind: 'valid-hello' },
		],
	},
]

oracleProperty<ConnectionStep[], StepProjection[]>({
	id: 'runtime-protocol.connection-state-machine',
	owns: [
		'src/runtime-protocol.ts#RuntimeConnectionState.accept',
		'src/runtime-protocol.ts#createHello',
	],
	law: {
		statement:
			'RuntimeConnectionState transitions strictly awaiting-hello -> ready -> complete: non-hello before handshake returns handshake-required without advancing, protocol mismatch returns protocol-mismatch and seals the connection, invalid intent in ready returns invalid-frame without sealing, valid intent returns intent and seals, and every frame after complete returns connection-complete.',
		authority:
			'src/runtime-protocol.ts & docs/adr/0001-mcpxd-is-the-user-local-mcp-runtime.md',
		limits:
			'Covers sequences of up to 7 symbolic frames; error message prose is not asserted.',
	},
	histories: {
		arbitrary: connectionHistoryArb,
		runs: 200,
		fixedSeeds: [42, 1337],
		states: [
			'awaiting-hello->awaiting-hello',
			'awaiting-hello->ready',
			'awaiting-hello->complete:mismatch',
			'ready->ready:invalid',
			'ready->complete',
			'complete->complete',
		],
		constructed: connectionConstructed,
	},
	model: (steps) => modelConnectionSteps(steps).outcomes,
	reached: (steps) => [...new Set(modelConnectionSteps(steps).transitions)],
	driver: (steps, observe) => {
		const conn = new RuntimeConnectionState()
		for (const step of steps) {
			const res = conn.accept(materializeConnectionStep(step)) as
				| {
						kind?: unknown
						intent?: { op?: unknown }
						error?: { code?: unknown; message?: unknown }
				  }
				| undefined
			if (!res || typeof res !== 'object') {
				observe('step', { kind: 'malformed-return' } satisfies StepProjection)
			} else if (res.kind === 'hello') {
				observe('step', { kind: 'hello' } satisfies StepProjection)
			} else if (
				res.kind === 'intent' &&
				res.intent &&
				typeof res.intent === 'object'
			) {
				observe('step', {
					kind: 'intent',
					intent: structuredClone(res.intent as Record<string, unknown>),
				} satisfies StepProjection)
			} else if (res.kind === 'error' && typeof res.error?.code === 'string') {
				observe('step', {
					kind: 'error',
					code: res.error.code as RuntimeErrorCode,
					hasMessage:
						typeof res.error.message === 'string' &&
						res.error.message.length > 0,
				} satisfies StepProjection)
			} else {
				observe('step', { kind: 'malformed-return' } satisfies StepProjection)
			}
		}
	},
	check: (_steps, observations: readonly Observation[], expected) => {
		const actual = observations
			.filter((o) => o.checkpoint === 'step')
			.map((o) => o.value)
		return (
			differs(
				'step',
				'connection state machine',
				actual,
				expected,
				'RuntimeConnectionState transition or error code diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'forgets-to-seal-on-protocol-mismatch',
			law: 'connection state machine',
			difference: 'transition or error code diverged',
			history: { constructed: 'protocol-mismatch-seals-connection' },
			corrupt: (trace) =>
				trace.map((o, i) =>
					o.checkpoint === 'step' && i === 1
						? { ...o, value: { kind: 'hello' } }
						: o,
				),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 2: parseRuntimeIntent validation across all 12 ops
// ---------------------------------------------------------------------------

const intentSpecArb: fc.Arbitrary<SymbolicIntentSpec> = fc.record({
	op: validOpArb,
	includeOptionals: fc.boolean(),
	includeAccount: fc.boolean(),
	includeUrl: fc.boolean(),
	includeBearer: fc.boolean(),
	nonEmptyServerNames: fc.boolean(),
	notificationMode: fc.constantFrom<'omitted' | 'buffer' | 'discard'>(
		'omitted',
		'buffer',
		'discard',
	),
	strategy: fc.constantFrom<'omitted' | 'pinned' | 'round-robin' | 'random'>(
		'omitted',
		'pinned',
		'round-robin',
		'random',
	),
	transport: fc.constantFrom<'http' | 'stdio'>('http', 'stdio'),
	bearerAsRecord: fc.boolean(),
	defect: fc.constantFrom<IntentDefect>(
		'none',
		'missing-requestId',
		'empty-requestId',
		'extra-key',
		'not-object',
		'array-input',
		'bad-op',
		'bad-required-field',
		'bad-optional-field',
	),
})

const intentConstructed: ConstructedHistory<SymbolicIntentSpec>[] = [
	{
		name: 'valid-call-with-optionals',
		enters: ['accepted', 'with-optionals', 'call-buffer-mode'],
		build: () => ({
			op: 'call',
			includeOptionals: true,
			includeAccount: true,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'buffer',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'valid-call-discard-mode',
		enters: ['accepted', 'call-discard-mode'],
		build: () => ({
			op: 'call',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'discard',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'valid-http-addServer-url-only',
		enters: ['accepted', 'addServer-url-only'],
		build: () => ({
			op: 'addServer',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: true,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'valid-syncSchemas-nonempty-without-account',
		enters: ['accepted', 'syncSchemas-nonempty-no-account'],
		build: () => ({
			op: 'syncSchemas',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: true,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'valid-addServer-bearer-record',
		enters: ['accepted', 'with-optionals', 'bearer-record'],
		build: () => ({
			op: 'addServer',
			includeOptionals: true,
			includeAccount: true,
			includeUrl: true,
			includeBearer: true,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: true,
			defect: 'none',
		}),
	},
	{
		name: 'valid-addServer-bearer-array',
		enters: ['accepted', 'with-optionals'],
		build: () => ({
			op: 'addServer',
			includeOptionals: true,
			includeAccount: false,
			includeUrl: true,
			includeBearer: true,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'stdio',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'valid-selectAccount-pinned',
		enters: ['accepted', 'select-strategy-pinned'],
		build: () => ({
			op: 'selectAccount',
			includeOptionals: false,
			includeAccount: true,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'pinned',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'none',
		}),
	},
	{
		name: 'rejected-empty-entry-in-string-array',
		enters: ['rejected-bad-required'],
		build: () => ({
			op: 'removeServers',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: true,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'bad-required-field',
		}),
	},
	{
		name: 'rejected-extra-key',
		enters: ['rejected-extra-key'],
		build: () => ({
			op: 'status',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'extra-key',
		}),
	},
	{
		name: 'rejected-bad-required',
		enters: ['rejected-bad-required'],
		build: () => ({
			op: 'call',
			includeOptionals: false,
			includeAccount: false,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'omitted',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'bad-required-field',
		}),
	},
	{
		name: 'rejected-bad-optional',
		enters: ['rejected-bad-optional'],
		build: () => ({
			op: 'selectAccount',
			includeOptionals: true,
			includeAccount: true,
			includeUrl: false,
			includeBearer: false,
			nonEmptyServerNames: false,
			notificationMode: 'omitted',
			strategy: 'round-robin',
			transport: 'http',
			bearerAsRecord: false,
			defect: 'bad-optional-field',
		}),
	},
]

type IntentParseProjection =
	| { ok: true; intent: Record<string, unknown> }
	| { ok: false; code: RuntimeErrorCode; hasMessage: boolean }
	| { ok: false; malformed: true }

oracleProperty<SymbolicIntentSpec, IntentParseProjection>({
	id: 'runtime-protocol.parse-intent',
	owns: ['src/runtime-protocol.ts#parseRuntimeIntent'],
	law: {
		statement:
			'parseRuntimeIntent accepts every well-formed frame for all 12 RuntimeIntent ops (preserving every contractual field across optional/enum combinations) and rejects every frame with missing/empty required fields, invalid optional fields, extra keys, unknown ops, or non-record inputs with code invalid-frame.',
		authority: 'src/runtime-protocol.ts wire contract',
		limits:
			'Tests canonical valid frames with independent optional/enum combinations and single-axis structural defects across all 12 ops.',
	},
	histories: {
		arbitrary: intentSpecArb,
		runs: 250,
		fixedSeeds: [42, 1337],
		states: [
			'accepted',
			'with-optionals',
			'call-buffer-mode',
			'call-discard-mode',
			'addServer-url-only',
			'syncSchemas-nonempty-no-account',
			'select-strategy-pinned',
			'bearer-record',
			'rejected-extra-key',
			'rejected-bad-required',
			'rejected-bad-optional',
		],
		constructed: intentConstructed,
	},
	model: (spec) =>
		spec.defect === 'none'
			? { ok: true, intent: buildValidIntent(spec) }
			: { ok: false, code: 'invalid-frame', hasMessage: true },
	reached: (spec) => {
		const states: string[] = []
		if (spec.defect === 'none') {
			states.push('accepted')
			if (spec.includeOptionals) states.push('with-optionals')
			if (spec.op === 'call' && spec.notificationMode === 'buffer') {
				states.push('call-buffer-mode')
			}
			if (spec.op === 'call' && spec.notificationMode === 'discard') {
				states.push('call-discard-mode')
			}
			if (
				spec.op === 'addServer' &&
				spec.transport === 'http' &&
				spec.includeUrl &&
				!spec.includeBearer &&
				!spec.includeOptionals
			) {
				states.push('addServer-url-only')
			}
			if (
				spec.op === 'syncSchemas' &&
				spec.nonEmptyServerNames &&
				!spec.includeAccount
			) {
				states.push('syncSchemas-nonempty-no-account')
			}
			if (spec.op === 'selectAccount' && spec.strategy === 'pinned') {
				states.push('select-strategy-pinned')
			}
			if (
				spec.op === 'addServer' &&
				spec.includeBearer &&
				spec.bearerAsRecord
			) {
				states.push('bearer-record')
			}
		} else if (spec.defect === 'extra-key') {
			states.push('rejected-extra-key')
		} else if (spec.defect === 'bad-required-field') {
			states.push('rejected-bad-required')
		} else if (spec.defect === 'bad-optional-field') {
			states.push('rejected-bad-optional')
		}
		return states
	},
	driver: (spec, observe) => {
		const parsed = parseRuntimeIntent(materializeIntent(spec)) as
			| (Record<string, unknown> & {
					op?: unknown
					code?: unknown
					message?: unknown
			  })
			| undefined
		if (!parsed || typeof parsed !== 'object') {
			observe('parsed', {
				ok: false,
				malformed: true,
			} satisfies IntentParseProjection)
		} else if ('code' in parsed && typeof parsed.code === 'string') {
			observe('parsed', {
				ok: false,
				code: parsed.code as RuntimeErrorCode,
				hasMessage:
					typeof parsed.message === 'string' && parsed.message.length > 0,
			} satisfies IntentParseProjection)
		} else if (typeof parsed.op === 'string') {
			observe('parsed', {
				ok: true,
				intent: structuredClone(parsed),
			} satisfies IntentParseProjection)
		} else {
			observe('parsed', {
				ok: false,
				malformed: true,
			} satisfies IntentParseProjection)
		}
	},
	check: (_spec, observations: readonly Observation[], expected) => {
		const actual = observations.find((o) => o.checkpoint === 'parsed')?.value
		return (
			differs(
				'parsed',
				'intent validation',
				actual,
				expected,
				'parseRuntimeIntent acceptance, fields, or error code diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'accepts-extra-key-on-status',
			law: 'intent validation',
			difference: 'acceptance, fields, or error code diverged',
			history: { constructed: 'rejected-extra-key' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'parsed'
						? {
								...o,
								value: {
									ok: true,
									intent: { requestId: 'req-1', op: 'status' },
								},
							}
						: o,
				),
		},
		{
			name: 'drops-call-account-field',
			law: 'intent validation',
			difference: 'acceptance, fields, or error code diverged',
			history: { constructed: 'valid-call-with-optionals' },
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'parsed') return o
					const v = o.value as { ok: true; intent: Record<string, unknown> }
					const { account: _drop, ...rest } = v.intent
					return { ...o, value: { ok: true, intent: rest } }
				}),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 3: isRuntimeInputFrame guard
// ---------------------------------------------------------------------------

type InputFrameDefect =
	| 'none'
	| 'wrong-kind'
	| 'empty-requestId'
	| 'empty-inputId'
	| 'missing-value'
	| 'extra-key'
	| 'not-object'

interface SymbolicInputFrame {
	defect: InputFrameDefect
	valueNullOrEmpty: boolean
}

function materializeInputFrame(spec: SymbolicInputFrame): unknown {
	if (spec.defect === 'not-object') return ['input', 'r1', 'i1', null]
	const base: Record<string, unknown> = {
		kind: 'input',
		requestId: 'r1',
		inputId: 'i1',
		value: spec.valueNullOrEmpty ? null : { clientId: 'abc' },
	}
	switch (spec.defect) {
		case 'none':
			return base
		case 'wrong-kind':
			return { ...base, kind: 'event' }
		case 'empty-requestId':
			return { ...base, requestId: '' }
		case 'empty-inputId':
			return { ...base, inputId: '' }
		case 'missing-value': {
			const { value: _omit, ...rest } = base
			return rest
		}
		case 'extra-key':
			return { ...base, extra: 1 }
	}
}

const inputFrameArb: fc.Arbitrary<SymbolicInputFrame> = fc.record({
	defect: fc.constantFrom<InputFrameDefect>(
		'none',
		'wrong-kind',
		'empty-requestId',
		'empty-inputId',
		'missing-value',
		'extra-key',
		'not-object',
	),
	valueNullOrEmpty: fc.boolean(),
})

const inputFrameConstructed: ConstructedHistory<SymbolicInputFrame>[] = [
	{
		name: 'valid-null-value',
		enters: ['valid'],
		build: () => ({ defect: 'none', valueNullOrEmpty: true }),
	},
	{
		name: 'missing-value-key',
		enters: ['rejected'],
		build: () => ({ defect: 'missing-value', valueNullOrEmpty: false }),
	},
]

oracleProperty<SymbolicInputFrame, boolean>({
	id: 'runtime-protocol.is-input-frame',
	owns: ['src/runtime-protocol.ts#isRuntimeInputFrame'],
	law: {
		statement:
			'isRuntimeInputFrame returns true iff value is a plain object with exact keys {kind, requestId, inputId, value}, kind === "input", and non-empty strings requestId and inputId (value may be any JSON value including null).',
		authority: 'src/runtime-protocol.ts Caller Input wire contract',
		limits: 'Covers valid input frames and single-axis structural defects.',
	},
	histories: {
		arbitrary: inputFrameArb,
		runs: 100,
		fixedSeeds: [42, 1337],
		states: ['valid', 'rejected'],
		constructed: inputFrameConstructed,
	},
	model: (spec) => spec.defect === 'none',
	reached: (spec) => [spec.defect === 'none' ? 'valid' : 'rejected'],
	driver: (spec, observe) => {
		observe('accepted', isRuntimeInputFrame(materializeInputFrame(spec)))
	},
	check: (_spec, observations: readonly Observation[], expected) => {
		const actual = observations.find((o) => o.checkpoint === 'accepted')?.value
		return (
			differs(
				'accepted',
				'input frame guard',
				actual,
				expected,
				'isRuntimeInputFrame acceptance diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'accepts-missing-value-key',
			law: 'input frame guard',
			difference: 'acceptance diverged from contract',
			history: { constructed: 'missing-value-key' },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === 'accepted' ? { ...o, value: true } : o,
				),
		},
	],
})
