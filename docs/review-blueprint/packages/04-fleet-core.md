# 04 · Fleet: service, lifecycle, engine, spawn/stop

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-core`
- **Scope:** Fleet: service, lifecycle, engine, spawn/stop.
- **Tasks:** 3 bug fixes · 0 dead-code removals · 2 simplifications · ≈ −317 lines

## Task index

| ID              | Type     | Severity | Title                                                                                                                     | Lines removed |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-core-B1` | bug      | critical | Fleet can never stop its own agent sessions: stopFleetSession always throws                                               |             6 |
| `fleet-core-B2` | bug      | high     | An operator retry of a launched task always fails because the new attempt inherits the old branch name                    |             3 |
| `fleet-core-B3` | bug      | medium   | Worktrees of earlier attempts can never be cleaned and hold repository capacity forever                                   |             5 |
| `fleet-core-S1` | simplify | high     | 17 hand-written BEGIN IMMEDIATE / COMMIT / ROLLBACK wrappers in lib/fleet duplicate better-sqlite3's built-in transaction |           198 |
| `fleet-core-S2` | simplify | high     | Delete the unused remote-executor layer around worker launch                                                              |           105 |

## Bug fixes

### `fleet-core-B1` · Fleet can never stop its own agent sessions: stopFleetSession always throws

- **Severity:** critical · **Confidence:** high
- **Files:** `lib/fleet/stop.ts`, `test/fleet-stop.test.ts`, `test/orchestration.test.ts`
- **Find:** in `lib/fleet/stop.ts`, the line `export async function stopFleetSession(`
- **Symbol:** `stopFleetSession`

**Problem.** stop.ts:16 calls `await killWorker(sessionId, false, finalStatus)`. killWorker (lib/orchestration.ts:908) starts with `findInteractiveWorkerSession(workerId)`, which calls assertInteractiveWorkerSession (137-141) and throws WorkerSessionAccessError unless isInteractiveSessionRole(session) is true. lib/session-role.ts:8-10 accepts only a null role or "interactive". Every Fleet launch passes `fleetOwner` (spawn.ts:136, planner.ts:906, plan-review.ts:520, task-review.ts:339 and 375), so spawnWorker stores a role from FLEET_SESSION_ROLES (fleet_worker, fleet_planner, fleet_plan_reviewer, fleet_task_reviewer, fleet_task_fixer; session-profile.ts:6-12). test/orchestration.test.ts:763-793 pins that killWorker rejects internal roles before touching the backend. git grep shows every production Fleet stop goes through stopFleetSession (scheduler, planner, plan-review, task-review, operator-actions, lifecycle, service). No test sees the failure because test/fleet-stop.test.ts:30 mocks killWorker and the other suites mock "@/lib/fleet/stop" or inject stopSession. History: stop.ts was last changed in fb3cf30 (#398, 2026-08-01); the role guard arrived one day later in fe5ba75 (#399).

**Failure scenario.** Any real run. The planner finishes, cleanupPlanner gets false from stopFleetSession, and approval keeps returning 409 "planner finalization and cleanup must finish before approval" (service.ts:1165). Workers that report stay cleanup_pending and keep their pty and provider leases. Cancel returns 409 "fleet cancellation cleanup remains pending" (service.ts:2440) while the unattended agents keep running and spending.

**Change.**

Stop through the session backend directly instead of the interactive-only helper. Replace the body of lib/fleet/stop.ts: remove the `killWorker` import and keep the other three imports.

export async function stopFleetSession(
sessionId: string,
finalStatus: "completed" | "failed" = "failed"
): Promise<boolean> {
const db = getDb();
const session = queries.getSession(db).get(sessionId) as Session | undefined;
if (!session) return true;
const backend = getSessionBackend();
const key = backendKeyForSession(session);
try {
await backend.kill(key).catch(() => undefined);
if (await backend.exists(key)) return false;
} catch {
return false;
}
queries.updateWorkerStatus(db).run(finalStatus, sessionId);
return true;
}

This does the same work killWorker did with cleanupWorktree=false (backend kill, then worker status). Do NOT loosen killWorker or its role guard. No caller needs to change: they all already handle `false`.

**Regression test.** Rewrite test/fleet-stop.test.ts: delete the "@/lib/orchestration" mock, make the session-backend mock return `{ kill, exists }` with a `kill` spy, and add `session_role: "fleet_worker"` to the session. Assert: (1) kill is called with "codex-session-1", the result is true and the status is "completed"; (2) exists=true returns false and the status stays "working"; (3) kill rejects but exists=false returns true. Also add one unmocked case to test/orchestration.test.ts: add `exists: async () => false` to its backend mock, spawn a worker with `fleetOwner` as in the test at line 352, call `stopFleetSession(worker.id, "completed")`, and expect true and backendKill called. That case throws before the fix.

**Verify.** `npm run test:unit -- test/fleet-stop.test.ts test/orchestration.test.ts` · `npx tsc --noEmit`

**Risk.** Cleanup that never ran in production (planner and reviewer worktree deletion after a confirmed stop) will run for real for the first time. Only test/fleet-stop.test.ts depends on the old implementation.

**Commit.** `fix(fleet-core): Fleet can never stop its own agent sessions: stopFleetSession always throws`

### `fleet-core-B2` · An operator retry of a launched task always fails because the new attempt inherits the old branch name

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/spawn.ts`, `lib/fleet/scheduler.ts`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/spawn.ts`, the line `export function fleetWorkerFeatureName(`
- **Symbol:** `fleetWorkerFeatureName`

**Problem.** fleetWorkerFeatureName returns `input.task.branch_name ?? fleet-<run8>-<task8>-<attempt>`. task.branch_name is written only after a launch is accepted (scheduler.ts:1519), and retryFleetTask clears worktree_path and head_sha but not branch_name (operator-actions.ts:474-493; test/fleet-operator-actions.test.ts:259 pins that). So attempt 2 is named from `feature/fleet-...-1`, and generateBranchName turns that into `feature/feature-fleet-...-1`. The accept transaction first writes the new branch to the worker row (scheduler.ts:1343-1357), then calls validateFleetOwnedSession (1474), which compares it with the task row that still holds the old branch and returns "Fleet task and worker branch identities differ" (846-852). The launch is then queued for cleanup as session_profile_invalid (1482). Automatic backoff retries are not affected because they only happen when no branch was ever stored.

**Failure scenario.** A worker launches, then fails or needs inspection. The operator clicks Retry. Attempt 2 starts, is rejected right after launch and is stopped, and the task goes back to needs_inspection. With the default max_attempts of 2 (schema.ts:1465, checked at scheduler.ts:1000) the only retry is used up, so the task can never finish.

**Change.**

Make both edits together.

1. lib/fleet/spawn.ts: fleetWorkerFeatureName must not read task.branch_name. Its whole body becomes: return `fleet-${input.run.id.slice(0, 8)}-${input.task.id.slice(0, 8)}-${input.attempt}`;
2. lib/fleet/scheduler.ts:1298, in the "prepared" transaction: change `UPDATE fleet_tasks SET base_sha = ? WHERE id = ?` to `UPDATE fleet_tasks SET base_sha = ?, branch_name = NULL WHERE id = ?`. The bound values do not change.
   Do not change retryFleetTask.

**Regression test.** In test/fleet-scheduler.test.ts: `const runId = addRun(); const taskId = addTask(runId, "lib/a.ts", 1);`, then `UPDATE fleet_tasks SET current_attempt = 1, branch_name = 'feature/fleet-attempt-1' WHERE id = ?`, then `await reconcileFleetRun(runId, schedulerDeps())`. Expect the task status "running", its branch_name to match /-2$/, and the worker status "running". Before the fix the worker is cleaned up and the task is needs_inspection.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** First attempts keep the same names, because branch_name is NULL until a launch is accepted. Attempt 1's branch stays on its worker row as evidence. The crash-recovery test at test/fleet-scheduler.test.ts:1641 derives both sides from expectedFleetWorkerBranch, so it stays green only if both edits are made.

**Commit.** `fix(fleet-core): An operator retry of a launched task always fails because the new attempt inherits the old`

### `fleet-core-B3` · Worktrees of earlier attempts can never be cleaned and hold repository capacity forever

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/lifecycle.ts`, `test/fleet-lifecycle.test.ts`
- **Find:** in `lib/fleet/lifecycle.ts`, the line `interface CleanupCandidate {`
- **Symbol:** `evaluateCleanupCandidate`

**Problem.** For worker and fixer candidates, lines 653 and 656 require the task's current worktree_path to equal the candidate's path. A task row has only one path. retryFleetTask sets it to NULL (operator-actions.ts:477) and the next launch overwrites it (scheduler.ts:1519), so the path of every earlier attempt fails with "task and worker worktree records differ" (658). previewFleetCleanup, previewFleetDestructiveAction and executeWorktreeCleanup all use this function, so no path can clean those worktrees. A finished worker keeps its worktree, repo_worktree and disk_bytes leases until that cleanup (executeWorktreeCleanup 1652-1680 is what releases them), and host admission counts reserved leases against 48 worktrees per repository (resource-admission.ts:71). git grep finds no test that mentions "worktree records differ".

**Failure scenario.** A task is retried, the run ends, and the operator archives it and cleans up. Attempt 1's worktree is silently left out, its directory stays on disk, and its repo_worktree and disk_bytes leases stay reserved. After enough retries across runs the per-repository limit is reached and Fleet refuses to launch anything in that repository.

**Change.**

Drop the task-path comparison. Ownership is still proven by the worker row path, hasExactWorkerLease, the session path, the Stoa worktree root and the main-repo check.

1. In evaluateCleanupCandidate delete the line `!candidate.task_worktree_path ||` (653) and the condition `|| normalizeWorktreePath(candidate.task_worktree_path) !== normalizedTarget` (656). Change the reason text to "worker worktree record differs".
2. Delete `task_worktree_path: string | null;` from CleanupCandidate (469).
3. Remove the matching column from all four UNION arms so the column counts stay equal: line 506, delete `t.worktree_path AS task_worktree_path,`; line 520, `v.worktree_path, NULL, NULL, v.project_path,` becomes `v.worktree_path, NULL, v.project_path,`; line 528, `v.reviewer_worktree_path, NULL, NULL, v.project_path,` becomes `v.reviewer_worktree_path, NULL, v.project_path,`; line 537, `f.worktree_path, w.worktree_path, t.worktree_path,` becomes `f.worktree_path, w.worktree_path,`. Keep the fleet_tasks joins; other columns use them.

**Regression test.** In test/fleet-lifecycle.test.ts: addRun(); addOwnedWorktree(); then set task-1's worktree_path to a second path under getWorktreesDir(), and insert worker-2 (attempt 2, completed) with that path plus a matching 'worktree' lease. `previewFleetCleanup("run-1", lifecycleDeps())` must list both paths in `eligible` and return an empty `skipped`. Before the fix, attempt 1's path is in `skipped`.

**Verify.** `npm run test:unit -- test/fleet-lifecycle.test.ts` · `npx tsc --noEmit`

**Risk.** Removing the column from only some UNION arms breaks the query, so the four SQL edits must be made together. Cleanup still requires a terminal, archived run and an exact lease for the path.

**Commit.** `fix(fleet-core): Worktrees of earlier attempts can never be cleaned and hold repository capacity forever`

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
