# 13 · Workflows: pipeline engine, generation, saved workflows, command layer

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `workflows-core`
- **Scope:** Workflows: pipeline engine, generation, saved workflows, command layer.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID                  | Type | Severity | Title                                                                                                                       | Lines removed |
| ------------------- | ---- | -------- | --------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `workflows-core-B7` | bug  | medium   | The "stuck run" limit counts the whole run, so a healthy run longer than about 3h20m is killed and its current work deleted |             0 |

## Bug fixes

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
