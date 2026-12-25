# 04 · Fleet: service, lifecycle, engine, spawn/stop

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-core`
- **Scope:** Fleet: service, lifecycle, engine, spawn/stop.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −105 lines

## Task index

| ID              | Type     | Severity | Title                                                        | Lines removed |
| --------------- | -------- | -------- | ------------------------------------------------------------ | ------------: |
| `fleet-core-S2` | simplify | high     | Delete the unused remote-executor layer around worker launch |           105 |

## Bug fixes

## Simplifications

### `fleet-core-S2` · Delete the unused remote-executor layer around worker launch

- **Payoff:** high (≈ −105 lines) · **Confidence:** high
- **Files:** `lib/fleet/executor.ts`, `lib/fleet/scheduler.ts`, `test/fleet-analytics-executor.test.ts`
- **Find:** in `lib/fleet/executor.ts`, the line `export async function executeFleetWorker(`
- **Symbol:** `executeFleetWorker, FleetWorkerExecutor, localFleetWorkerExecutor`

**Today.** The file describes itself as an "Optional execution seam for a future remote/cloud Fleet worker launcher". git grep shows one production use: scheduler.ts:41 (import) and scheduler.ts:154 (`spawn: overrides.spawn ?? executeFleetWorker`), called with one argument. optionalExecutor is never passed outside test/fleet-analytics-executor.test.ts, so production always ends in spawnFleetWorker(input). AGENTS.md names PtyTransport as the place to add remote execution.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. Delete lib/fleet/executor.ts.
2. lib/fleet/scheduler.ts: delete line 41 (`import { executeFleetWorker } from "./executor";`) and change line 154 to `spawn: overrides.spawn ?? spawnFleetWorker,`. spawnFleetWorker is already imported from "./spawn" at line 38.
3. test/fleet-analytics-executor.test.ts: delete the describe block "Fleet worker executor adapter" (125-187), the imports at lines 13-17, and the now unused `vi` import (line 8). Keep the analytics tests.

**Verify.** `npm run test:unit -- test/fleet-analytics-executor.test.ts` · `npx tsc --noEmit`

**Risk.** None at runtime: the call resolves to the same function. The test file keeps its name although it then only covers analytics.

**Commit.** `refactor(fleet-core): Delete the unused remote-executor layer around worker launch`
