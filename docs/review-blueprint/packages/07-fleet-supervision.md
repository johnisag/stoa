# 07 · Fleet: supervisor, automation, verification, capabilities

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-supervision`
- **Scope:** Fleet: supervisor, automation, verification, capabilities.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −200 lines

## Task index

| ID                     | Type     | Severity | Title                                                                  | Lines removed |
| ---------------------- | -------- | -------- | ---------------------------------------------------------------------- | ------------: |
| `fleet-supervision-S1` | simplify | medium   | Collapse the strong-confinement layer, which always evaluates to false |           200 |

## Bug fixes

## Dead code

## Simplifications

### `fleet-supervision-S1` · Collapse the strong-confinement layer, which always evaluates to false

- **Payoff:** medium (≈ −200 lines) · **Confidence:** high
- **Files:** `lib/fleet/confinement.ts`, `lib/fleet/automation.ts`, `lib/fleet/plan-review.ts`, `lib/fleet/task-review.ts`, `lib/fleet/task-fix-runtime.ts`, `lib/fleet/planner.ts`, `lib/fleet/spawn.ts`, `lib/orchestration.ts`, `test/fleet-confinement.test.ts`, `test/fleet-plan-review.test.ts`, `test/fleet-automation.test.ts`, `test/orchestration.test.ts`, `test/fleet-sessionless-epic-e2e.test.ts`
- **Find:** in `lib/fleet/confinement.ts`, the line `export function fleetStrongConfinementAvailable(): boolean {`
- **Symbol:** `fleetStrongConfinementAvailable`

**Today.** fleetConfinementEvidence returns the literals `isolatedGitMetadata: false, isolatedProviderState: false` (36-37), and evaluateFleetConfinementEvidence ANDs all four fields, so fleetStrongConfinementAvailable() can only return false. Fleet therefore never produces "sandboxed-auto": the approval mode is always `allowUnconfinedAgents ? "full-bypass" : "prompt"`. plan-review.ts:453-469, task-review.ts:271-277 and task-fix-runtime.ts:333-339 are three wrappers around that constant. `requireStrongIsolation` is passed only by Fleet (planner.ts:905, plan-review.ts:519, spawn.ts:134, task-review.ts:338 and 374) and matters only when approvalMode is "sandboxed-auto" (orchestration.ts:552-563), so it has no effect. No doc describes the evidence model.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. confinement.ts: keep only the two type imports (ApprovalMode, FleetAutomationPolicy) and two functions with their current signatures: `fleetAgentApprovalMode(policy)` with body `return policy.allowUnconfinedAgents ? "full-bypass" : "prompt";` and `fleetUnattendedAgentLaunchAllowed(policy)` with body `return policy.allowUnconfinedAgents;`. Keep a short comment that linked worktrees share writable Git metadata and provider homes hold executable configuration, so only explicit consent allows a launch.
2. automation.ts: delete the import on line 8 and lines 64, 187, 269, 287-288, 640, 779 and 1023. Change the conditions on 77 and 216 to `if (!input.policy.allowUnconfinedAgents) {`. Replace 859-860 with `const auxiliaryLaunchAllowed = parsed.policy.allowUnconfinedAgents;`. Leave all reason strings unchanged, because they are compared on lines 786 and 1028 and in tests.
3. plan-review.ts: delete 453-469 and 519, import fleetAgentApprovalMode from ./confinement on line 35, and use `fleetAgentApprovalMode(contract.policy)` on line 1265.
4. task-review.ts: delete 271-277, 338, 374 and the import on line 31, import fleetAgentApprovalMode on line 37, and use it on line 1553. task-fix-runtime.ts: delete 333-339 and the import on line 27, import fleetAgentApprovalMode on line 9, and use it on line 949.
5. Delete `requireStrongIsolation: true,` in planner.ts:905 and spawn.ts:134.
6. orchestration.ts: delete the option (92-93) and the warning block (556-563), and shorten 552-555 to `const tentativeActive = approvalMode === "sandboxed-auto" && sandboxDecision.sandboxActive;`.
7. Tests: reduce fleet-confinement.test.ts to one test asserting prompt/false without consent and full-bypass/true with consent. Delete plan-review.test.ts 75-95, orchestration.test.ts 633-657, the 12 `confinementAvailable` lines in fleet-automation.test.ts (268, 446, 494, 523, 530, 580, 604, 637, 683, 724, 757, 806), and lines 1062 and 1702 in the sessionless e2e test. Remove imports that become unused.

**Verify.** `npm run test:unit -- test/fleet-confinement.test.ts test/fleet-plan-review.test.ts test/fleet-automation.test.ts test/orchestration.test.ts` · `npx tsc --noEmit`

**Risk.** Medium attention, because this code guards unattended launches. The rule that must survive is: without allowUnconfinedAgents the mode is "prompt" and nothing launches. Both e2e runs and every test that passed `confinementAvailable: () => true` already set allowUnconfinedAgents: true. The generic worker sandbox (STOA_SANDBOX with bwrap) is not touched. About 95 of the lines are source, the rest tests.

**Commit.** `refactor(fleet-supervision): Collapse the strong-confinement layer, which always evaluates to false`
