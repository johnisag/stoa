# 05 · Fleet: approval controls, plan review, operator actions, interrupts

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-approvals`
- **Scope:** Fleet: approval controls, plan review, operator actions, interrupts.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −84 lines

## Task index

| ID                   | Type     | Severity | Title                                                                                                   | Lines removed |
| -------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-approvals-S1` | simplify | medium   | approval-controls.ts re-declares three types and one constant that already exist elsewhere in the slice |            84 |

## Bug fixes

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
