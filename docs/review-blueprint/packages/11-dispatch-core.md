# 11 · Dispatch: server-side engine (reconciler, reviewer, judge, merge train)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `dispatch-core`
- **Scope:** Dispatch: server-side engine (reconciler, reviewer, judge, merge train).
- **Tasks:** 1 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −75 lines

## Task index

| ID                 | Type     | Severity | Title                                                                                     | Lines removed |
| ------------------ | -------- | -------- | ----------------------------------------------------------------------------------------- | ------------: |
| `dispatch-core-B7` | bug      | medium   | A pre-warmed worktree starts the worker from an old base commit                           |             0 |
| `dispatch-core-S1` | simplify | medium   | Issue intake has two methods that do the same thing, plus a class file that only forwards |            75 |

## Bug fixes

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
