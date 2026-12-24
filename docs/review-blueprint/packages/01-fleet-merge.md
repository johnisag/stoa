# 01 · Fleet: merge runtime, readiness and merge contract

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-merge`
- **Scope:** Fleet: merge runtime, readiness and merge contract.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −88 lines

## Task index

| ID               | Type     | Severity | Title                                                                          | Lines removed |
| ---------------- | -------- | -------- | ------------------------------------------------------------------------------ | ------------: |
| `fleet-merge-S1` | simplify | medium   | Landing retry and landing abandon are copies of each other up to the last step |            88 |

## Bug fixes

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
