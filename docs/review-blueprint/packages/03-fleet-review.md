# 03 · Fleet: task review, task-fix runtime and worker output

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-review`
- **Scope:** Fleet: task review, task-fix runtime and worker output.
- **Tasks:** 4 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −105 lines

## Task index

| ID                | Type     | Severity | Title                                                                                                                     | Lines removed |
| ----------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-review-B1` | bug      | high     | A review lane that ends without a session leaves its task in 'reviewing' forever                                          |             0 |
| `fleet-review-B2` | bug      | high     | Pausing a run (operator or budget auto-pause) throws away its in-flight reviews and fixes                                 |             0 |
| `fleet-review-B3` | bug      | medium   | A failed backend probe is treated as a dead reviewer or fixer                                                             |             0 |
| `fleet-review-B4` | bug      | medium   | Two review tasks that wait for budget block reviews of every other run                                                    |             0 |
| `fleet-review-S1` | simplify | medium   | Review helpers are copied between plan-review.ts, task-review.ts and task-fix-runtime.ts, which already import each other |           105 |

## Bug fixes

### `fleet-review-B1` · A review lane that ends without a session leaves its task in 'reviewing' forever

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/task-review.ts`, `test/fleet-task-review.test.ts`
- **Find:** in `lib/fleet/task-review.ts`, the line `function finalizeReviews(`
- **Symbol:** `finalizeReviews`

**Problem.** finalizeReviews returns false before it looks at any verdict when a lane has no session id: `new Set(rows.map((row) => row.reviewer_session_id)).size !== rows.length || rows.some((row) => !row.reviewer_session_id)` (2333-2334). Lanes can legitimately end as `changes_requested` with reviewer_session_id = '':
(a) spawnWorker throws the plain Error "Fleet worker requires an isolated worktree" for any `git worktree add` failure (lib/orchestration.ts:455-460). That text does not match TRANSIENT_LAUNCH_ERROR (lib/fleet/auxiliary-retry.ts:10), so startReview calls queueReviewResult without a retry (1935-1943).
(b) A server restart before the session row exists ends in "task reviewer launch could not be recovered" (2098-2105).
(c) A pause retires pending lanes (see the pause finding).
The lane is never recreated: ensureReviewSlots uses INSERT OR IGNORE and the table is UNIQUE (task_id, attempt, head_sha, verification_id, verification_evidence_hash, policy_hash, lens) (lib/db/schema.ts:1822-1825). No operator action helps: RETRYABLE_TASK_STATES (lib/fleet/operator-actions.ts:37-42) does not contain 'reviewing', and 'Reconcile review' runs this same function. Only cancelling the whole run ends it. The stuck task also keeps the oldest t.updated_at, so it permanently holds one of the two slots of `candidates.slice(0, maxTasks)` (2581). Two such tasks stop reviews for every Fleet run.

Same branch, second effect: `row.error` is non-null exactly when a lane produced no usable review (every queueReviewResult call passes `error` except the genuine verdict at 2062-2066). With automatic fixes on, a lane that crashed or timed out is handed to queueAutomaticFix. The paid fixer then receives the synthetic blocker "Code review could not establish clean evidence" and the instruction "Create at least one new commit", although no reviewer found a defect.

No existing test expects a task to stay in 'reviewing' because of a lane without a session.

**Failure scenario.** Four lanes launch and one `git worktree add` fails. That lane is stored as changes_requested with the error 'Fleet worker requires an isolated worktree' and no session; the other three finish clean. Every later tick returns false, the task stays 'reviewing', the run never completes and no error is shown on the task. Expected: the task goes to needs_inspection with the lane's error, where the operator can retry it.

**Change.**

In finalizeReviews:

1. In the first `if` (2330-2337) keep only the lens check and the terminal-state check. Delete the two reviewer_session_id conditions (2333-2334).
2. Replace 2339-2344 with:

```ts
const rejected = rows.filter((row) => row.verdict !== "clean");
if (rejected.length > 0) {
  // `error` is set only when a lane ended without a usable review, so there
  // is no finding a fixer could resolve.
  const reason =
    automaticFixReason(deps, contract) ??
    (rejected.every((row) => row.error) ? rejected[0].error : null);
  return reason
    ? markReviewNeedsInspection(deps, contract, reason)
    : queueAutomaticFix(deps, contract, rows);
}
if (
  rows.some((row) => !row.reviewer_session_id) ||
  new Set(rows.map((row) => row.reviewer_session_id)).size !== rows.length
) {
  return false;
}
```

The distinct-session requirement stays in force on the only path that reaches ready_to_merge.

**Regression test.** test/fleet-task-review.test.ts: `const { db } = setupDb({ automaticFixes: true }); const harness = runtime(db); harness.spawnReview.mockRejectedValueOnce(new Error("Fleet worker requires an isolated worktree"));` then reconcile twice with `{ maxTasks: 1 }`. Assert that fleet_tasks has status 'needs_inspection' and fix_error 'Fleet worker requires an isolated worktree', and that harness.spawnFix was not called. Today the status stays 'reviewing'.

**Verify.** `npm run test:unit -- test/fleet-task-review.test.ts` · `npx tsc --noEmit`

**Risk.** Keep automaticFixReason first: the test 'turns reviewer mutation into an exact-head blocker when fixes are disabled' expects fix_error 'automatic fixes are disabled'. Behaviour change to be aware of: with automatic fixes on, a task whose only non-clean lanes crashed or timed out now waits for inspection instead of using a fix round. If any lane has a real verdict, the fixer is still queued as today. To keep today's fixer launch for crashed lanes, use `!row.reviewer_session_id` in place of `row.error`. Check with npm run test:unit -- test/fleet-task-review.test.ts test/fleet-sessionless-epic-e2e.test.ts.

**Commit.** `fix(fleet-review): A review lane that ends without a session leaves its task in 'reviewing' forever`

### `fleet-review-B2` · Pausing a run (operator or budget auto-pause) throws away its in-flight reviews and fixes

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/task-review.ts`, `test/fleet-task-review.test.ts`
- **Find:** in `lib/fleet/task-review.ts`, the line `const reviews = deps.db`
- **Symbol:** `cleanupOrphanedRuntimeRows`

**Problem.** Both orphan queries treat a paused run as gone: `r.status NOT IN ('running','reviewing','merging') OR r.desired_state <> 'running'` (2453-2454 and 2491-2492). A pause sets status = 'paused', desired_state = 'paused' (lib/fleet/service.ts:1833). The scheduler does the same by itself when the budget is reached or a worker reservation is refused (lib/fleet/scheduler.ts:425, called at 1096-1097 and 2311-2312). The next tick then stores the lanes as changes_requested with "task review runtime was superseded" and calls recordFleetTaskFixFailure("automatic fix runtime was superseded"), which sends the task to needs_inspection / automatic_fix_failed. The fix loop has the same problem: its query (2548-2556) still selects running fixes of paused runs, and loadFixContract fails them with "automatic fix requires an actively running Fleet run" (task-fix-runtime.ts:384-389).

This contradicts the pause contract. The UI has two separate buttons, 'Pause new work' and 'Pause and stop agents' (components/views/FleetManagementView/index.tsx:2511, 2535). The MCP tool says "It never kills workers." (mcp/orchestration-server.ts:198). The scheduler keeps polling active workers under pause-new. After resume the final rows are reused, because the lanes are unique per evidence, so nothing is reviewed again.

Scope today: lanes and fixes without a session (waiting for budget, capacity or backoff) are lost now. Rows with a live session survive only because stopFleetSession always fails for Fleet roles (see the CROSS note); once that is fixed, a plain pause also kills running reviewers and fixers.

**Failure scenario.** A run is near its budget and a review lane waits with 'task reviewer is waiting for budget capacity'. A worker reservation is refused, so the scheduler pauses the run. In the same tick the waiting lanes are stored as changes_requested without a session. The operator approves more budget and resumes: no review is started and the task stays in 'reviewing' forever (or goes to needs_inspection once the first finding is fixed). A queued automatic fix is marked failed the same way, and the only way out is retrying the whole task. Expected: waiting and running lanes and fixes survive the pause and continue after resume.

**Change.**

1. Reviews orphan query, replace 2453-2454 with:

```sql
           r.id IS NULL OR
           r.status NOT IN ('running','reviewing','merging','paused') OR
           r.desired_state NOT IN ('running','paused') OR
           (r.status = 'paused' AND tr.state = 'cleanup_pending')
```

(the last line keeps today's cleanup of already finished lanes during a pause). 2. Fixes orphan query, replace 2491-2492 with:

```sql
           r.id IS NULL OR
           r.status NOT IN ('running','reviewing','merging','paused') OR
           r.desired_state NOT IN ('running','paused')
```

3. Fix query in reconcileFleetTaskReviews, add after line 2550:

```sql
             AND (run.status <> 'paused' OR fix.state = 'cleanup_pending')
```

Nothing else changes: listReviewCandidates already ignores paused runs, and on resume pollRunningReview and pollRunningFix read the result file before they look at the deadline.

**Regression test.** test/fleet-task-review.test.ts, two cases. (1) Set budget_usd = 0.1 and reconcile (four pending lanes). Set the run to status/desired_state 'paused' and reconcile: still four 'pending' lanes. Set it back to 'running' with budget_usd = 10 and reconcile twice: the task is 'ready_to_merge'. (2) setupDb({ automaticFixes: true }) with one changes_requested lane: reconcile three times so the fixer is running, set the run paused, reconcile with a stopSession spy: the fix row is still 'running', the task is 'fixing', and the spy was not called. Resume and reconcile: the task is 'verifying'.

**Verify.** `npm run test:unit -- test/fleet-task-review.test.ts` · `npx tsc --noEmit`

**Risk.** Reviewers and fixers of a paused run keep running until they finish, or until resume or cancel. That is what 'Pause new work' promises and what workers already do. 'Pause and stop agents' is unaffected because the scheduler stops those sessions itself, and the lane is settled on resume. Cancel is unaffected because 'canceled' stays in the sweep. No test in fleet-task-review, fleet-sessionless-epic-e2e or fleet-cleanup-hardening uses a paused run.

**Commit.** `fix(fleet-review): Pausing a run (operator or budget auto-pause) throws away its in-flight reviews and fixes`

### `fleet-review-B3` · A failed backend probe is treated as a dead reviewer or fixer

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/task-review.ts`, `test/fleet-task-review.test.ts`
- **Find:** in `lib/fleet/task-review.ts`, the line `async function defaultSessionExists(`
- **Symbol:** `defaultSessionExists`

**Problem.** `try { return await getSessionBackend().exists(...) } catch { return false; }`. On the Windows default backend this call rejects when the daemon is busy or unreachable: "host request timeout" or "not connected" (lib/session-backend/pty/host-client.ts, requestNoRetry). HostTransport, PtyBackend and the audit wrapper all pass the rejection through. tmux `exists` never throws.

Both siblings do the opposite. lib/fleet/scheduler.ts:2237-2243 says "A transient backend probe failure is not evidence that the exact session died. Keep the worker active and retry on the next tick.", and lib/fleet/planner.ts:1557-1561 uses `.catch(() => true)`.

In pollRunningFix (task-fix-runtime.ts:1615-1631) `alive = false` skips the 'still working' return. The stop then fails too, and the guard `if (!stopped && (await deps.sessionExists(...))) return;` asks the same broken probe, so the fix is recorded as failed. The same guard protects rejectIneligibleFixerSession, recoverSpawningFleetTaskFix, startFix and reconcileFleetTaskFixRow.

**Failure scenario.** Windows, a fixer is working in the task worktree and the pty-host daemon does not answer for 10 seconds. The probe rejects and is read as 'dead', the stop fails as well, and the fix is stored as failed with 'automatic fixer exited before producing a valid result'. The task goes to needs_inspection while the fixer is still running and committing. For reviews, one failed probe makes Stoa stop a healthy reviewer. Expected: keep the row running and probe again on the next tick; the 20 and 30 minute deadlines still apply.

**Change.**

In defaultSessionExists change the catch to:

```ts
  } catch {
    // A failed probe does not prove that the session died; retry next tick.
    return true;
  }
```

No caller changes.

**Regression test.** test/fleet-task-review.test.ts (import getSessionBackend from '@/lib/session-backend'): launch four lanes with one reconcile. Then use `vi.spyOn(getSessionBackend(), "exists").mockRejectedValue(new Error("host request timeout"))` and reconcile again with `{ ...harness.deps, sessionExists: undefined, stopSession, readResult: async () => ({ ok: false as const, error: "missing", missing: true }) }`, where stopSession is a vi.fn returning true. Assert that stopSession was not called and that all four rows are still 'running'. Restore the spy in a finally block.

**Verify.** `npm run test:unit -- test/fleet-task-review.test.ts` · `npx tsc --noEmit`

**Risk.** While the backend stays unreachable, rows wait instead of failing. That is the intended behaviour and matches the scheduler. A session row that does not exist still returns false before the probe, so deleted sessions are still detected.

**Commit.** `fix(fleet-review): A failed backend probe is treated as a dead reviewer or fixer`

### `fleet-review-B4` · Two review tasks that wait for budget block reviews of every other run

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/task-review.ts`, `test/fleet-task-review.test.ts`
- **Find:** in `lib/fleet/task-review.ts`, the line `FROM fleet_tasks t`
- **Symbol:** `listReviewCandidates`

**Problem.** Candidates of all runs are ordered by `t.updated_at ASC` (793) and only `candidates.slice(0, maxTasks)` is processed, with maxTasks = 2 on the scheduler tick (2571, 2581). When a reservation is refused for budget, startReview only updates the lane (`UPDATE fleet_task_reviews SET error = ?, ... updated_at = ?`, 1697-1708) and never the task. The waiting task therefore stays the oldest one and is picked again on every tick. A refused review reservation does not pause the run: the scheduler's budget check looks at the ledger without that reservation (scheduler.ts:2302). The test 'keeps budget-denied task reviews pending and starts them after a budget increase' shows this waiting state on a running run.

**Failure scenario.** Run A has 0.10 USD of budget left and two tasks in 'reviewing'. Both wait with 'task reviewer is waiting for budget capacity'. Run B has plenty of budget and one newer task in 'reviewing'. Every tick picks A's two tasks and B's review never starts until someone raises A's budget or cancels A. Expected: a waiting task lets others go first.

**Change.**

Order by the last lane activity instead of the task timestamp. Replace line 793 with:

```sql
       ORDER BY COALESCE(
           (SELECT MAX(tr.updated_at) FROM fleet_task_reviews tr
            WHERE tr.task_id = t.id),
           t.updated_at
         ) ASC, t.sort_order ASC, t.id ASC
```

Each refused launch already writes the lane's updated_at, so waiting tasks move to the back. Running lanes are not touched while they are polled, so tasks with running reviewers keep their place as today.

**Regression test.** test/fleet-task-review.test.ts: copy the five fixture rows to a second run by reading each row, changing the ids and inserting it again (fleet_runs 'run-2'; fleet_tasks 'task-2' with verification_id 'verification-2', verification_artifact_id 'verification-result-2' and updated_at '2026-01-01T00:01:00.000Z'; fleet_workers 'worker-2'; fleet_verifications 'verification-2'; fleet_artifacts 'verification-result-2'). Set budget_usd = 0.1 on run-1 only and reconcile twice with `{ maxTasks: 1 }`. Assert that spawnReview was called four times, each with contract.candidate.fleet_run_id 'run-2'. Today it is never called.

**Verify.** `npm run test:unit -- test/fleet-task-review.test.ts` · `npx tsc --noEmit`

**Risk.** Only the order changes, not which tasks qualify. After an automatic fix round a task still has older lanes, so it is sorted a little earlier for one pass, which is harmless.

**Commit.** `fix(fleet-review): Two review tasks that wait for budget block reviews of every other run`

## Simplifications

### `fleet-review-S1` · Review helpers are copied between plan-review.ts, task-review.ts and task-fix-runtime.ts, which already import each other

- **Payoff:** medium (≈ −105 lines) · **Confidence:** high
- **Files:** `lib/fleet/task-review.ts`, `lib/fleet/plan-review.ts`, `lib/fleet/task-fix-runtime.ts`
- **Find:** in `lib/fleet/task-review.ts`, the line `function approvalMode(policy: FleetAutomationPolicy): ApprovalMode {`
- **Symbol:** `artifact, defaultSessionExists, approvalMode, sessionOwnedByAnotherFleetAccount, taskReviewSessionWasActivated`

**Today.** `artifact()` is byte-identical in task-review.ts:807-850 and task-fix-runtime.ts:136-179. `defaultSessionExists` is identical in task-review.ts:279-290 and plan-review.ts:471-482. `approvalMode` (task-review.ts:271-277) equals `approvalModeForReview` (plan-review.ts:463-469). `sessionOwnedByAnotherFleetAccount` exists three times (plan-review 579-599, task-review 428-448, task-fix-runtime 206-222) and differs only in the SQL literal 'plan_review' / 'task_review' / 'fixer'. `planReviewSessionWasActivated` (601-613), `taskReviewSessionWasActivated` (450-462) and `fixerSessionWasActivated` (224-236) differ only in the same literal. task-review.ts already imports from ./plan-review and ./task-fix-runtime, and task-fix-runtime.ts from ./plan-review. No test mocks these modules.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. Export `artifact` from task-fix-runtime.ts, import it in task-review.ts, delete task-review.ts:807-850. 2) Export `defaultSessionExists` and `approvalModeForReview` from plan-review.ts and delete the task-review.ts copies (271-290); at task-review.ts:1553 call `approvalModeForReview`. 3) In plan-review.ts export `sessionOwnedByAnotherFleetAccount` with an extra input field `ownerType: "plan_review" | "task_review" | "fixer"`, bound as a SQL parameter (`owner_type = ?`), delete the other two copies, and pass ownerType at plan-review 661, 962, 1205, 1525, 1557; task-review 510, 1242, 1490, 1827, 1862; task-fix-runtime 284, 658, 861, 1224. 4) Replace the three `...SessionWasActivated` functions with one exported from plan-review.ts, `fleetSessionWasActivated(db, runId, ownerType, ownerId)`, and call it at plan-review 1023, task-review 1318 and task-fix-runtime 326 with `row.fleet_run_id` and `row.request_id` (`latest` in the fixer). Leave task-fix-runtime's own `approvalMode` (333) and planner.ts alone.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** A wrong ownerType at a call site would weaken the session ownership check, so match each file to its literal. Run the fleet-plan-review, fleet-task-review and task-fix tests.

**Commit.** `refactor(fleet-review): Review helpers are copied between plan-review.ts, task-review.ts and task-fix-runtime.ts,`
