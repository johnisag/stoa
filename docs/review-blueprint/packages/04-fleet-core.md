# 04 · Fleet: service, lifecycle, engine, spawn/stop

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-core`
- **Scope:** Fleet: service, lifecycle, engine, spawn/stop.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 2 simplifications · ≈ −303 lines

## Task index

| ID              | Type     | Severity | Title                                                                                                                     | Lines removed |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-core-S1` | simplify | high     | 17 hand-written BEGIN IMMEDIATE / COMMIT / ROLLBACK wrappers in lib/fleet duplicate better-sqlite3's built-in transaction |           198 |
| `fleet-core-S2` | simplify | high     | Delete the unused remote-executor layer around worker launch                                                              |           105 |

## Bug fixes

## Simplifications

### `fleet-core-S1` · 17 hand-written BEGIN IMMEDIATE / COMMIT / ROLLBACK wrappers in lib/fleet duplicate better-sqlite3's built-in transaction

- **Payoff:** high (≈ −198 lines) · **Confidence:** high
- **Files:** `lib/fleet/service.ts`, `lib/fleet/planner.ts`, `lib/fleet/task-review.ts`, `lib/fleet/plan-review.ts`, `lib/fleet/capability-runtime.ts`, `lib/fleet/task-fix-runtime.ts`, `lib/fleet/status-runtime.ts`, `lib/fleet/merge-runtime.ts`, `lib/fleet/session-admission.ts`, `lib/fleet/operator-actions.ts`, `lib/fleet/resource-runtime.ts`, `lib/fleet/approval-controls.ts`, `lib/fleet/durable-write.ts`, `lib/fleet/cost-runtime.ts`, `lib/fleet/verification.ts`, `lib/fleet/lifecycle.ts`, `lib/fleet/scheduler.ts`
- **Find:** in `lib/fleet/service.ts`, the line `function immediateTransaction<T>(db: Database.Database, callback: () => T): T {`
- **Symbol:** `immediateTransaction (and same-purpose local helpers)`

**Today.** Savepoint form (24 lines each): service.ts:441-464, planner.ts:116-139, task-review.ts:389-412, plan-review.ts:222-245, all `if (db.inTransaction) { SAVEPOINT ... } db.exec("BEGIN IMMEDIATE"); try { ... COMMIT } catch { ROLLBACK; throw }`. Pass-through form (`if (db.inTransaction) return fn();`, 12 lines each): capability-runtime 235-246, task-fix-runtime 109-120, status-runtime 57-68, merge-runtime 223-234, session-admission 75-86, operator-actions 117-128, resource-runtime 81-92, approval-controls 176-187, durable-write 46-57, cost-runtime 54-65. Plain form (11 lines each): verification 119-129, lifecycle 160-170, scheduler 190-200. node_modules/better-sqlite3/lib/methods/transaction.js does the same: BEGIN IMMEDIATE at top level, SAVEPOINT / RELEASE / ROLLBACK TO when nested, rollback and rethrow on error. The repo already uses the short form: app/api/sessions/route.ts:315-321 `if (db.inTransaction) return action(); return db.transaction(action).immediate();`, session-deletion.ts:472 and 561, projects.ts:403-415. None of the 117 callbacks scanned is async, and no test pins savepoint names or the wrapper text.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Keep every helper's name and signature and replace only its body, so no call site changes. Savepoint form: `return db.transaction(callback).immediate();`. Pass-through form: `return db.inTransaction ? fn() : db.transaction(fn).immediate();`. Plain form: `return db.transaction(fn).immediate();`. Do not touch the inline BEGIN blocks in automation.ts, supervisor.ts and planner.ts:749, which COMMIT or ROLLBACK on early returns.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. The built-in throws a TypeError if a callback returns a promise; no current callback does. In the plain form a nested call would now use a savepoint instead of throwing; no nested caller exists. Run all fleet-*.test.ts files.

**Commit.** `refactor(fleet-core): 17 hand-written BEGIN IMMEDIATE / COMMIT / ROLLBACK wrappers in lib/fleet duplicate better`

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
