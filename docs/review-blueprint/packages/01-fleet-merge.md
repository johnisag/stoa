# 01 · Fleet: merge runtime, readiness and merge contract

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-merge`
- **Scope:** Fleet: merge runtime, readiness and merge contract.
- **Tasks:** 4 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −97 lines

## Task index

| ID               | Type     | Severity | Title                                                                                                               | Lines removed |
| ---------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-merge-B1` | bug      | high     | A landing that fails at the GitHub push or PR step can never be retried, abandoned or canceled                      |             1 |
| `fleet-merge-B2` | bug      | high     | The per-run merge lock is private to each module copy, so the server tick breaks a merge started from the API route |             0 |
| `fleet-merge-B3` | bug      | high     | After one failed task merge or a transient workspace error, staging never resumes                                   |             0 |
| `fleet-merge-B4` | bug      | medium   | A rejected push or failed `gh pr create` is shown as "external action completed" and retried every 5 seconds        |             8 |
| `fleet-merge-S1` | simplify | medium   | Landing retry and landing abandon are copies of each other up to the last step                                      |            88 |

## Bug fixes

### `fleet-merge-B1` · A landing that fails at the GitHub push or PR step can never be retried, abandoned or canceled

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/merge-runtime.ts`, `test/fleet-merge-runtime.test.ts`
- **Find:** in `lib/fleet/merge-runtime.ts`, the line `const target = run.merge_target;`
- **Symbol:** `inspectFailedLandingRecovery`

**Problem.** Line 4056 is `const operationType = target === "local" ? "local_finalize" : "github_merge";`, and the query at 4057-4063 looks only for a failed operation of that type. A GitHub landing has two earlier operations that also end as `failed` plus `awaiting_operator`: `github_push` (3056-3066) and `github_pr` (3414-3424). For those the function returns `action: null`, so `retryFailedFleetLanding` and `abandonDivergedFleetLanding` both answer 409, and the UI shows neither button (it needs `retry.action === "retry_landing"`, FleetManagementView/index.tsx:2199-2202).

Because `merge_requested_at` is already set, pause is refused (lib/fleet/service.ts:1668-1674) and cancel is refused (2019-2025). Archiving needs a terminal run (lib/fleet/lifecycle.ts:421).

**Failure scenario.** (a) Someone pushes to main on GitHub while the Fleet run is working. After the operator authorizes landing, the new PR reports the new base SHA, `assertExactFleetPrTarget` throws 'GitHub PR base changed after Fleet bound it' (3198), and the `github_pr` operation fails. This is the diverged-base case that Abandon was written for, but it is unreachable. The run stays in `merging` forever and keeps its worktrees and resource leases.

(b) One transient `git ls-remote` failure before the push (2985) fails the `github_push` operation, because the branch does not exist yet and nothing was pushed. Later ticks see the failed operation, find no remote branch, and return at 2965.

**Change.**

Delete line 4056 and replace the query with:

const operation = db
.prepare(
`SELECT * FROM fleet_merge_operations
     WHERE fleet_run_id = ? AND state = 'failed'
       AND operation_type IN ('local_finalize','github_push','github_pr','github_merge')
     ORDER BY created_at DESC, id DESC LIMIT 1`
)
.get(runId) as FleetMergeOperationRow | undefined;

Nothing else changes. The push and PR operations are created with `target: "github_pr"` and `baseSha: run.integration_head_sha`, so they pass the existing checks at 4109-4119. The retry and abandon UPDATEs select by operation id, not by type.

**Regression test.** (1) Extend 'refuses a GitHub PR whose base moved after integration' (test/fleet-merge-runtime.test.ts:3967): call `fake.setRemoteRefHead('main', STALE)`, expect `getFleetMergeStatus(RUN_ID, db)?.retry` to match `{ action: 'retry_landing', state: 'available', target: 'github_pr' }`, then call `abandonDivergedFleetLanding` with that operationId and `landingPreconditions(db)` and expect `{ abandoned: true, observedTargetSha: STALE }`.

(2) New test: stage github_pr and tick until `authorizeLandingIfReady` returns true, call `fake.failNextRemoteReads()`, and tick once. Expect `retry.action` to be `retry_landing`. Call `retryFailedFleetLanding` and expect `{ reopened: true, observedTargetSha: BASE }`, then tick until `fake.remoteRefHead('main')` is INTEGRATED.

**Verify.** `npm run test:unit -- test/fleet-merge-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Every retry still re-reads the exact remote target ref and re-runs all landing gates. Abandon still needs a third SHA. No UI change is needed.

**Commit.** `fix(fleet-merge): A landing that fails at the GitHub push or PR step can never be retried, abandoned or canc`

### `fleet-merge-B2` · The per-run merge lock is private to each module copy, so the server tick breaks a merge started from the API route

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/merge-runtime.ts`, `test/fleet-merge-runtime.test.ts`
- **Find:** in `lib/fleet/merge-runtime.ts`, the line `const mergeLocks = new Set<string>();`
- **Symbol:** `mergeLocks / reconcileOneMerge`

**Problem.** Line 5515 is `const mergeLocks = new Set<string>();`, checked at 5521. Two copies of this module run in one process: server.ts:109 and :1347 (run by tsx) call `reconcileFleetMerges()` every 5000 ms, while the Next-bundled routes call `await reconcileFleetMerges({}, id)` (app/api/fleet/runs/[id]/merge/route.ts:117, authorize/route.ts:78, retry/route.ts:113). lib/agent-updates-server.ts:66-68 documents this ('route bundles can each hold their own copy of a module') and lib/fleet/recovery-gate.ts:3-9 keeps its flag on globalThis for the same reason.

What the second copy does during a live merge: `ensureIntegrationWorkspace` (1350-1364) unconditionally turns `integrating` into `initializing`. If the verifier has left any untracked or ignored file, lines 1427-1449 throw `FleetMergeRecoveryInProgress`, which line 5622 swallows, so the state stays `initializing`. When the live merge finishes verifying, line 2036 calls `renewTaskMergeMutationOwnership(..., true)`, which requires `integration_state === "integrating"` (1181) and throws. The catch block then reaches `markTaskMergeFailure` (2152).

**Failure scenario.** Tasks are ready and the operator clicks 'Stage for local fast-forward' or 'Stage for GitHub PR'. The route copy starts merging the first task and runs its verification command, for example `npm ci && npm test`, which creates an ignored node_modules. Within 5 s the server tick enters the same run with its own empty Set and leaves the run in `initializing`. Verification passes, but the task is recorded as `needs_inspection` / `integration_failed` and the run goes to `awaiting_operator`.

The same gap lets both copies run `git worktree add` for the first staging at once. The loser records an error and moves the run to `awaiting_operator`.

**Change.**

Replace line 5515 with a Set stored on globalThis, following the recovery-gate pattern:

// Route bundles and server.ts each load their own copy of this module, so the
// per-run guard must be process-wide (pattern: recovery-gate.ts).
const mergeGlobal = globalThis as typeof globalThis & {
__stoaFleetMergeLocks?: Set<string>;
};
const mergeLocks = (mergeGlobal.__stoaFleetMergeLocks ??= new Set<string>());

Nothing else changes: the `has` / `add` / `delete` calls stay as they are.

**Regression test.** In test/fleet-merge-runtime.test.ts (add `vi` to the vitest import): `seed(db)`, `fakeRuntime()`, `requestFleetMerge(RUN_ID, 'local', 'admin', ...)`. Then `vi.resetModules(); const serverCopy = await import('@/lib/fleet/merge-runtime');`. Run the statically imported `reconcileFleetMerges` with a `verify` override that (1) calls `fake.mutateIntegration('untracked')`, (2) awaits `serverCopy.reconcileFleetMerges({ db, ...fake.overrides, leaseOwner: 'server-tick' }, RUN_ID)`, (3) awaits `fake.overrides.git(fake.integration.worktree, ['clean', '-fd'])`, and (4) returns a pass. Expect the task status to be `merged`. Before the fix it is `needs_inspection`.

**Verify.** `npm run test:unit -- test/fleet-merge-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The lock is still released in `finally`. A route call that finds the lock held returns at once with the current status, which is already what happens when the same copy holds it.

**Commit.** `fix(fleet-merge): The per-run merge lock is private to each module copy, so the server tick breaks a merge s`

### `fleet-merge-B3` · After one failed task merge or a transient workspace error, staging never resumes

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/merge-runtime.ts`, `test/fleet-merge-runtime.test.ts`
- **Find:** in `lib/fleet/merge-runtime.ts`, the line `if (readiness.readyTaskIds.length > 0) {`
- **Symbol:** `reconcileOneMerge`

**Problem.** A failed task merge sets the run to `awaiting_operator` (1646), and so does any error from `ensureIntegrationWorkspace` (5623-5629), including 'Fleet integration workspace resource capacity is full' (1064-1068). On later ticks `ensureIntegrationWorkspace` keeps that state on purpose (CASE expressions at 1352-1354 and 1495-1497). `bindClaimedTaskMerge` requires `run.integration_state = 'integrating'` (751), so `claimOperation` returns null and `integrateTask` returns false silently at 1882, on every tick.

Nothing the operator can click clears it. `retryFleetTask` (lib/fleet/operator-actions.ts:486) resets only the task columns. The UI hides both 'Stage for...' buttons once a manual intent exists (components/views/FleetManagementView/index.tsx:3543). The only reset is a second POST /merge (4660-4684), which the UI never sends. For automatic runs the first Stage click binds a manual intent without resetting the state (4729-4752), and then the buttons disappear.

**Failure scenario.** Two parallel tasks conflict. The second is marked `needs_inspection` and the run goes to `awaiting_operator`. The operator uses Retry task, the new attempt passes verification and review, and the task becomes `ready_to_merge`. It is never merged, and neither is any other ready task. The old error stays on screen.

The same happens without any failed task when the first staging attempt hits the worktree or disk cap: the cap clears, but the run stays stuck.

**Change.**

In the `if (readiness.readyTaskIds.length > 0) {` branch, directly before `if (task) await integrateTask(deps, run, task);`, insert:

// The workspace was just revalidated. Resume staging unless a failed merge is
// still waiting for the operator.
if (
run.integration_state === "awaiting_operator" &&
!candidates.some(
(item) =>
item.status === "needs_inspection" && item.integration_state === "failed"
)
) {
const now = deps.now().toISOString();
deps.db
.prepare(
`UPDATE fleet_runs SET integration_state = 'integrating',
       integration_error = NULL, integration_updated_at = ?, updated_at = ?
       WHERE id = ? AND integration_state = 'awaiting_operator'`
)
.run(now, now, run.id);
}

This edits the same block as the 'interrupted merge first' finding. The two are independent and can be applied in either order.

**Regression test.** Two cases in test/fleet-merge-runtime.test.ts.

(1) `seed(db)`, stage locally, and reconcile with an `ensureDirectory` override that throws once. Expect `awaiting_operator`. Reconcile again with a working override and expect the task to be `merged` and `integration.error` to be null.

(2) `seed(db)` plus `insertReadyTask(db, 'task-two', 1, STALE, '/task-two', 'npm test')`, with a `git` wrapper that throws only for a `merge` call containing TASK. The first tick marks TASK_ID `needs_inspection`. A second tick must leave task-two `ready_to_merge`, because the failure is unresolved. Then set TASK_ID to `status='ready', integration_state='pending', integration_operation_id=NULL, failure_code=NULL`, reconcile, and expect task-two to be `merged`.

**Verify.** `npm run test:unit -- test/fleet-merge-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Final-verification and landing failures also use `awaiting_operator`, but only when no task is ready, so this branch cannot clear them. Existing tests that expect `awaiting_operator` after a failed merge still hold, because the failed task is still `needs_inspection` / `failed`.

**Commit.** `fix(fleet-merge): After one failed task merge or a transient workspace error, staging never resumes`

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
