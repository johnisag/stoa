# 02 · Fleet: scheduler, admission and resource accounting

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-scheduler`
- **Scope:** Fleet: scheduler, admission and resource accounting.
- **Tasks:** 0 bug fixes · 1 dead-code removals · 1 simplifications · ≈ −142 lines

## Task index

| ID                   | Type      | Severity | Title                                                                                                                          | Lines removed |
| -------------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------: |
| `fleet-scheduler-D2` | dead-code | medium   | Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and the test-only admitFleetResourceWave |            80 |
| `fleet-scheduler-S1` | simplify  | medium   | launchLease contains the same 60-line acceptance block twice                                                                   |            62 |

## Bug fixes

## Dead code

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

**Today.** The idempotent and normal acceptance paths duplicate clearing the lease expiry, loading session, worker and task, calling validateFleetOwnedSession, registerFleetCostAccount and clearFleetProviderCooldown, and releasing git_operation. Both paths also re-read the live run and reject pause-and-interrupt before accepting the worker. The first copy handles 'recovery already promoted this worker' and returns "idempotent"; the second is the normal path and continues with the task update and the worker_started event. Any fix in this block has to be made twice today.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Keep the read of `current` and the COALESCE update. In the `workerUpdate.changes !== 1` branch, keep a guard that returns "cleanup" unless `current` is running with the same spawn request and session, and keep its `liveRun` pause-and-interrupt guard. Replace only the duplicated clear-lease-through-releaseWorkerResources block after those guards with the closing brace for the outer branch. Leave the normal path, including its own `liveRun` pause-and-interrupt guard, unchanged; it now serves both cases. Directly after the shared `releaseWorkerResources` call and before the `UPDATE fleet_tasks SET status = 'running'` statement, add `if (workerUpdate.changes !== 1) return "idempotent";`. Both pause guards must remain ahead of the shared acceptance work.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. Covered by the normal launch tests, 'recovers the exact owned session across the post-insert crash window', and 'preserves pause-and-interrupt across recovery and idempotent spawn acceptance' in test/fleet-scheduler.test.ts. All three must pass unchanged.

**Commit.** `refactor(fleet-scheduler): launchLease contains the same 60-line acceptance block twice`
