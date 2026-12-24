# 13 · Workflows: pipeline engine, generation, saved workflows, command layer

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `workflows-core`
- **Scope:** Workflows: pipeline engine, generation, saved workflows, command layer.
- **Tasks:** 7 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −15 lines

## Task index

| ID                  | Type | Severity | Title                                                                                                                       | Lines removed |
| ------------------- | ---- | -------- | --------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `workflows-core-B1` | bug  | critical | A workflow step whose agent finishes its turn never counts as done; after about 3h20m it is failed and its work is deleted  |             0 |
| `workflows-core-B2` | bug  | high     | Cancelling a scheduled workflow run shows Canceled, but its workers keep running and new steps keep launching               |             0 |
| `workflows-core-B3` | bug  | high     | In a repository without a `main` branch, every workflow step runs unattended in the user's live checkout                    |             0 |
| `workflows-core-B4` | bug  | high     | Parallel steps whose tasks start with the same words get the same branch name; all but one run in the user's live checkout  |             0 |
| `workflows-core-B5` | bug  | high     | A step whose task could not be typed into the agent is reported as succeeded                                                |             0 |
| `workflows-core-B6` | bug  | medium   | A server restart while steps are launching leaves unattended workers running that nothing stops                             |            15 |
| `workflows-core-B7` | bug  | medium   | The "stuck run" limit counts the whole run, so a healthy run longer than about 3h20m is killed and its current work deleted |             0 |

## Bug fixes

### `workflows-core-B1` · A workflow step whose agent finishes its turn never counts as done; after about 3h20m it is failed and its work is deleted

- **Severity:** critical · **Confidence:** high
- **Files:** `lib/pipeline/default-deps.ts`, `test/pipeline-default-deps.test.ts`, `docs/v3/workflows.md`, `docs/v3/architecture.md`
- **Find:** in `lib/pipeline/default-deps.ts`, the line `async checkOutcome(`
- **Symbol:** `defaultExecutorDeps.checkOutcome`

**Problem.** checkOutcome completes a step only on `idle`: `case "idle": return seenRunning.has(sessionId) ? "succeeded" : "running";`, and keeps `case "waiting": default: return "running";`. But a finished turn never reads `idle`. lib/status-detector.ts:505-509 sets `tracker.acknowledged = false` on every busy screen, and once the screen settles getIdleOrWaiting returns `tracker.acknowledged ? "idle" : "waiting"` (406-408). Only acknowledge() (546-549) sets it back. `rg 'acknowledge\('` finds one production caller: server.ts:740 through lib/status-tick.ts:244. It runs only for a session with a queued prompt, and computeManagedStatuses (lib/session-status.ts:34-55) filters out every non-interactive role, so a `workflow_worker` is never acknowledged. The repo states this meaning itself in lib/auto-steer.ts:284-290: "a finished turn and a permission prompt are both \"waiting\"". The unit tests mock the detector (test/pipeline-default-deps.test.ts:28-30), so the gap is invisible there. Traced by reading the code; not run.

**Failure scenario.** Start any workflow. Step A's agent shows its busy screen, finishes its turn and writes STOA_OUTPUT.md. From then on every poll reads `waiting`, so A stays `running` and its dependents never start. After 4000 polls x 3 s the executor calls forceTerminate("timed out waiting for completion"), A becomes `failed`, reapWorkers asks for worktree cleanup, and deleteWorktree removes the worktree and force-deletes its `feature/` branch, so the finished work is lost. Expected: A succeeds a few seconds after its turn ends and the dependents launch.

**Change.**

In checkOutcome read the detail instead of the bare status, and acknowledge a settled turn:

let detail: Awaited<ReturnType<typeof statusDetector.getStatusDetail>>;
try {
detail = await statusDetector.getStatusDetail(key);
} catch {
return "failed";
}
switch (detail.status) {
// dead / error / running / idle cases stay exactly as they are
case "waiting":
// A finished turn also reads "waiting" until it is acknowledged, and nothing
// else acknowledges a workflow worker. Acknowledge it so the next poll reads
// "idle". A prompt or a rate limit on screen stays in flight.
if (!detail.prompt && !detail.rateLimit) statusDetector.acknowledge(key);
return "running";
default:
return "running";
}

Do NOT return "succeeded" directly from `waiting`: a real prompt keeps reading `waiting` through checkWaitingPatterns even after acknowledge(), so only a settled turn turns into `idle`. Update the file header comment (lines 10-18) and the outcome sentences in docs/v3/workflows.md (176-178, 291-293) and docs/v3/architecture.md (the paragraph with `waiting` keeps polling).

**Regression test.** test/pipeline-default-deps.test.ts: change the detector mock to `{ getStatusDetail, acknowledge }`, with `prompt` and `rateLimit` added to the hoisted state (default null). Assert: (1) running, then waiting without a prompt -> acknowledge called with "claude-worker-1" and the outcome is "running"; then idle -> "succeeded". (2) waiting with a prompt -> acknowledge never called. (3) waiting with a rate limit -> acknowledge never called. Add one test that uses the REAL statusDetector with a mocked `@/lib/session-backend` and fake timers (style of test/status-detector-screen.test.ts): a busy screen ("esc to interrupt"), then a settled screen, polled every 3 s, must reach "succeeded" within a few polls. Today it stays "running" forever.

**Verify.** `npm run test:unit -- test/pipeline-default-deps.test.ts` · `npx tsc --noEmit`

**Risk.** The return value for `waiting` does not change, so the existing test "treats waiting as still running" must still pass. A final message that looks like a prompt or a rate-limit notice still keeps the step in flight, as today. A TUI prompt the detector does not recognize at all would now read as finished. Run test/pipeline-default-deps.test.ts, test/pipeline-outputs.test.ts and test/status-detector-screen.test.ts.

**Commit.** `fix(workflows-core): A workflow step whose agent finishes its turn never counts as done; after about 3h20m it i`

### `workflows-core-B2` · Cancelling a scheduled workflow run shows Canceled, but its workers keep running and new steps keep launching

- **Severity:** high · **Confidence:** high
- **Files:** `lib/pipeline/start.ts`, `test/workflow-cancel.test.ts`
- **Find:** in `lib/pipeline/start.ts`, the line `const activeRuns = new Map<`
- **Symbol:** `activeRuns / cancelWorkflowRun`

**Problem.** `const activeRuns = new Map<...>()` (start.ts:296) is module-level, but two copies of this module live in the server process. server.ts runs under tsx (package.json: `"start": "cross-env NODE_ENV=production tsx server.ts"`) and its scheduler starts runs from that copy: server.ts:45/1395 startScheduler -> lib/schedule-targets.ts:79 `startWorkflowRun: startPipeline`. Cancel runs in the Next route bundle's copy: app/api/pipelines/[id]/cancel/route.ts:19, and the schedule-occurrence cancel through lib/schedule-manual.ts:390-393. There `activeRuns.get(id)` is undefined, so the else branch (332-351) only rewrites the database row. Later executor snapshots are masked by `WHEN status IN (terminal) THEN status` (lib/db/queries/workflows-kb.ts:68-70). The repo already documents the split in lib/agent-updates-server.ts:66-68: "Process-wide state lives on globalThis: route bundles can each hold their own copy of a module" (pattern: lib/fleet/recovery-gate.ts, which server.ts sets and routes read).

**Failure scenario.** A schedule starts a workflow run and the user presses Cancel. The API returns 200 and the run shows Canceled, but the workers, which launch with approvals bypassed, keep editing files and the executor keeps launching the next steps. Cancel cannot be used again because the row is already terminal. Expected: the executor aborts, its workers are terminated and no further step starts.

**Change.**

Keep the map on globalThis, as the two modules above do. Replace start.ts:295-299 with:

/** Live executors by run id: the cancel seam and their settle promises. Kept on

- globalThis because server.ts (scheduled runs) and the route bundles (cancel)
- each hold their own copy of this module. */
  const runsGlobal = globalThis as typeof globalThis & {
  __stoaActiveWorkflowRuns?: Map<
  string,
  { controller: AbortController; done: Promise<void> }

> ;
> };
> const activeRuns = (runsGlobal.__stoaActiveWorkflowRuns ??= new Map());

Nothing else changes; startPipeline (239-240) and cancelWorkflowRun (325) keep using `activeRuns`.

**Regression test.** test/workflow-cancel.test.ts: add `terminated: [] as string[]` and `polls: 0` to the hoisted state, reset both in beforeEach, let the mocked default-deps increment polls in checkOutcome and push the session id in a new `terminate`. Start a run with the statically imported startPipeline and wait until step a has a session id. Then `vi.resetModules()`, `const second = await import("@/lib/pipeline/start")` and `await second.cancelWorkflowRun(run.id)`. Assert the run is canceled, state.terminated equals ["sess-a"], and state.polls does not grow during the next 50 ms. Today terminated stays empty and polls keeps growing.

**Verify.** `npm run test:unit -- test/workflow-cancel.test.ts` · `npx tsc --noEmit`

**Risk.** The map now survives module resets in tests and hot reload in dev; entries are still deleted when a run settles (start.ts:240). Check test/workflow-cancel.test.ts and test/pipeline-start.test.ts.

**Commit.** `fix(workflows-core): Cancelling a scheduled workflow run shows Canceled, but its workers keep running and new s`

### `workflows-core-B3` · In a repository without a `main` branch, every workflow step runs unattended in the user's live checkout

- **Severity:** high · **Confidence:** high
- **Files:** `lib/pipeline/default-deps.ts`, `test/pipeline-default-deps.test.ts`, `docs/v3/workflows.md`
- **Find:** in `lib/pipeline/default-deps.ts`, the line `workingDirectory: step.workingDirectory || spec.workingDirectory,`
- **Symbol:** `defaultExecutorDeps.spawn`

**Problem.** The `useWorktree: true` call passes no base branch, so spawnWorker uses `baseBranch = "main"` (lib/orchestration.ts:354). addWorktreeWithBranch tries only `origin/main`, `refs/heads/main` and `main`, then throws (lib/worktrees.ts:147-167). spawnWorker catches it, logs "Failed to create worktree:" and continues ("Generic orchestration preserves its historical source-checkout fallback", lib/orchestration.ts:455-463) with the source checkout as cwd and worktree_path null. readOutput then returns nothing: `if (!result.worktreePath) return "";` (default-deps.ts:95). Other worktree creators resolve the real default branch first: lib/multi-repo-worktree.ts:120 `const baseBranch = await getDefaultBranch(repoPath);`, lib/fleet/service.ts:951, lib/fleet/planner.ts:480.

**Failure scenario.** A project whose default branch is `master`, `develop` or `trunk`, with no `main`. Start a workflow with parallel steps: up to four agents with approvals bypassed edit the user's own working tree at the same time, and every `{{steps.x.output}}` resolves to an empty string. Expected: each step gets its own worktree based on the repository's default branch.

**Change.**

In default-deps.ts add `import { getDefaultBranch } from "../git";` (the async version). Before the second spawnWorker call add:

const workingDirectory = step.workingDirectory || spec.workingDirectory;

and in that call pass `workingDirectory,` plus:

// Not a git repository: getDefaultBranch rejects and spawnWorker keeps its
// documented fallback to the working directory.
baseBranch: await getDefaultBranch(workingDirectory).catch(() => "main"),

Leave the `useWorktree: false` call for shared steps alone. Do not add requireWorktree: running in a folder that is not a git repository is documented behavior. In docs/v3/workflows.md:273 replace `baseBranch: "main"` with "based on the repository's default branch".

**Regression test.** test/pipeline-default-deps.test.ts: mock `@/lib/git` with `getDefaultBranch: vi.fn(async () => "master")`. Assert spawnWorker receives `baseBranch: "master"`. Then make the mock reject and assert `baseBranch: "main"` and that spawn still resolves.

**Verify.** `npm run test:unit -- test/pipeline-default-deps.test.ts` · `npx tsc --noEmit`

**Risk.** A repository that has a `main` branch but whose origin/HEAD points elsewhere now bases steps on its default branch, the same as the New Session dialog and Fleet. The new await sits before spawnWorker only, so launch order does not change.

**Commit.** `fix(workflows-core): In a repository without a main branch, every workflow step runs unattended in the user's l`

### `workflows-core-B4` · Parallel steps whose tasks start with the same words get the same branch name; all but one run in the user's live checkout

- **Severity:** high · **Confidence:** high
- **Files:** `lib/pipeline/default-deps.ts`, `test/pipeline-default-deps.test.ts`
- **Find:** in `lib/pipeline/default-deps.ts`, the line `workingDirectory: step.workingDirectory || spec.workingDirectory,`
- **Symbol:** `defaultExecutorDeps.spawn`

**Problem.** spawn passes no branchName, so spawnWorker uses `branchName = taskToBranchName(task)` (lib/orchestration.ts:353): the first four words of the task (only a-z and 0-9 kept, at most 30 characters) plus `Date.now().toString(36).slice(-4)` (195-208). The executor launches all ready steps in one pass, `await Promise.all(ready.map(async (step) => ... deps.spawn(...)))` (executor.ts:175-208), and spawnWorker computes the name before its first await, so the clock suffix is the same. I ran the two naming functions on their own: 4,996 of 5,000 back-to-back pairs got the same branch. createWorkerWorktree then runs the creations one after another (lib/orchestration.ts:157-171), so the second one always hits `Branch already exists` (lib/worktrees.ts:99), and spawnWorker turns that error into the source-checkout fallback (lib/orchestration.ts:455-463).

**Failure scenario.** Two parallel steps with the tasks "You are a researcher. Study the API" and "You are a researcher. Study the UI". Any two tasks written fully in Greek, Cyrillic or Chinese also collide, because all their letters are stripped. The first step gets a worktree; the second runs with approvals bypassed in the user's own checkout, and its output reads as an empty string downstream. Expected: one isolated worktree per step.

**Change.**

In default-deps.ts add `import { randomUUID } from "crypto";` and pass an explicit name in the `useWorktree: true` spawnWorker call:

// Parallel steps launch in the same millisecond, so the default name
// (task words + clock) can collide.
branchName: `${step.id.slice(0, 30)}-${randomUUID().slice(0, 8)}`,

createWorktree slugifies it (limit 50 characters, so the random part is never cut) and adds the `feature/` prefix that deleteWorktree relies on for cleanup.

**Regression test.** test/pipeline-default-deps.test.ts: spawn two steps with different ids and the same task text, and assert both spawnWorker calls carry a branchName and that the two differ. Also assert that spawning the same step twice gives two different names.

**Verify.** `npm run test:unit -- test/pipeline-default-deps.test.ts` · `npx tsc --noEmit`

**Risk.** The branch shown in run details changes from the task words to the step id. It is display only (RunDetail.tsx:193, lib/pipeline/worktree-display.ts). The existing tests use objectContaining, so an extra key does not break them.

**Commit.** `fix(workflows-core): Parallel steps whose tasks start with the same words get the same branch name; all but one`

### `workflows-core-B5` · A step whose task could not be typed into the agent is reported as succeeded

- **Severity:** high · **Confidence:** medium
- **Files:** `lib/pipeline/default-deps.ts`, `test/pipeline-default-deps.test.ts`, `docs/v3/workflows.md`
- **Find:** in `lib/pipeline/default-deps.ts`, the line `async spawn(step: PipelineStep, spec: PipelineSpec): Promise<SpawnResult> {`
- **Symbol:** `defaultExecutorDeps.spawn`

**Problem.** Neither spawnWorker call sets requireTaskDelivery, so a failed delivery is only logged: `catch (sendError) { console.error(...); if (requireTaskDelivery) throw sendError; }`, and the worker is then marked running (lib/orchestration.ts:692-707). On tmux the whole task is one command, `tmux send-keys -t ... -l '<task>'` (lib/session-backend/tmux-backend.ts:346-350). Tasks embed complete upstream output files (executor.ts:183 interpolateTask; default-deps.ts:98 readFile without a limit). The idle worker then passes as done: during the first 3 s the detector reports idle as `running` (status-detector.ts:471-473), which sets seenRunning, and after the debounce it reads `idle`, which checkOutcome maps to `succeeded`. UNVERIFIED ASSUMPTION: the tmux client rejects a command above about 16 KiB with "command too long". That message is in the installed tmux binary, but I did not test the exact limit.

**Failure scenario.** A "synthesize" step pulls in three research reports of 6 KB each. tmux rejects the command, the agent never receives its task, and about ten seconds later the step is marked succeeded with an empty output. The run ends `succeeded` without that work. Expected: the step fails with a clear reason and its dependents are skipped.

**Change.**

Import WorkerSpawnError from "../orchestration". Add `requireTaskDelivery: true` to both spawnWorker calls in spawn, and wrap the existing body of spawn in try/catch:

} catch (error) {
if (!(error instanceof WorkerSpawnError)) throw error;
// The agent never got its task: stop it and fail the step. The original
// message contains the whole task text, so it is not stored in the run.
if (error.sessionId) {
await terminateWorkflowWorker(error.sessionId, {
runId,
cleanupWorktree: true,
finalStatus: "failed",
});
}
throw new Error("the agent did not start or did not receive its task", {
cause: error,
});
}

The executor already turns a throw into applyStepFailedToStart. Keep the short message: that function stores `detail` without a limit, and an exec error message contains the full command. Add one sentence to the "Task delivery" bullet in docs/v3/workflows.md: a step whose task cannot be delivered fails.

**Regression test.** test/pipeline-default-deps.test.ts: add a WorkerSpawnError class (message, sessionId, worktreePath) to the orchestration mock. Assert both kinds of spawn call pass `requireTaskDelivery: true`. Make spawnWorker reject with `new WorkerSpawnError("Command failed: ...", "w1", "/wt/a")` and assert that terminateWorkflowWorker was called with ("w1", { runId: "run-1", cleanupWorktree: true, finalStatus: "failed" }) and that spawn rejects with the short message.

**Verify.** `npm run test:unit -- test/pipeline-default-deps.test.ts` · `npx tsc --noEmit`

**Risk.** WorkerSpawnError is now also thrown when the backend session cannot be created. Today that step fails on the next poll as `dead`, so the outcome is the same but with a reason. For a reused shared worktree the session's worktree_path is null, so cleanupWorktree cannot delete the shared checkout.

**Commit.** `fix(workflows-core): A step whose task could not be typed into the agent is reported as succeeded`

### `workflows-core-B6` · A server restart while steps are launching leaves unattended workers running that nothing stops

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/pipeline/start.ts`, `lib/pipeline/run-store.ts`, `lib/db/queries/workflows-kb.ts`, `test/workflow-cancel.test.ts`, `test/workflow-run-store.test.ts`, `docs/v3/workflows.md`
- **Find:** in `lib/pipeline/start.ts`, the line `export async function reconcileWorkflowRunsAtStartup(): Promise<void> {`
- **Symbol:** `reconcileWorkflowRunsAtStartup`

**Problem.** Startup cleanup stops only session ids found in the stored snapshot: `.filter((s) => s && typeof s.sessionId === "string")` (run-store.ts:187-191), used by start.ts:407-417. The executor writes those ids only after the whole launch pass: `const launches = await Promise.all(...)`, then applyStepStarted and emit (executor.ts:175-224). By then spawnWorker has already created the session row and the agent process, and waits up to 30 s for the agent's prompt (lib/orchestration.ts, `const maxWaitMs = 30000`). A restart in that window leaves `sessionId: null` in the snapshot. tmux sessions and the pty-host daemon survive a server restart. `rg 'workflow_worker|workflowOwner'` in lib, app and server.ts shows no other cleanup, and lib/session-status.ts hides internal sessions from the normal status list. The same leak happens if the process stops between the final snapshot and reapWorkers, because the run is then already terminal.

**Failure scenario.** Start a workflow and restart Stoa a few seconds later (for example for an update). The run becomes `interrupted`, but the agents that were just launched keep running with approvals bypassed, and the UI does not show them. Expected: they are stopped, like the launched workers whose ids were already stored.

**Change.**

Find leftovers by ownership instead of by snapshot. No executor is alive at startup, so every unfinished workflow worker is a leftover.

1. lib/db/queries/workflows-kb.ts: replace listNonTerminalWorkflowRuns (95-102; its only user is run-store.ts:177) with
   listUnfinishedWorkflowWorkers: (db: Database.Database) =>
   getStmt(db, `SELECT id, json_extract(launch_profile_json, '$.workflowRunId') AS run_id FROM sessions WHERE session_role = 'workflow_worker' AND worker_status IN ('pending', 'running')`),
   and keep the reconciliation comment above reconcileInterruptedWorkflowRuns.
2. run-store.ts: reduce reconcileInterruptedWorkflowRows(nowIso) to `return queries.reconcileInterruptedWorkflowRuns(db).run(nowIso, nowIso).changes;` with return type number.
3. start.ts reconcileWorkflowRunsAtStartup: inside the existing try, store that count and read `queries.listUnfinishedWorkflowWorkers(db).all() as { id: string; run_id: string }[]`. Log only when the count is above 0, remove the early return, and for every row run the existing runInBackground + terminateWorkflowWorker(id, { runId: run_id, cleanupWorktree: false, finalStatus: "failed" }).
   terminateWorkflowWorker still verifies the stored profile and hash before it touches a session. In the "Restart" bullet of docs/v3/workflows.md replace "recorded launched workers" with "all unfinished workflow workers".

**Regression test.** test/workflow-cancel.test.ts, "startup reconciliation": insert a run row with status "running" whose snapshot is the plain initRun result (sessionId null), create a worker with insertRealWorkflowWorker("worker-launching", runId, "a"), call reconcileWorkflowRunsAtStartup() and assert state.killedKeys equals [worker.tmux_name]. Today it is empty. The two existing tests in that block must still pass. In test/workflow-run-store.test.ts (183-222) assert the returned count (2, then 0 on the second call) and delete the test "reconciliation collects the exact worker session ids from the snapshot".

**Verify.** `npm run test:unit -- test/workflow-cancel.test.ts test/workflow-run-store.test.ts` · `npx tsc --noEmit`

**Risk.** Two Stoa servers on one database would stop each other's workers, but reconciliation already marks each other's runs interrupted under the same single-server assumption. createWorkerSession inserts worker_status 'pending', and termination always writes 'completed' or 'failed', so finished workers are not selected.

**Commit.** `fix(workflows-core): A server restart while steps are launching leaves unattended workers running that nothing`

### `workflows-core-B7` · The "stuck run" limit counts the whole run, so a healthy run longer than about 3h20m is killed and its current work deleted

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/pipeline/executor.ts`, `test/pipeline-executor.test.ts`, `docs/v3/workflows.md`
- **Find:** in `lib/pipeline/executor.ts`, the line `let cycles = 0;`
- **Symbol:** `runPipeline`

**Problem.** `let cycles = 0;` (155) is never reset. A pass with progress does `if (progressed) { emit(); continue; }` (282-285), and every waiting pass does `if (++cycles >= maxPollCycles) { run = forceTerminate(run, deps.now(), "timed out waiting for completion"); ... break; }` (288-296). start.ts:282-287 passes no maxPollCycles, so the default 4000 x 3 s is a budget for the whole run. The docs describe it as a guard against hangs: "4,000-cycle cap to end stuck runs" (docs/v3/workflows.md). A run may have 40 steps, and one shared step makes all of them run one after another (executor.ts:134-139).

**Failure scenario.** A healthy workflow of 15 steps in a row, about 20 minutes each. After roughly ten finished steps the counter reaches 4000: the agent that is working is killed, its worktree and branch are deleted, and the remaining steps end as failed or skipped. Expected: only a run in which no step has finished for 3h20m is treated as stuck.

**Change.**

Reset the counter when a step finishes:

if (progressed) {
cycles = 0; // the cap is for a stuck run, not for a long one
emit();
continue;
}

In docs/v3/workflows.md change "4,000-cycle cap to end stuck runs" to "a cap of 4,000 polls without a finished step ends stuck runs".

**Regression test.** test/pipeline-executor.test.ts: two sequential steps (b depends on a), a checkOutcome that returns "running" twice per session and then "succeeded", and `maxPollCycles: 3`. Expect run.status "succeeded". Today step b fails with "timed out". The two existing cap tests (one step that never finishes) must still pass unchanged.

**Verify.** `npm run test:unit -- test/pipeline-executor.test.ts` · `npx tsc --noEmit`

**Risk.** The maximum duration of a run now grows with its number of steps, but it stays bounded: at most 40 steps, each with its own 4000 polls.

**Commit.** `fix(workflows-core): The "stuck run" limit counts the whole run, so a healthy run longer than about 3h20m is ki`
