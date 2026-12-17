---
type: Reference
title: MCPX Oracle Suite Review & Mutation Closure Evidence
description: >
  Versioned ORC-001..ORC-016 audit record, pre-fix RED counterexamples for
  repaired production bugs, and oracle-gaps mutation closure ledger.
---

# MCPX Oracle Suite Evidence

## Suites & Ownership

| Suite                                               | Owned Production Targets                                                                                                                 | Properties |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `tests/oracle/names.oracle.ts`                      | `src/names.ts` (`assertServerName`, `assertAccountName`, `toJsName`, `isJsName`, `assignJsNames`)                                        | 3          |
| `tests/oracle/runtime-protocol.oracle.ts`           | `src/runtime-protocol.ts` (`RuntimeConnectionState.accept`, `createHello`, `parseRuntimeIntent`, `isRuntimeInputFrame`)                  | 3          |
| `tests/oracle/authentication-coordinator.oracle.ts` | `src/authentication-coordinator.ts` (`AuthenticationCoordinator.*`), `src/runtime-authentication.ts` (`RuntimeAuthentication.authorize`) | 3          |

## Production Bugs Caught (RED -> GREEN Evidence)

1. **`src/names.ts#assignCommandNames` (removed in 1.0; superseded by `assignJsNames`) — falsy empty-string collision bypass**
   - **Pre-fix RED**: `names.command-normalization-and-assignment` failed at checkpoint `assignment` on constructed witness `["", "tool"]` and shrunk random counterexample `["", " "]` (seed `384334424`, path `96:1:3:2`): production returned `{ ok: true, entries: [["", "tool"], ["tool", "tool"]] }` instead of throwing a collision error because `if (!existing)` treated `""` as missing.
   - **Fix**: Replaced `if (!existing)` with `if (existing === undefined)` and removed unreachable duplicate `result.set(toolName, base)` on exact duplicates.
2. **`src/authentication-coordinator.ts#AuthenticationCoordinator.join` — pre-disconnected sole caller launched flow**
   - **Pre-fix RED**: `authentication-coordinator.single-flight-lifecycle` failed at checkpoint `summary` on constructed witness `pre-disconnected-sole-caller-does-not-start-flow` and shrunk random counterexample `[{ type: "join", identity: "idA", preDisconnected: true }, ...]` (seed `-1928135675`): `startedFlowCount` was `1` instead of `0`.
   - **Fix**: When `created && entry.waiters.size === 0`, tear down `#running` and `clearTimeout(entry.timer)` without invoking `#runFlow`.
3. **`src/authentication-coordinator.ts#AuthenticationCoordinator.#runFlow` — aborted flow persisted credentials**
   - **Witness**: `aborted-flow-resolving-later-never-persists-or-evicts-replacement` in `authentication-coordinator.single-flight-lifecycle`; verified by `oracle-gaps` that mutating `if (entry.controller.signal.aborted)` to `false` is killed on the reproducible constructed route.
   - **Fix**: Check `entry.controller.signal.aborted` before `entry.flow.persist(value)` and throw `entry.controller.signal.reason`. Removed redundant `entry.finished` flag shadowed by `entry.waiters.clear()` and redundant `#flows.get(identity) === entry` guard in `#removeWaiter`.
4. **`src/runtime-authentication.ts#RuntimeAuthentication.#grantStore` — aborted OAuth flow mutated store during `start()`**
   - **Pre-fix RED**: `runtime-authentication.aborted-grant-write-fence` failed at checkpoint `fence` on constructed witness `cancelled-flow-must-not-promote-none-server-to-oauth` and shrunk random counterexample `{"initialAuth":"none","launchReplacement":false,"choices":[0,0]}` (seed `1383953424`): `cancelledWriteRejected: false`, `finalAuthKind: "oauth"`, `storedAccessToken: "stale-cancelled-token"`.
   - **Fix**: Passed flow `signal` into `#grantStore(serverName, account, create, signal)` and enforced `if (signal.aborted) throw signal.reason` inside `stores.updateState(...)`. Covered both queued-before-disconnect TOCTOU (`queued-write-before-disconnect-aborted-inside-transaction`) and both start orderings against a replacement flow via `scheduleFrom`.

## `oracle-gaps` Mutation Closure Ledger

| Source                              | Scope                     | Mutants | Killed | Gaps | Status                                       |
| ----------------------------------- | ------------------------- | ------: | -----: | ---: | -------------------------------------------- |
| `src/names.ts`                      | Full                      |      27 |     27 |    0 | Closed (0 gaps; 1 dead-code line removed).   |
| `src/runtime-protocol.ts`           | Full                      |     247 |    247 |    0 | Closed (0 gaps).                             |
| `src/runtime-authentication.ts`     | `--diff-base origin/main` |       9 |      9 |    0 | Closed (0 gaps on all changed lines).        |
| `src/authentication-coordinator.ts` | Full                      |     124 |    121 |    2 | Closed with 2 documented limits (see below). |

### Documented Remaining Gaps (`src/authentication-coordinator.ts`)

1. `src/authentication-coordinator.ts#AuthenticationCoordinator.#createFlow:delete-call:timer . unref ( )` (`M61`)
   - **Documented limit (fake-timer boundary)**: `timer.unref()` only affects Node process exit keepalive and is not observable under `useOracleClock` fake timers; explicitly declared in `law.limits` (real-process keepalive verification is out of scope for unit-speed fake-clock oracles).
2. `src/authentication-coordinator.ts#AuthenticationCoordinator.#requestInput:if-false:if ( ! waiter ) ...` (`M94`)
   - **Unreachable defensive narrowing guard**: Inside `while (!entry.controller.signal.aborted)`, `entry.waiters` is guaranteed non-empty because `#removeWaiter` synchronously aborts `controller` when the final waiter leaves. Retained solely for strict TypeScript narrowing without `!` non-null assertions.

_(Note: 1 `unowned` warning on `<module>` private field initializer `#accepting = true` is a framework ownership-mapping artifact.)_

## ORC-001..ORC-016 Checklist Summary

- **ORC-001 (Contract authority & limits)**: Every `oracleProperty` declares `law.statement`, `law.authority` (ADRs / `GLOSSARY.md` / wire contracts), and explicit `law.limits`.
- **ORC-002 (Independent judgment)**: Pure reference models use explicit character tables, transition tables, and pure step functions without importing production classifiers or state machines.
- **ORC-003 (Literate responsibilities)**: Each oracle file opens with contract prose and separates law, model, grammar, driver, and check.
- **ORC-004 (Grammar controls)**: All arbitraries are shrink-safe without `fc.pre`; `runtime-protocol` varies optional fields, list emptiness, and enum values independently; constructed histories lock boundary witnesses.
- **ORC-005 (Production path & observation)**: Drivers call real production entry points, record step-by-step observations (including immediate per-step `stepSettledWaiters` and `stepAbortedFlows` on disconnect), and compare full intent objects on valid parses.
- **ORC-006 (Calibration)**: Every `oracleProperty` includes targeted `corrupt` calibrations rejecting plausible wrong answers.
- **ORC-007 (Dual-seed & replay)**: All properties run through `oracleProperty` with `fixedSeeds: [42, 1337]` and random exploration.
- **ORC-008 / ORC-009 (Minimality & vocabulary)**: Models retain only continuation-distinguishing state and use `GLOSSARY.md` terms (`Credential Identity`, `Authentication Flow`, `Caller Input`).
- **ORC-010 (Failure fidelity & cleanup)**: Drivers release fake clocks and close coordinators in `finally` blocks; synchronous/async errors are captured as observations.
- **ORC-011 (Second formulation)**: `names.js-name-assignment` pairs canonical model comparison with validity, injectivity and input-order-independence relations; not triggered for the remaining single-authority state machines.
- **ORC-012 (Review evidence)**: Recorded in this versioned file tied to the reviewed commit.
- **ORC-013 (Boundary witnesses)**: Length 64/65, prototype keys, `""` vs `"tool"`, `buffer`/`discard`/`pinned`, URL-only HTTP `addServer`, non-empty `syncSchemas` without `account`, pre-disconnect, and queued-before-disconnect TOCTOU boundaries are locked in `constructed` histories.
- **ORC-014 (Controlled-premise handoff)**: `runtime-authentication.aborted-grant-write-fence` provides the receiving witness bridging `AuthenticationCoordinator` abort signals to real `RuntimeAuthentication.#grantStore` transactional writes.
- **ORC-015 (Declared reach)**: Every declared state is entered by a `constructed` history and verified on every campaign.
- **ORC-016 (Law-only oracle files)**: Zero `test()`/`it()` or raw `fc.assert()` calls exist in `tests/oracle/*.oracle.ts`.
