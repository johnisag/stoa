# 06 · Fleet: planner, sources, prompts, session profiles

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-planning`
- **Scope:** Fleet: planner, sources, prompts, session profiles.
- **Tasks:** 1 bug fixes · 1 dead-code removals · 1 simplifications · ≈ −141 lines

## Task index

| ID                  | Type      | Severity | Title                                                                                                     | Lines removed |
| ------------------- | --------- | -------- | --------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-planning-B5` | bug       | medium   | A repository registered as ~/path leaves the planner in cleanup_pending forever                           |             0 |
| `fleet-planning-D1` | dead-code | medium   | Delete the six exported Fleet*SourceInput types that nothing imports                                      |            76 |
| `fleet-planning-S1` | simplify  | medium   | Planner lifecycle repeats the same fail-and-clean block 8 times and the same detail return about 18 times |            65 |

## Bug fixes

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
