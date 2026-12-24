# 06 · Fleet: planner, sources, prompts, session profiles

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-planning`
- **Scope:** Fleet: planner, sources, prompts, session profiles.
- **Tasks:** 5 bug fixes · 1 dead-code removals · 1 simplifications · ≈ −141 lines

## Task index

| ID                  | Type      | Severity | Title                                                                                                                              | Lines removed |
| ------------------- | --------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-planning-B1` | bug       | high     | Automatic planning can never launch on macOS/Linux: the planner result path is built with Windows separators                       |             0 |
| `fleet-planning-B2` | bug       | high     | File claims containing [ ] (Next.js routes such as app/api/[id]/route.ts) are rejected or cut in half                              |             0 |
| `fleet-planning-B3` | bug       | medium   | One planner that throws stops polling of all later planners and all Fleet automation                                               |             0 |
| `fleet-planning-B4` | bug       | medium   | Planner branch name gets the feature/ prefix twice, so failed launches leak the branch and crash recovery never finds the worktree |             0 |
| `fleet-planning-B5` | bug       | medium   | A repository registered as ~/path leaves the planner in cleanup_pending forever                                                    |             0 |
| `fleet-planning-D1` | dead-code | medium   | Delete the six exported Fleet*SourceInput types that nothing imports                                                               |            76 |
| `fleet-planning-S1` | simplify  | medium   | Planner lifecycle repeats the same fail-and-clean block 8 times and the same detail return about 18 times                          |            65 |

## Bug fixes

### `fleet-planning-B1` · Automatic planning can never launch on macOS/Linux: the planner result path is built with Windows separators

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`, `lib/orchestration.ts`, `lib/container/mounts.ts`, `test/fleet-planner-runtime.test.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `export function fleetPlannerResultPath(`
- **Symbol:** `fleetPlannerResultPath`

**Problem.** planner.ts:174-178 `const pathApi = win32.isAbsolute(stoaHome) ? win32 : posix.isAbsolute(stoaHome) ? posix : { join };`. Evaluated in Node on macOS: `path.win32.isAbsolute("/Users/x/.stoa")` is TRUE, so win32 is always chosen and the path becomes `\Users\x\.stoa\fleet\run\planner\req\result.json`. planner.ts:212 `const attemptDirectory = dirname(resultPath);` then returns "." on POSIX, and planner.ts:903 passes `fleetWritableRoots: [resultContract.attemptDirectory]`. orchestration.ts:383 runs `validateFleetSandboxWritableRoots(options.fleetWritableRoots ?? [])` unconditionally, before any worktree or session exists. I called the real validateFleetWritableRootLayouts(["."], "/Users/x/.stoa") from lib/container/mounts.ts (it only imports path): it throws `Unsafe STOA_HOME: Fleet writable root must be an absolute host path`; the directory built with path.posix.join validates. Sibling code has the right order: task-review.ts:199 `const api = posix.isAbsolute(stoaHome) ? posix : win32;`. CI does not see it because the planner tests mock spawnWorker and compare `dirname(planner.resultPath)` with itself (test lines 393-397), and the STOA_HOME mount test (332-365) normalises both separators.

**Failure scenario.** On macOS or Linux an operator clicks Generate (POST /api/fleet/runs/[id]/generate), or a run has automaticPlanning on. spawnWorker throws before doing anything, the planner goes starting -> failed, and the API returns 500 `Unsafe STOA_HOME: Fleet writable root must be an absolute host path`. It happens every time for any absolute POSIX STOA_HOME. Windows homes (`C:\...`) are not affected.

**Change.**

In fleetPlannerResultPath only, test POSIX first. Replace lines 174-178 with: `const pathApi = posix.isAbsolute(stoaHome) ? posix : win32.isAbsolute(stoaHome) ? win32 : { join };`. Change nothing else.

**Regression test.** In test/fleet-planner-runtime.test.ts, next to `maps the $name planner result through a custom STOA_HOME mount`, add: `const id = { runId: "run-one", requestId: "request-one" }; expect(fleetPlannerResultPath(id, "/srv/stoa")).toBe("/srv/stoa/fleet/run-one/planner/request-one/result.json"); expect(fleetPlannerResultPath(id, "D:\\stoa")).toBe("D:\\stoa\\fleet\\run-one\\planner\\request-one\\result.json");`. Also assert `validateFleetWritableRootLayouts(["/srv/stoa/fleet/run-one/planner/request-one"], "/srv/stoa")` does not throw. The first assertion fails before the fix on every OS.

**Verify.** `npm run test:unit -- test/fleet-planner-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Very low: `posix.isAbsolute("C:\\...")` is false, so Windows homes still use win32. Once planners launch on POSIX, the CROSS stop.ts bug in out_of_scope_notes becomes the next blocker (cleanup never completes), so fix both together.

**Commit.** `fix(fleet-planning): Automatic planning can never launch on macOS/Linux: the planner result path is built with`

### `fleet-planning-B2` · File claims containing [ ] (Next.js routes such as app/api/[id]/route.ts) are rejected or cut in half

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/planner-plan.ts`, `lib/fleet/plan.ts`, `lib/fleet/sources.ts`, `test/fleet-planner-plan.test.ts`, `test/fleet-plan.test.ts`, `test/fleet-sources.test.ts`
- **Find:** in `lib/fleet/planner-plan.ts`, the line `rawClaims.length > FLEET_PLAN_FILE_CLAIMS_MAX ||`
- **Symbol:** `parseFleetPlannerTasks`

**Problem.** planner-plan.ts:203 `/[*?\[\]{}!]/.test(claim)` rejects the whole planner result with `planner task ${key} has unsafe or excessive file claims`. sources.ts:37 `const GLOB_CHARACTERS = /[*?\[\]{}!]/;` does the same for imports. plan.ts:81 `text.match(/\[(?:files?|claims?):\s*([^\]]+)\]/i)`, plan.ts:98 and sources.ts:746 stop at the first `]`. Evaluated in Node: `Fix route [files: app/api/[id]/route.ts]` gives claim `app/api/[id` and title `Fix route /route.ts]`. This repo itself has 86 tracked paths containing `[` (git ls-files). Claims are only compared as string prefixes (dispatch/claims.ts claimsOverlap; git-state.ts `pathKey.startsWith(`${claimKey}/`)`) and are never passed to git as pathspecs. The only tests that pin rejection use `*` globs (`app/**/*.ts`, `lib/**/*.ts`).

**Failure scenario.** The goal touches app/api/sessions/[id]/route.ts. The planner agent claims that exact file, the whole result is rejected, the planner is marked failed and the paid attempt is lost; a retry fails the same way. In a hand-written plan the stored claim is `app/api/[id`, so the worker's real change to `app/api/[id]/route.ts` is reported as claim drift. A plan import returns 400 `file claims cannot contain globs`.

**Change.**

Five literal regex edits, no new helper. (1) planner-plan.ts:203 -> `/[*?{}!]/`. (2) sources.ts:37 -> `/[*?{}!]/`. (3) plan.ts:81 -> `/\[(?:files?|claims?):\s*((?:[^\[\]]|\[[^\[\]]*\]|\[\[[^\[\]]*\]\])+)\]/i`. (4) sources.ts:746 -> the same pattern with flags `gi`. (5) plan.ts:98 -> `/\[(?:files?|claims?):(?:[^\[\]]|\[[^\[\]]*\]|\[\[[^\[\]]*\]\])+\]/gi`. I ran these in Node: `[id]` and `[[...slug]]` paths are kept whole, existing annotations give the same result, and 50,000 nested brackets take about 1 ms.

**Regression test.** fleet-planner-plan.test.ts: `validPlan.replace("app/api/", "app/api/users/[id]/route.ts")` parses ok with fileClaims ["app/api/users/[id]/route.ts"]. fleet-plan.test.ts: `- Fix route [files: app/api/[id]/route.ts]` gives title `Fix route` and that exact claim. fleet-sources.test.ts: adaptFleetTextSource with `- Fix route [files: app/api/[id]/route.ts, app/[[...slug]]/page.tsx]`, claimMode write, verifyCommand `npm test` is ok and keeps both paths. All three fail before the fix.

**Verify.** `npm run test:unit -- test/fleet-planner-plan.test.ts test/fleet-plan.test.ts test/fleet-sources.test.ts` · `npx tsc --noEmit`

**Risk.** Low. A real bracket glob such as src/[ab].ts is now taken literally instead of being rejected up front; it matches no file, so it surfaces as claim drift (still fails closed). `*`, `?`, `{`, `}` and `!` stay rejected.

**Commit.** `fix(fleet-planning): File claims containing [ ] (Next.js routes such as app/api/[id]/route.ts) are rejected or`

### `fleet-planning-B3` · One planner that throws stops polling of all later planners and all Fleet automation

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`, `server.ts`, `lib/fleet/automation.ts`, `test/fleet-planner-runtime.test.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `export async function reconcileFleetPlanners(limit = 40): Promise<void> {`
- **Symbol:** `reconcileFleetPlanners`

**Problem.** planner.ts:1728 `for (const row of rows) await pollFleetPlanner(row.id);` has no per-row try/catch, and rows are `ORDER BY updated_at ASC`. server.ts:1334-1337 runs `await reconcileFleetPlanners(); await reconcileFleetAutomation();` in one tick, so a throw also skips automation. The sibling loop isolates each run: automation.ts:1083-1086 `for (const run of runs) { try { await reconcileOneFleetAutomation(deps, run); } catch (error) {`. A permanent throw exists: writePlannerState inserts a planner_* event, and insertFleetEvent throws FleetRuntimeQuotaExceededError when the run's eventBytesTotal is spent (planner_* is not in CONTROL_PLANE_EVENT_TYPES). The existing test `keeps a planner starting when the started audit event cannot commit` proves both the throw and that the state stays `starting`. The transaction rolls back, so updated_at does not change and the same row stays first on every tick.

**Failure scenario.** Run A was created with a small `Event total limit` (the form accepts any positive integer) and exhausts it while its planner is starting or running. Every 5 s tick throws on run A. Planners of all later runs never ingest their finished plan or time out, and automatic planning, approval and start stop for every run on the server until run A is removed.

**Change.**

Replace line 1728 with: `for (const row of rows) { try { await pollFleetPlanner(row.id); } catch (error) { console.error(`[fleet] planner reconciliation failed for ${row.id}:`, error); } }`.

**Regression test.** In test/fleet-planner-runtime.test.ts create runs A and B. Start A with a spawn mock that sets `resource_limits_json = {"eventBytesTotal":1}` and returns session id `planner-quota` (same trick as the existing quota test, startFleetPlanner rejects). Start B normally and call writePlannerResult(B, [plannerTask()]). Set A's updated_at to '2000-01-01 00:00:00'. Expect `reconcileFleetPlanners()` to resolve and persistedPlanner(B).state to be `ready`. Before the fix it rejects with event_bytes_total and B stays `running`.

**Verify.** `npm run test:unit -- test/fleet-planner-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low: errors are logged per run instead of once per tick; both server callers already only log.

**Commit.** `fix(fleet-planning): One planner that throws stops polling of all later planners and all Fleet automation`

### `fleet-planning-B4` · Planner branch name gets the feature/ prefix twice, so failed launches leak the branch and crash recovery never finds the worktree

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`, `lib/orchestration.ts`, `lib/worktrees.ts`, `lib/git.ts`, `test/fleet-planner-runtime.test.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `const branchName = generateBranchName(`
- **Symbol:** `startFleetPlanner`

**Problem.** planner.ts:706 `const branchName = generateBranchName(`fleet-plan-...`)` gives `feature/fleet-plan-...`; it is persisted (741) and passed to spawnWorker as `branchName` (897). orchestration.ts:430 passes it on as `featureName: branchName`, and worktrees.ts:95 calls `generateBranchName(featureName)` again. git.ts:231 slugifies and prefixes, so the real branch is `feature/feature-fleet-plan-...`. The other Fleet launchers pass the bare feature name: plan-review.ts:1283 and task-review.ts:1577 `const branchName = generateBranchName(branchFeature);`, spawn.ts:123 `branchName: fleetWorkerFeatureName(input)`. On launch failure planner.ts:1041 uses the wrong name; cleanupPlanner's `git branch -D` fails, `show-ref` exits 1 (absent), and cleanup reports success. recoverPlannerIdentity (1324) compares `branch refs/heads/${planner.branchName}`, which never matches.

**Failure scenario.** (1) The agent fails to start after its worktree was created: spawnWorker throws WorkerSpawnError without deleting anything, planner cleanup removes the worktree but leaves branch `feature/feature-fleet-plan-...` in the repository, once per failed attempt. (2) The server crashes between worktree creation and the session row insert: recovery searches for the wrong branch, so after the 15-minute timeout both worktree and branch stay on disk forever.

**Change.**

Replace lines 706-708 with ``const branchFeature = `fleet-plan-${run.id.slice(0, 8)}-${requestId.slice(0, 8)}`; const branchName = generateBranchName(branchFeature);`` and change line 897 in the spawnWorker call from `branchName,` to `branchName: branchFeature,`. Leave every other use of branchName unchanged.

**Regression test.** In test/fleet-planner-runtime.test.ts read settings_json.planner.branchName inside the spawn mock (state is still `starting`) and expect `generateBranchName(state.spawn.mock.calls[0][0].branchName)` to equal it. Before the fix it is `feature/feature-fleet-plan-...` versus `feature/fleet-plan-...`. Also change the mocks that return `branch_name: options.branchName` (lines 240, 445, 710) to `generateBranchName(options.branchName)`, as the real spawnWorker does; otherwise the existing assertion at line 878 (`/^feature\/fleet-plan-/`) fails.

**Verify.** `npm run test:unit -- test/fleet-planner-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Branches and worktree directories of new planners lose the duplicated prefix; planners already running keep the name stored from session.branch_name.

**Commit.** `fix(fleet-planning): Planner branch name gets the feature/ prefix twice, so failed launches leak the branch and`

### `fleet-planning-B5` · A repository registered as ~/path leaves the planner in cleanup_pending forever

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`, `lib/git.ts`, `lib/fleet/service.ts`, `test/fleet-planner-runtime.test.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `function targetForRun(run: FleetRunRow): {`
- **Symbol:** `targetForRun`

**Problem.** planner.ts:467-471 returns `workingDirectory: repo.repo_path` without expanding it, and line 740 stores it as projectPath. POST /api/dispatch/repos only trims repoPath, and every lib/dispatch consumer uses `expandHome(repo.repo_path)` (as does lib/fleet/merge-readiness.ts:126). isGitRepo, spawnWorker and deleteWorktree expand `~` themselves, so launch works. runGit (git.ts:17-33) passes `cwd` to execFile unchanged, so in cleanupPlanner both `branch -D` and `show-ref` fail with code ENOENT; line 1211 `if (code !== 1 && code !== "1") return false;` then reports not cleaned on every tick.

**Failure scenario.** A repository was registered as `~/code/app` (typed in the Dispatch form or sent to the API). The planner launches and finishes or is canceled, but its state never leaves cleanup_pending. Approving, editing the plan and canceling the run all answer 409 (service.ts:737, 1160, 2036), and the planner permanently uses one of the 4 planner slots.

**Change.**

In targetForRun change the repo branch to `workingDirectory: expandHome(repo.repo_path),` and add expandHome to the existing import on line 16: `import { expandHome, isWindows, stoaHomeDir } from "@/lib/platform";`.

**Regression test.** In test/fleet-planner-runtime.test.ts insert a dispatch repo with repo_path `~/planner-tilde`, start a planner for it and call cancelFleetPlanner. Expect state.runGit to have been called with first argument `expandHome("~/planner-tilde")` and args starting `["branch", "-D"]`, and never with a first argument starting with `~`. Before the fix the cwd is `~/planner-tilde`.

**Verify.** `npm run test:unit -- test/fleet-planner-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Very low: expandHome leaves absolute paths unchanged. A planner already stuck with a stored `~` path stays stuck; expanding planner.projectPath in cleanupPlanner as well would cover it, but is not required.

**Commit.** `fix(fleet-planning): A repository registered as ~/path leaves the planner in cleanup_pending forever`

## Dead code

### `fleet-planning-D1` · Delete the six exported Fleet*SourceInput types that nothing imports

- **Payoff:** medium (≈ −76 lines) · **Confidence:** high
- **Files:** `lib/fleet/sources.ts`
- **Find:** in `lib/fleet/sources.ts`, the line `export type FleetSourceInput =`
- **Symbol:** `FleetSourceInput`

**What is dead.** Delete the six exported Fleet*SourceInput types that nothing imports.

**Proof.** `rg "FleetTextSourceInput|FleetPipelineSourceInput|FleetBuilderSourceInput|FleetDispatchPlannerSourceInput|FleetDispatchIssueSourceInput|FleetSourceInput"` over the whole repo returns only their own declarations in sources.ts lines 115-189. All adapters take `input: unknown`. SavedWorkflow, DispatchRepo, IssueDispatch and PlanTask are referenced in this file only by these interfaces.

**Change.**

Delete lines 115-189 (FleetTextSourceInput, FleetPipelineSourceInput, FleetBuilderSourceInput, FleetDispatchPlannerSourceInput, FleetDispatchIssueSourceInput and the FleetSourceInput union). Delete line 9 (`import type { DispatchRepo, IssueDispatch, PlanTask } ...`) and change line 6 to `import type { BuilderDoc } from "../pipeline/builder-model";`.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** None at runtime (types only). Independent of the adapter removal above; if both are done, do this one first.

**Commit.** `chore(fleet-planning): Delete the six exported Fleet*SourceInput types that nothing imports`

## Simplifications

### `fleet-planning-S1` · Planner lifecycle repeats the same fail-and-clean block 8 times and the same detail return about 18 times

- **Payoff:** medium (≈ −65 lines) · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `export async function pollFleetPlanner(`
- **Symbol:** `pollFleetPlanner`

**Today.** The block `if (queuePlannerTerminal(runId, planner, "failed", X)) { await finalizePlannerCleanup(runId, { ...planner, state: "cleanup_pending", finalState: "failed", error: X }); }` appears at 1347, 1373, 1529, 1565, 1592, 1609, 1639 and 1699. `const detail = getFleetRunDetail(runId); return detail ? { run: detail } : { error: "failed to read fleet run" };` appears at 1154, 1392, 1403, 1422, 1448, 1471, 1475, 1482, 1486, 1506, 1514, 1518, 1544, 1548, 1574, 1600, 1647 and 1666.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Add two private functions in planner.ts. `async function failPlanner(runId: string, planner: PlannerSettings, error: string): Promise<void>` containing exactly the block above, and `function readPlannerRun(runId: string): { run: FleetRunDetailDto } | { error: string }` containing exactly the detail return. Replace the 8 blocks with `await failPlanner(...)`; in rejectIneligiblePlannerSession and rejectInvalidPlannerContract pass `{ ...planner, launchSettled: true }` and drop the local `rejected` object. Replace the listed detail returns with `return readPlannerRun(runId);`. Do not change the order of any check, any state write, the direct error returns at 1624 and 1707, or the last return at 1711-1712.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low: mechanical, no behaviour change, and covered by test/fleet-planner-runtime.test.ts. Apply it after the planner.ts bug fixes above, which touch the same functions.

**Commit.** `refactor(fleet-planning): Planner lifecycle repeats the same fail-and-clean block 8 times and the same detail return`
