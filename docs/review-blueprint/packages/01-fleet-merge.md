# 01 · Fleet: merge runtime, readiness and merge contract

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-merge`
- **Scope:** Fleet: merge runtime, readiness and merge contract.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −96 lines

## Task index

| ID               | Type     | Severity | Title                                                                                                        | Lines removed |
| ---------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------ | ------------: |
| `fleet-merge-B4` | bug      | medium   | A rejected push or failed `gh pr create` is shown as "external action completed" and retried every 5 seconds |             8 |
| `fleet-merge-S1` | simplify | medium   | Landing retry and landing abandon are copies of each other up to the last step                               |            88 |

## Bug fixes

### `fleet-merge-B4` · A rejected push or failed `gh pr create` is shown as "external action completed" and retried every 5 seconds

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/merge-runtime.ts`, `test/fleet-merge-runtime.test.ts`
- **Find:** in `lib/fleet/merge-runtime.ts`, the line `async function ensureGitHubPush(`
- **Symbol:** `ensureGitHubPush / ensureGitHubPr`

**Problem.** When the push throws, the catch block at 3017 re-reads the branch and finds nothing, then line 3053 calls `leaveExternallyCompletedOperationRecoverable`. Lines 3410-3413 do the same when `gh pr create` throws and no PR can be read. That helper (2521-2544) writes the fixed text 'external action completed; durable recovery pending' to `integration_error`, which is what the UI banner shows (FleetManagementView/index.tsx:3275-3279). It also leaves the operation `waiting` with no not-before time, so the next 5 s tick claims it again.

`finalizeLocal` (2748) and `finalizeGitHub` (3740) already use `leaveLandingOperationRetryable` when the external action clearly did not land. That one keeps the real error and backs off from 1 s to 5 min. No test pins the current text.

**Failure scenario.** `gh` is missing or not logged in, or the account may not push the integration branch. After the operator authorizes landing, Fleet attempts the push or PR creation every 5 s without end. The banner says the external action completed, which is false, and the real cause appears only inside the operation record.

**Change.**

In `ensureGitHubPush`: (1) replace the body of the inner `catch` at 3040-3050 with a comment only, `// Outcome unknown: the retry below re-reads the branch before pushing.`; (2) change the call at line 3053 to `leaveLandingOperationRetryable(deps, run, claimed, error, "merging");`.

In `ensureGitHubPr`: change the call at line 3411 to `leaveLandingOperationRetryable(deps, run, claimed, error, "merging");`.

Keep the other calls to `leaveExternallyCompletedOperationRecoverable` (3031, 3401, 3723, 3733 and those in `finalizeLocal`), where the action really did complete or may have.

**Regression test.** In test/fleet-merge-runtime.test.ts: stage github_pr with `fakeRuntime({ github: true })` and tick until `authorizeLandingIfReady` returns true, then tick once so the push completes. Reconcile with a `gh` override that counts calls and throws `new Error('gh: not logged in')`. Expect the `github_pr` operation to be `waiting` with `lease_expires_at` later than the fake clock, and `getFleetMergeStatus(RUN_ID, db)?.integration.error` to contain 'not logged in'. Reconcile again at the same clock and expect no further `gh` calls. Add the same check for a `git` override that throws on `push`.

**Verify.** `npm run test:unit -- test/fleet-merge-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Retrying is safe because both steps look for the existing remote branch or PR before acting. The run still retries on its own, just less often.

**Commit.** `fix(fleet-merge): A rejected push or failed gh pr create is shown as "external action completed" and retried`

## Simplifications

### `fleet-merge-S1` · Landing retry and landing abandon are copies of each other up to the last step

- **Payoff:** medium (≈ −88 lines) · **Confidence:** high
- **Files:** `lib/fleet/merge-runtime.ts`
- **Find:** in `lib/fleet/merge-runtime.ts`, the line `export async function retryFailedFleetLanding(`
- **Symbol:** `retryFailedFleetLanding / abandonDivergedFleetLanding`

**Today.** These blocks are duplicated line for line:

- input validation: 4862-4876 and 5051-5065
- the nine-part comparison of the recovery status with `expected`, written four times: 4877-4894, 4952-4966, 5067-5084 and 5164-5178
- target resolution and the authoritative ref read: 4896-4939 and 5107-5150; the only difference is the word 'terminal' in one error message

In addition, the pre-check at 5086-5105 is a strict subset of the check inside the transaction at 5179-5201, which returns the same 409. No test contains 'remains locked' or 'landing action still exists'.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Add two file-private functions above `retryFailedFleetLanding`.

1. `failedLandingRecoveryMatches(recovery: FleetFinalVerificationRetryStatus, target: FleetMergeTarget, expected: FleetLandingRecoveryPreconditions): boolean`. It returns true when `recovery.available`, `action === "retry_landing"`, and `operationId`, `target` and the four preconditions all equal the expected values.

2. `async proveFailedLandingTarget(deps, runId, target, expected): Promise<{ observedTargetSha: string } | { error: string; status?: number }>`. Move into it, unchanged, the `fleetLaunchBlockedResult` check, the validation block (4862-4876), the first recovery check (now using function 1, with the same error text) and lines 4896-4939. End it with `return { observedTargetSha };`.

Both exported functions then start with:
const deps = runtimeDeps(overrides);
const proof = await proveFailedLandingTarget(deps, runId, target, expected);
if ("error" in proof) return proof;
const { observedTargetSha } = proof;

Inside each transaction keep `const current = inspectFailedLandingRecovery(deps.db, runId);` and replace the long comparison with `if (!failedLandingRecoveryMatches(current, target, expected)) throw new Error("Failed landing recovery preconditions changed");`.

Delete the pre-check at 5086-5105. Keep each function's own third-SHA rule, UPDATE statements and event exactly as they are.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. The existing retry and abandon tests (3057-3338) cover both paths, including the exact order of git calls, which does not change. Two rarely seen 409 messages in the abandon path change wording.

**Commit.** `refactor(fleet-merge): Landing retry and landing abandon are copies of each other up to the last step`
