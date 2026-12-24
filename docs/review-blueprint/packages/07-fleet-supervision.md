# 07 · Fleet: supervisor, automation, verification, capabilities

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-supervision`
- **Scope:** Fleet: supervisor, automation, verification, capabilities.
- **Tasks:** 1 bug fixes · 2 dead-code removals · 1 simplifications · ≈ −970 lines

## Task index

| ID                     | Type      | Severity | Title                                                                                                              | Lines removed |
| ---------------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------ | ------------: |
| `fleet-supervision-B3` | bug       | medium   | A lasting automation failure writes a new event and bumps the run every 5 seconds                                  |             0 |
| `fleet-supervision-D1` | dead-code | high     | Remove the supervisor recommendation write path, which nothing calls                                               |           690 |
| `fleet-supervision-D2` | dead-code | medium   | Remove capability parts only tests use: in-memory revoke, atomicConsumption, four actions that can never be issued |            80 |
| `fleet-supervision-S1` | simplify  | medium   | Collapse the strong-confinement layer, which always evaluates to false                                             |           200 |

## Bug fixes

### `fleet-supervision-B3` · A lasting automation failure writes a new event and bumps the run every 5 seconds

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/automation.ts`, `test/fleet-automation.test.ts`
- **Find:** in `lib/fleet/automation.ts`, the line `.run(message, now, run.id);`
- **Symbol:** `recordAutomationFailure`

**Problem.** Lines 468-472 update unconditionally: `UPDATE fleet_runs SET automation_last_error = ?, updated_at = ? WHERE id = ?`, and lines 485-492 then insert an `automation_action_failed` event. The sibling recordAutomationWait (511-516) already guards this with `AND COALESCE(automation_last_error, '') <> ?`. The callers at 720, 734 and 744 run on every tick while the cause lasts, and server.ts runs the tick every 5 seconds. The run stays a candidate: listFleetAutomationCandidates selects `desired_state IN ('planned', 'running')` plus drafts waiting for approval. Nothing prunes fleet_events: `git grep -i 'delete from fleet_events'` matches only tests. approval-controls.ts:421 rejects an action when `run.updated_at !== input.expectedRunUpdatedAt`. No code reads fleet_action_authorizations.attempt_count; it is only incremented.

**Failure scenario.** Someone pushes a commit to the base branch while a run waits for approval or is running. From then on `base.stored !== base.current` holds on every tick, so the run gains about 17,280 identical 'base commit changed' events per day. They use up its event quota and bury its real history. updated_at changes every 5 seconds, so operator controls bound to a preview of an approved run fail with 409 'Fleet run changed' unless they are confirmed within one tick.

**Change.**

In recordAutomationFailure replace lines 468-472 with:

```ts
const changed = db
  .prepare(
    `UPDATE fleet_runs SET automation_last_error = ?, updated_at = ?
         WHERE id = ? AND COALESCE(automation_last_error, '') <> ?`
  )
  .run(message, now, run.id, message);
```

Change nothing else. The existing `if (changed.changes !== 1)` early return then skips the authorization update and the event when the message is unchanged.

**Regression test.** In test/fleet-automation.test.ts:

```ts
it("records an unchanged automation failure once instead of on every tick", async () => {
  const runId = createPlannedAutomationRun(false);
  const overrides = {
    db: db(),
    resolveBaseSha: vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(BASE_SHA)
      .mockResolvedValue("e".repeat(40)),
    reconcilePlanReviews: vi.fn(async () => undefined),
  };
  for (let tick = 0; tick < 4; tick++)
    await reconcileFleetAutomation(40, overrides);
  expect(
    db()
      .prepare(
        `SELECT COUNT(*) AS n FROM fleet_events
     WHERE fleet_run_id = ? AND event_type = 'automation_action_failed'`
      )
      .get(runId)
  ).toEqual({ n: 1 });
});
```

Before the fix the count is 3.

**Verify.** `npm run test:unit -- test/fleet-automation.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The existing failure tests in this file (redaction, quota rollback, drift before start) each record a first failure and keep the same result. A different message is still recorded.

**Commit.** `fix(fleet-supervision): A lasting automation failure writes a new event and bumps the run every 5 seconds`

## Dead code

### `fleet-supervision-D1` · Remove the supervisor recommendation write path, which nothing calls

- **Payoff:** high (≈ −690 lines) · **Confidence:** high
- **Files:** `lib/fleet/supervisor.ts`, `app/api/fleet/runs/[id]/supervisor/route.ts`, `lib/fleet/supervisor-types.ts`, `test/fleet-supervisor.test.ts`
- **Find:** in `lib/fleet/supervisor.ts`, the line `export function appendFleetSupervisorRecommendation(`
- **Symbol:** `appendFleetSupervisorRecommendation`

**What is dead.** Remove the supervisor recommendation write path, which nothing calls.

**Proof.** `git grep` over the whole repo for appendFleetSupervisorRecommendation, parseFleetSupervisorRecommendationInput, AppendFleetSupervisorRecommendation*, FleetExternalSupervisorAction, FleetSupervisorWriteDeps, FLEET_SUPERVISOR_JSON_BODY_MAX, 'fleet_supervisor_recommendation' and 'supervisor_recommendation_appended' matches only supervisor.ts, supervisor-types.ts, the route and test/fleet-supervisor.test.ts. The only client of the URL is data/fleet/queries.ts:407, a GET. MCP only reads the snapshot (mcp/orchestration-tools.ts:282). docs/ and README.md do not mention it, and nothing ever reads the stored artifact. The kinds "replan", "grouping" and "merge_order" appear only in this parser, its type and its test.

**Change.**

1. lib/fleet/supervisor.ts: delete lines 870-1246 (isObject to the end of the file). Delete the constants FLEET_SUPERVISOR_JSON_BODY_MAX (42) and EXTERNAL_RECOMMENDATION_CAP (47). Change line 1 to `import { createHash } from "node:crypto";`. Delete the ./durable-write import (5-9) and the type imports AppendFleetSupervisorRecommendationInput and FleetExternalSupervisorAction (21-22). Keep digest, gitSha, stableHash and snapshotHash; they are still used.
2. app/api/fleet/runs/[id]/supervisor/route.ts: delete the POST function and keep GET unchanged. Import only `NextResponse` from "next/server" and `getFleetSupervisorSnapshot` from "@/lib/fleet/supervisor"; delete the requireAdmin and readCappedJsonBody imports.
3. lib/fleet/supervisor-types.ts: delete lines 184-203 (FleetExternalSupervisorSource, FleetExternalSupervisorAction, AppendFleetSupervisorRecommendationInput) and the kinds on lines 28-30, ending the union with `| "merge_readiness";`.
4. test/fleet-supervisor.test.ts: delete the helpers recommendationInput (127-149) and snapshotFleetTables (151-170), the six tests on lines 319-508, and the imports they alone use: createHash, NextRequest, appendFleetSupervisorRecommendation, parseFleetSupervisorRecommendationInput, AppendFleetSupervisorRecommendationInput and postSupervisorRecommendation. Keep every other test.

**Verify.** `npm run test:unit -- test/fleet-supervisor.test.ts` · `npx tsc --noEmit`

**Risk.** Low. It removes an admin-only, undocumented HTTP endpoint, so an outside script that posts to it would get 405. Existing artifact rows are untouched. insertFleetArtifact, insertFleetEvent and prepareFleetArtifactBody still have other callers.

**Commit.** `chore(fleet-supervision): Remove the supervisor recommendation write path, which nothing calls`

### `fleet-supervision-D2` · Remove capability parts only tests use: in-memory revoke, atomicConsumption, four actions that can never be issued

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `lib/fleet/capability.ts`, `lib/fleet/capability-runtime.ts`, `test/fleet-capability.test.ts`
- **Find:** in `lib/fleet/capability.ts`, the line `export const FLEET_CAPABILITY_ACTIONS = [`
- **Symbol:** `revokeFleetCapability, FleetCapabilityAtomicConsumption, FLEET_CAPABILITY_ACTIONS`

**What is dead.** Remove capability parts only tests use: in-memory revoke, atomicConsumption, four actions that can never be issued.

**Proof.** `git grep` finds revokeFleetCapability and atomicConsumption only in capability.ts and test/fleet-capability.test.ts; production revokes with SQL in revokeStoredFleetCapability and reads only decision.ok and decision.nextRecord. The names fleet:submit-report, fleet:request-input, fleet:retry and fleet:cleanup occur nowhere except capability.ts:38, 40, 48 and 51. The only INSERT INTO fleet_capabilities (capability-runtime.ts:616) runs after directAction() has rejected them. Without those four, FLEET_CAPABILITY_ACTIONS holds exactly the same 11 names as DIRECT_FLEET_CAPABILITY_ACTIONS (capability-runtime.ts:45-57), which only that file uses.

**Change.**

lib/fleet/capability.ts:

1. Delete the four names above from FLEET_CAPABILITY_ACTIONS.
2. Delete the interface FleetCapabilityAtomicConsumption (119-124) and, in FleetCapabilityDecision, the comment and field on lines 130-134.
3. Replace lines 407-421 with:

```ts
const nextRecord = cloneRecord(record);
if (record.useMode === "one_use") nextRecord.consumedAtMs = nowMs;
return { ok: true, nextRecord };
```

4. Delete revokeFleetCapability with its comment (424-442).
5. Reword header lines 8-12 to say that a persistence adapter MUST claim a one-use capability with a `consumed_at IS NULL` compare-and-set before the privileged action.
   lib/fleet/capability-runtime.ts:
6. Delete lines 44-60 and add FLEET_CAPABILITY_ACTIONS to the import from ./capability.
7. Replace the type DirectFleetCapabilityAction with FleetCapabilityAction on lines 439, 490, 531 and 533, and make directAction (531-535) check FLEET_CAPABILITY_ACTIONS.
   test/fleet-capability.test.ts:
8. Delete the revokeFleetCapability import, line 87, lines 219-224 and the test on 395-400. In the test on 345-355 use `const revoked = { ...result.record, revokedAtMs: NOW + 1 };` and keep only the assertion that expects reason "revoked".

**Verify.** `npm run test:unit -- test/fleet-capability.test.ts` · `npx tsc --noEmit`

**Risk.** Low. A request scope naming one of the four removed actions is now denied internally as invalid_request instead of wrong_action; the caller still gets 403 'capability denied' in both cases. The SQL claim, the replay check and stored revocation do not change.

**Commit.** `chore(fleet-supervision): Remove capability parts only tests use: in-memory revoke, atomicConsumption, four actions`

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
