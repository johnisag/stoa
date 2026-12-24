# 02 · Fleet: scheduler, admission and resource accounting

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-scheduler`
- **Scope:** Fleet: scheduler, admission and resource accounting.
- **Tasks:** 7 bug fixes · 2 dead-code removals · 1 simplifications · ≈ −309 lines

## Task index

| ID                   | Type      | Severity | Title                                                                                                                                                              | Lines removed |
| -------------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------: |
| `fleet-scheduler-B1` | bug       | high     | recovery_required is cleared only at process start, so a run left unresolved by recovery (or by a failed worker kill) stays locked until the next restart          |             6 |
| `fleet-scheduler-B2` | bug       | high     | Dependents blocked by a failed upstream never become ready again, even after the upstream is retried and merged                                                    |             0 |
| `fleet-scheduler-B3` | bug       | medium   | A run's own PTY and provider limits are compared with host-wide usage, so a run with a low limit is starved by other runs; the pre-checks also duplicate admission |            70 |
| `fleet-scheduler-B4` | bug       | medium   | Every budget-denied reviewer attempt leaves six permanent lease rows, on every 5-second tick                                                                       |             2 |
| `fleet-scheduler-B5` | bug       | medium   | 'Pause and stop agents' misses workers that are still launching; they are accepted afterwards and keep running                                                     |             0 |
| `fleet-scheduler-B6` | bug       | medium   | One run that uses up its own event quota aborts the scheduler tick for every run, and blocks Fleet for the whole server after a restart                            |             0 |
| `fleet-scheduler-B7` | bug       | medium   | One denied task ends the launch wave, so ready tasks of other providers wait although slots are free                                                               |             0 |
| `fleet-scheduler-D1` | dead-code | medium   | Paid-session admission still supports a 'supervisor' owner that nothing launches any more                                                                          |            89 |
| `fleet-scheduler-D2` | dead-code | medium   | Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and the test-only admitFleetResourceWave                                     |            80 |
| `fleet-scheduler-S1` | simplify  | medium   | launchLease contains the same 60-line acceptance block twice                                                                                                       |            62 |

## Bug fixes

### `fleet-scheduler-B1` · recovery_required is cleared only at process start, so a run left unresolved by recovery (or by a failed worker kill) stays locked until the next restart

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/service.ts`, `lib/fleet/operator-actions.ts`, `lib/auto-features.ts`, `components/views/FleetManagementView/index.tsx`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `export async function reconcileFleetRuns(`
- **Symbol:** `reconcileFleetRuns / recoverFleetRuns / recoverFleetRun`

**Problem.** recoverFleetRuns leaves a run flagged when a spawning worker's 2-minute lease (LEASE_MS, line 110) has not expired: `if (!expired) { unresolved = true; continue; }`, then sets the run to paused/recovery_unresolved with recovery_required still 1. initializeFleetScheduler then calls setFleetSchedulerReady(true), and startRecoverableFleetRuntime stops the recovery timer after that first success (auto-features.ts, activate()). After that nothing re-checks the run: claimFleetRunsForReconciliation filters recovery_required = 0 and reconcileFleetRun returns 0 at line 3366 (its comment refers to a recovery loop that no longer runs). `rg recovery_required` shows the flag is set to 0 only in recoverFleetRuns and in cancel (service.ts:2070). Resume is refused with 503 (service.ts:1471, fleetLaunchBlockedResult), and that is exactly what the UI button 'Retry recovery' calls (index.tsx:2484-2497). killFleetWorker sets the same flag at runtime when the stop fails (operator-actions.ts:933-937), with the same dead end. recoverFleetRun (3752-3757) was exported for this case and has no caller.

**Failure scenario.** The server restarts within two minutes of a worker launch whose session did not survive. The run is paused with 'recovery_unresolved'. Even after the lease expires, 'Retry recovery', task retry, merge and skip all return 503 until the server is restarted again or the run is canceled. The same happens to a running run right after a 'Kill worker' whose stop fails.

**Change.**

1. In reconcileFleetRuns replace `await reconcilePendingCleanup(deps);` (line 3476) with `await recoverFleetRuns(deps, { markActive: false });`. recoverFleetRuns already begins with reconcilePendingCleanup, and with no flagged run it is one extra SELECT. 2) Delete the unused export recoverFleetRun (3752-3757). Do not change the 503 on resume (pinned by test/fleet-service.test.ts). An unresolved run stays paused, but its flag clears once the lease has expired, so Resume works.

**Regression test.** test/fleet-scheduler.test.ts: addRun(); one task with status 'leasing', current_attempt 1, lease_expires_at '2026-08-01T12:01:00.000Z'; one worker with status 'spawning', the same lease and no session. `await recoverFleetRuns(deps)` (now 12:00:00) leaves the run paused with recovery_required 1. Then `await reconcileFleetRuns({ ...deps, now: () => new Date('2026-08-01T12:01:01.000Z') })` must give recovery_required 0, worker failed/recovery_expired and task ready. Today the flag stays 1.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Do not add a launchingWorkers skip to recoverFleetRuns: it would break 'recovers the exact owned session across the post-insert crash window'. If a flagged run has a launch in flight from another loop, it may be paused once and need a Resume. Land it with the per-run isolation finding below, so that one failing flagged run cannot abort the tick.

**Commit.** `fix(fleet-scheduler): recovery_required is cleared only at process start, so a run left unresolved by recovery (`

### `fleet-scheduler-B2` · Dependents blocked by a failed upstream never become ready again, even after the upstream is retried and merged

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/operator-actions.ts`, `lib/fleet/merge-runtime.ts`, `components/views/FleetManagementView/index.tsx`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `const admissionNowIso = now().toISOString();`
- **Symbol:** `leaseOne`

**Problem.** leaseOne (1008-1028) sets a ready dependent to status='blocked', failure_code='dependency_failed' as soon as its upstream is failed, canceled or blocked. `rg dependency_failed` over the repo finds only this writer and one test (test/fleet-scheduler.test.ts:1450), so nothing clears it. The only code that makes an existing task ready again is retryFleetTask (operator-actions.ts:475), which updates one task id and does not cascade, plus the spawn retry of the task itself. The dependent cannot be retried by hand: it was never launched, so current_attempt is 0, and parseTaskInput needs positiveInteger(expectedAttempt) (operator-actions.ts:150-154, 173-176), which returns 400 'expectedAttempt must be a positive integer'. The UI still shows an enabled Retry button for it (index.tsx:608-650). merge-runtime.ts (persistIntegratedTask, UPDATE with status IN ('draft','planned','ready','blocked')) refreshes base_sha on blocked dependents when the upstream lands, so they are meant to come back. The trigger is common: a failed verification sets the upstream to 'blocked' (verification.ts:554).

**Failure scenario.** Task B depends on A. A's verification fails, so A becomes blocked. On the next tick B becomes blocked/dependency_failed. The operator clicks Retry on A; A passes, is reviewed and merged. B stays blocked for good and the run can never finish. Retry on B returns 400. Only Skip (drops B's work) or Cancel remain.

**Change.**

In leaseOne, directly after `const admissionNowIso = now().toISOString();` (line 996) and before the candidates SELECT, add one statement:

db.prepare(
`UPDATE fleet_tasks SET status = 'ready', failure_code = NULL, ended_at = NULL, updated_at = ?
   WHERE fleet_run_id = ? AND status = 'blocked' AND failure_code = 'dependency_failed'
     AND NOT EXISTS (
       SELECT 1 FROM fleet_task_dependencies d
       LEFT JOIN fleet_tasks upstream ON upstream.id = d.depends_on_task_id
       WHERE d.task_id = fleet_tasks.id AND d.dependency_type = 'blocks'
         AND (upstream.id IS NULL OR upstream.status IN ('failed', 'canceled', 'blocked'))
     )`
).run(admissionNowIso, runId);

Nothing else changes: the existing dependenciesSatisfied check still holds the task until the upstream is merged.

**Regression test.** test/fleet-scheduler.test.ts, next to 'surfaces a task whose blocking dependency failed': addRun(); upstream = addTask(run,'lib/a.ts',1); downstream = addTask(run,'lib/b.ts',2); insert a 'blocks' dependency; const deps = schedulerDeps(); set upstream status='blocked', failure_code='verification_failed'; expect reconcileFleetRun(run, deps) to be 0 and downstream to be blocked/dependency_failed. Then set upstream status='merged', failure_code=NULL and downstream base_sha=RUN_BASE_SHA; expect reconcileFleetRun(run, deps) to be 1 and downstream to be { status: 'running', failure_code: null }. Today the second call returns 0.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. While the upstream is still failed the dependent stays blocked, so the existing test keeps passing. Chains (A -> B -> C) recover one level per leaseOne call. Only tasks blocked by the scheduler itself (failure_code='dependency_failed') are touched.

**Commit.** `fix(fleet-scheduler): Dependents blocked by a failed upstream never become ready again, even after the upstream`

### `fleet-scheduler-B3` · A run's own PTY and provider limits are compared with host-wide usage, so a run with a low limit is starved by other runs; the pre-checks also duplicate admission

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/admission.ts`, `lib/fleet/resource-runtime.ts`, `test/fleet-runtime-pure.test.ts`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `const localActive = db`
- **Symbol:** `leaseOne / availableFleetSlots`

**Problem.** localActive sums the reserved 'pty' rows of all runs and is compared with this run's resourceLimits.pty (978-982, 991). providerActive counts workers of all runs and is compared with this run's resourceLimits.providerCaps (1041-1048). The authoritative check says the opposite: 'A run's configured limits constrain only that run' (comment in acquireFleetRuntimeResources, which evaluates run usage against run limits and host usage against host defaults separately). Both limits are editable per run ('PTY slots', provider caps). Lines 1053-1071 then compute the same differences again through availableFleetSlots. Inside this transaction that second check can never fail, because the conditions at 989-994 and the find predicate have just proven every term to be at least 1. `rg availableFleetSlots` finds only this call and test/fleet-runtime-pure.test.ts.

**Failure scenario.** Run A has two workers running. Run B is created with 'PTY slots' = 2. leaseOne for B sees 2 >= 2 and returns null on every tick, so B launches nothing until A drops below two workers, although the host has four free slots. A provider cap of claude=1 on B is starved the same way by one claude worker of A.

**Change.**

Leave run limits to acquireFleetRuntimeResources, which already enforces both scopes: (1) delete the localActive query (978-982) and the condition `localActive.n + plannersActive >= resourceLimits.pty ||` (991); (2) at line 1048 use `providerConcurrencyCap(candidateProvider)` without the run's caps, so it stays a host-level pre-filter; (3) delete the second check, lines 1053-1071, and keep `const effectiveProvider` at 1052; (4) remove availableFleetSlots from the scheduler import and delete it from lib/fleet/admission.ts (20-42); (5) in test/fleet-runtime-pure.test.ts remove the import (line 3) and the two assertions (46-65).

**Regression test.** test/fleet-scheduler.test.ts: runs 'busy' and 'small' with one ready task each; set resource_limits_json = '{"pty":1}' on 'small' before schedulerDeps(). `reconcileFleetRun('busy', deps)` returns 1, then `reconcileFleetRun('small', deps)` must also return 1. Today it returns 0.

**Verify.** `npm run test:unit -- test/fleet-runtime-pure.test.ts test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The host caps (6 PTY, provider defaults) are still enforced from fleet_runtime_leases. The removed legacy PTY count currently hides the expired-lease bug reported below for workers, so land both together. 'counts active planners against worker provider capacity' keeps passing (two planners against a host cap of 2).

**Commit.** `fix(fleet-scheduler): A run's own PTY and provider limits are compared with host-wide usage, so a run with a low`

### `fleet-scheduler-B4` · Every budget-denied reviewer attempt leaves six permanent lease rows, on every 5-second tick

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/session-admission.ts`, `lib/fleet/task-review.ts`, `lib/fleet/plan-review.ts`, `lib/fleet/lifecycle.ts`, `test/fleet-session-admission.test.ts`
- **Find:** in `lib/fleet/session-admission.ts`, the line `const resources = acquireFleetRuntimeResources(db, {`
- **Symbol:** `reserveFleetPaidSession`

**Problem.** The function inserts the lease rows first and reserves cost afterwards. When the cost is refused it only marks the rows 'released'. `rg 'DELETE FROM fleet_' lib` shows that no production code ever deletes from fleet_runtime_leases. Reviewers use a new owner id per attempt (`const requestId = deps.randomId()` in task-review.ts and plan-review.ts), and a budget denial returns retryAt null, so retry_not_before stays NULL and the reviewer is tried again on the next tick. Staying pending is intended (test/fleet-task-review.test.ts 'keeps budget-denied task reviews pending and starts them after a budget increase'); the rows are not. lifecycle.ts:260-264 loads and hashes all lease rows of a run for its destructive-action previews.

**Failure scenario.** A task reaches review while the remaining budget is below one reviewer reservation. All four lenses are refused on every tick: 4 x 6 = 24 rows every 5 seconds, about 415,000 rows a day for one waiting task, until someone raises the budget. The database keeps growing and cancel/cleanup previews for that run get slower and slower.

**Change.**

A refused reservation should leave nothing behind. Replace the releaseFleetRuntimeResources call inside `if (!cost.reserved)` (lines 146-151) with:

const discard = db.prepare(`DELETE FROM fleet_runtime_leases WHERE id = ?`);
for (const leaseId of resources.leaseIds) discard.run(leaseId);

leaseIds is already returned by acquireFleetRuntimeResources and is not used anywhere else. Keep the releaseFleetRuntimeResources import; the finish path still uses it.

**Regression test.** test/fleet-session-admission.test.ts: fixture(); UPDATE fleet_runs SET budget_usd = 0.01; call reserve(...); expect { admitted: false, reason: 'budget', retryAt: null } and SELECT COUNT(*) FROM fleet_runtime_leases to be 0. Today it is 6.

**Verify.** `npm run test:unit -- test/fleet-session-admission.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The rows were created in the same transaction and nobody else has seen them. No test asserts released rows after a budget denial.

**Commit.** `fix(fleet-scheduler): Every budget-denied reviewer attempt leaves six permanent lease rows, on every 5-second ti`

### `fleet-scheduler-B5` · 'Pause and stop agents' misses workers that are still launching; they are accepted afterwards and keep running

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/service.ts`, `components/views/FleetManagementView/index.tsx`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `const launchOutcome = transaction<"accepted" | "idempotent" | "cleanup">(`
- **Symbol:** `launchLease`

**Problem.** pauseFleetRun with mode pause-and-interrupt selects only workers with status IN ('running','waiting_for_operator') (service.ts:1676-1686). A worker stays 'spawning' during worktree creation and the wait of up to 30 seconds for the agent prompt (orchestration.ts:642-690). The acceptance transaction in launchLease (1343-1552) sets it to 'running' without re-reading the run. processFleetInterrupts only handles workers with interrupt_requested_at set (2355-2363), so the late worker is never stopped. A second pause is refused with 'run is not active' (service.ts:1664-1666). The UI text promises that every active Fleet agent session is asked to stop (index.tsx:2519-2523). `rg pause-and-interrupt test` finds no test that pins the launch window.

**Failure scenario.** A run starts and launches six agents. The operator sees the wrong plan and clicks 'Pause and stop agents' within the first seconds. Workers that are still spawning are not marked. Each one finishes launching, becomes running in a paused run, and works and spends until its task is done.

**Change.**

1. In the acceptance transaction, right after the `if (workerUpdate.changes !== 1) { ... }` block (ends at line 1455), add:

const liveRun = queries.getFleetRun(deps.db).get(lease.run.id) as FleetRunRow | undefined;
if (liveRun?.status === "paused" && liveRun.pause_mode === "pause-and-interrupt") {
return queueLaunchCleanup("run_interrupted_during_launch");
}

The existing 'cleanup' branch then stops the session, settles the budget and moves the task to needs_inspection, so it can be retried after a resume. 2) In the stop-failed branch of that same block (1614-1655) add, when `!canceled`, the same `UPDATE fleet_tasks SET status = 'needs_inspection', failure_code = 'recovery_late_spawn', ...` that the success branch runs at 1594-1600. Without it a failed stop leaves the task in 'leasing' for good.

**Regression test.** test/fleet-scheduler.test.ts: a spawn mock that first runs UPDATE fleet_runs SET status='paused', desired_state='paused', pause_mode='pause-and-interrupt', pause_reason='operator_pause' and then returns fakeSpawnResult(input), plus stopSession = vi.fn(async () => {}). After reconcileFleetRun expect stopSession to have been called once, the worker to be 'failed' and the task 'needs_inspection'. Today the worker is 'running' and stopSession is not called.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. pause-new keeps accepting in-flight launches as before. If the duplicated-block simplification below lands first, the check goes at the top of the single shared block.

**Commit.** `fix(fleet-scheduler): 'Pause and stop agents' misses workers that are still launching; they are accepted afterwa`

### `fleet-scheduler-B6` · One run that uses up its own event quota aborts the scheduler tick for every run, and blocks Fleet for the whole server after a restart

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/durable-write.ts`, `server.ts`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `for (const run of runs) enforceFleetBudget(deps, run.id);`
- **Symbol:** `reconcileFleetRuns / recoverFleetRuns / reconcilePendingCleanup / enforceAllFleetBudgets`

**Problem.** insertFleetEvent throws FleetRuntimeQuotaExceededError once a run's eventBytesTotal, eventBytesPerMinute or eventFanoutPerMinute is used up (durable-write.ts, insertFleetEvent). These are ordinary per-run fields in the UI (index.tsx, FLEET_RESOURCE_FIELDS: 'Event total limit' and so on). The scheduler's own events worker_leased, recovery_completed, spawn_cleanup_completed and worker_terminal_cleanup_completed are not in CONTROL_PLANE_EVENT_TYPES, so they are charged and can throw. reconcileFleetRuns awaits `Promise.all(... reconcileFleetRun(run.id, deps))` with no catch, and reconcilePendingCleanup and enforceAllFleetBudgets are bare loops over all runs. In server.ts schedulerTick, verifications, task reviews and lifecycle run after reconcileFleetRuns, so they are skipped too. recoverFleetRuns writes 'recovery_completed' for every flagged run in a bare loop; if one throws, initializeFleetScheduler rejects before setFleetSchedulerReady(true). Sibling reconcilers already isolate each run: automation.ts:1084, merge-runtime.ts:5791, lifecycle.ts:2411-2435.

**Failure scenario.** Run X has an 'Event total limit' and reaches it. From then on every 5-second tick rejects at X: later batches of runs are not reconciled, and no verification, review or lifecycle step runs for any run. After a server restart, recovery throws at X on every attempt, the scheduler never becomes ready, and all launch, resume, retry and merge controls of every run return 503.

**Change.**

Contain errors per item, log them and continue; no new helper. (a) reconcileFleetRuns: `.map((run) => reconcileFleetRun(run.id, deps).catch((error) => { console.error(`fleet run ${run.id} reconcile failed:`, error); return 0; }))`. (b) enforceAllFleetBudgets: wrap `enforceFleetBudget(deps, run.id)` in try/catch with console.error. (c) reconcilePendingCleanup: wrap the body of `for (const worker of workers)` in try/catch with console.error. (d) recoverFleetRuns: wrap the body of `for (const run of runs)` the same way. A run that fails there keeps recovery_required = 1, so only that run stays locked. Leave the single-run function reconcileFleetRun throwing (pinned by 'recovers a completed auxiliary stop without issuing it twice or double charging').

**Regression test.** test/fleet-scheduler.test.ts, two cases, each with a 'broken' run whose resource_limits_json is '{"eventBytesTotal":1}' and a healthy run, one ready task each, limits set before schedulerDeps() computes the hashes. (1) `await expect(reconcileFleetRuns({ ...deps, sampleCosts: async () => 0 })).resolves.toBe(1)` and the healthy task is running. (2) `await recoverFleetRuns(deps)` resolves, the healthy run has recovery_required 0 and the broken run has 1. Today both calls reject with 'event_bytes_total quota exceeded'.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. A transient database error on one run during startup recovery no longer blocks the server, but that run stays flagged, so this needs the previous finding (flagged runs are retried on every tick).

**Commit.** `fix(fleet-scheduler): One run that uses up its own event quota aborts the scheduler tick for every run, and bloc`

### `fleet-scheduler-B7` · One denied task ends the launch wave, so ready tasks of other providers wait although slots are free

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/resource-runtime.ts`, `lib/fleet/task-review.ts`, `lib/fleet/admission.ts`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `const task = candidates.find((candidate) => {`
- **Symbol:** `leaseOne / reconcileFleetRun`

**Problem.** leaseOne picks the first candidate whose provider looks free, counting only fleet_workers and planners (1041-1049). acquireFleetRuntimeResources then decides on the leases of every owner type, reviewers and fixers included, against the host provider cap (resource-runtime.ts, leaseUsage/hostDecision; claude is 4 in admission.ts:15). Each task under review starts four reviewers that hold a provider lease (task-review.ts:1614). When the acquisition is refused, leaseOne returns null (1121-1139), and `while (true) { const lease = leaseOne(...); if (!lease) break; }` (3417-3421) ends the wave without trying any other candidate. On the next tick the same task is picked and refused again.

**Failure scenario.** A run has T1 (claude) under review, so four claude reviewers hold all four claude leases. T2 (claude, ready) sorts before T3 (codex, ready). Every tick picks T2, is refused and stops. T3 does not start for as long as the reviews run, although two PTY slots and all codex slots are free. A provider cooldown has the same effect: each tick only marks one task of the cooled-down provider and launches nothing else.

**Change.**

Remember providers refused in this wave and carry on with the rest. (1) Add a fourth parameter `deniedProviders: Set<string>` to leaseOne. (2) In the find predicate, after `const candidateProvider = ...` (line 1040), add `if (deniedProviders.has(candidateProvider)) return false;`. (3) As the first line inside `if (!runtimeResources.admitted) {` (line 1121) add `deniedProviders.add(effectiveProvider);`. (4) Replace the loop at 3416-3421 with:

const leases: LeasedTask[] = [];
const deniedProviders = new Set<string>();
while (true) {
const deniedBefore = deniedProviders.size;
const lease = leaseOne(deps, runId, caseInsensitivePaths, deniedProviders);
if (lease) leases.push(lease);
else if (deniedProviders.size === deniedBefore) break;
}

**Regression test.** test/fleet-scheduler.test.ts: addRun({ concurrency: 6 }); task 1 with agent_type set to 'claude' (before schedulerDeps() computes the hashes); task 2 with the default codex; insert four reserved fleet_runtime_leases rows with owner_type 'task_review', resource_type 'provider', resource_key 'claude', units 1. Expect reconcileFleetRun to be 1, task 2 to be running and task 1 still ready. Today it returns 0.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The set grows by at most one entry per provider, so the loop ends. leaseOne has one caller. 'counts active planners against worker provider capacity' is unaffected because the predicate keeps its planner count.

**Commit.** `fix(fleet-scheduler): One denied task ends the launch wave, so ready tasks of other providers wait although slot`

## Dead code

### `fleet-scheduler-D1` · Paid-session admission still supports a 'supervisor' owner that nothing launches any more

- **Payoff:** medium (≈ −89 lines) · **Confidence:** high
- **Files:** `lib/fleet/session-admission.ts`, `test/fleet-session-admission.test.ts`
- **Find:** in `lib/fleet/session-admission.ts`, the line `const PAID_SESSION_ADVISORY_LEASE_TYPES = new Set([`
- **Symbol:** `PAID_SESSION_ADVISORY_LEASE_TYPES, PaidSessionOwner`

**What is dead.** Paid-session admission still supports a 'supervisor' owner that nothing launches any more.

**Proof.** `rg` for reserveFleetPaidSession, activateFleetPaidSession and finishFleetPaidSession over lib, app and test: production callers are only planner.ts, plan-review.ts, task-review.ts and task-fix-runtime.ts, and each passes a literal ownerType of planner, plan_review, task_review or fixer. FLEET_SESSION_ROLES (session-profile.ts) has no supervisor role, so such a session could not be validated either; the managed supervisor launcher was removed in d613611. The only user of the branch is the test 'accounts for an advisory supervisor without reserving Git, worktree, or disk capacity' (test/fleet-session-admission.test.ts:284-361).

**Change.**

1. Line 18: `type PaidSessionOwner = Exclude<FleetCostOwnerType, "worker" | "supervisor">;`. 2) Delete PAID_SESSION_ADVISORY_LEASE_TYPES (27-31). 3) Reduce the filter at 112-119 to `.filter((resource) => input.ownerType !== "fixer" || PAID_SESSION_CORE_LEASE_TYPES.has(resource.kind))`. 4) Reduce expectedLeaseTypes (212-217) to `input.ownerType === "fixer" ? PAID_SESSION_CORE_LEASE_TYPES : PAID_SESSION_NEW_WORKTREE_LEASE_TYPES`. 5) Delete the test at 284-361. Leave 'supervisor' in FleetCostOwnerType and in the scheduler and service owner sets: they still settle cost accounts from older databases.

**Verify.** `npm run test:unit -- test/fleet-session-admission.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The type change makes tsc report any caller that was missed.

**Commit.** `chore(fleet-scheduler): Paid-session admission still supports a 'supervisor' owner that nothing launches any more`

### `fleet-scheduler-D2` · Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and the test-only admitFleetResourceWave

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`, `lib/fleet/resource-admission.ts`, `test/fleet-resource-admission.test.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `function releaseWorkerResources(`
- **Symbol:** `resolveBaseBranch, releaseWorkerResources`

**What is dead.** Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and the test-only admitFleetResourceWave.

**Proof.** resolveBaseBranch has one use (line 1223). The value it puts on the leased task is always overwritten by `base_branch: attemptContract.baseSha` before the spawn (line 1311), and `rg base_branch lib/fleet/scheduler.ts` shows no other read of lease.task.base_branch. releaseWorkerResources maps 13 resource names (298-314), but all callers (1446, 1511, 1754, 3258, 3627, 3669) pass either "git_operation" or nothing. admitFleetResourceWave (resource-admission.ts:333-356) is referenced only by its own test: a repo-wide rg finds the definition, one import and one call in test/fleet-resource-admission.test.ts.

**Change.**

1. Delete resolveBaseBranch (650-662) and the property at line 1223; `...task` already carries the row. 2) In releaseWorkerResources type the parameter as `resourceType?: "git_operation"`, delete the runtimeType constant (298-314) and pass `resourceTypes: resourceType ? [resourceType] : undefined`; drop the then unused `FleetResourceKind` type import (line 60). 3) Delete admitFleetResourceWave with its comment from resource-admission.ts, and in test/fleet-resource-admission.test.ts delete the import (line 3) and the test 'admits only one bounded local wave from forty candidates' (100-120).

**Verify.** `npm run test:unit -- test/fleet-resource-admission.test.ts` · `npx tsc --noEmit`

**Risk.** Low. No behaviour change; tsc covers the type narrowing. FLEET_MAX_TOTAL_WORKERS stays in use in resource-admission.ts (MAXIMA).

**Commit.** `chore(fleet-scheduler): Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and`

## Simplifications

### `fleet-scheduler-S1` · launchLease contains the same 60-line acceptance block twice

- **Payoff:** medium (≈ −62 lines) · **Confidence:** high
- **Files:** `lib/fleet/scheduler.ts`
- **Find:** in `lib/fleet/scheduler.ts`, the line `current?.status === "running" &&`
- **Symbol:** `launchLease`

**Today.** A whitespace-normalised diff of lines 1389-1451 and 1456-1516 shows no difference except how one line is wrapped. Both clear the lease expiry, load session, worker and task, call validateFleetOwnedSession, registerFleetCostAccount and clearFleetProviderCooldown, and release git_operation. The first copy handles 'recovery already promoted this worker' and returns "idempotent"; the second is the normal path and continues with the task update and the worker_started event. Any fix in this block (two findings above touch it) has to be made twice today.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Keep the read of `current` and the COALESCE update (1358-1382). Replace 1383-1455 with:

if (
current?.status !== "running" ||
current.spawn_request_id !== lease.spawnRequestId ||
(current.session_id != null && current.session_id !== result.sessionId)
) {
return "cleanup";
}
}

(the last brace closes `if (workerUpdate.changes !== 1)`). Leave 1456-1516 as they are; they now serve both cases. Directly after them, before the `UPDATE fleet_tasks SET status = 'running'` statement at 1517, add `if (workerUpdate.changes !== 1) return "idempotent";`. The condition is the exact negation of the old one and the statements run in the same order, so behaviour is identical.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. Covered by 'recovers the exact owned session across the post-insert crash window' and the normal launch tests in test/fleet-scheduler.test.ts. Do this before the launch-pause and expired-lease fixes so each of them touches one place.

**Commit.** `refactor(fleet-scheduler): launchLease contains the same 60-line acceptance block twice`
