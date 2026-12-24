# 11 · Dispatch: server-side engine (reconciler, reviewer, judge, merge train)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `dispatch-core`
- **Scope:** Dispatch: server-side engine (reconciler, reviewer, judge, merge train).
- **Tasks:** 7 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −115 lines

## Task index

| ID                 | Type     | Severity | Title                                                                                                                                                 | Lines removed |
| ------------------ | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `dispatch-core-B1` | bug      | high     | The review verdict is not tied to the reviewed commit: old approvals pass a rebased PR, and any push after approval blocks the merge for good         |             0 |
| `dispatch-core-B2` | bug      | high     | Fixers never count as finished: a fixer is 'done' only when its session disappears, but the agents are interactive and never exit                     |             0 |
| `dispatch-core-B3` | bug      | high     | Auto mode ('Go to auto') never starts while the session's terminal is open, because a finished turn reads 'waiting' and the guard treats that as busy |             0 |
| `dispatch-core-B4` | bug      | high     | The 60s sweep marks a manually approved task 'failed' while its worktree is still being set up                                                        |             0 |
| `dispatch-core-B5` | bug      | high     | Retry can never succeed for a worker that died or was reaped, because its branch still exists                                                         |             0 |
| `dispatch-core-B6` | bug      | medium   | Five passes read a failed session listing as 'every fixer is dead'; one shared check fixes them and replaces six copies of the same block             |            40 |
| `dispatch-core-B7` | bug      | medium   | A pre-warmed worktree starts the worker from an old base commit                                                                                       |             0 |
| `dispatch-core-S1` | simplify | medium   | Issue intake has two methods that do the same thing, plus a class file that only forwards                                                             |            75 |

## Bug fixes

### `dispatch-core-B1` · The review verdict is not tied to the reviewed commit: old approvals pass a rebased PR, and any push after approval blocks the merge for good

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dispatch/reconciler.ts`, `lib/db/queries/dispatch.ts`, `lib/dispatch/merge-train.ts`, `lib/dispatch/reviewer.ts`, `test/dispatch-reconciler.test.ts`
- **Find:** in `lib/dispatch/reconciler.ts`, the line `let decision = d.review_decision;`
- **Symbol:** `reviewGatePass`

**Problem.** Two holes with one shared fix.
(A) After a rebase on a gated repo, merge-train.ts:164-170 calls resetReviewAfterRebase (queries/dispatch.ts:116-120), which clears reviewer_session_id, review_decision and review_sha but leaves fix_rounds unchanged. Verdict comments are matched only by round: reviewer.ts:83 `const round = d.fix_rounds;` and reconciler.ts:650-655 `aggregatePanelVerdict(expandHome(repo.repo_path), d.pr_number, d.fix_rounds, repo.repo_slug)`. The merge train runs only on APPROVED PRs, so three old APPROVE comments with the same round number already exist and satisfy the new panel. The query's own comment says a rebase resolution 'must never auto-merge under the pre-rebase APPROVED'.
(B) After a verdict, review_sha is never refreshed, because the write is guarded by `verdict.decision !== decision` (reconciler.ts:659). If the head moves (CI fixer, human push, GitHub 'Update branch'), nextReviewAction still returns 'approved', while the merge stays pinned to the old SHA through --match-head-commit and gh refuses it on every tick. No UI action re-runs a review. session-ceremony.ts:285-295 already handles this case ('Approval pinning').

**Failure scenario.** (A) Repo with review_gate and merge_train, row with auto_merge on. The PR is approved in round 0, then conflicts, and a rebase fixer rewrites the diff and ends. Next tick: review columns are cleared. Tick after: three new critics start. About 60s later the old round=0 APPROVE comments complete the panel, APPROVED is pinned to the rebased head, and autoMergePass merges it in the same tick, before the new critics have posted. (B) A PR is approved at commit A, a CI fixer pushes commit B, checks go green: auto-merge and the manual Merge button are both refused by gh on every attempt.

**Change.**

1. In resetReviewAfterRebase add `fix_rounds = fix_rounds + 1` to the SET list, so old markers no longer match, and say so in its comment.
2. In reviewGatePass, directly after `const verdict = await aggregatePanelVerdict(...)` and BEFORE the caching `if`, insert: `if (d.review_decision && d.review_sha && !d.fixer_session_id && verdict.headRefOid && verdict.headRefOid !== d.review_sha && !isAlive(d.ci_fixer_session_id) && !isAlive(d.rebase_fixer_session_id)) { queries.resetReviewAfterRebase(db).run(d.id); continue; }`.
   Apply both edits together: the second without the first would let old approvals pass the moved head. Land this BEFORE or together with the 'fixers never finish' fix below, because that fix makes hole A happen without any human action.

**Regression test.** No test covers reviewGatePass today. Extend test/dispatch-reconciler.test.ts (real SQLite): (1) resetReviewAfterRebase clears the review columns and raises fix_rounds by 1. (2) With aggregatePanelVerdict partially mocked to return headRefOid 'B' for a pr_open row APPROVED at 'A', reviewGatePass() leaves review_decision NULL and fix_rounds + 1. (3) With headRefOid 'A' the row is unchanged.

**Verify.** `npm run test:unit -- test/dispatch-reconciler.test.ts` · `npx tsc --noEmit`

**Risk.** Each re-review uses one review-fix round (cap MAX_FIX_ROUNDS, default 2), so a PR rebased twice reaches 'stuck' sooner if the panel then requests changes. That fails closed. Model escalation for fixers also starts one step higher.

**Commit.** `fix(dispatch-core): The review verdict is not tied to the reviewed commit: old approvals pass a rebased PR, an`

### `dispatch-core-B2` · Fixers never count as finished: a fixer is 'done' only when its session disappears, but the agents are interactive and never exit

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dispatch/reconciler.ts`, `lib/dispatch/ci-fix.ts`, `lib/dispatch/merge-train.ts`, `lib/dispatch/verify.ts`, `lib/dispatch/judge.ts`, `lib/dispatch/session-ceremony.ts`, `test/dispatch-reconciler.test.ts`
- **Find:** in `lib/dispatch/reconciler.ts`, the line `await reviewGatePass();`
- **Symbol:** `reviewGatePass`

**Problem.** reconciler.ts:639 `const fixerAlive = isAlive(d.fixer_session_id);` where isAlive is `!!s && liveNames.has(s.tmux_name)`, and nextReviewAction returns 'wait' while fixerAlive. ci-fix.ts:138-144, merge-train.ts:164-180, verify.ts:141-144, judge.ts:367-370 and session-ceremony.ts:183 and 298 use the same rule. Fixers start through spawnWorktreeWorker (reviewer.ts:554-566), which launches the interactive TUI with the task as its initial prompt; the process stays at its prompt after the turn ends. In lib/dispatch only artifact-run.ts and maintainer.ts ever call kill(); nothing stops a fixer. The workflow pipeline already treats this as required cleanup (lib/pipeline/default-deps.ts:150: 'always kill the pty/agent process (pure leak otherwise)'). The in-app help promises the opposite of what happens: AutoModeDialog.tsx:150-151 says a fixer pushes, 'then it's re-reviewed'.

**Failure scenario.** Critics request changes, the fixer pushes its fix and sits at its prompt. The PR stays on 'fixing...' until a human closes that terminal: no re-review, no second CI fix, no rebase, no verify or judge of the fixed head, no auto-merge. A finished CI or rebase fixer blocks the row in the same way, and an 'auto mode' session stays at 'fixing' or 'ci_fixing'.

**Change.**

Add one function `stopSettledFixers()` (about 25 lines) to reconciler.ts and await it just before `await reviewGatePass();`. For every fixer_session_id, ci_fixer_session_id and rebase_fixer_session_id on listPrOpen rows, and fixer_session_id and ci_fixer_session_id on listActiveCeremonies rows: load the session, read `const { status, prompt, rateLimit } = await statusDetector.getStatusDetail(s.tmux_name)`, and treat the turn as finished when `!rateLimit && (status === 'idle' || (status === 'waiting' && !prompt))`. A finished turn normally reads 'waiting', not 'idle' (see the auto-mode finding), so testing for 'idle' alone would not work. Require the same reading on two ticks in a row (module-level Set of ids), then `await getSessionBackend().kill(s.tmux_name)`. Wrap each session in try/catch and retry next tick. All existing liveness logic then works unchanged.

**Regression test.** Export the function and call it directly in test/dispatch-reconciler.test.ts, so no gh-backed pass runs. Mock @/lib/status-detector and add kill to the backend mock. A fixer reading {status:'waiting', prompt:null, rateLimit:null} is killed on the second call, once. It is never killed when status is 'running', when prompt is set, or when rateLimit is set.

**Verify.** `npm run test:unit -- test/dispatch-reconciler.test.ts` · `npx tsc --noEmit`

**Risk.** Closes a finished fixer's terminal even if the operator is looking at it; the session row stays. The two-tick rule keeps one screen capture without a spinner from closing a working fixer. Must not land before the review-verdict fix above.

**Commit.** `fix(dispatch-core): Fixers never count as finished: a fixer is 'done' only when its session disappears, but th`

### `dispatch-core-B3` · Auto mode ('Go to auto') never starts while the session's terminal is open, because a finished turn reads 'waiting' and the guard treats that as busy

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dispatch/session-ceremony.ts`, `lib/status-detector.ts`, `lib/auto-steer.ts`, `test/session-ceremony.test.ts`
- **Find:** in `lib/dispatch/session-ceremony.ts`, the line `if (liveNames.has(session.tmux_name)) {`
- **Symbol:** `sessionCeremonyPass`

**Problem.** session-ceremony.ts:157 `if (ownerStatus === "running" || ownerStatus === "waiting") continue;`. Once the detector has seen a session working it sets `tracker.acknowledged = false` (status-detector.ts:505-507), and from then on a finished turn returns `tracker.acknowledged ? "idle" : "waiting"` (line 407). The only production caller of acknowledge() is the prompt-queue actor, and only when a queued prompt exists (status-tick.ts:235-244). The rule is written down in lib/auto-steer.ts:287 ('a finished turn and a permission prompt are both "waiting"') and server.ts:681-685. The status tick and this pass run in the same process and share the same detector. The tick runs while a Stoa tab is connected, a push subscription exists, or an auto-feature is on. The existing test covers 'waiting' only with a mock.

**Failure scenario.** With a Stoa tab open, an agent finishes and opens a PR, so its status is 'waiting'. The user taps 'Go to auto' on the card. Every 60s pass hits this `continue` before doing anything, so the ceremony stays at 'queued' and no critic is ever started, until the session is closed or the server restarts (a new tracker starts as acknowledged). Using the optional seed prompt gives the same result: the session runs, then reads 'waiting' again.

**Change.**

Use the detected prompt to tell the two cases apart: `let ownerBusy = false; try { const { status, prompt } = await statusDetector.getStatusDetail(session.tmux_name); ownerBusy = status === "running" || (status === "waiting" && !!prompt); } catch { /* as today: treat as settled */ } if (ownerBusy) continue;`. This is the same rule as shouldAcknowledgeQueued in lib/auto-steer.ts.

**Regression test.** In test/session-ceremony.test.ts make the mocked `prompt` configurable. Add: owner live, status 'waiting', prompt null -> the three critics are spawned. Change the 'waiting' half of 'WAITS while the owner session is still running/waiting' to set a prompt, and keep expecting no spawns.

**Verify.** `npm run test:unit -- test/session-ceremony.test.ts` · `npx tsc --noEmit`

**Risk.** A permission dialog that detectPrompt does not recognise now counts as settled, so critics could start while the owner is paused on it. The prompt queue already relies on the same rule before typing into the pane.

**Commit.** `fix(dispatch-core): Auto mode ('Go to auto') never starts while the session's terminal is open, because a fini`

### `dispatch-core-B4` · The 60s sweep marks a manually approved task 'failed' while its worktree is still being set up

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dispatch/reconciler.ts`, `lib/dispatch/dispatcher.ts`, `app/api/dispatch/dispatches/[id]/route.ts`, `app/api/dispatch/issues/create/route.ts`, `app/api/dispatch/repos/[id]/open-issues/route.ts`, `test/dispatch-reconciler.test.ts`
- **Find:** in `lib/dispatch/reconciler.ts`, the line `const sess = d.session_id`
- **Symbol:** `sweepActiveWorkers`

**Problem.** dispatchOne claims the row first (claimDispatch sets status 'dispatched' and dispatched_at, session_id stays NULL), then awaits createWorktree and setupWorktree, whose commands may each run up to 5 minutes (env-setup.ts:147 `timeout: 300000`), and links the session only afterwards (dispatcher.ts:185-190). The three API routes await dispatchOne in the HTTP handler, at the same time as the reconcile tick. The sweep does `const live = sess && liveNames.has(sess.tmux_name); if (!live) { queries.updateDispatchStatus(db).run("failed", d.id);`, so a row with no session yet is always marked failed. setDispatchSession does not restore the status, and the sweep only lists 'dispatched' rows, so the row is never corrected.

**Failure scenario.** The user approves a task in a repo whose dependency install takes 90 seconds. A reconcile tick fires in that window and marks the row 'failed'. The worker then starts and opens its PR, but the board keeps showing 'failed': the PR is never linked, reviewed, CI-fixed or auto-merged, and the row no longer counts towards the concurrency limit. Pressing Retry starts a second worker for the same task.

**Change.**

Inside `if (!live)`, before the status write: `const claimedAtMs = sqliteTimeToMs(d.dispatched_at); if (!d.worktree_path && claimedAtMs != null && nowMs - claimedAtMs < SPAWN_GRACE_MS) continue;` with `const SPAWN_GRACE_MS = 30 * 60_000;`. worktree_path is written together with session_id, so NULL means 'still being set up'. Testing session_id instead would also match rows whose session was deleted later.

**Regression test.** In test/dispatch-reconciler.test.ts: a dispatched row with session_id and worktree_path NULL and dispatched_at = now stays 'dispatched' after sweepActiveWorkers; the same row with a dispatched_at far in the past becomes 'failed'. The existing dead-worker cases always have a session row and are unaffected.

**Verify.** `npm run test:unit -- test/dispatch-reconciler.test.ts` · `npx tsc --noEmit`

**Risk.** If the server crashes during setup, the orphaned claim holds its concurrency slot for up to 30 minutes instead of about 60 seconds.

**Commit.** `fix(dispatch-core): The 60s sweep marks a manually approved task 'failed' while its worktree is still being se`

### `dispatch-core-B5` · Retry can never succeed for a worker that died or was reaped, because its branch still exists

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dispatch/dispatcher.ts`, `lib/worktrees.ts`, `lib/dispatch/warm-pool.ts`, `app/api/dispatch/dispatches/[id]/route.ts`, `test/dispatch-one-spawn.test.ts`
- **Find:** in `lib/dispatch/dispatcher.ts`, the line `const featureName =`
- **Symbol:** `dispatchOne`

**Problem.** The feature name is fixed per task (`issue-${issueNumber}` or `task-${candidate.id.slice(0, 8)}`), and createWorktree throws `Branch already exists: ${branchName}` (worktrees.ts:98-100) or `Worktree path already exists` (107-109). The sweep and the reaper mark a row 'failed' without removing its worktree or branch, and resetDispatchForRetry only clears columns. claimWarm returns null when the branch exists, with the comment 'let on-demand createWorktree() handle the collision (it has its own uniqueness logic)' (warm-pool.ts:115-118), but createWorktree has no such logic. Deleting the dead session does not help, because that path keeps the branch.

**Failure scenario.** A worker on issue #42 crashes or is lost in a restart and its row becomes 'failed'. The user taps Retry, sees 'Re-dispatched', and the row is 'failed' again within a second. This repeats until someone deletes branch feature/issue-42 and its worktree by hand. The same happens for any new dispatch of an issue whose old branch is still in the repo.

**Change.**

Make featureName a `let` and, after sourcePath is computed and before realBranchName: `if (await branchExists(sourcePath, generateBranchName(featureName))) featureName += `-${randomUUID().slice(0, 8)}`;`. Import branchExists from '../git' and randomUUID from 'crypto'. The new name gives a free branch and a free worktree path on both the warm and the cold route. Correct the wrong comment in claimWarm. The old worktree and any commits in it are kept.

**Regression test.** In test/dispatch-one-spawn.test.ts mock branchExists to return true and expect createWorktree to be called with a featureName matching /^issue-42-[0-9a-f]{8}$/. With branchExists false the existing 'issue-42' assertions stay as they are.

**Verify.** `npm run test:unit -- test/dispatch-one-spawn.test.ts` · `npx tsc --noEmit`

**Risk.** Each retry leaves the previous worktree on disk. That is deliberate, since it may hold unpushed work.

**Commit.** `fix(dispatch-core): Retry can never succeed for a worker that died or was reaped, because its branch still exi`

### `dispatch-core-B6` · Five passes read a failed session listing as 'every fixer is dead'; one shared check fixes them and replaces six copies of the same block

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/dispatch/merge-train.ts`, `lib/dispatch/reconciler.ts`, `lib/dispatch/ci-fix.ts`, `lib/dispatch/verify.ts`, `lib/dispatch/judge.ts`, `lib/dispatch/session-ceremony.ts`, `test/dispatch-merge-train.test.ts`
- **Find:** in `lib/dispatch/merge-train.ts`, the line `let liveNames: Set<string>;`
- **Symbol:** `mergeTrainPass`

**Problem.** The same block is copied six times: reconciler.ts:621-632, ci-fix.ts:117-127, merge-train.ts:142-152, verify.ts:118-128, judge.ts:348-358, session-ceremony.ts:121-134. Five of them do `catch { liveNames = new Set(); }`, so when list() throws, every fixer looks dead. The sixth, session-ceremony.ts:124-129, returns instead and explains why: 'skip this tick rather than mis-read liveness (a false "dead" fixer would clear a review mid-fix...)'. list() does reject on the pty-host backend, the Windows default, on a request timeout or lost connection (lib/session-backend/host-client.ts:331-373).

**Failure scenario.** On Windows the pty-host daemon answers one list() call too slowly while a rebase fixer is working. mergeTrainPass sees `d.rebase_fixer_session_id && !isAlive(...)`, clears the fixer and resets the review; on the next tick it can start a second rebase fixer in the same worktree. In the other passes the same moment resets a review in the middle of a fix, starts a duplicate CI fixer, or verifies a half-pushed tree.

**Change.**

Add one small file lib/dispatch/liveness.ts with a single function, `sessionLiveness(): Promise<((id: string | null) => boolean) | null>`. It calls list() once, returns null if that throws, and otherwise returns the existing isAlive check. In all six passes replace the block with `const isAlive = await sessionLiveness(); if (!isAlive) return;`. In the ceremony, `liveNames.has(session.tmux_name)` becomes `isAlive(session.id)`. Do not put it in reviewer.ts or auto-merge.ts, because the pass tests mock those modules whole. Leave sweepActiveWorkers alone: it needs the raw set.

**Regression test.** In test/dispatch-merge-train.test.ts let the mocked list() reject for a row with rebase_fixer_session_id set, and expect no reset or clear query and no spawn. The existing 'skips the whole tick when the backend can't list sessions' ceremony test must keep passing.

**Verify.** `npm run test:unit -- test/dispatch-merge-train.test.ts` · `npx tsc --noEmit`

**Risk.** While the backend cannot be listed, these passes do nothing for that tick. This matches the worker sweep and the session ceremony today.

**Commit.** `fix(dispatch-core): Five passes read a failed session listing as 'every fixer is dead'; one shared check fixes`

### `dispatch-core-B7` · A pre-warmed worktree starts the worker from an old base commit

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/dispatch/warm-pool.ts`, `lib/dispatch/dispatcher.ts`, `lib/worktrees.ts`, `test/warm-worktree.test.ts`
- **Find:** in `lib/dispatch/warm-pool.ts`, the line `export async function claimWarm(`
- **Symbol:** `claimWarm`

**Problem.** The pool worktree is created right after the PREVIOUS dispatch (dispatcher.ts:201 `scheduleReplenish(repo)`) from the base as it was then. It survives restarts, because evictStale only removes 'warming' rows. claimWarm only renames the branch: `["branch", "-m", row.branch_name, realBranchName]`. The on-demand route resolves `origin/<base>` at dispatch time (worktrees.ts:147-159), so the two routes give a worker different starting points.

**Failure scenario.** A task is dispatched on Monday and the pool is refilled from Monday's main. By Thursday 20 commits have landed and origin/main has moved locally. Thursday's task claims the pool worktree, so the agent works on Monday's code, repeats or contradicts merged changes, and opens a PR that conflicts straight away.

**Change.**

Add a baseBranch parameter to claimWarm. After the rename, run `git reset --hard` in row.worktree_path to the first of `origin/<base>`, `refs/heads/<base>`, `<base>` that works, the same order as addWorktreeWithBranch. If none resolves, keep the worktree as it is. Pass repo.base_branch from dispatchOne. The worktree is unused at this point, and ignored files such as node_modules and copied env files survive the reset.

**Regression test.** In test/warm-worktree.test.ts record the arguments passed to the mocked runGit and expect a `reset --hard origin/main` in the claimed worktree after the rename. The existing claimWarm calls need the new fourth argument.

**Verify.** `npm run test:unit -- test/warm-worktree.test.ts` · `npx tsc --noEmit`

**Risk.** node_modules can lag behind a changed lockfile, so the agent may need to run install itself. The code already accepts that when setup fails.

**Commit.** `fix(dispatch-core): A pre-warmed worktree starts the worker from an old base commit`

## Simplifications

### `dispatch-core-S1` · Issue intake has two methods that do the same thing, plus a class file that only forwards

- **Payoff:** medium (≈ −75 lines) · **Confidence:** high
- **Files:** `lib/dispatch/issues.ts`, `lib/dispatch/github-source.ts`, `lib/dispatch/sources.ts`, `lib/dispatch/issue-source.ts`, `lib/dispatch/linear.ts`, `lib/dispatch/reconciler.ts`, `test/dispatch-issue-source.test.ts`, `test/dispatch-linear.test.ts`, `test/dispatch-reconciler.test.ts`
- **Find:** in `lib/dispatch/issues.ts`, the line `export async function listEligibleIssues(`
- **Symbol:** `listEligibleIssues`

**Today.** listEligibleIssues(repo) and listOpenIssues(repo, { label: repo.label_filter }) build the same arguments through buildOpenIssueArgs, run gh with the same options and parse the same way; only the warning text differs (issues.ts:77-101 and 155-176). LinearIssueSource has the same pair: listEligible is listOpen with label = repo.label_filter (linear.ts:242-258). GitHubIssueSource (github-source.ts, 31 lines) states 'It adds NO behavior'. The `overrides` parameter of resolveIssueSource is passed only by one test (test/dispatch-issue-source.test.ts:153). Production has two callers: reconciler.ts:244-245 and the open-issues route, which already uses listOpen.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Keep only listOpen. Remove listEligible from the IssueSource interface, from LinearIssueSource and from the empty Jira source, moving its warn-once into the empty source's listOpen. In sources.ts use `const githubSource: IssueSource = { listOpen: listOpenIssues };` and drop the overrides parameter. In reconciler.ts:245 call `issueSource.listOpen(repo, { label: repo.label_filter })`. Delete listEligibleIssues and github-source.ts. Update the three test files: mock listOpenIssues instead of listEligibleIssues, drop the instanceof and overrides cases, and keep the argument assertions.

**Verify.** `npm run test:unit -- test/dispatch-issue-source.test.ts test/dispatch-linear.test.ts test/dispatch-reconciler.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The gh and Linear requests are unchanged. The argument tests must still show that the reconciler passes label_filter and the browse route does not.

**Commit.** `refactor(dispatch-core): Issue intake has two methods that do the same thing, plus a class file that only forwards`
