# 05 · Fleet: approval controls, plan review, operator actions, interrupts

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-approvals`
- **Scope:** Fleet: approval controls, plan review, operator actions, interrupts.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −84 lines

## Task index

| ID                   | Type     | Severity | Title                                                                                                    | Lines removed |
| -------------------- | -------- | -------- | -------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-approvals-B4` | bug      | high     | Approving a claim expansion strands the task: its old blocker artifacts keep it out of the merge forever |             0 |
| `fleet-approvals-S1` | simplify | medium   | approval-controls.ts re-declares three types and one constant that already exist elsewhere in the slice  |            84 |

## Bug fixes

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
