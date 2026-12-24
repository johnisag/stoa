# Review blueprint: bug fixes, dead-code removal, simplification

**Status:** PROPOSAL — a work plan, not shipped behavior. Nothing in this folder
describes how Stoa works today.
**Reviewed commit:** `5151cfc` on `main` (2026-12-24).
**Lifetime:** delete each task when it lands, each package file when it is
empty, and this folder when the campaign is done (AGENTS.md documentation gate).

## What this is

A review of Stoa's core areas (see [Coverage and limits](#coverage-and-limits--read-this))
that looked for three things only:

1. **Bugs** — current behavior that is wrong, with a concrete trigger.
2. **Dead code** — code that can be deleted with no behavior change.
3. **Simplifications (KISS)** — code that can be replaced by a strictly smaller
   equivalent with identical behavior.

The result is **137 tasks in 22 packages**: 102 bug fixes
(3 critical, 51 high, 48 medium, 0 low), 15 dead-code removals and 20 simplifications, removing
an estimated 5611 lines.

Every task is written so that an agent with no other context can execute it:
the exact files, a verbatim line that locates the code, numbered steps, the
tests to add or delete, the commands that verify it, and the commit message.
Only core findings are listed: bugs people will plausibly hit or that have severe
consequences, and clean-ups worth about 60 lines or more.

## How to execute a task

1. Open a package file and take its next task (see [Order of work](#order-of-work)).
2. **Pre-flight.** For every `Find` bullet run
   `rg -n -F -- "<the quoted line>" <path>`. It must print exactly one line.
   - Zero matches, or more than one, means the code changed after the review:
     **skip the task and report it.** Do not improvise a new location.
   - For a dead-code task, also re-run the searches in its **Proof**. If they
     now show a new user of the symbol, skip the task and report it.
3. Do the steps under **Change**, in order, exactly as written.
4. Run the task's **Verify** commands.
5. Run the full gate (see the rules below), then commit with the task's
   **Commit** message plus the project's `Co-Authored-By` trailer.
6. In the same commit, delete the task's section and its row in the package's
   task index. When a package file has no tasks left, delete the file and its
   row in [Packages](#packages).

## Rules for implementers

These are rules, not suggestions.

- **Do not overengineer.** Do exactly what the task says and nothing else. Add
  no abstraction, helper, option, file or dependency that the task does not
  name. No drive-by refactors, renames, reformatting or comment rewrites.
- **Do not over-analyze.** Do the pre-flight, prove the claim (failing test or
  re-run search), then act. Do not re-audit the subsystem.
- **One task, one commit.** Never combine two tasks, and never mix a bug fix
  with a cleanup.
- **Stop instead of guessing.** If a step does not match the code, a named
  symbol is missing, or a test that must pass unchanged fails: revert your
  edits for that task, skip it, and report what you found.
- **Bug fixes: test first.** Write the regression test, watch it fail, then
  apply the fix. A bug task is not done without a test that failed before the
  change.
- **Dead code: delete, do not comment out.** Delete the tests that only
  exercised the deleted code. Never delete or weaken a test that covers live
  behavior to make the suite pass.
- **Simplifications: the tests are the contract.** Existing tests must pass
  unchanged unless the task names the test to change.
- **Repository invariants still apply** (AGENTS.md): cross-platform helpers
  from `lib/platform.ts`; session and terminal operations only through
  `getSessionBackend()`; tmux command strings are locked by
  `test/tmux-backend.test.ts`; shipped migrations in `lib/db/migrations.ts` are
  append-only.
- **Gate before every commit:** `npx tsc --noEmit`, `npm test`,
  `npm run build`. While iterating use `npm run test:unit -- <file>`, or
  `npm run test:pty -- <file>` for a file in the PTY project.
- **Pinned surfaces:** a change under `scripts/`, `.github/`, `.husky/` or the
  `scripts` block of `package.json` also runs
  `node scripts/guard-surfaces.mjs --update` in the same commit.
- **Review gate:** every pull request gets the one-agent review described in
  AGENTS.md.
- Do not push or open pull requests unless asked.

### Baseline at the reviewed commit

Everything is green at `5151cfc`, so a failure you see comes from your change or
from your machine:

- CI passed on Ubuntu, macOS and Windows.
- A local macOS run had a clean `npx tsc --noEmit` and `npx prettier --check .`,
  6,012 unit tests passed (2 skipped), 59 PTY tests passed, and `npm run build`
  succeeded.

One machine-specific trap: when npm is configured with `ignore-scripts=true`,
`npm ci` leaves `better-sqlite3` without its native binary, and about 400 unit
tests fail with `Could not locate the bindings file`. The fix is the command from
[docs/setup/README.md](../setup/README.md):
`npm rebuild better-sqlite3 node-pty --ignore-scripts=false`. It overrides that
npm setting for these two packages, so get the machine owner's go-ahead first.

## Order of work

1. **Bug fixes**, most severe first — see
   [Bug fixes by severity](#bug-fixes-by-severity).
2. **Dead code**, package by package.
3. **Simplifications**, package by package.

Bug fixes go first because they change behavior and deserve review on their
own. Dead code goes before simplification because deleting shrinks what is left
to simplify; a simplification whose anchor vanished with a deletion is skipped
by the pre-flight rule.

Suggested batching: one pull request per package per phase (for example
"fleet-merge bug fixes"), one commit per task. Packages are independent of each
other unless a task carries a **Depends on** bullet or its file is listed under
[Overlaps](#overlaps).

## Packages

| #   | Package                                                                                                               |    Bugs | Dead code | Simplify | Est. lines removed |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------: | --------: | -------: | -----------------: |
| 01  | [Fleet: merge runtime, readiness and merge contract](packages/01-fleet-merge.md)                                      |       4 |         0 |        1 |                 88 |
| 02  | [Fleet: scheduler, admission and resource accounting](packages/02-fleet-scheduler.md)                                 |       7 |         2 |        1 |                231 |
| 03  | [Fleet: task review, task-fix runtime and worker output](packages/03-fleet-review.md)                                 |       4 |         0 |        1 |                105 |
| 04  | [Fleet: service, lifecycle, engine, spawn/stop](packages/04-fleet-core.md)                                            |       3 |         0 |        2 |                303 |
| 05  | [Fleet: approval controls, plan review, operator actions, interrupts](packages/05-fleet-approvals.md)                 |       4 |         0 |        1 |                 84 |
| 06  | [Fleet: planner, sources, prompts, session profiles](packages/06-fleet-planning.md)                                   |       5 |         1 |        1 |                141 |
| 07  | [Fleet: supervisor, automation, verification, capabilities](packages/07-fleet-supervision.md)                         |       3 |         2 |        1 |                970 |
| 08  | [Fleet: types, git state, cost/budgets, reports, status, durable writes](packages/08-fleet-state.md)                  |       1 |         0 |        0 |                  0 |
| 09  | [Fleet: API routes, client data hooks, DB queries, Fleet board](packages/09-fleet-api.md)                             |       3 |         1 |        3 |                303 |
| 10  | [Fleet: FleetManagementView (single 5k-line React view)](packages/10-fleet-ui.md)                                     |       3 |         0 |        0 |                  0 |
| 11  | [Dispatch: server-side engine (reconciler, reviewer, judge, merge train)](packages/11-dispatch-core.md)               |       7 |         0 |        1 |                 75 |
| 12  | [Dispatch: API routes, client data, DispatchView, webhooks](packages/12-dispatch-ui.md)                               |       6 |         0 |        0 |                  0 |
| 13  | [Workflows: pipeline engine, generation, saved workflows, command layer](packages/13-workflows-core.md)               |       7 |         0 |        0 |                  0 |
| 14  | [Scheduled tasks: schedule libs, scheduler tick, API routes, client data](packages/14-schedules.md)                   |       2 |         0 |        1 |                 90 |
| 15  | [Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics](packages/15-views-secondary.md)          |       4 |         0 |        0 |                  0 |
| 16  | [Sessions: API routes (app/api/sessions, tmux, backend)](packages/16-session-api.md)                                  |       9 |         1 |        0 |                515 |
| 17  | [Session automation and cost: auto-features, watchdog, rate limits, cost, monitor](packages/17-session-automation.md) |       5 |         1 |        0 |                130 |
| 18  | [Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button](packages/18-git-ui.md)                |       7 |         4 |        1 |               1185 |
| 19  | [Files, search, preview, notes, snippets: UI, API routes and libs](packages/19-files-notes.md)                        |       1 |         1 |        0 |                406 |
| 20  | [Projects and dev servers: libs, API routes, client data, UI](packages/20-projects-devservers.md)                     |       7 |         2 |        1 |                420 |
| 21  | [App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views](packages/21-app-shell.md)   |       6 |         0 |        3 |                375 |
| 22  | [New Session dialog, quick switcher, settings menu/nav, commands, guide, keybindings](packages/22-new-session-nav.md) |       4 |         0 |        2 |                190 |
|     | **Total**                                                                                                             | **102** |    **15** |   **20** |           **5611** |

## Bug fixes by severity

Severity scale: **critical** = security hole, data loss, or server crash or
hang; **high** = wrong behavior in a common flow; **medium** = wrong behavior in
an edge case; **low** = rare and cosmetic.

| Severity | ID                                                             | Title                                                                                                                                                                                       | Confidence |
| -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| critical | [`fleet-core-B1`](packages/04-fleet-core.md)                   | Fleet can never stop its own agent sessions: stopFleetSession always throws                                                                                                                 | high       |
| critical | [`session-api-B1`](packages/16-session-api.md)                 | Deleting a session force-removes its worktree while another session still works in it                                                                                                       | high       |
| critical | [`workflows-core-B1`](packages/13-workflows-core.md)           | A workflow step whose agent finishes its turn never counts as done; after about 3h20m it is failed and its work is deleted                                                                  | high       |
| high     | [`app-shell-B1`](packages/21-app-shell.md)                     | Launch deep links never work: ?session= always says "Session not found", and ?action=board/live-wall/tasks is overwritten by the saved panes                                                | high       |
| high     | [`app-shell-B2`](packages/21-app-shell.md)                     | Unsaved edits in the Files view are discarded silently when the pane switches tab or session                                                                                                | high       |
| high     | [`dispatch-core-B1`](packages/11-dispatch-core.md)             | The review verdict is not tied to the reviewed commit: old approvals pass a rebased PR, and any push after approval blocks the merge for good                                               | high       |
| high     | [`dispatch-core-B2`](packages/11-dispatch-core.md)             | Fixers never count as finished: a fixer is 'done' only when its session disappears, but the agents are interactive and never exit                                                           | high       |
| high     | [`dispatch-core-B3`](packages/11-dispatch-core.md)             | Auto mode ('Go to auto') never starts while the session's terminal is open, because a finished turn reads 'waiting' and the guard treats that as busy                                       | high       |
| high     | [`dispatch-core-B4`](packages/11-dispatch-core.md)             | The 60s sweep marks a manually approved task 'failed' while its worktree is still being set up                                                                                              | high       |
| high     | [`dispatch-core-B5`](packages/11-dispatch-core.md)             | Retry can never succeed for a worker that died or was reaped, because its branch still exists                                                                                               | high       |
| high     | [`dispatch-ui-B1`](packages/12-dispatch-ui.md)                 | Switching Dispatch tabs or opening Help throws away a running plan and orphans the planner                                                                                                  | high       |
| high     | [`dispatch-ui-B2`](packages/12-dispatch-ui.md)                 | GitHub cannot reach the webhook intake on a token-protected server: the auth gate answers 401 before the HMAC check                                                                         | high       |
| high     | [`dispatch-ui-B3`](packages/12-dispatch-ui.md)                 | Every In flight and Backlog action (approve, cancel, retry, dismiss, re-check, merge) returns 403 from a phone                                                                              | medium     |
| high     | [`fleet-approvals-B1`](packages/05-fleet-approvals.md)         | A successful worker kill leaks host-wide runtime slots and reserved tokens, and never closes the worker's cost account                                                                      | high       |
| high     | [`fleet-approvals-B2`](packages/05-fleet-approvals.md)         | Tasks that depend only on read-only work can never launch (operator read-only conversion, or any planner explore/review task)                                                               | high       |
| high     | [`fleet-approvals-B3`](packages/05-fleet-approvals.md)         | Message worker always fails with 502: it uses sendToWorker, which rejects every Fleet session                                                                                               | high       |
| high     | [`fleet-approvals-B4`](packages/05-fleet-approvals.md)         | Approving a claim expansion strands the task: its old blocker artifacts keep it out of the merge forever                                                                                    | high       |
| high     | [`fleet-core-B2`](packages/04-fleet-core.md)                   | An operator retry of a launched task always fails because the new attempt inherits the old branch name                                                                                      | high       |
| high     | [`fleet-merge-B1`](packages/01-fleet-merge.md)                 | A landing that fails at the GitHub push or PR step can never be retried, abandoned or canceled                                                                                              | high       |
| high     | [`fleet-merge-B2`](packages/01-fleet-merge.md)                 | The per-run merge lock is private to each module copy, so the server tick breaks a merge started from the API route                                                                         | high       |
| high     | [`fleet-merge-B3`](packages/01-fleet-merge.md)                 | After one failed task merge or a transient workspace error, staging never resumes                                                                                                           | high       |
| high     | [`fleet-planning-B1`](packages/06-fleet-planning.md)           | Automatic planning can never launch on macOS/Linux: the planner result path is built with Windows separators                                                                                | high       |
| high     | [`fleet-planning-B2`](packages/06-fleet-planning.md)           | File claims containing [ ] (Next.js routes such as app/api/[id]/route.ts) are rejected or cut in half                                                                                       | high       |
| high     | [`fleet-review-B1`](packages/03-fleet-review.md)               | A review lane that ends without a session leaves its task in 'reviewing' forever                                                                                                            | high       |
| high     | [`fleet-review-B2`](packages/03-fleet-review.md)               | Pausing a run (operator or budget auto-pause) throws away its in-flight reviews and fixes                                                                                                   | high       |
| high     | [`fleet-scheduler-B1`](packages/02-fleet-scheduler.md)         | recovery_required is cleared only at process start, so a run left unresolved by recovery (or by a failed worker kill) stays locked until the next restart                                   | high       |
| high     | [`fleet-scheduler-B2`](packages/02-fleet-scheduler.md)         | Dependents blocked by a failed upstream never become ready again, even after the upstream is retried and merged                                                                             | high       |
| high     | [`fleet-state-B1`](packages/08-fleet-state.md)                 | Fleet budget holds grow about 20% per generation: the live fleetReservationHistory feeds reservation-sized charges back as history, while the correct copy is private to the approval panel | high       |
| high     | [`fleet-supervision-B1`](packages/07-fleet-supervision.md)     | Approve button never enables for four-agent runs: the supervisor gate hashes tasks without their default checkout                                                                           | high       |
| high     | [`fleet-ui-B1`](packages/10-fleet-ui.md)                       | Attention queue reports "Claim drift" for every task whose approved claim is a directory                                                                                                    | high       |
| high     | [`git-ui-B1`](packages/18-git-ui.md)                           | Clicking a deleted file in the desktop Git drawer always errors; replace the Monaco dialog with the existing DiffView                                                                       | high       |
| high     | [`git-ui-B2`](packages/18-git-ui.md)                           | Opening the Worktrees dialog can crash the workflow builder: two different shapes are cached under the react-query key ["worktrees"]                                                        | high       |
| high     | [`git-ui-B3`](packages/18-git-ui.md)                           | Commit & Push never shows the push result: the form hides itself as soon as the commit lands                                                                                                | high       |
| high     | [`new-session-nav-B1`](packages/22-new-session-nav.md)         | Commands dialog: Create silently overwrites an existing slash command with the same name                                                                                                    | high       |
| high     | [`projects-devservers-B1`](packages/20-projects-devservers.md) | Dev servers are identified by port: Stop/Start/Remove can kill a browser or another project's server, while the real server can survive                                                     | high       |
| high     | [`projects-devservers-B2`](packages/20-projects-devservers.md) | Windows: dev servers inherit Stoa's own NODE_ENV=production and PORT=3011                                                                                                                   | high       |
| high     | [`projects-devservers-B3`](packages/20-projects-devservers.md) | Project Settings: saved dev servers, startup commands and repositories do not show up, because the project list is refetched before they are written                                        | high       |
| high     | [`schedules-B1`](packages/14-schedules.md)                     | Editing a task to a different action kind keeps the old action_kind, so the task breaks and disables itself                                                                                 | high       |
| high     | [`schedules-B2`](packages/14-schedules.md)                     | One-shot tasks created through the default MCP/legacy shape cannot be paused, enabled or renamed (422), and Edit turns them into 'Daily 09:00'                                              | high       |
| high     | [`session-api-B2`](packages/16-session-api.md)                 | Status poll stores another session's Claude conversation id when two sessions share a folder                                                                                                | high       |
| high     | [`session-api-B3`](packages/16-session-api.md)                 | "Fresh start" opens the new session without the summary unless Claude shows an auto-accept status line                                                                                      | high       |
| high     | [`session-api-B4`](packages/16-session-api.md)                 | Renaming a worktree session deletes its pushed branch and leaves branch_name stale                                                                                                          | high       |
| high     | [`session-api-B5`](packages/16-session-api.md)                 | Prompts queued through the API are never delivered: the routes and server.ts hold two separate queues                                                                                       | high       |
| high     | [`session-api-B6`](packages/16-session-api.md)                 | A renamed live session disappears from status, notifications, the queue and the auto features                                                                                               | high       |
| high     | [`session-automation-B1`](packages/17-session-automation.md)   | Rate-limit auto-resume almost never fires: the reset time is re-parsed against a fresh 'now' on every tick, so it keeps moving into the future                                              | high       |
| high     | [`session-automation-B2`](packages/17-session-automation.md)   | Current Claude Code limit notices ("You've hit your 5-hour limit · resets 3pm") are not detected as rate-limited                                                                            | high       |
| high     | [`session-automation-B3`](packages/17-session-automation.md)   | Opus context window is capped at 200k, but Claude Code runs Opus with 1M: the meter shows 'full' and auto-compact fires at about 17% of the real window                                     | high       |
| high     | [`session-automation-B4`](packages/17-session-automation.md)   | Claude price table is outdated: Opus cost is overstated about 5x, and Fleet USD budgets stop runs early because of it                                                                       | high       |
| high     | [`views-secondary-B1`](packages/15-views-secondary.md)         | Activity view stays on Loading in the 24h/7d/30d windows and refetches in an endless loop                                                                                                   | high       |
| high     | [`views-secondary-B2`](packages/15-views-secondary.md)         | Agent Monitor and Live Wall always show every session as idle, so the monitor's attention-first order never works                                                                           | high       |
| high     | [`workflows-core-B2`](packages/13-workflows-core.md)           | Cancelling a scheduled workflow run shows Canceled, but its workers keep running and new steps keep launching                                                                               | high       |
| high     | [`workflows-core-B3`](packages/13-workflows-core.md)           | In a repository without a `main` branch, every workflow step runs unattended in the user's live checkout                                                                                    | high       |
| high     | [`workflows-core-B4`](packages/13-workflows-core.md)           | Parallel steps whose tasks start with the same words get the same branch name; all but one run in the user's live checkout                                                                  | high       |
| high     | [`workflows-core-B5`](packages/13-workflows-core.md)           | A step whose task could not be typed into the agent is reported as succeeded                                                                                                                | medium     |
| medium   | [`app-shell-B3`](packages/21-app-shell.md)                     | Shell drawer stays in the previous session's folder while its header shows the new one                                                                                                      | high       |
| medium   | [`app-shell-B4`](packages/21-app-shell.md)                     | Phone: an edge swipe that opens the sidebar, or a slanted vertical scroll, also switches session                                                                                            | high       |
| medium   | [`app-shell-B5`](packages/21-app-shell.md)                     | Paste, Snippets, Select text and Attach file in the tab bar do nothing after a terminal mounts, until something else re-renders the pane                                                    | high       |
| medium   | [`app-shell-B6`](packages/21-app-shell.md)                     | Detach does not detach on the native pty backend (Windows default): the tab says New Tab but still drives the agent                                                                         | high       |
| medium   | [`dispatch-core-B6`](packages/11-dispatch-core.md)             | Five passes read a failed session listing as 'every fixer is dead'; one shared check fixes them and replaces six copies of the same block                                                   | high       |
| medium   | [`dispatch-core-B7`](packages/11-dispatch-core.md)             | A pre-warmed worktree starts the worker from an old base commit                                                                                                                             | high       |
| medium   | [`dispatch-ui-B4`](packages/12-dispatch-ui.md)                 | Dispatch "x ago" labels are wrong by the viewer's UTC offset                                                                                                                                | high       |
| medium   | [`dispatch-ui-B5`](packages/12-dispatch-ui.md)                 | A worker that fails to start is reported as "Dispatched"                                                                                                                                    | high       |
| medium   | [`dispatch-ui-B6`](packages/12-dispatch-ui.md)                 | Approving a plan again after a mid-way failure files duplicate GitHub issues                                                                                                                | high       |
| medium   | [`files-notes-B1`](packages/19-files-notes.md)                 | Folder picker mangles sibling home folders (/home/johnson becomes ~son): the live toTildePath lacks the B013 fix, which only exists in an unused component                                  | high       |
| medium   | [`fleet-api-B1`](packages/09-fleet-api.md)                     | Merge, authorize and retry POSTs hold the request open until verification ends                                                                                                              | high       |
| medium   | [`fleet-api-B2`](packages/09-fleet-api.md)                     | Superseded worker attempts and stale rendered status keep a run flagged "Needs you"                                                                                                         | high       |
| medium   | [`fleet-api-B3`](packages/09-fleet-api.md)                     | "Plan automatically" ignores the run's own planner task cap                                                                                                                                 | high       |
| medium   | [`fleet-core-B3`](packages/04-fleet-core.md)                   | Worktrees of earlier attempts can never be cleaned and hold repository capacity forever                                                                                                     | high       |
| medium   | [`fleet-merge-B4`](packages/01-fleet-merge.md)                 | A rejected push or failed `gh pr create` is shown as "external action completed" and retried every 5 seconds                                                                                | high       |
| medium   | [`fleet-planning-B3`](packages/06-fleet-planning.md)           | One planner that throws stops polling of all later planners and all Fleet automation                                                                                                        | high       |
| medium   | [`fleet-planning-B4`](packages/06-fleet-planning.md)           | Planner branch name gets the feature/ prefix twice, so failed launches leak the branch and crash recovery never finds the worktree                                                          | high       |
| medium   | [`fleet-planning-B5`](packages/06-fleet-planning.md)           | A repository registered as ~/path leaves the planner in cleanup_pending forever                                                                                                             | high       |
| medium   | [`fleet-review-B3`](packages/03-fleet-review.md)               | A failed backend probe is treated as a dead reviewer or fixer                                                                                                                               | high       |
| medium   | [`fleet-review-B4`](packages/03-fleet-review.md)               | Two review tasks that wait for budget block reviews of every other run                                                                                                                      | high       |
| medium   | [`fleet-scheduler-B3`](packages/02-fleet-scheduler.md)         | A run's own PTY and provider limits are compared with host-wide usage, so a run with a low limit is starved by other runs; the pre-checks also duplicate admission                          | high       |
| medium   | [`fleet-scheduler-B4`](packages/02-fleet-scheduler.md)         | Every budget-denied reviewer attempt leaves six permanent lease rows, on every 5-second tick                                                                                                | high       |
| medium   | [`fleet-scheduler-B5`](packages/02-fleet-scheduler.md)         | 'Pause and stop agents' misses workers that are still launching; they are accepted afterwards and keep running                                                                              | high       |
| medium   | [`fleet-scheduler-B6`](packages/02-fleet-scheduler.md)         | One run that uses up its own event quota aborts the scheduler tick for every run, and blocks Fleet for the whole server after a restart                                                     | high       |
| medium   | [`fleet-scheduler-B7`](packages/02-fleet-scheduler.md)         | One denied task ends the launch wave, so ready tasks of other providers wait although slots are free                                                                                        | high       |
| medium   | [`fleet-supervision-B2`](packages/07-fleet-supervision.md)     | Fleet cannot resolve the base commit of a repository saved as ~/path, so its runs never proceed                                                                                             | high       |
| medium   | [`fleet-supervision-B3`](packages/07-fleet-supervision.md)     | A lasting automation failure writes a new event and bumps the run every 5 seconds                                                                                                           | high       |
| medium   | [`fleet-ui-B2`](packages/10-fleet-ui.md)                       | A refused "Cancel and clean" or "Clean worktrees" shows no error and can never succeed until the preview is reloaded                                                                        | high       |
| medium   | [`fleet-ui-B3`](packages/10-fleet-ui.md)                       | One failed background poll replaces the run page with an error and discards unsaved edits                                                                                                   | high       |
| medium   | [`git-ui-B4`](packages/18-git-ui.md)                           | The refresh button on the History tab does not reload the commits                                                                                                                           | high       |
| medium   | [`git-ui-B5`](packages/18-git-ui.md)                           | A failed Create PR, Stage all or Unstage all shows nothing to the user                                                                                                                      | high       |
| medium   | [`git-ui-B6`](packages/18-git-ui.md)                           | Git drawer treats a failed stage, unstage or discard as done                                                                                                                                | high       |
| medium   | [`git-ui-B7`](packages/18-git-ui.md)                           | Mobile Git panel in a multi-repo workspace: History is always empty and rows do not say which repo they belong to                                                                           | high       |
| medium   | [`new-session-nav-B2`](packages/22-new-session-nav.md)         | The 'Use tmux session' checkbox does not turn tmux off; unticking it only stores a NULL tmux_name that breaks other features. Remove the option                                             | high       |
| medium   | [`new-session-nav-B3`](packages/22-new-session-nav.md)         | New Session: Create is live again for 300 ms after success, so a double-click creates a second session                                                                                      | high       |
| medium   | [`new-session-nav-B4`](packages/22-new-session-nav.md)         | New Session: a late git check for a previous folder overwrites the current folder's git state                                                                                               | high       |
| medium   | [`projects-devservers-B4`](packages/20-projects-devservers.md) | Project Settings silently drops rejected dev servers and repositories, and a retry after an error creates duplicates                                                                        | high       |
| medium   | [`projects-devservers-B5`](packages/20-projects-devservers.md) | Failed dev-server launches are reported as success, and the 'failed' status never reaches the UI                                                                                            | high       |
| medium   | [`projects-devservers-B6`](packages/20-projects-devservers.md) | Deleting a project leaves its running dev servers alive with nothing in Stoa to stop them                                                                                                   | high       |
| medium   | [`projects-devservers-B7`](packages/20-projects-devservers.md) | Cleared fields in Project Settings are saved wrongly: a dev-server port cannot be removed, and an empty folder is stored as the project's folder                                            | high       |
| medium   | [`session-api-B7`](packages/16-session-api.md)                 | Session summaries never read the Claude transcript, only the last 500 screen lines                                                                                                          | high       |
| medium   | [`session-api-B8`](packages/16-session-api.md)                 | Kill all leaves renamed agents running but deletes their rows, and can skip parents of forks                                                                                                | high       |
| medium   | [`session-api-B9`](packages/16-session-api.md)                 | The "Stop the agent before rewinding" check can never fire                                                                                                                                  | high       |
| medium   | [`session-automation-B5`](packages/17-session-automation.md)   | After /compact the context reading keeps the pre-compact value until the next assistant turn, so auto-compact sends /compact again and again to an idle session                             | high       |
| medium   | [`views-secondary-B3`](packages/15-views-secondary.md)         | Tasks list keeps saying "Run active" and polls every 5 s after a run finishes, once its detail was opened                                                                                   | high       |
| medium   | [`views-secondary-B4`](packages/15-views-secondary.md)         | Cost panel "By provider" lists models and session-name fragments instead of providers                                                                                                       | high       |
| medium   | [`workflows-core-B6`](packages/13-workflows-core.md)           | A server restart while steps are launching leaves unattended workers running that nothing stops                                                                                             | high       |
| medium   | [`workflows-core-B7`](packages/13-workflows-core.md)           | The "stuck run" limit counts the whole run, so a healthy run longer than about 3h20m is killed and its current work deleted                                                                 | high       |

## Largest removals

The 25 dead-code and simplification tasks with the largest estimated payoff.

| Est. lines | ID                                                             | Type      | Title                                                                                                                          |
| ---------: | -------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
|        690 | [`fleet-supervision-D1`](packages/07-fleet-supervision.md)     | dead-code | Remove the supervisor recommendation write path, which nothing calls                                                           |
|        515 | [`session-api-D1`](packages/16-session-api.md)                 | dead-code | Three session routes nothing calls: /pr, /preview and /events                                                                  |
|        480 | [`git-ui-D1`](packages/18-git-ui.md)                           | dead-code | GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never appear                                  |
|        406 | [`files-notes-D1`](packages/19-files-notes.md)                 | dead-code | components/DirectoryPicker.tsx is an unused second folder picker (422 lines)                                                   |
|        295 | [`git-ui-D2`](packages/18-git-ui.md)                           | dead-code | PRCreationModal can never open: nothing sets showPRModal to true                                                               |
|        200 | [`fleet-supervision-S1`](packages/07-fleet-supervision.md)     | simplify  | Collapse the strong-confinement layer, which always evaluates to false                                                         |
|        198 | [`fleet-core-S1`](packages/04-fleet-core.md)                   | simplify  | 17 hand-written BEGIN IMMEDIATE / COMMIT / ROLLBACK wrappers in lib/fleet duplicate better-sqlite3's built-in transaction      |
|        195 | [`git-ui-D3`](packages/18-git-ui.md)                           | dead-code | The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff                                        |
|        180 | [`projects-devservers-D1`](packages/20-projects-devservers.md) | dead-code | Unused server-side project and dev-server code: three route handlers, five lib functions, one no-op call, three queries        |
|        180 | [`projects-devservers-D2`](packages/20-projects-devservers.md) | dead-code | Unused client code: DevServersSection, half of useDevServersManager, and props, types and mutation fields nothing passes       |
|        155 | [`app-shell-S1`](packages/21-app-shell.md)                     | simplify  | Delete useDrawerAnimation and the always-true `open` prop of the three drawers                                                 |
|        145 | [`git-ui-D4`](packages/18-git-ui.md)                           | dead-code | Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option                             |
|        140 | [`app-shell-S2`](packages/21-app-shell.md)                     | simplify  | Replace the 111-line SessionRegistry class with a module-level Map in Pane, its only user                                      |
|        130 | [`session-automation-D1`](packages/17-session-automation.md)   | dead-code | Fork-baseline netting of split standard/long-context token buckets can never run                                               |
|        115 | [`fleet-api-D1`](packages/09-fleet-api.md)                     | dead-code | NavIconButton label mode, footer variant, count badge and tooltip hint                                                         |
|        110 | [`new-session-nav-S1`](packages/22-new-session-nav.md)         | simplify  | The settings menu's 'only wired items show' filter can never filter anything                                                   |
|        105 | [`fleet-review-S1`](packages/03-fleet-review.md)               | simplify  | Review helpers are copied between plan-review.ts, task-review.ts and task-fix-runtime.ts, which already import each other      |
|        105 | [`fleet-core-S2`](packages/04-fleet-core.md)                   | simplify  | Delete the unused remote-executor layer around worker launch                                                                   |
|         90 | [`schedules-S1`](packages/14-schedules.md)                     | simplify  | One schedule error mapper is copied into six route files                                                                       |
|         89 | [`fleet-scheduler-D1`](packages/02-fleet-scheduler.md)         | dead-code | Paid-session admission still supports a 'supervisor' owner that nothing launches any more                                      |
|         88 | [`fleet-merge-S1`](packages/01-fleet-merge.md)                 | simplify  | Landing retry and landing abandon are copies of each other up to the last step                                                 |
|         84 | [`fleet-approvals-S1`](packages/05-fleet-approvals.md)         | simplify  | approval-controls.ts re-declares three types and one constant that already exist elsewhere in the slice                        |
|         80 | [`fleet-scheduler-D2`](packages/02-fleet-scheduler.md)         | dead-code | Dead helpers: resolveBaseBranch, the resource-type mapping in releaseWorkerResources, and the test-only admitFleetResourceWave |
|         80 | [`fleet-supervision-D2`](packages/07-fleet-supervision.md)     | dead-code | Remove capability parts only tests use: in-memory revoke, atomicConsumption, four actions that can never be issued             |
|         80 | [`fleet-api-S1`](packages/09-fleet-api.md)                     | simplify  | Use the server's response types instead of three hand-written copies                                                           |

## Overlaps

Files named by tasks from more than one package. Two tasks on the same file may
describe the same change from two angles: do them in ID order, and when the
first one lands, expect the pre-flight of the other to fail — then skip it.

- `app/api/dispatch/dispatches/[id]/route.ts`: [`dispatch-core-B4`](packages/11-dispatch-core.md), [`dispatch-core-B5`](packages/11-dispatch-core.md), [`dispatch-ui-B3`](packages/12-dispatch-ui.md), [`dispatch-ui-B5`](packages/12-dispatch-ui.md)
- `app/api/dispatch/repos/[id]/open-issues/route.ts`: [`dispatch-core-B4`](packages/11-dispatch-core.md), [`dispatch-ui-B5`](packages/12-dispatch-ui.md)
- `app/api/sessions/[id]/route.ts`: [`session-api-B1`](packages/16-session-api.md), [`session-api-B4`](packages/16-session-api.md), [`session-api-B6`](packages/16-session-api.md), [`session-api-B8`](packages/16-session-api.md), [`projects-devservers-D1`](packages/20-projects-devservers.md)
- `components/GitDrawer/index.tsx`: [`git-ui-B1`](packages/18-git-ui.md), [`git-ui-B5`](packages/18-git-ui.md), [`git-ui-B6`](packages/18-git-ui.md), [`git-ui-S1`](packages/18-git-ui.md), [`app-shell-S1`](packages/21-app-shell.md)
- `components/Pane/index.tsx`: [`views-secondary-B2`](packages/15-views-secondary.md), [`app-shell-B2`](packages/21-app-shell.md), [`app-shell-B3`](packages/21-app-shell.md), [`app-shell-B4`](packages/21-app-shell.md), [`app-shell-B5`](packages/21-app-shell.md), [`app-shell-B6`](packages/21-app-shell.md), [`app-shell-S1`](packages/21-app-shell.md), [`app-shell-S2`](packages/21-app-shell.md), [`app-shell-S3`](packages/21-app-shell.md)
- `components/views/DispatchView/index.tsx`: [`fleet-api-D1`](packages/09-fleet-api.md), [`dispatch-ui-B1`](packages/12-dispatch-ui.md)
- `components/views/FleetManagementView/index.tsx`: [`fleet-scheduler-B1`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B2`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B5`](packages/02-fleet-scheduler.md), [`fleet-ui-B1`](packages/10-fleet-ui.md), [`fleet-ui-B2`](packages/10-fleet-ui.md), [`fleet-ui-B3`](packages/10-fleet-ui.md)
- `docs/api.md`: [`dispatch-ui-B2`](packages/12-dispatch-ui.md), [`projects-devservers-B6`](packages/20-projects-devservers.md)
- `docs/v3/architecture.md`: [`dispatch-ui-B2`](packages/12-dispatch-ui.md), [`workflows-core-B1`](packages/13-workflows-core.md)
- `lib/db/queries/workflows-kb.ts`: [`workflows-core-B6`](packages/13-workflows-core.md), [`projects-devservers-D1`](packages/20-projects-devservers.md)
- `lib/dispatch/session-ceremony.ts`: [`dispatch-core-B2`](packages/11-dispatch-core.md), [`dispatch-core-B3`](packages/11-dispatch-core.md), [`dispatch-core-B6`](packages/11-dispatch-core.md), [`session-api-B4`](packages/16-session-api.md)
- `lib/fleet/approval-controls.ts`: [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-approvals-B2`](packages/05-fleet-approvals.md), [`fleet-approvals-B4`](packages/05-fleet-approvals.md), [`fleet-approvals-S1`](packages/05-fleet-approvals.md), [`fleet-state-B1`](packages/08-fleet-state.md)
- `lib/fleet/automation.ts`: [`fleet-planning-B3`](packages/06-fleet-planning.md), [`fleet-supervision-B2`](packages/07-fleet-supervision.md), [`fleet-supervision-B3`](packages/07-fleet-supervision.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/fleet/capability-runtime.ts`: [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-supervision-D2`](packages/07-fleet-supervision.md)
- `lib/fleet/cost-runtime.ts`: [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-state-B1`](packages/08-fleet-state.md)
- `lib/fleet/durable-write.ts`: [`fleet-scheduler-B6`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md)
- `lib/fleet/lifecycle.ts`: [`fleet-scheduler-B4`](packages/02-fleet-scheduler.md), [`fleet-core-B3`](packages/04-fleet-core.md), [`fleet-core-S1`](packages/04-fleet-core.md)
- `lib/fleet/merge-runtime.ts`: [`fleet-merge-B1`](packages/01-fleet-merge.md), [`fleet-merge-B2`](packages/01-fleet-merge.md), [`fleet-merge-B3`](packages/01-fleet-merge.md), [`fleet-merge-B4`](packages/01-fleet-merge.md), [`fleet-merge-S1`](packages/01-fleet-merge.md), [`fleet-scheduler-B2`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md)
- `lib/fleet/operator-actions.ts`: [`fleet-scheduler-B1`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B2`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-approvals-B1`](packages/05-fleet-approvals.md), [`fleet-approvals-B3`](packages/05-fleet-approvals.md)
- `lib/fleet/plan-review.ts`: [`fleet-scheduler-B4`](packages/02-fleet-scheduler.md), [`fleet-review-S1`](packages/03-fleet-review.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/fleet/planner.ts`: [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-planning-B1`](packages/06-fleet-planning.md), [`fleet-planning-B3`](packages/06-fleet-planning.md), [`fleet-planning-B4`](packages/06-fleet-planning.md), [`fleet-planning-B5`](packages/06-fleet-planning.md), [`fleet-planning-S1`](packages/06-fleet-planning.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md), [`fleet-api-B3`](packages/09-fleet-api.md)
- `lib/fleet/resource-runtime.ts`: [`fleet-scheduler-B3`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B7`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md)
- `lib/fleet/scheduler.ts`: [`fleet-scheduler-B1`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B2`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B3`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B5`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B6`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B7`](packages/02-fleet-scheduler.md), [`fleet-scheduler-D2`](packages/02-fleet-scheduler.md), [`fleet-scheduler-S1`](packages/02-fleet-scheduler.md), [`fleet-core-B2`](packages/04-fleet-core.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-core-S2`](packages/04-fleet-core.md), [`fleet-approvals-B2`](packages/05-fleet-approvals.md), [`fleet-supervision-B2`](packages/07-fleet-supervision.md)
- `lib/fleet/service.ts`: [`fleet-scheduler-B1`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B5`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-planning-B5`](packages/06-fleet-planning.md), [`fleet-supervision-B1`](packages/07-fleet-supervision.md)
- `lib/fleet/session-admission.ts`: [`fleet-scheduler-B4`](packages/02-fleet-scheduler.md), [`fleet-scheduler-D1`](packages/02-fleet-scheduler.md), [`fleet-core-S1`](packages/04-fleet-core.md)
- `lib/fleet/spawn.ts`: [`fleet-core-B2`](packages/04-fleet-core.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/fleet/task-fix-runtime.ts`: [`fleet-review-S1`](packages/03-fleet-review.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/fleet/task-review.ts`: [`fleet-scheduler-B4`](packages/02-fleet-scheduler.md), [`fleet-scheduler-B7`](packages/02-fleet-scheduler.md), [`fleet-review-B1`](packages/03-fleet-review.md), [`fleet-review-B2`](packages/03-fleet-review.md), [`fleet-review-B3`](packages/03-fleet-review.md), [`fleet-review-B4`](packages/03-fleet-review.md), [`fleet-review-S1`](packages/03-fleet-review.md), [`fleet-core-S1`](packages/04-fleet-core.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/git.ts`: [`fleet-planning-B4`](packages/06-fleet-planning.md), [`fleet-planning-B5`](packages/06-fleet-planning.md), [`session-api-B4`](packages/16-session-api.md)
- `lib/orchestration.ts`: [`fleet-planning-B1`](packages/06-fleet-planning.md), [`fleet-planning-B4`](packages/06-fleet-planning.md), [`fleet-supervision-S1`](packages/07-fleet-supervision.md)
- `lib/schedule-manual.ts`: [`schedules-B1`](packages/14-schedules.md), [`schedules-S1`](packages/14-schedules.md), [`session-api-B5`](packages/16-session-api.md)
- `lib/session-cost.ts`: [`views-secondary-B4`](packages/15-views-secondary.md), [`session-automation-B5`](packages/17-session-automation.md), [`session-automation-D1`](packages/17-session-automation.md)
- `lib/status-detector.ts`: [`dispatch-core-B3`](packages/11-dispatch-core.md), [`session-api-B9`](packages/16-session-api.md), [`session-automation-B1`](packages/17-session-automation.md)
- `lib/worktrees.ts`: [`fleet-planning-B4`](packages/06-fleet-planning.md), [`dispatch-core-B5`](packages/11-dispatch-core.md), [`dispatch-core-B7`](packages/11-dispatch-core.md), [`session-api-B1`](packages/16-session-api.md)
- `server.ts`: [`fleet-scheduler-B6`](packages/02-fleet-scheduler.md), [`fleet-planning-B3`](packages/06-fleet-planning.md), [`dispatch-ui-B2`](packages/12-dispatch-ui.md), [`session-api-B5`](packages/16-session-api.md)

## Deferred — needs a human decision

Do not implement these from this document.

- `GET /api/monitor` and the abtop sensor (about 1,490 lines) have no caller in
  the repository. Remove them only if no external tool uses the endpoint.
- The Fleet import adapters for pipeline, builder and Dispatch sources (about
  600 lines) have no caller. Remove them only if no import feature is planned.

## Coverage and limits — read this

- **Reviewed (one Opus reviewer per area):** Fleet (merge, scheduler, review,
  core, approvals, planning, supervision, API, UI), Dispatch, the workflow
  engine, scheduled tasks, session API, session automation and cost, the Git
  UI, projects and dev servers, the app shell, New Session and navigation, the
  secondary views, and a repository-wide duplicate-code sweep.
- **Not reviewed:** database schema and migrations, terminal runtime and
  session backends, terminal UI, session libraries, MCP orchestration, agent
  providers, security and infrastructure, Git server libraries, files and
  notes, session list, notifications and UI primitives, scripts and CI, docs,
  test hygiene, the workflow builder UI, and the API-surface and cross-platform
  sweeps. A task from one of those areas came from another reviewer.
- **Verification is partial.** The `fleet-api` package was checked by a second,
  independent reviewer. `fleet-core-B1`, `session-api-B1`, `workflows-core-B1`
  and the planner path bug in `fleet-planning` were re-read against the code by
  the editor. **Every other task is a single reviewer's finding:** treat its
  **Problem** as a claim, and prove a bug with its failing test before fixing.
- **Selection.** Reviewers reported 260 candidates. Rare edge cases,
  small clean-ups and duplicates were left out on purpose.
- **Mechanical check.** `Find` lines were matched by script: each occurs once in
  its file at the reviewed commit. No proposed change was applied or tested.
- Security-sensitive observations are not listed here; follow
  [SECURITY.md](../../SECURITY.md).
