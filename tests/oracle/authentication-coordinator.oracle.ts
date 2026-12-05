/**
 * Oracle suite for `src/authentication-coordinator.ts`: single-flight
 * authentication coordination, waiter lifecycle, progress fan-out, interactive
 * input failover, timeout, and graceful shutdown.
 *
 * This suite owns the public laws of `AuthenticationCoordinator` (ADR 0004 & ADR 0008):
 * 1. **Single-flight per Credential Identity**: At most one active flow runs per
 *    identity at a time; concurrent callers share its start/persist execution and
 *    terminal outcome. Different identities progress independently.
 * 2. **Mode compatibility**: A `refresh` caller joining an active `interactive`
 *    flow is immediately rejected with `reauth-required` without joining or
 *    disturbing the flow. All other mode combinations join the active flow.
 * 3. **Disconnect isolation & final-waiter cancellation**: Disconnecting a non-final
 *    waiter resolves only that waiter as `{ status: 'disconnected' }` and leaves
 *    the flow running. Disconnecting the final waiter aborts the flow's signal,
 *    unbinds the identity so a new flow may start immediately, and prevents
 *    `persist()` from committing credentials from an aborted flow (even if
 *    `flow.start()` ignores the abort signal and resolves later).
 * 4. **Progress fan-out & late joiners**: Active waiters receive every progress
 *    report; late joiners immediately receive the latest progress; a throwing
 *    `onProgress` callback never fails the flow or blocks other waiters; progress
 *    reported after flow completion is ignored.
 * 5. **Resource cleanup**: Every `onDisconnect` subscription is unsubscribed when
 *    its waiter disconnects or settles (including synchronous pre-disconnect),
 *    duplicate disconnect notifications are idempotent, and no pending timeout
 *    timers remain once flows finish or are torn down.
 * 6. **Input failover**: When `requestInput` is in flight and the prompted waiter
 *    disconnects, the coordinator retries with the next surviving waiter; if a
 *    surviving waiter rejects directly or no waiters remain, the flow fails.
 * 7. **Timeout & close**: Exceeding `timeoutMs` aborts the flow and rejects
 *    surviving waiters with `timeout`. `close()` stops accepting new joins
 *    (`cancelled`), aborts all running flows, and waits for them to finish before
 *    resolving.
 *
 * Authority: `docs/adr/0004-single-flight-authentication-per-credential-identity.md`,
 * `docs/adr/0008-calls-wait-for-shared-authorization.md`, and `GLOSSARY.md`
 * (Authentication Flow / Caller Input).
 *
 * Limits: Assumes distinct `caller.id` per join within a history (each CLI
 * request carries a unique requestId). Uses `useOracleClock` for deterministic
 * timeout testing. `timer.unref()` process-keepalive hint is non-observable
 * under fake timers and is out of scope here.
 */
import {
	differs,
	oracleProperty,
	pass,
	scheduleFrom,
	useOracleClock,
	violation,
	withinTurns,
	type ConstructedHistory,
	type Observation,
} from '@tanstack/oracles'
import fc from 'fast-check'
import { vi } from 'vitest'

import type { OAuthGrant } from '../../src/oauth'
import type { RuntimeCaller } from '../../src/runtime-caller'
import type { RuntimeState, RuntimeStores } from '../../src/runtime-stores'

import {
	AuthenticationCoordinator,
	type AuthenticationMode,
	type AuthenticationProgress,
	type AuthenticationWaiterOutcome,
} from '../../src/authentication-coordinator'
import { RuntimeAuthentication } from '../../src/runtime-authentication'
import { RuntimeOperationError } from '../../src/runtime-call'

// ---------------------------------------------------------------------------
// Symbolic history grammar (shrink-safe)
// ---------------------------------------------------------------------------

type IdentityId = 'idA' | 'idB'

type RawAction =
	| {
			type: 'join'
			identity: IdentityId
			mode: AuthenticationMode
			throwingProgress: boolean
			preDisconnected: boolean
			ignoreAbortOnStart: boolean
	  }
	| { type: 'disconnect'; waiterIndex: number }
	| { type: 'reportProgress'; identity: IdentityId; stepTag: 'p1' | 'p2' }
	| { type: 'completeFlow'; identity: IdentityId }
	| {
			type: 'failFlow'
			identity: IdentityId
			kind: 'generic' | 'reauth' | 'non-error'
	  }
	| { type: 'advanceTime'; ms: number }
	| { type: 'close' }

interface CoordinatorHistory {
	timeoutMs: number
	actions: RawAction[]
}

// ---------------------------------------------------------------------------
// Independent pure reference model (Style 4: pure step function)
// ---------------------------------------------------------------------------

type WaiterSettlement =
	| { status: 'completed' }
	| { status: 'disconnected' }
	| { status: 'error'; code: string; hasMessage: boolean }

interface ModelFlow {
	flowId: number
	identity: IdentityId
	mode: AuthenticationMode
	waiterIds: string[]
	startedAt: number
	latestProgress?: string
	aborted: boolean
	ignoreAbortOnStart: boolean
	abortReason?: 'timeout' | 'cancelled'
	persisted: boolean
	finished: boolean
}

interface ModelSummary {
	stepActiveFlows: number[]
	stepModes: Record<IdentityId, AuthenticationMode | undefined>[]
	stepSettledWaiters: Record<string, WaiterSettlement>[]
	stepAbortedFlows: number[]
	waiterOutcomes: Record<string, WaiterSettlement>
	waiterProgress: Record<string, string[]>
	persistedFlowCount: number
	startedFlowCount: number
	finalActiveFlows: number
	remainingListeners: number
	extraUnsubscribeCalls: number
	remainingTimers: number
	closeWaitedForAbortedFlow: boolean
}

function modelCoordinator(h: CoordinatorHistory): ModelSummary {
	let now = 0
	let accepting = true
	let nextWaiterSeq = 0
	let nextFlowSeq = 0

	const activeByIdentity = new Map<IdentityId, ModelFlow>()
	const runningFlows: ModelFlow[] = []
	const waiterOrder: string[] = []
	const waiterToFlow = new Map<string, ModelFlow>()
	const waiterOutcomes: Record<string, WaiterSettlement> = {}
	const waiterProgress: Record<string, string[]> = {}

	const stepActiveFlows: number[] = []
	const stepModes: Record<IdentityId, AuthenticationMode | undefined>[] = []
	const stepSettledWaiters: Record<string, WaiterSettlement>[] = []
	const stepAbortedFlows: number[] = []

	let startedFlowCount = 0
	let persistedFlowCount = 0
	let totalAbortedFlows = 0

	const finishFlow = (flow: ModelFlow, outcome: WaiterSettlement): void => {
		if (flow.finished) return
		flow.finished = true
		const idx = runningFlows.indexOf(flow)
		if (idx !== -1) runningFlows.splice(idx, 1)
		if (activeByIdentity.get(flow.identity) === flow) {
			activeByIdentity.delete(flow.identity)
		}
		for (const wid of flow.waiterIds) {
			waiterToFlow.delete(wid)
			waiterOutcomes[wid] = outcome
		}
		flow.waiterIds = []
	}

	const abortFlow = (
		flow: ModelFlow,
		reason: 'timeout' | 'cancelled',
	): void => {
		if (flow.aborted) return
		flow.aborted = true
		totalAbortedFlows += 1
		flow.abortReason = reason
		if (!flow.ignoreAbortOnStart) {
			finishFlow(flow, { status: 'error', code: reason, hasMessage: true })
		}
	}

	const recordStep = (): void => {
		stepActiveFlows.push(runningFlows.length)
		stepModes.push({
			idA: activeByIdentity.get('idA')?.mode,
			idB: activeByIdentity.get('idB')?.mode,
		})
		stepSettledWaiters.push({ ...waiterOutcomes })
		stepAbortedFlows.push(totalAbortedFlows)
	}

	for (const action of h.actions) {
		switch (action.type) {
			case 'join': {
				const wid = `w${++nextWaiterSeq}`
				waiterProgress[wid] = []

				if (!accepting) {
					waiterOutcomes[wid] = {
						status: 'error',
						code: 'cancelled',
						hasMessage: true,
					}
					recordStep()
					break
				}

				const existing = activeByIdentity.get(action.identity)
				if (existing?.mode === 'interactive' && action.mode === 'refresh') {
					waiterOutcomes[wid] = {
						status: 'error',
						code: 'reauth-required',
						hasMessage: true,
					}
					recordStep()
					break
				}

				if (action.preDisconnected) {
					if (existing?.latestProgress) {
						waiterProgress[wid].push(existing.latestProgress)
					}
					waiterOutcomes[wid] = { status: 'disconnected' }
					recordStep()
					break
				}

				let flow = existing
				if (!flow) {
					flow = {
						flowId: ++nextFlowSeq,
						identity: action.identity,
						mode: action.mode,
						waiterIds: [],
						startedAt: now,
						aborted: false,
						ignoreAbortOnStart: action.ignoreAbortOnStart,
						persisted: false,
						finished: false,
					}
					activeByIdentity.set(action.identity, flow)
					runningFlows.push(flow)
					startedFlowCount += 1
				}

				flow.waiterIds.push(wid)
				waiterOrder.push(wid)
				waiterToFlow.set(wid, flow)
				if (flow.latestProgress) {
					waiterProgress[wid].push(flow.latestProgress)
				}
				recordStep()
				break
			}

			case 'disconnect': {
				const liveWaiters = waiterOrder.filter((id) => waiterToFlow.has(id))
				if (liveWaiters.length > 0) {
					const wid = liveWaiters[action.waiterIndex % liveWaiters.length]
					if (wid) {
						const flow = waiterToFlow.get(wid)
						waiterToFlow.delete(wid)
						waiterOutcomes[wid] = { status: 'disconnected' }
						if (flow) {
							flow.waiterIds = flow.waiterIds.filter((id) => id !== wid)
							if (flow.waiterIds.length === 0 && !flow.finished) {
								if (activeByIdentity.get(flow.identity) === flow) {
									activeByIdentity.delete(flow.identity)
								}
								abortFlow(flow, 'cancelled')
							}
						}
					}
				}
				recordStep()
				break
			}

			case 'reportProgress': {
				const flow = activeByIdentity.get(action.identity)
				if (flow && !flow.finished && !flow.aborted) {
					flow.latestProgress = action.stepTag
					for (const wid of flow.waiterIds) {
						waiterProgress[wid]?.push(action.stepTag)
					}
				}
				recordStep()
				break
			}

			case 'completeFlow': {
				// First resolve any lingering aborted flow on this identity (ignoreAbortOnStart),
				// which must NOT persist and must NOT delete a newer active flow for this identity.
				const lingering = runningFlows.find(
					(f) => f.identity === action.identity && f.aborted && !f.finished,
				)
				if (lingering) {
					finishFlow(lingering, {
						status: 'error',
						code: lingering.abortReason ?? 'cancelled',
						hasMessage: true,
					})
					recordStep()
					break
				}
				const flow = activeByIdentity.get(action.identity)
				if (flow && !flow.finished) {
					if (flow.aborted) {
						finishFlow(flow, {
							status: 'error',
							code: flow.abortReason ?? 'cancelled',
							hasMessage: true,
						})
					} else {
						flow.persisted = true
						persistedFlowCount += 1
						finishFlow(flow, { status: 'completed' })
					}
				}
				recordStep()
				break
			}

			case 'failFlow': {
				const flow = activeByIdentity.get(action.identity)
				if (flow && !flow.finished && !flow.aborted) {
					finishFlow(flow, {
						status: 'error',
						code:
							action.kind === 'reauth' ? 'reauth-required' : 'operation-failed',
						hasMessage: true,
					})
				}
				recordStep()
				break
			}

			case 'advanceTime': {
				now += action.ms
				const expired = runningFlows.filter(
					(f) => !f.finished && now - f.startedAt >= h.timeoutMs,
				)
				for (const flow of expired) {
					abortFlow(flow, 'timeout')
				}
				recordStep()
				break
			}

			case 'close': {
				accepting = false
				for (const flow of [...runningFlows]) {
					if (!flow.aborted) {
						flow.aborted = true
						totalAbortedFlows += 1
					}
					flow.abortReason = flow.abortReason ?? 'cancelled'
					finishFlow(flow, {
						status: 'error',
						code: flow.abortReason,
						hasMessage: true,
					})
				}
				recordStep()
				break
			}
		}
	}

	// Teardown closes the coordinator at the end of every history.
	accepting = false
	for (const flow of [...runningFlows]) {
		if (!flow.aborted) {
			flow.aborted = true
			totalAbortedFlows += 1
		}
		flow.abortReason = flow.abortReason ?? 'cancelled'
		finishFlow(flow, {
			status: 'error',
			code: flow.abortReason,
			hasMessage: true,
		})
	}

	return {
		stepActiveFlows,
		stepModes,
		stepSettledWaiters,
		stepAbortedFlows,
		waiterOutcomes,
		waiterProgress,
		persistedFlowCount,
		startedFlowCount,
		finalActiveFlows: 0,
		remainingListeners: 0,
		extraUnsubscribeCalls: 0,
		remainingTimers: 0,
		closeWaitedForAbortedFlow: true,
	}
}

// ---------------------------------------------------------------------------
// Generators & constructed histories
// ---------------------------------------------------------------------------

const identityArb = fc.constantFrom<IdentityId>('idA', 'idB')
const modeArb = fc.constantFrom<AuthenticationMode>('interactive', 'refresh')

const actionArb: fc.Arbitrary<RawAction> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			type: fc.constant<'join'>('join'),
			identity: identityArb,
			mode: modeArb,
			throwingProgress: fc.boolean(),
			preDisconnected: fc.boolean(),
			ignoreAbortOnStart: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant<'disconnect'>('disconnect'),
			waiterIndex: fc.integer({ min: 0, max: 4 }),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant<'reportProgress'>('reportProgress'),
			identity: identityArb,
			stepTag: fc.constantFrom<'p1' | 'p2'>('p1', 'p2'),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant<'completeFlow'>('completeFlow'),
			identity: identityArb,
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			type: fc.constant<'failFlow'>('failFlow'),
			identity: identityArb,
			kind: fc.constantFrom<'generic' | 'reauth' | 'non-error'>(
				'generic',
				'reauth',
				'non-error',
			),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			type: fc.constant<'advanceTime'>('advanceTime'),
			ms: fc.constantFrom(50, 100, 250),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({ type: fc.constant<'close'>('close') }),
	},
)

const coordinatorHistoryArb: fc.Arbitrary<CoordinatorHistory> = fc.record({
	timeoutMs: fc.constantFrom(100, 200),
	actions: fc.array(actionArb, { minLength: 1, maxLength: 10 }),
})

const constructed: ConstructedHistory<CoordinatorHistory>[] = [
	{
		name: 'single-flight-and-late-progress',
		enters: ['shared-join', 'late-progress', 'completed'],
		build: () => ({
			timeoutMs: 200,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: true,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'reportProgress', identity: 'idA', stepTag: 'p1' },
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'completeFlow', identity: 'idA' },
			],
		}),
	},
	{
		name: 'refresh-rejected-on-interactive',
		enters: ['refresh-rejected'],
		build: () => ({
			timeoutMs: 200,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{
					type: 'join',
					identity: 'idA',
					mode: 'refresh',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'completeFlow', identity: 'idA' },
			],
		}),
	},
	{
		name: 'partial-and-final-disconnect-restarts',
		enters: ['partial-disconnect', 'final-disconnect', 'restart-after-cancel'],
		build: () => ({
			timeoutMs: 200,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'disconnect', waiterIndex: 0 },
				{ type: 'disconnect', waiterIndex: 0 },
				{
					type: 'join',
					identity: 'idA',
					mode: 'refresh',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'completeFlow', identity: 'idA' },
			],
		}),
	},
	{
		name: 'aborted-flow-resolving-later-never-persists-or-evicts-replacement',
		enters: [
			'aborted-resolve-no-persist',
			'final-disconnect',
			'restart-after-cancel',
		],
		build: () => ({
			timeoutMs: 200,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: true,
				},
				{ type: 'disconnect', waiterIndex: 0 },
				{
					type: 'join',
					identity: 'idA',
					mode: 'refresh',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				// Resolves the lingering aborted flow first: must not persist or delete replacement.
				{ type: 'completeFlow', identity: 'idA' },
				// Resolves the replacement flow.
				{ type: 'completeFlow', identity: 'idA' },
			],
		}),
	},
	{
		name: 'pre-disconnected-sole-caller-does-not-start-flow',
		enters: ['pre-disconnected-sole'],
		build: () => ({
			timeoutMs: 200,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: true,
					ignoreAbortOnStart: false,
				},
			],
		}),
	},
	{
		name: 'timeout-non-error-and-close-reject',
		enters: ['timed-out', 'closed-reject', 'non-error-failure'],
		build: () => ({
			timeoutMs: 100,
			actions: [
				{
					type: 'join',
					identity: 'idA',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{
					type: 'join',
					identity: 'idB',
					mode: 'refresh',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
				{ type: 'failFlow', identity: 'idB', kind: 'non-error' },
				{ type: 'advanceTime', ms: 100 },
				{ type: 'close' },
				{
					type: 'join',
					identity: 'idB',
					mode: 'interactive',
					throwingProgress: false,
					preDisconnected: false,
					ignoreAbortOnStart: false,
				},
			],
		}),
	},
]

// ---------------------------------------------------------------------------
// Driver harness
// ---------------------------------------------------------------------------

interface LiveFlowHandle {
	identity: IdentityId
	signal: AbortSignal
	ignoreAbortOnStart: boolean
	report: (progress: AuthenticationProgress) => void
	resolve: (value: string) => void
	reject: (error: unknown) => void
	settled: boolean
}

function isPromiseLike<T>(value: unknown): value is Promise<T> {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as { then?: unknown }).then === 'function'
	)
}

function normalizeSettlement(
	settled: PromiseSettledResult<AuthenticationWaiterOutcome>,
): WaiterSettlement {
	if (settled.status === 'fulfilled') return settled.value
	const err = settled.reason
	if (err instanceof RuntimeOperationError) {
		return {
			status: 'error',
			code: err.code,
			hasMessage: typeof err.message === 'string' && err.message.length > 0,
		}
	}
	return { status: 'error', code: 'unknown', hasMessage: false }
}

oracleProperty<CoordinatorHistory, ModelSummary>({
	id: 'authentication-coordinator.single-flight-lifecycle',
	owns: [
		'src/authentication-coordinator.ts#AuthenticationCoordinator.constructor',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.join',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.activeFlows',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.settled',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.modeOf',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.close',
	],
	law: {
		statement:
			'AuthenticationCoordinator enforces single-flight per Credential Identity, rejects refresh callers joining interactive flows with reauth-required, delivers progress (including latest to late joiners) safely despite throwing callbacks and ignores post-completion reports, isolates non-final disconnects while cancelling on final disconnect, never starts/persists a flow for a pre-disconnected sole caller or an aborted flow, unsubscribes all listeners and clears all timers, and settles waiters with timeout/cancelled on timeout or close.',
		authority:
			'docs/adr/0004-single-flight-authentication-per-credential-identity.md & docs/adr/0008-calls-wait-for-shared-authorization.md',
		limits:
			'Distinct caller IDs per join; input failover is verified in a companion property; timer.unref() keepalive hint is non-observable under fake timers.',
	},
	histories: {
		arbitrary: coordinatorHistoryArb,
		runs: 120,
		fixedSeeds: [42, 1337],
		states: [
			'shared-join',
			'late-progress',
			'completed',
			'refresh-rejected',
			'partial-disconnect',
			'final-disconnect',
			'restart-after-cancel',
			'aborted-resolve-no-persist',
			'pre-disconnected-sole',
			'timed-out',
			'closed-reject',
			'non-error-failure',
		],
		constructed,
	},
	model: (h) => modelCoordinator(h),
	reached: (h) => {
		const states = new Set<string>()
		let accepting = true
		let now = 0
		const active = new Map<
			IdentityId,
			{
				mode: AuthenticationMode
				waiters: number
				hasProgress: boolean
				startedAt: number
				ignoreAbortOnStart: boolean
			}
		>()
		const lingeringAborted = new Set<IdentityId>()
		let hadFinalDisconnect = false

		for (const action of h.actions) {
			if (action.type === 'join') {
				if (!accepting) {
					states.add('closed-reject')
					continue
				}
				const cur = active.get(action.identity)
				if (cur?.mode === 'interactive' && action.mode === 'refresh') {
					states.add('refresh-rejected')
					continue
				}
				if (action.preDisconnected) {
					if (!cur) states.add('pre-disconnected-sole')
					continue
				}
				if (cur) {
					states.add('shared-join')
					if (cur.hasProgress) states.add('late-progress')
					cur.waiters += 1
				} else {
					if (hadFinalDisconnect) states.add('restart-after-cancel')
					active.set(action.identity, {
						mode: action.mode,
						waiters: 1,
						hasProgress: false,
						startedAt: now,
						ignoreAbortOnStart: action.ignoreAbortOnStart,
					})
				}
			} else if (action.type === 'reportProgress') {
				const cur = active.get(action.identity)
				if (cur) cur.hasProgress = true
			} else if (action.type === 'disconnect') {
				const entries = [...active.entries()].filter(([, v]) => v.waiters > 0)
				if (entries.length > 0) {
					const target = entries[action.waiterIndex % entries.length]
					if (target) {
						target[1].waiters -= 1
						if (target[1].waiters > 0) states.add('partial-disconnect')
						else {
							states.add('final-disconnect')
							hadFinalDisconnect = true
							if (target[1].ignoreAbortOnStart) {
								lingeringAborted.add(target[0])
							}
							active.delete(target[0])
						}
					}
				}
			} else if (action.type === 'completeFlow') {
				if (lingeringAborted.has(action.identity)) {
					lingeringAborted.delete(action.identity)
					states.add('aborted-resolve-no-persist')
				} else if (active.has(action.identity)) {
					states.add('completed')
					active.delete(action.identity)
				}
			} else if (action.type === 'failFlow') {
				if (active.has(action.identity) && action.kind === 'non-error') {
					states.add('non-error-failure')
				}
				active.delete(action.identity)
			} else if (action.type === 'advanceTime') {
				now += action.ms
				for (const [id, cur] of [...active.entries()]) {
					if (now - cur.startedAt >= h.timeoutMs) {
						states.add('timed-out')
						if (cur.ignoreAbortOnStart) lingeringAborted.add(id)
						active.delete(id)
					}
				}
			} else if (action.type === 'close') {
				accepting = false
				active.clear()
				lingeringAborted.clear()
			}
		}

		return [...states]
	},
	driver: async (h, observe) => {
		const clock = useOracleClock({ maxTimers: 500 })
		vi.setSystemTime(0)

		const coordinator = new AuthenticationCoordinator({
			timeoutMs: h.timeoutMs,
		})
		const liveFlows: LiveFlowHandle[] = []
		const finishedReports: ((p: AuthenticationProgress) => void)[] = []
		const waiterPromises = new Map<
			string,
			Promise<AuthenticationWaiterOutcome>
		>()
		const waiterDisconnects = new Map<string, () => void>()
		const rawDisconnectCallbacks: (() => void)[] = []
		const waiterOrder: string[] = []
		const waiterProgress: Record<string, string[]> = {}
		const subscribedListeners = new Set<string>()
		let extraUnsubscribeCalls = 0

		const trackUnsubscribe = (wid: string): void => {
			if (!subscribedListeners.delete(wid)) {
				extraUnsubscribeCalls += 1
			}
		}

		const stepActiveFlows: number[] = []
		const stepModes: Record<IdentityId, AuthenticationMode | undefined>[] = []
		const stepSettledWaiters: Record<string, WaiterSettlement>[] = []
		const stepAbortedFlows: number[] = []
		const liveSettledWaiters: Record<string, WaiterSettlement> = {}

		let nextWaiterSeq = 0
		let startedFlowCount = 0
		let persistedFlowCount = 0
		let totalAbortedFlows = 0
		let closeWaitedForAbortedFlow = true

		const flushMicrotasks = async (): Promise<void> => {
			await Promise.resolve()
			await Promise.resolve()
			await Promise.resolve()
			await Promise.resolve()
		}

		const recordStep = (): void => {
			stepActiveFlows.push(coordinator.activeFlows())
			stepModes.push({
				idA: coordinator.modeOf('idA'),
				idB: coordinator.modeOf('idB'),
			})
			stepSettledWaiters.push({ ...liveSettledWaiters })
			stepAbortedFlows.push(totalAbortedFlows)
		}

		const releaseAllLingering = (): void => {
			for (const handle of [...liveFlows]) {
				if (!handle.settled) {
					handle.reject(
						handle.signal.reason instanceof Error
							? handle.signal.reason
							: new Error('cancelled'),
					)
				}
			}
		}

		try {
			for (const action of h.actions) {
				switch (action.type) {
					case 'join': {
						const wid = `w${++nextWaiterSeq}`
						waiterProgress[wid] = []
						let disconnectListener: (() => void) | undefined

						const caller: RuntimeCaller = {
							id: wid,
							send: async () => {},
							requestInput: async () => 'unused',
							onDisconnect: (listener) => {
								subscribedListeners.add(wid)
								rawDisconnectCallbacks.push(listener)
								if (action.preDisconnected) {
									listener()
									return () => {
										trackUnsubscribe(wid)
									}
								}
								disconnectListener = listener
								return () => {
									disconnectListener = undefined
									waiterDisconnects.delete(wid)
									trackUnsubscribe(wid)
								}
							},
						}

						const rawJoin: unknown = coordinator.join<string>(
							action.identity,
							caller,
							{
								start: (signal, _requestInput, report) => {
									startedFlowCount += 1
									return new Promise<string>((resolve, reject) => {
										const handle: LiveFlowHandle = {
											identity: action.identity,
											signal,
											ignoreAbortOnStart: action.ignoreAbortOnStart,
											report,
											resolve: (v) => {
												if (handle.settled) return
												handle.settled = true
												const idx = liveFlows.indexOf(handle)
												if (idx !== -1) liveFlows.splice(idx, 1)
												finishedReports.push(report)
												resolve(v)
											},
											reject: (err) => {
												if (handle.settled) return
												handle.settled = true
												const idx = liveFlows.indexOf(handle)
												if (idx !== -1) liveFlows.splice(idx, 1)
												finishedReports.push(report)
												reject(err)
											},
											settled: false,
										}
										const onAbort = () => {
											totalAbortedFlows += 1
											if (handle.ignoreAbortOnStart) return
											const reason =
												signal.reason instanceof Error
													? signal.reason
													: new Error('aborted')
											handle.reject(reason)
										}
										if (signal.aborted) {
											onAbort()
											if (!handle.ignoreAbortOnStart) return
										} else {
											signal.addEventListener('abort', onAbort, { once: true })
										}
										liveFlows.push(handle)
									})
								},
								persist: async () => {
									persistedFlowCount += 1
								},
							},
							(progress) => {
								waiterProgress[wid]?.push(
									progress ? progress.message : '<undefined>',
								)
								if (action.throwingProgress) {
									throw new Error('renderer exploded')
								}
							},
							action.mode,
						)

						if (!isPromiseLike<AuthenticationWaiterOutcome>(rawJoin)) {
							observe('error', 'join did not return a Promise')
							return
						}
						rawJoin.then(
							(value) => {
								liveSettledWaiters[wid] = value
							},
							(reason: unknown) => {
								liveSettledWaiters[wid] = normalizeSettlement({
									status: 'rejected',
									reason,
								})
							},
						)
						waiterPromises.set(wid, rawJoin)
						if (!action.preDisconnected && disconnectListener) {
							waiterOrder.push(wid)
							waiterDisconnects.set(wid, () => {
								const fn = disconnectListener
								disconnectListener = undefined
								fn?.()
							})
						}
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'disconnect': {
						const liveIds = waiterOrder.filter((id) =>
							waiterDisconnects.has(id),
						)
						if (liveIds.length > 0) {
							const wid = liveIds[action.waiterIndex % liveIds.length]
							if (wid) {
								const fn = waiterDisconnects.get(wid)
								waiterDisconnects.delete(wid)
								fn?.()
								// Fire duplicate disconnect notification to verify idempotency.
								fn?.()
							}
						}
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'reportProgress': {
						const handle = liveFlows.find(
							(f) =>
								f.identity === action.identity &&
								!f.settled &&
								!f.signal.aborted,
						)
						if (handle) {
							handle.report({ phase: 'notice', message: action.stepTag })
						}
						// Also fire a stale report from any finished flow: must be ignored.
						for (const staleReport of finishedReports) {
							staleReport({ phase: 'notice', message: 'stale-after-finish' })
						}
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'completeFlow': {
						const lingering = liveFlows.find(
							(f) =>
								f.identity === action.identity &&
								f.signal.aborted &&
								!f.settled,
						)
						if (lingering) {
							lingering.resolve('stale-token')
							await flushMicrotasks()
							recordStep()
							break
						}
						const handle = liveFlows.find(
							(f) => f.identity === action.identity && !f.settled,
						)
						if (handle) {
							handle.resolve('token-ok')
							await coordinator.settled(action.identity)
						} else if (
							!liveFlows.some(
								(f) => f.identity === action.identity && !f.settled,
							)
						) {
							await coordinator.settled(action.identity)
						}
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'failFlow': {
						const handle = liveFlows.find(
							(f) =>
								f.identity === action.identity &&
								!f.settled &&
								!f.signal.aborted,
						)
						if (handle) {
							handle.reject(
								action.kind === 'reauth'
									? new RuntimeOperationError('reauth-required', 'reauth')
									: action.kind === 'non-error'
										? 'plain-string-failure'
										: new Error('upstream boom'),
							)
							await coordinator.settled(action.identity)
						} else if (
							!liveFlows.some(
								(f) => f.identity === action.identity && !f.settled,
							)
						) {
							await coordinator.settled(action.identity)
						}
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'advanceTime': {
						await vi.advanceTimersByTimeAsync(action.ms)
						await flushMicrotasks()
						recordStep()
						break
					}

					case 'close': {
						const hadLive = liveFlows.some((f) => !f.settled)
						const closePromise = coordinator.close()
						if (hadLive && liveFlows.some((f) => !f.settled)) {
							// If a flow ignores abort, close() must stay pending until it finishes.
							if (await withinTurns(closePromise, 2)) {
								closeWaitedForAbortedFlow = false
							}
							releaseAllLingering()
						}
						await closePromise
						await flushMicrotasks()
						recordStep()
						break
					}
				}
			}

			// Teardown: close coordinator and release any lingering ignoreAbortOnStart flows.
			const finalClose = coordinator.close()
			if (liveFlows.some((f) => !f.settled)) {
				if (await withinTurns(finalClose, 2)) {
					closeWaitedForAbortedFlow = false
				}
				releaseAllLingering()
			}
			await finalClose

			// Duplicate disconnect notifications after completion must be harmless no-ops.
			for (const cb of rawDisconnectCallbacks) cb()

			const waiterEntries = [...waiterPromises.entries()]
			const settledAll = Promise.allSettled(waiterEntries.map(([, p]) => p))
			if (!(await withinTurns(settledAll, 10))) {
				observe('settledWithinTurns', false)
				return
			}
			const results = await settledAll
			const waiterOutcomes: Record<string, WaiterSettlement> = {}
			for (let i = 0; i < waiterEntries.length; i += 1) {
				const entry = waiterEntries[i]
				const res = results[i]
				if (entry && res) {
					waiterOutcomes[entry[0]] = normalizeSettlement(res)
				}
			}

			observe('summary', {
				stepActiveFlows,
				stepModes,
				stepSettledWaiters,
				stepAbortedFlows,
				waiterOutcomes,
				waiterProgress,
				persistedFlowCount,
				startedFlowCount,
				finalActiveFlows: coordinator.activeFlows(),
				remainingListeners: subscribedListeners.size,
				extraUnsubscribeCalls,
				remainingTimers: vi.getTimerCount(),
				closeWaitedForAbortedFlow,
			} satisfies ModelSummary)
		} catch (error) {
			observe('error', error instanceof Error ? error.message : String(error))
		} finally {
			releaseAllLingering()
			await coordinator.close().catch(() => {})
			clock.release()
		}
	},
	check: (_h, observations: readonly Observation[], expected) => {
		const err = observations.find((o) => o.checkpoint === 'error')
		if (err) {
			return violation(
				'error',
				`AuthenticationCoordinator threw unexpectedly: ${String(err.value)}`,
				'single-flight lifecycle',
			)
		}
		const stalled = observations.find(
			(o) => o.checkpoint === 'settledWithinTurns' && o.value === false,
		)
		if (stalled) {
			return violation(
				'settledWithinTurns',
				'waiter promises did not settle after close()',
				'single-flight lifecycle',
			)
		}
		const actual = observations.find((o) => o.checkpoint === 'summary')?.value
		return (
			differs(
				'summary',
				'single-flight lifecycle',
				actual,
				expected,
				'AuthenticationCoordinator diverged from single-flight lifecycle contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'allows-refresh-to-join-interactive',
			law: 'single-flight lifecycle',
			difference: 'diverged from single-flight lifecycle contract',
			history: { constructed: 'refresh-rejected-on-interactive' },
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'summary') return o
					const s = o.value as ModelSummary
					return {
						...o,
						value: {
							...s,
							waiterOutcomes: {
								...s.waiterOutcomes,
								w2: { status: 'completed' },
							},
						},
					}
				}),
		},
		{
			name: 'starts-flow-for-pre-disconnected-sole-caller',
			law: 'single-flight lifecycle',
			difference: 'diverged from single-flight lifecycle contract',
			history: {
				constructed: 'pre-disconnected-sole-caller-does-not-start-flow',
			},
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'summary') return o
					const s = o.value as ModelSummary
					return {
						...o,
						value: { ...s, startedFlowCount: s.startedFlowCount + 1 },
					}
				}),
		},
		{
			name: 'persists-aborted-flow',
			law: 'single-flight lifecycle',
			difference: 'diverged from single-flight lifecycle contract',
			history: {
				constructed:
					'aborted-flow-resolving-later-never-persists-or-evicts-replacement',
			},
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'summary') return o
					const s = o.value as ModelSummary
					return {
						...o,
						value: { ...s, persistedFlowCount: s.persistedFlowCount + 1 },
					}
				}),
		},
		{
			name: 'delays-disconnect-settlement-until-flow-ends',
			law: 'single-flight lifecycle',
			difference: 'diverged from single-flight lifecycle contract',
			history: { constructed: 'partial-and-final-disconnect-restarts' },
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'summary') return o
					const s = o.value as ModelSummary
					return {
						...o,
						value: {
							...s,
							stepSettledWaiters: s.stepSettledWaiters.map((step, i) =>
								i === 2 ? {} : step,
							),
						},
					}
				}),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 2: Interactive input failover across disconnecting waiters
// ---------------------------------------------------------------------------

type WaiterInputBehavior =
	| 'answer'
	| 'disconnect-during-input'
	| 'reject-while-connected'

interface InputFailoverHistory {
	behaviors: WaiterInputBehavior[]
}

interface InputFailoverExpected {
	persistedValue: string | undefined
	waiterOutcomes: WaiterSettlement[]
	promptedWaiters: number[]
}

function modelInputFailover(h: InputFailoverHistory): InputFailoverExpected {
	const promptedWaiters: number[] = []
	const outcomes: WaiterSettlement[] = h.behaviors.map(() => ({
		status: 'error',
		code: 'cancelled',
		hasMessage: true,
	}))

	let persistedValue: string | undefined
	let finalOutcome: WaiterSettlement = {
		status: 'error',
		code: 'cancelled',
		hasMessage: true,
	}

	for (let i = 0; i < h.behaviors.length; i += 1) {
		const behavior = h.behaviors[i]
		promptedWaiters.push(i)
		if (behavior === 'disconnect-during-input') {
			outcomes[i] = { status: 'disconnected' }
			continue
		}
		if (behavior === 'answer') {
			persistedValue = `answer-${i}`
			finalOutcome = { status: 'completed' }
			for (let j = i; j < h.behaviors.length; j += 1) {
				outcomes[j] = finalOutcome
			}
			return { persistedValue, waiterOutcomes: outcomes, promptedWaiters }
		}
		// reject-while-connected
		finalOutcome = {
			status: 'error',
			code: 'reauth-required',
			hasMessage: true,
		}
		for (let j = i; j < h.behaviors.length; j += 1) {
			outcomes[j] = finalOutcome
		}
		return {
			persistedValue: undefined,
			waiterOutcomes: outcomes,
			promptedWaiters,
		}
	}

	return { persistedValue, waiterOutcomes: outcomes, promptedWaiters }
}

const inputFailoverArb: fc.Arbitrary<InputFailoverHistory> = fc.record({
	behaviors: fc.array(
		fc.constantFrom<WaiterInputBehavior>(
			'answer',
			'disconnect-during-input',
			'reject-while-connected',
		),
		{ minLength: 1, maxLength: 4 },
	),
})

const inputFailoverConstructed: ConstructedHistory<InputFailoverHistory>[] = [
	{
		name: 'failover-to-second-waiter',
		enters: ['failover-succeeded'],
		build: () => ({ behaviors: ['disconnect-during-input', 'answer'] }),
	},
	{
		name: 'all-waiters-disconnect',
		enters: ['all-disconnected'],
		build: () => ({
			behaviors: ['disconnect-during-input', 'disconnect-during-input'],
		}),
	},
	{
		name: 'connected-waiter-rejects-stops-failover',
		enters: ['connected-rejection'],
		build: () => ({ behaviors: ['reject-while-connected', 'answer'] }),
	},
]

oracleProperty<InputFailoverHistory, InputFailoverExpected>({
	id: 'authentication-coordinator.input-failover',
	owns: [
		'src/authentication-coordinator.ts#AuthenticationCoordinator.join',
		'src/authentication-coordinator.ts#AuthenticationCoordinator.close',
	],
	law: {
		statement:
			'When requestInput is called on a shared Authentication Flow, disconnecting the prompted waiter hands input to the next surviving waiter; a connected waiter rejection immediately fails the flow without prompting later waiters; if all waiters disconnect, the flow cancels without persisting.',
		authority:
			'docs/adr/0008-calls-wait-for-shared-authorization.md & GLOSSARY.md (Caller Input)',
		limits: 'Covers 1..4 waiters joining before requestInput is invoked.',
	},
	histories: {
		arbitrary: inputFailoverArb,
		runs: 80,
		fixedSeeds: [42, 1337],
		states: ['failover-succeeded', 'all-disconnected', 'connected-rejection'],
		constructed: inputFailoverConstructed,
	},
	model: (h) => modelInputFailover(h),
	reached: (h) => {
		const states: string[] = []
		const firstNonDisconnect = h.behaviors.findIndex(
			(b) => b !== 'disconnect-during-input',
		)
		if (firstNonDisconnect === -1) {
			states.push('all-disconnected')
		} else if (
			h.behaviors[firstNonDisconnect] === 'answer' &&
			firstNonDisconnect > 0
		) {
			states.push('failover-succeeded')
		} else if (h.behaviors[firstNonDisconnect] === 'reject-while-connected') {
			states.push('connected-rejection')
		}
		return states
	},
	driver: async (h, observe) => {
		const coordinator = new AuthenticationCoordinator({ timeoutMs: 5000 })
		const promptedWaiters: number[] = []
		let persistedValue: string | undefined
		let triggerInput!: () => void
		const inputGate = new Promise<void>((resolve) => {
			triggerInput = resolve
		})

		const maxPrompts = h.behaviors.length + 2
		const promises: Promise<AuthenticationWaiterOutcome>[] = []
		try {
			for (let i = 0; i < h.behaviors.length; i += 1) {
				const idx = i
				const behavior = h.behaviors[i]
				let onDisconnectCb: (() => void) | undefined

				const caller: RuntimeCaller = {
					id: `caller-${idx}`,
					send: async () => {},
					onDisconnect: (listener) => {
						onDisconnectCb = listener
						return () => {
							onDisconnectCb = undefined
						}
					},
					requestInput: async () => {
						promptedWaiters.push(idx)
						if (promptedWaiters.length > maxPrompts) {
							// Break infinite retry loops deterministically so the law catches them.
							onDisconnectCb?.()
							return 'loop-guard-break'
						}
						if (behavior === 'disconnect-during-input') {
							onDisconnectCb?.()
							throw new Error('caller disconnected')
						}
						if (behavior === 'reject-while-connected') {
							throw new RuntimeOperationError('reauth-required', 'no tty')
						}
						return `answer-${idx}`
					},
				}

				const rawJoin: unknown = coordinator.join<string>('idA', caller, {
					start: async (_signal, requestInput) => {
						await inputGate
						const answer = await requestInput({
							type: 'oauth-client',
							serverName: 'srv',
							redirectUri: 'http://127.0.0.1/cb',
							issuer: 'https://auth.example.com',
							scopes: ['read'],
						})
						return String(answer)
					},
					persist: async (value) => {
						persistedValue = value
					},
				})
				if (!isPromiseLike<AuthenticationWaiterOutcome>(rawJoin)) {
					observe('error', 'join did not return a Promise')
					return
				}
				rawJoin.catch(() => {})
				promises.push(rawJoin)
			}

			triggerInput()
			const settled = await Promise.allSettled(promises)
			await coordinator.close()

			observe('failover', {
				persistedValue,
				waiterOutcomes: settled.map(normalizeSettlement),
				promptedWaiters,
			} satisfies InputFailoverExpected)
		} catch (error) {
			observe('error', error instanceof Error ? error.message : String(error))
		} finally {
			await coordinator.close().catch(() => {})
		}
	},
	check: (_h, observations: readonly Observation[], expected) => {
		const err = observations.find((o) => o.checkpoint === 'error')
		if (err) {
			return violation(
				'error',
				`AuthenticationCoordinator threw unexpectedly: ${String(err.value)}`,
				'interactive input failover',
			)
		}
		const actual = observations.find((o) => o.checkpoint === 'failover')?.value
		return (
			differs(
				'failover',
				'interactive input failover',
				actual,
				expected,
				'AuthenticationCoordinator input failover diverged from contract',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'skips-failover-on-disconnect',
			law: 'interactive input failover',
			difference: 'input failover diverged from contract',
			history: { constructed: 'failover-to-second-waiter' },
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'failover') return o
					const v = o.value as InputFailoverExpected
					return {
						...o,
						value: { ...v, persistedValue: undefined, promptedWaiters: [0] },
					}
				}),
		},
	],
})

// ---------------------------------------------------------------------------
// Property 3: Real RuntimeAuthentication grant-write cancellation fence
// (ORC-014 receiving witness across AuthenticationCoordinator -> RuntimeAuthentication)
// ---------------------------------------------------------------------------

type GrantFenceScenario = {
	initialAuth: 'none' | 'oauth'
	launchReplacement: boolean
	/** When true, flow 1 queues grants.update() BEFORE its final waiter disconnects (TOCTOU window). */
	queueWriteBeforeDisconnect: boolean
	/** Controls whether cancelled write or replacement write starts first. */
	cancelledStartsFirst: boolean
	choices: number[]
}

interface GrantFenceExpected {
	firstOutcome: 'disconnected'
	replacementOutcome: 'ready' | 'disconnected' | 'none'
	finalAuthKind: 'none' | 'oauth'
	storedAccessToken: string | undefined
	cancelledWriteRejected: boolean
}

function makeInMemoryStores(
	initialAuth: 'none' | 'oauth',
	holdFirstUpdate?: Promise<void>,
): {
	stores: RuntimeStores
	getState: () => RuntimeState
} {
	const state: RuntimeState = {
		registry: {
			version: 3,
			servers: {
				srv: {
					transport: 'http',
					url: 'https://mcp.example.com',
					auth:
						initialAuth === 'none'
							? { kind: 'none' }
							: {
									kind: 'oauth',
									accounts: ['default'],
									selection: { strategy: 'pinned', account: 'default' },
								},
				},
			},
		},
		credentials: {
			version: 4,
			oauth: {},
			bearer: {},
			headers: {},
			stdioEnv: {},
		},
		schemas: { version: 1, servers: {} },
	}

	let queue: Promise<void> = holdFirstUpdate ?? Promise.resolve()
	const stores: RuntimeStores = {
		registry: { read: async () => structuredClone(state.registry) },
		credentials: { read: async () => structuredClone(state.credentials) },
		schemas: { read: async () => structuredClone(state.schemas) },
		readState: async () => structuredClone(state),
		updateState: async <T>(
			update: (s: RuntimeState) => T | Promise<T>,
		): Promise<T> => {
			let result!: T
			const next = queue.then(async () => {
				result = await update(state)
			})
			queue = next.then(
				() => {},
				() => {},
			)
			await next
			return result
		},
		readSnapshot: async () => ({ version: 2, servers: {} }),
		upsertServer: async () => {},
		removeServers: async () => [],
	}
	return { stores, getState: () => state }
}

const grantFenceArb: fc.Arbitrary<GrantFenceScenario> = fc.record({
	initialAuth: fc.constantFrom<'none' | 'oauth'>('none', 'oauth'),
	launchReplacement: fc.boolean(),
	queueWriteBeforeDisconnect: fc.boolean(),
	cancelledStartsFirst: fc.boolean(),
	choices: fc.array(fc.integer({ min: 0, max: 3 }), {
		minLength: 2,
		maxLength: 6,
	}),
})

const grantFenceConstructed: ConstructedHistory<GrantFenceScenario>[] = [
	{
		name: 'cancelled-flow-must-not-promote-none-server-to-oauth',
		enters: ['none-unchanged'],
		build: () => ({
			initialAuth: 'none',
			launchReplacement: false,
			queueWriteBeforeDisconnect: false,
			cancelledStartsFirst: true,
			choices: [0, 1, 0, 1],
		}),
	},
	{
		name: 'queued-write-before-disconnect-aborted-inside-transaction',
		enters: ['queued-before-disconnect', 'none-unchanged'],
		build: () => ({
			initialAuth: 'none',
			launchReplacement: false,
			queueWriteBeforeDisconnect: true,
			cancelledStartsFirst: true,
			choices: [0, 0],
		}),
	},
	{
		name: 'cancelled-flow-must-not-overwrite-replacement-grant',
		enters: ['replacement-preserved'],
		build: () => ({
			initialAuth: 'oauth',
			launchReplacement: true,
			queueWriteBeforeDisconnect: false,
			cancelledStartsFirst: false,
			choices: [1, 0, 1, 0],
		}),
	},
]

function makeTokenGrant(accessToken: string): OAuthGrant {
	return {
		tokens: {
			value: {
				access_token: accessToken,
				token_type: 'Bearer',
			},
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		},
	}
}

oracleProperty<GrantFenceScenario, GrantFenceExpected>({
	id: 'runtime-authentication.aborted-grant-write-fence',
	owns: ['src/runtime-authentication.ts#RuntimeAuthentication.authorize'],
	law: {
		statement:
			'When the final caller disconnects from a RuntimeAuthentication OAuth flow, any late grants.update() from that aborted flow MUST be rejected without mutating stored credentials or promoting a none-auth server to oauth, and MUST NOT overwrite credentials written by a subsequent replacement flow regardless of interleaving.',
		authority:
			'docs/adr/0004-single-flight-authentication-per-credential-identity.md & docs/adr/0009-a-challenge-is-the-oauth-discovery-entry.md',
		limits:
			'Exercises real RuntimeAuthentication and in-memory RuntimeStores with a controlled authorizeOAuth stub and scheduleFrom interleaving.',
	},
	histories: {
		arbitrary: grantFenceArb,
		runs: 60,
		fixedSeeds: [42, 1337],
		states: [
			'none-unchanged',
			'queued-before-disconnect',
			'replacement-preserved',
		],
		constructed: grantFenceConstructed,
	},
	model: (h) => ({
		firstOutcome: 'disconnected',
		replacementOutcome: h.launchReplacement ? 'ready' : 'none',
		finalAuthKind: h.launchReplacement ? 'oauth' : h.initialAuth,
		storedAccessToken: h.launchReplacement ? 'replacement-token' : undefined,
		cancelledWriteRejected: true,
	}),
	reached: (h) => {
		const states: string[] = []
		if (h.initialAuth === 'none' && !h.launchReplacement) {
			states.push('none-unchanged')
		}
		if (h.queueWriteBeforeDisconnect) {
			states.push('queued-before-disconnect')
		}
		if (h.launchReplacement) {
			states.push('replacement-preserved')
		}
		return states
	},
	driver: async (h, observe) => {
		const scheduler = scheduleFrom(h.choices)
		let releaseStoreGate!: () => void
		const storeGate = h.queueWriteBeforeDisconnect
			? new Promise<void>((resolve) => {
					releaseStoreGate = resolve
				})
			: undefined
		const { stores, getState } = makeInMemoryStores(h.initialAuth, storeGate)
		let callCount = 0
		let cancelledWriteRejected = false
		let releaseFirstGate!: () => void
		const firstGate = new Promise<void>((resolve) => {
			releaseFirstGate = resolve
		})
		let firstAuthorizerEntered!: () => void
		const firstEntered = new Promise<void>((resolve) => {
			firstAuthorizerEntered = resolve
		})

		let runCancelledWrite: (() => Promise<void>) | undefined
		let runReplacementWrite: (() => Promise<void>) | undefined

		const auth = new RuntimeAuthentication(stores, {
			authorizeOAuth: async ({ grants }) => {
				const seq = ++callCount
				if (seq === 1) {
					if (h.queueWriteBeforeDisconnect) {
						// Queue grants.update() BEFORE the caller disconnects; the store
						// lock holds it until after disconnect so the fence must run
						// inside stores.updateState().
						const queued = grants
							.update(() => makeTokenGrant('stale-cancelled-token'))
							.catch(() => {
								cancelledWriteRejected = true
							})
						firstAuthorizerEntered()
						await queued
						return
					}
					firstAuthorizerEntered()
					await firstGate
					await new Promise<void>((resolve) => {
						runCancelledWrite = async () => {
							try {
								await grants.update(() =>
									makeTokenGrant('stale-cancelled-token'),
								)
							} catch {
								cancelledWriteRejected = true
							}
							resolve()
						}
					})
					return
				}
				if (h.queueWriteBeforeDisconnect) {
					await grants.update(() => makeTokenGrant('replacement-token'))
					return
				}
				await new Promise<void>((resolve) => {
					runReplacementWrite = async () => {
						await grants.update(() => makeTokenGrant('replacement-token'))
						resolve()
					}
				})
			},
		})

		let disconnectFirst: (() => void) | undefined
		const firstCaller: RuntimeCaller = {
			id: 'caller-1',
			send: async () => {},
			requestInput: async () => null,
			onDisconnect: (listener) => {
				disconnectFirst = listener
				return () => {
					disconnectFirst = undefined
				}
			},
		}

		try {
			const challenge =
				h.initialAuth === 'none'
					? {
							status: 401 as const,
							resourceMetadataUrl:
								'https://mcp.example.com/.well-known/oauth-protected-resource',
						}
					: undefined

			const firstPromise = auth.authorize('srv', firstCaller, {
				challenge,
				interactive: true,
			})
			await firstEntered
			// Disconnect the sole caller, aborting the first flow.
			disconnectFirst?.()
			const firstOutcome = await firstPromise

			let replacementPromise: Promise<'ready' | 'disconnected'> | undefined
			if (h.launchReplacement) {
				const secondCaller: RuntimeCaller = {
					id: 'caller-2',
					send: async () => {},
					requestInput: async () => null,
					onDisconnect: () => () => {},
				}
				replacementPromise = auth.authorize('srv', secondCaller, {
					challenge,
					interactive: true,
				})
			}

			if (h.queueWriteBeforeDisconnect) {
				releaseStoreGate?.()
			} else {
				releaseFirstGate()
				// Let both authorizers reach their write handoff point.
				for (let i = 0; i < 6; i += 1) await Promise.resolve()
				// Schedule write start order explicitly via scheduleFrom.
				const order = h.cancelledStartsFirst
					? [
							{
								label: 'cancelled write',
								queue: 'cancelled',
								fn: runCancelledWrite,
							},
							{
								label: 'replacement write',
								queue: 'replacement',
								fn: runReplacementWrite,
							},
						]
					: [
							{
								label: 'replacement write',
								queue: 'replacement',
								fn: runReplacementWrite,
							},
							{
								label: 'cancelled write',
								queue: 'cancelled',
								fn: runCancelledWrite,
							},
						]
				for (const item of order) {
					if (item.fn) {
						const fn = item.fn
						void scheduler.schedule(
							Promise.resolve().then(() => fn()),
							item.label,
							item.queue,
						)
					}
				}
				await scheduler.waitIdle()
			}

			const replacementOutcome = replacementPromise
				? await replacementPromise
				: 'none'
			await auth.close()

			const finalState = getState()
			const srv = finalState.registry.servers.srv
			const finalAuthKind =
				srv && srv.transport !== 'stdio' && srv.auth.kind === 'oauth'
					? 'oauth'
					: 'none'
			const storedAccessToken =
				finalState.credentials.oauth.srv?.accounts.default?.tokens?.value
					.access_token

			observe('fence', {
				firstOutcome: firstOutcome as 'disconnected',
				replacementOutcome,
				finalAuthKind,
				storedAccessToken,
				cancelledWriteRejected,
			} satisfies GrantFenceExpected)
		} catch (error) {
			observe('error', error instanceof Error ? error.message : String(error))
		} finally {
			releaseStoreGate?.()
			releaseFirstGate()
			await auth.close().catch(() => {})
		}
	},
	check: (_h, observations: readonly Observation[], expected) => {
		const err = observations.find((o) => o.checkpoint === 'error')
		if (err) {
			return violation(
				'error',
				`RuntimeAuthentication threw unexpectedly: ${String(err.value)}`,
				'aborted grant write fence',
			)
		}
		const actual = observations.find((o) => o.checkpoint === 'fence')?.value
		return (
			differs(
				'fence',
				'aborted grant write fence',
				actual,
				expected,
				'aborted authentication flow mutated stored credentials or server auth kind',
			) ?? pass
		)
	},
	calibrations: [
		{
			name: 'leaks-cancelled-grant-into-none-server',
			law: 'aborted grant write fence',
			difference: 'mutated stored credentials or server auth kind',
			history: {
				constructed: 'cancelled-flow-must-not-promote-none-server-to-oauth',
			},
			corrupt: (trace) =>
				trace.map((o) => {
					if (o.checkpoint !== 'fence') return o
					const v = o.value as GrantFenceExpected
					return {
						...o,
						value: {
							...v,
							finalAuthKind: 'oauth',
							storedAccessToken: 'stale-cancelled-token',
							cancelledWriteRejected: false,
						},
					}
				}),
		},
	],
})
