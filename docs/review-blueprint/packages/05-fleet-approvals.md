# 05 · Fleet: approval controls, plan review, operator actions, interrupts

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-approvals`
- **Scope:** Fleet: approval controls, plan review, operator actions, interrupts.
- **Tasks:** 4 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −89 lines

## Task index

| ID                   | Type     | Severity | Title                                                                                                                         | Lines removed |
| -------------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-approvals-B1` | bug      | high     | A successful worker kill leaks host-wide runtime slots and reserved tokens, and never closes the worker's cost account        |             3 |
| `fleet-approvals-B2` | bug      | high     | Tasks that depend only on read-only work can never launch (operator read-only conversion, or any planner explore/review task) |             2 |
| `fleet-approvals-B3` | bug      | high     | Message worker always fails with 502: it uses sendToWorker, which rejects every Fleet session                                 |             0 |
| `fleet-approvals-B4` | bug      | high     | Approving a claim expansion strands the task: its old blocker artifacts keep it out of the merge forever                      |             0 |
| `fleet-approvals-S1` | simplify | medium   | approval-controls.ts re-declares three types and one constant that already exist elsewhere in the slice                       |            84 |

## Bug fixes

### `fleet-approvals-B1` · A successful worker kill leaks host-wide runtime slots and reserved tokens, and never closes the worker's cost account

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/operator-actions.ts`, `test/fleet-operator-actions.test.ts`
- **Find:** in `lib/fleet/operator-actions.ts`, the line `if (current.status === "cleanup_pending") {`
- **Symbol:** `killFleetWorker`

**Problem.** The success branch settles by hand: `UPDATE fleet_runs SET reserved_budget_usd = MAX(0, reserved_budget_usd - ?), spent_budget_usd = spent_budget_usd + ?` and releases only the old `fleet_resource_leases`. It never releases `fleet_runtime_leases`, never reduces `reserved_budget_tokens` (reserved at scheduler.ts:1198-1203), never sets `cost_reconciled_at`, and never makes the `fleet_cost_accounts` row terminal. Running workers hold runtime leases with `lease_expires_at = NULL`, and resource-runtime.ts:322-333 counts reserved leases across all runs. The scheduler's own cleanup does it correctly with `releaseWorkerResourcesExceptWorktree` (scheduler.ts:323-338, which also calls releaseFleetRuntimeResources) and `finalizeFleetWorkerCost` (scheduler.ts:350). `rg` shows operator-actions.ts uses neither. This branch is masked today by the stop bug in the first finding; it goes live as soon as that is fixed, so fix both together.

**Failure scenario.** Operator kills a few workers and the stops succeed -> their provider, pty and transport leases stay reserved with no expiry, so after a handful of kills (provider caps: claude 4, codex 6, others 2) no run on the host can start a worker for that provider until those runs are canceled or cleaned up. The run also keeps the killed worker's token reservation, is charged the full reservation, and cost telemetry adds the observed cost on top because the account is still open. Expected: the same settlement as the scheduler's cleanup path.

**Change.**

Replace the manual `UPDATE fleet_runs SET reserved_budget_usd ...` statement (lines 967-977) with `finalizeFleetWorkerCost(deps.db, current, deps.now(), true);`. After the existing `UPDATE fleet_resource_leases` statement add `releaseFleetRuntimeResources(deps.db, { ownerType: "worker", ownerId: workerId, now: deps.now(), preserveResourceTypes: ["repo_worktree", "disk_bytes"] });`. Import them from ./cost-runtime and ./resource-runtime.

**Regression test.** Extend 'persists restart-safe inspection state when kill cannot prove stop, then recovers idempotently' in test/fleet-operator-actions.test.ts: seed reserved fleet_runtime_leases rows for the worker (provider, pty, repo_worktree) and a token reservation on worker and run. After the successful kill assert provider and pty are released, repo_worktree is still reserved, reserved_budget_tokens is 0, cost_reconciled_at is set, and the reservation is charged to spent_budget_usd exactly once.

**Verify.** `npm run test:unit -- test/fleet-operator-actions.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Both helpers are already used for the same transition in the scheduler. finalizeFleetWorkerCost returns early when cost_reconciled_at is set, so a race with the scheduler's cleanup cannot charge twice, and the surrounding compare-and-swap on `cleanup_pending` is unchanged. Keep the worktree lease reserved; the existing test pins that.

**Commit.** `fix(fleet-approvals): A successful worker kill leaks host-wide runtime slots and reserved tokens, and never clos`

### `fleet-approvals-B2` · Tasks that depend only on read-only work can never launch (operator read-only conversion, or any planner explore/review task)

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/approval-controls.ts`, `lib/fleet/scheduler.ts`, `test/fleet-scheduler.test.ts`
- **Find:** in `lib/fleet/approval-controls.ts`, the line `export function convertFleetTaskToReadOnly(`
- **Symbol:** `convertFleetTaskToReadOnly (root cause: launchLease in lib/fleet/scheduler.ts)`

**Problem.** convertFleetTaskToReadOnly sets `task_type = 'explore', file_claims_json = '[]'` and deletes the task's claims. A claim-free task ends as `completed` (report-runtime.ts:318-325: `const readOnly = input.plannedClaims.length === 0; if (readOnly) { ... taskStatus: "completed"`) and is never integrated (merge-readiness.ts:344: `if (["completed", "skipped"].includes(task.status)) continue;`). `completed` satisfies dependents (scheduler.ts:100 and 553-565), so they are leased. launchLease then computes `const expectedBaseSha = lease.dependencies.length ? lease.task.base_sha : lease.run.automation_base_sha;` and throws "Fleet dependency task has no exact integrated base commit" when it is null. `rg "base_sha = " lib/fleet` shows only two writers of fleet_tasks.base_sha: merge-runtime.ts:1825, which runs only when an upstream is integrated, and scheduler.ts:1298, which runs after this check. Planner plans hit it too: the prompt says `Use taskType "explore" or "review" for read-only work` and lets dependencies name any earlier task (planner-plan.ts:84-87). No test covers a claim-free upstream (`rg "explore|milestone"` in the scheduler, merge-runtime and e2e tests returns nothing). Skipping is not affected: skipFleetTaskWithApproval also skips every dependent.

**Failure scenario.** Plan: task A, then task B which depends on A. The operator converts A to read-only, or the planner made A an `explore` task. A completes. B is leased, launchLease throws, B goes to provider backoff, the second attempt throws again, and B becomes `failed` (spawn_failed) with its attempts used up. Retry is refused ('Fleet task has reached its maximum attempts'), everything after B is blocked, and only cancel is left. Expected: nothing was integrated upstream, so B starts from the approved run base commit.

**Change.**

In lib/fleet/scheduler.ts launchLease, replace the expectedBaseSha expression with `const expectedBaseSha = (lease.dependencies.length ? lease.task.base_sha : null) ?? lease.run.automation_base_sha;` and reduce the error below it to the single message "Fleet run has no exact approved base commit". No change in approval-controls.ts.

**Regression test.** test/fleet-scheduler.test.ts, next to 'uses the exact integrated task SHA for a dependency task' (line 1202): same setup with the upstream `completed`, but do not set the dependent's base_sha. Assert prepareAttempt was called with `{ taskId: dependentId, baseRef: RUN_BASE_SHA }` and that the dependent's base_sha is RUN_BASE_SHA afterwards.

**Verify.** `npm run test:unit -- test/fleet-scheduler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. An integrated upstream writes the dependent's base_sha in the same transaction that records the integration, so a null value means nothing was integrated. Keep the existing test at line 1202: it proves an integrated SHA still wins. Root tasks keep using automation_base_sha.

**Commit.** `fix(fleet-approvals): Tasks that depend only on read-only work can never launch (operator read-only conversion,`

### `fleet-approvals-B3` · Message worker always fails with 502: it uses sendToWorker, which rejects every Fleet session

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/operator-actions.ts`, `test/fleet-operator-actions.test.ts`
- **Find:** in `lib/fleet/operator-actions.ts`, the line `function dependencies(`
- **Symbol:** `dependencies().sendMessage`

**Problem.** `sendMessage: overrides.sendMessage ?? sendToWorker` (line 104). `sendToWorker` (lib/orchestration.ts:861-865) starts with `const session = requireInteractiveWorkerSession(workerId);`, which throws WorkerSessionAccessError for any non-interactive role, and Fleet workers are always `fleet_worker`. The action swallows it: `try { sent = await deps.sendMessage(...) } catch { sent = false; }`, records `worker_message_failed` and returns 502. It is reachable from app/api/fleet/runs/[id]/workers/[workerId]/message/route.ts and the Message button in FleetManagementView. The scheduler already does this correctly for its own notices (scheduler.ts:165-175: `backend.sendKeysLiteral(backendKey, message)` then `backend.sendEnter(backendKey)`). The existing message test injects `sendMessage`, so the default is never exercised.

**Failure scenario.** Operator types a message to a running Fleet worker and sends it -> always 502 'Fleet worker message delivery failed', and nothing reaches the terminal. Repeating the same requestId returns 'previously failed'. Expected: the text and Enter are delivered to the worker's session.

**Change.**

In `dependencies()` compute `const db = overrides.db ?? getDb();` first and return `db`. Replace the sendMessage default with `(async (sessionId, message) => { const session = queries.getSession(db).get(sessionId) as Session | undefined; if (!session) return false; const backend = getSessionBackend(); const key = backendKeyForSession(session); await backend.sendKeysLiteral(key, message); await backend.sendEnter(key); return true; })`. Remove the `sendToWorker` import; import `backendKeyForSession` from "@/lib/providers/registry" and `getSessionBackend` from "@/lib/session-backend". `Session` and `queries` are already imported.

**Regression test.** test/fleet-operator-actions.test.ts, 'Fleet worker operator actions': mock `@/lib/session-backend` so getSessionBackend returns `{ sendKeysLiteral, sendEnter }`, set `session_role = 'fleet_worker'` on the seeded session, and send a message WITHOUT a sendMessage override. Assert ok: true, sendKeysLiteral called with 'stoa-codex-worker' and the message, and a `worker_message_delivered` event.

**Verify.** `npm run test:unit -- test/fleet-operator-actions.test.ts` · `npx tsc --noEmit`

**Risk.** Low. It uses the SessionBackend interface exactly as the scheduler does, and no tmux command string changes. Literal sending also stops text such as 'C-c' from being read as a key name. Delivery errors are still caught and reported as 502.

**Commit.** `fix(fleet-approvals): Message worker always fails with 502: it uses sendToWorker, which rejects every Fleet sess`

### `fleet-approvals-B4` · Approving a claim expansion strands the task: its old blocker artifacts keep it out of the merge forever

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/approval-controls.ts`, `test/fleet-approval-controls.test.ts`
- **Find:** in `lib/fleet/approval-controls.ts`, the line `export function approveFleetTaskClaimExpansion(`
- **Symbol:** `approveFleetTaskClaimExpansion`

**Problem.** When a report is quarantined, the scheduler writes the worker report and Git-state artifacts with `severity = ... ? "info" : "blocker"` (blocker for needs_inspection), the task's head_sha, and `metadataJson: { claimDrift }` (scheduler.ts:2002-2056). The approval moves the task back to `verifying` on the SAME head and never touches those artifacts. After verification and four clean reviews, evidenceGate (merge-readiness.ts:226-232) runs `SELECT id FROM fleet_artifacts WHERE task_id = ? AND severity = 'blocker' AND head_sha = ?` and returns "task has unresolved blocker findings"; lines 278-294 then also require `claimDrift.hasDrift === false`. Nothing else changes these columns: `rg "UPDATE fleet_artifacts" lib` finds only body pruning (lifecycle.ts:2265), task_id clearing (queries/fleet.ts:547), a no-op (durable-write.ts:309) and schema/migration code. `ready_to_merge` is not in RETRYABLE_TASK_STATES, so the operator cannot retry either.

**Failure scenario.** A worker touches one undeclared file -> task quarantined as `claim_drift`. The operator approves the actual claims; the event promises `nextGate: "fresh_verification_then_four_exact_head_reviews"`. Both gates pass and the task reaches `ready_to_merge`, but merge readiness reports 'task has unresolved blocker findings' forever. The run can only be canceled, after paying for verification and four reviews. Expected: the approval resolves the quarantine evidence, and the task merges once the gates pass.

**Change.**

Right after the `if (changed.changes !== 1) throw new Error("Fleet task changed during claim approval");` check, in the same transaction, run: `UPDATE fleet_artifacts SET severity = 'info', metadata_json = CASE WHEN id = ? THEN ? ELSE metadata_json END WHERE fleet_run_id = ? AND task_id = ? AND severity = 'blocker' AND id IN (?, ?)` with parameters (task.diff_artifact_id, JSON.stringify({ claimDrift: compareFleetPathClaims(expandedClaims, approved.claims) }), runId, taskId, task.report_artifact_id, task.diff_artifact_id). compareFleetPathClaims is already imported.

**Regression test.** test/fleet-approval-controls.test.ts, 'Fleet quarantined claim approval': extend seedQuarantine with the two artifacts (worker_report and worker_git_state, severity 'blocker', head_sha HEAD_SHA, metadata `{"claimDrift":{"hasDrift":true}}` on the diff) and point report_artifact_id / diff_artifact_id at them. After an approved expansion assert both rows have severity 'info' and the diff metadata has claimDrift.hasDrift === false.

**Verify.** `npm run test:unit -- test/fleet-approval-controls.test.ts` · `npx tsc --noEmit`

**Risk.** Low to medium. Only the two artifacts referenced by the task row are updated, so blocker findings from reviews or verification stay blocking. The original drift stays recorded in the artifact body and in the approval event (previousClaimsHash, approvedActualClaimsHash). Check that the claim-approval tests and the merge-runtime tests stay green.

**Commit.** `fix(fleet-approvals): Approving a claim expansion strands the task: its old blocker artifacts keep it out of the`

## Simplifications

### `fleet-approvals-S1` · approval-controls.ts re-declares three types and one constant that already exist elsewhere in the slice

- **Payoff:** medium (≈ −84 lines) · **Confidence:** high
- **Files:** `lib/fleet/approval-controls.ts`, `test/fleet-approval-controls.test.ts`
- **Find:** in `lib/fleet/approval-controls.ts`, the line `export interface FleetApprovalControlPreview {`
- **Symbol:** `FleetApprovalControlPreview, RunBindingInput, TaskBindingInput, FOUR_REVIEW_LANES`

**Today.** Diffing approval-controls.ts:68-130 against `FleetApprovalControlPreviewDto` (approval-control-types.ts:27-89) gives one differing line: `sensitivePaths: ReturnType<typeof findSensitiveFleetPaths>` versus `Array<{ path: string; reason: string }>`; the first is assignable to the second. `RunBindingInput` (132-139) and `TaskBindingInput` (141-148) have the same fields as `FleetApprovalControlBinding` (91-98) and `FleetTaskApprovalControlBinding` (100-107). `FOUR_REVIEW_LANES` lists the same four values in the same order as `FLEET_PLAN_REVIEW_LENSES` (plan-review-evidence.ts:3-8). `rg` shows the local preview type is used only at line 1943 and in test/fleet-approval-controls.test.ts:17 and 175; the binding types only at lines 261, 342, 398 and 470; the constant only at 1815 and 1876. The UI and its tests already use the Dto versions.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Delete the three local interfaces and FOUR_REVIEW_LANES. Extend the existing type import from ./approval-control-types with FleetApprovalControlPreviewDto, FleetApprovalControlBinding and FleetTaskApprovalControlBinding, import FLEET_PLAN_REVIEW_LENSES from ./plan-review-evidence, and rename the uses listed above. In the test import FleetApprovalControlPreviewDto from @/lib/fleet/approval-control-types instead of the local type.

**Verify.** `npm run test:unit -- test/fleet-approval-controls.test.ts` · `npx tsc --noEmit`

**Risk.** Type-only apart from the constant, whose values and order are identical. `npx tsc --noEmit` catches any missed rename or unused import. Keep the runtime import of findSensitiveFleetPaths; it is still called at line 1573.

**Commit.** `refactor(fleet-approvals): approval-controls.ts re-declares three types and one constant that already exist elsewhere`
