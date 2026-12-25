# 03 · Fleet: task review, task-fix runtime and worker output

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-review`
- **Scope:** Fleet: task review, task-fix runtime and worker output.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −105 lines

## Task index

| ID                | Type     | Severity | Title                                                                                                                     | Lines removed |
| ----------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-review-B4` | bug      | medium   | Two review tasks that wait for budget block reviews of every other run                                                    |             0 |
| `fleet-review-S1` | simplify | medium   | Review helpers are copied between plan-review.ts, task-review.ts and task-fix-runtime.ts, which already import each other |           105 |

## Bug fixes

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
