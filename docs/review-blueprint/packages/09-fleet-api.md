# 09 · Fleet: API routes, client data hooks, DB queries, Fleet board

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md). Read "Rules for implementers" in the README before starting. Delete this file when all of its tasks are done.

- **Package key:** `fleet-api`
- **Scope:** The Fleet HTTP routes in `app/api/fleet/`, the client hooks in `data/fleet/` and `data/fleet-board/`, the Fleet SQL and schema helpers in `lib/db/`, and the Fleet board and nav components.
- **Tasks:** 3 bug fixes · 1 dead-code removals · 3 simplifications · ≈ −303 lines

## Task index

| ID             | Type      | Severity | Title                                                                               | Lines removed |
| -------------- | --------- | -------- | ----------------------------------------------------------------------------------- | ------------: |
| `fleet-api-B1` | bug       | medium   | Merge, authorize and retry POSTs hold the request open until verification ends      |             0 |
| `fleet-api-B2` | bug       | medium   | Superseded worker attempts and stale rendered status keep a run flagged "Needs you" |             0 |
| `fleet-api-B3` | bug       | medium   | "Plan automatically" ignores the run's own planner task cap                         |             0 |
| `fleet-api-D1` | dead-code | medium   | NavIconButton label mode, footer variant, count badge and tooltip hint              |           115 |
| `fleet-api-S1` | simplify  | medium   | Use the server's response types instead of three hand-written copies                |            80 |
| `fleet-api-S2` | simplify  | medium   | Seven mutation hooks repeat the two helpers in the same file                        |            58 |
| `fleet-api-S3` | simplify  | medium   | Fleet schema helpers copy hasTable/hasColumn and hand-roll nested transactions      |            50 |

## Bug fixes

### `fleet-api-B1` · Merge, authorize and retry POSTs hold the request open until verification ends

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/fleet/runs/[id]/merge/route.ts`, `app/api/fleet/runs/[id]/merge/authorize/route.ts`, `app/api/fleet/runs/[id]/merge/retry/route.ts`, `test/fleet-merge-authorize-route.test.ts`, `test/fleet-merge-retry-route.test.ts`, `test/fleet-recovery-routes.test.ts`
- **Find:** in `app/api/fleet/runs/[id]/merge/route.ts`, the line `await reconcileFleetMerges({}, id);`
- **Find:** in `app/api/fleet/runs/[id]/merge/authorize/route.ts`, the line `await reconcileFleetMerges({}, id);`
- **Find:** in `app/api/fleet/runs/[id]/merge/retry/route.ts`, the line `await reconcileFleetMerges({}, id);`

**Problem.** The three routes record a durable request and then run `await reconcileFleetMerges({}, id);` before they answer 202. One reconcile step does the git merge and awaits the repository's verify command, which may run for up to 10 minutes by default. The wait is not needed: `server.ts` already runs `reconcileFleetMerges()` every 5 seconds as its merge tick.

**Failure scenario.** The operator clicks "Stage for local fast-forward", "Retry final verification" or "Authorize GitHub landing" in a repository whose verify command takes some minutes. The POST stays pending that long. A phone browser or a tunnel used by `stoa share` cuts the silent request, and the UI shows "Failed to request Fleet merge" although the server recorded the request and keeps merging. Expected: 202 as soon as the request is recorded; the UI polls the merge status every 5 seconds.

**Change.**

1. In each of the three route files replace the one line `await reconcileFleetMerges({}, id);` with the block below.
2. Leave the `return NextResponse.json(getFleetMergeStatus(id), { status: 202 });` line after it unchanged. Do not delete the reconcile call: tests assert it, and it lets this run start while the merge tick is busy with another run.

```ts
// Start the merge now, but do not hold the request: verification can run for
// minutes. The server's merge tick continues it and the client polls.
void reconcileFleetMerges({}, id).catch((error) =>
  console.error("[fleet] merge reconcile failed:", error)
);
```

**Regression test.** In `test/fleet-merge-authorize-route.test.ts` and in `test/fleet-merge-retry-route.test.ts` add a test "answers 202 without waiting for the landing to finish":

```ts
it("answers 202 without waiting for the landing to finish", async () => {
  state.reconcile.mockImplementationOnce(() => new Promise<number>(() => {}));
  const response = await POST(request(exact), {
    params: Promise.resolve({ id: "run-1" }),
  });
  expect(response.status).toBe(202);
});
```

In `test/fleet-recovery-routes.test.ts` add a test "answers 202 without waiting for the merge to finish". Start it with `mocks.requestFleetMerge.mockResolvedValueOnce({ requested: true });`, `mocks.reconcileFleetMerges.mockReturnValueOnce(new Promise(() => {}));` and `mocks.getFleetMergeStatus.mockReturnValueOnce({ readiness: {} });`, send the same request as the test "does not dispatch merge reconciliation after recovery refusal", and expect status 202. All three tests time out before the change.

**Verify.** `npm run test:unit -- test/fleet-merge-authorize-route.test.ts test/fleet-merge-retry-route.test.ts test/fleet-recovery-routes.test.ts`

**Risk.** The JSON in the 202 now shows the state right after the request, not after one merge step; the client caches it and then polls. The in-process lock and the database claim in `lib/fleet/merge-runtime.ts` already stop two reconcilers from doing the same work; do not change that file.

**Commit.** `fix(fleet): answer merge requests before verification finishes`

### `fleet-api-B2` · Superseded worker attempts and stale rendered status keep a run flagged "Needs you"

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/db/queries/fleet.ts`, `lib/fleet/engine.ts`, `test/fleet-service.test.ts`
- **Find:** in `lib/db/queries/fleet.ts`, the line `w.status IN ('waiting_for_operator', 'failed', 'dead', 'cleanup_pending') OR`
- **Find:** in `lib/fleet/engine.ts`, the line `const workerAttention = attentionActive`

**Problem.** The attention count adds one for every worker row in a bad state. Every attempt of a task inserts a new `fleet_workers` row, and neither the automatic spawn retry nor the operator's Retry changes the old row, so it stays `failed` or `dead`. Also, `rendered_status` and `rendered_status_error` are written only while a worker runs and are never cleared, so a completed worker can keep `waiting`. Both rows count until the whole run ends.

**Failure scenario.** Attempt 1 of a task fails to start. Stoa retries and attempt 2 works. The run still shows "Needs you", sorts first, and adds 1 to the board count, the phone badge and the Verdict Inbox banner until the run ends. No control clears it. Expected: only the newest attempt of a task counts, and rendered status counts only while the worker is running.

**Change.**

1. In `lib/db/queries/fleet.ts`, in the `listFleetRuns` query, replace the whole `(SELECT COUNT(*) FROM fleet_workers w ... )` subquery that contains the Find line with the SQL below. Do not touch the other subquery that computes `worker_count`.
2. In `lib/fleet/engine.ts`, in `composeFleetRunDetail`, replace the whole `workerAttention` statement with the TypeScript below.

```sql
            (SELECT COUNT(*) FROM fleet_workers w
             WHERE w.fleet_run_id = r.id AND NOT EXISTS (
               SELECT 1 FROM fleet_workers newer
               WHERE newer.fleet_run_id = w.fleet_run_id
                 AND newer.task_id = w.task_id
                 AND newer.attempt > w.attempt
             ) AND (
               w.status IN ('waiting_for_operator', 'failed', 'dead', 'cleanup_pending') OR
               (w.status = 'running' AND (
                 w.rendered_status IN ('waiting', 'error', 'dead') OR
                 w.rendered_status_error IS NOT NULL
               ))
             ))
```

```ts
const workerAttention = attentionActive
  ? input.workers.filter(
      (worker) =>
        // Only the newest attempt of a task can need the operator.
        !input.workers.some(
          (newer) =>
            newer.task_id != null &&
            newer.task_id === worker.task_id &&
            newer.attempt > worker.attempt
        ) &&
        (["waiting_for_operator", "failed", "dead", "cleanup_pending"].includes(
          worker.status
        ) ||
          (worker.status === "running" &&
            ((worker.rendered_status != null &&
              ["waiting", "error", "dead"].includes(worker.rendered_status)) ||
              worker.rendered_status_error != null)))
    ).length
  : 0;
```

**Regression test.** In `test/fleet-service.test.ts`, in the describe block "Fleet list attention and readiness presentation", add a test "ignores superseded worker attempts and stale rendered status". Create a draft run exactly like the test "summarizes one run plus each task and worker that needs attention" does and take `runId` and `taskId` from it. Set the run to `status = 'running', approval_state = 'approved'` and the task to `status = 'running', current_attempt = 2`. Insert two rows into `fleet_workers (id, fleet_run_id, task_id, status, provider, attempt)`: `superseded-worker` with status `failed` and attempt 1, and `current-worker` with status `running` and attempt 2. Expect `attentionCount` 0 from `listFleetRuns().find((run) => run.id === runId)` and from `getFleetRunDetail(runId)?.run.attentionCount`. Then set `current-worker` to `status = 'completed', rendered_status = 'waiting'` and expect 0 from both again. The test fails before the change (both report 1, then 2).

**Verify.** `npm run test:unit -- test/fleet-service.test.ts test/fleet-queries.test.ts test/fleet-engine.test.ts`

**Risk.** A failed or waiting newest attempt must still count: the existing test that expects 3 must stay green unchanged.

**Commit.** `fix(fleet): count only the newest worker attempt as attention`

### `fleet-api-B3` · "Plan automatically" ignores the run's own planner task cap

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/fleet/planner.ts`, `test/fleet-planner-runtime.test.ts`
- **Find:** in `lib/fleet/planner.ts`, the line `const taskCap = normalizeFleetPlannerTaskCap(input.taskCap);`

**Problem.** The "Plan automatically" button sends no task cap, so `startFleetPlanner` falls back to the default of 8. The automatic path in `lib/fleet/automation.ts` passes `parsed.policy.plannerTaskCap`, the value the operator chose in the create form.

**Failure scenario.** The operator creates a run with "Planner task cap" 25. The first automatic plan uses 25. The planner fails, or the operator wants another plan, and clicks "Plan automatically". The planner is now told "at most 8", and a larger answer is rejected with "planner exceeded the 8-task cap". Expected: the run's cap of 25.

**Change.**

1. In `lib/fleet/planner.ts`, in `startFleetPlanner`, replace the Find line with the code below. `parsed` is already in scope there: it is the validated automation policy of this run.

```ts
const taskCap = normalizeFleetPlannerTaskCap(
  input.taskCap ?? parsed.policy.plannerTaskCap
);
```

**Regression test.** In `test/fleet-planner-runtime.test.ts`, in the describe block "Fleet planner lifecycle", add:

```ts
it("uses the run's own planner task cap when the request names none", async () => {
  const created = createDraftFleetRun({
    name: "Capped plan",
    goal: "Split the work",
    repoId: "planner-repo",
    provider: "codex",
    automationPolicy: { plannerTaskCap: 12 },
  });
  if ("error" in created) throw new Error(created.error);
  const started = await startFleetPlanner(created.run.run.id);
  if ("error" in started) throw new Error(started.error);
  expect(state.spawn.mock.calls[0]?.[0].task).toContain("at most 12");
});
```

It fails before the change because the prompt says "at most 8".

**Verify.** `npm run test:unit -- test/fleet-planner-runtime.test.ts`

**Risk.** An explicit `taskCap` still wins, so the existing test that passes 80 and expects "at most 40" stays green. Runs without a chosen cap have 8 in their policy, as before.

**Commit.** `fix(fleet): honour the run's planner task cap on manual planning`

## Dead code

### `fleet-api-D1` · NavIconButton label mode, footer variant, count badge and tooltip hint

- **Payoff:** medium (≈ −115 lines) · **Confidence:** high
- **Files:** `components/nav/fleet-nav.tsx`, `components/views/WorkflowsView/index.tsx`, `components/views/DispatchView/index.tsx`, `components/views/VerdictInboxView/index.tsx`, `components/views/FleetBoardView/index.tsx`, `test/fleet-nav.test.ts`, `test/fleet-board-runs.test.tsx`
- **Find:** in `components/nav/fleet-nav.tsx`, the line `export function NavIconButton({`
- **Find:** in `components/nav/fleet-nav.tsx`, the line `export function CountBadge({ count }: { count: number }) {`
- **Find:** in `test/fleet-nav.test.ts`, the line `it("entries with keyboard-shortcut tooltip hints have the expected chords", () => {`

**What is dead.** The props `showLabel`, `count`, `variant="footer"` and `tooltipSide` other than "bottom", the `CountBadge` component, and `FleetNavEntry.tooltipHint`. They served a removed chatbox button and a removed footer.

**Proof.** `rg -n "NavIconButton"` finds 12 production calls, three in each of the four views; every one passes only `entry`, `onClick`, `variant="header"` and `tooltipSide="bottom"`. `rg -n "\bCountBadge\b|showLabel"` finds only `components/nav/fleet-nav.tsx`. `rg -n "tooltipHint"` finds only that file and `test/fleet-nav.test.ts`; its one holder, `quick-switch`, is never passed to `NavIconButton`.

**Change.**

1. In `components/nav/fleet-nav.tsx` delete `CountBadge` with its doc comment, and replace `NavIconButton` with its doc comment by the code below.
2. In the same file delete the `tooltipHint?: string;` property and its doc comment from `FleetNavEntry`, and the `tooltipHint` line from the `quick-switch` entry.
3. In the four view files delete the `variant="header"` and `tooltipSide="bottom"` lines from every `<NavIconButton` element (12 elements). If one passes any other prop, STOP and report. Do not touch `variant` on `<Button` elements.
4. In `test/fleet-board-runs.test.tsx` delete the `variant="header"` line from the one `<NavIconButton` element.
5. In `test/fleet-nav.test.ts` delete the whole test "entries with keyboard-shortcut tooltip hints have the expected chords".

```tsx
/** One {@link FleetNavEntry} as a tooltipped icon button in a view's title bar. */
export function NavIconButton({
  entry,
  onClick,
}: {
  entry: FleetNavEntry;
  onClick: () => void;
}) {
  const Icon = entry.icon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={entry.ariaLabel}
          onClick={onClick}
          // UI-007: a 44 px phone hit area, back to the 32 px desktop icon row.
          className="h-11 w-11 md:h-8 md:w-8"
        >
          <Icon className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <p>{entry.label}</p>
      </TooltipContent>
    </Tooltip>
  );
}
```

**Verify.** `rg -n "\bCountBadge\b|tooltipHint|showLabel|tooltipSide" components test` prints nothing · `npx tsc --noEmit` · `npm run test:unit -- test/fleet-nav.test.ts test/fleet-board-runs.test.tsx test/fleet-board-view.test.tsx test/verdict-inbox-view.test.tsx`

**Risk.** The 12 buttons look and behave the same. Keep the class tokens `h-11 w-11 md:h-8 md:w-8` and the accessible names: a test pins them. Do not change ids, labels or icons in `FLEET_NAV`.

**Commit.** `chore(nav): remove unused NavIconButton modes`

## Simplifications

### `fleet-api-S1` · Use the server's response types instead of three hand-written copies

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `data/fleet/queries.ts`, `test/fleet-management-view.test.tsx`
- **Find:** in `data/fleet/queries.ts`, the line `export interface FleetMergeStatusDto {`
- **Find:** in `test/fleet-management-view.test.tsx`, the line `import type { FleetMergeStatusDto } from "@/data/fleet/queries";`

**Today.** `data/fleet/queries.ts` re-declares `FleetAnalytics`, `FleetCleanupPreview` and `FleetMergeStatus` by hand (about 100 lines). The copies have drifted: they miss token budgets, `expectedBaseSha` and `expectedTaskHeadSha`, and mark fields optional that the server always sends.

**Simpler.** Import the server types with `import type` and keep only a small alias for the cleanup preview, because its GET route adds `impact`.

**Why behavior is unchanged.** `import type` is erased at build time, so no server code reaches the browser. The boundary test `test/fleet-client-imports.test.ts` does not forbid these three modules, and other files in `data/` already use type-only imports from server modules.

**Change.**

1. In `data/fleet/queries.ts` add these imports below the import from `@/lib/fleet/approval-control-types`:

```ts
import type { FleetAnalytics } from "@/lib/fleet/analytics";
import type { FleetCleanupPreview as FleetCleanupPreviewBase } from "@/lib/fleet/lifecycle";
import type { FleetMergeStatus } from "@/lib/fleet/merge-runtime";
```

2. Replace the whole `interface FleetCleanupPreview { ... }` with:

```ts
type FleetCleanupPreview = FleetCleanupPreviewBase & {
  impact: FleetDestructiveActionPreview;
};
```

3. Delete the whole interfaces `FleetAnalyticsDto` and `FleetMergeStatusDto`. Change `as FleetAnalyticsDto` to `as FleetAnalytics` (in `useFleetAnalyticsQuery`) and `as FleetMergeStatusDto` to `as FleetMergeStatus` (in `useFleetMergeStatus` and `useFleetMergeMutation`).
4. In `test/fleet-management-view.test.tsx` change the Find line to `import type { FleetMergeStatus } from "@/lib/fleet/merge-runtime";` and `null as FleetMergeStatusDto | null` to `null as FleetMergeStatus | null`.
5. In the same test file complete the three `state.mergeStatus = {` fixtures:
   - In the operation of each fixture add `expectedBaseSha: baseSha,` and `expectedTaskHeadSha: null,`. In the two operations with `state: "failed"` also add `resultHeadSha: null,`.
   - In the `retry` objects whose `action` is `null` and `"retry_final_verification"` add `target: null, targetRef: null, requiredTargetSha: null, integrationHeadSha: null, instructions: null,`. The `retry` with action `"retry_landing"` already has these fields.

**Verify.** `rg -n "FleetMergeStatusDto|FleetAnalyticsDto" data components test` prints nothing · `npx tsc --noEmit` · `npm run test:unit -- test/fleet-client-imports.test.ts test/fleet-lifecycle-queries.test.tsx test/fleet-management-view.test.tsx`

**Risk.** Always write `import type`: a value import from these modules would pull the database into the browser bundle.

**Commit.** `refactor(fleet): reuse server response types in client hooks`

### `fleet-api-S2` · Seven mutation hooks repeat the two helpers in the same file

- **Payoff:** medium (≈ −58 lines) · **Confidence:** high
- **Files:** `data/fleet/queries.ts`
- **Find:** in `data/fleet/queries.ts`, the line `function useFleetAction<TInput>(runId: string | null, action: string) {`

**Today.** `useFleetRunMutation` already provides `retry: 0` and the cache update after success. `useCreateFleetRun`, `useImportFleetRun`, `useStartFleetPlan` and `useCompleteFleetWorker` write the same options by hand. `useIngestFleetPlan`, `useApproveFleetPlan` and `useAttachFleetArtifact` are copies of `useFleetAction` with another path segment and error text.

**Simpler.** Three hooks become one call to `useFleetAction`, which gets an optional fallback error text. Four hooks become one call to `useFleetRunMutation`.

**Why behavior is unchanged.** URLs, methods, bodies, headers, error texts and exported names stay the same. The extra `invalidateQueries` on `fleetKeys.run(runId)` in `useCompleteFleetWorker` is redundant: `fleetKeys.runs()` is a prefix of that key and invalidation matches by prefix.

**Change.**

1. Give `useFleetAction` a third parameter with the signature below, and change the `throw` for a failed response in it to `throw new Error(data.error || fallbackError)`. Change nothing else in it.

```ts
function useFleetAction<TInput>(
  runId: string | null,
  action: string,
  fallbackError = `Failed to ${action} fleet run`
) {
```

2. Replace the bodies of three hooks:

```ts
export function useIngestFleetPlan(runId: string | null) {
  return useFleetAction<IngestFleetPlanInput>(
    runId,
    "plan",
    "Failed to ingest fleet plan"
  );
}

export function useApproveFleetPlan(runId: string | null) {
  return useFleetAction<ApproveFleetPlanInput>(
    runId,
    "approve",
    "Failed to approve fleet plan"
  );
}

export function useAttachFleetArtifact(runId: string | null) {
  return useFleetAction<AttachFleetArtifactInput>(
    runId,
    "artifacts",
    "Failed to attach finding"
  );
}
```

3. Rewrite `useCreateFleetRun` like this:

```ts
export function useCreateFleetRun() {
  return useFleetRunMutation(async (input: CreateFleetRunInput) => {
    const res = await fetch("/api/fleet/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to create fleet run");
    return data as FleetRunDetailDto;
  });
}
```

4. Do the same to `useImportFleetRun` (parameter `input: ImportFleetRunInput`), `useStartFleetPlan` (parameter `input: { runId: string; taskCap?: number }`) and `useCompleteFleetWorker` (parameter `workerId: string`): call `useFleetRunMutation` with the function that is now the hook's `mutationFn`, statement for statement, and delete the hook's `useQueryClient`, `retry` and `onSuccess`. Keep the "No fleet run selected" check and the current `body:` line of `useCompleteFleetWorker` exactly as they are in the file.

**Verify.** `npm run test:unit -- test/fleet-create-query.test.tsx test/fleet-lifecycle-queries.test.tsx test/fleet-management-view.test.tsx` (unchanged) · `npx tsc --noEmit`

**Risk.** Do not touch `useArchiveFleetRun`, `useRequestFleetCleanup`, `useFleetApprovalControl`, `useFleetMergeMutation` or `useFleetOperatorAction`: their success handling is different.

**Commit.** `refactor(fleet): reuse the run mutation helpers`

### `fleet-api-S3` · Fleet schema helpers copy hasTable/hasColumn and hand-roll nested transactions

- **Payoff:** medium (≈ −50 lines) · **Confidence:** high
- **Files:** `lib/db/session-launch-profile-schema.ts`, `lib/db/fleet-session-ownership-schema.ts`, `lib/db/fleet-merge-provenance-schema.ts`, `lib/db/fleet-session-role-schema.ts`
- **Find:** in `lib/db/session-launch-profile-schema.ts`, the line `function hasTable(db: Database.Database, table: string): boolean {`
- **Find:** in `lib/db/fleet-session-ownership-schema.ts`, the line `export function ensureFleetSessionOwnershipSchema(db: Database.Database): void {`
- **Find:** in `lib/db/fleet-merge-provenance-schema.ts`, the line `export function ensureFleetMergeProvenanceSchema(db: Database.Database): void {`
- **Find:** in `lib/db/fleet-session-role-schema.ts`, the line `else db.transaction(run).immediate();`

**Today.** Three Fleet schema files contain private copies of `hasTable` (two also of `hasColumn`) that are identical to those in `lib/db/session-launch-profile-schema.ts`. Each also branches on `db.inTransaction` by hand.

**Simpler.** Import the two functions from `./session-launch-profile-schema`, which the role file already imports from, and always call `db.transaction(...).immediate()`.

**Why behavior is unchanged.** The helper bodies are identical. better-sqlite3's transaction wrapper checks `db.inTransaction` itself: inside an open transaction it uses a savepoint, and on an error it rolls back to it and rethrows, so the outer transaction still fails. `test/fleet-migrations.test.ts` covers install and replay of these helpers.

**Change.**

1. In `lib/db/session-launch-profile-schema.ts` add `export` in front of `function hasTable` and `function hasColumn`. Change nothing else there.
2. In `lib/db/fleet-session-ownership-schema.ts` and `lib/db/fleet-merge-provenance-schema.ts` delete the local `hasTable` and `hasColumn`, add `import { hasColumn, hasTable } from "./session-launch-profile-schema";`, and reduce the body of the exported `ensure...` function to its last statement, `db.transaction(() => install...(db)).immediate();`.
3. In `lib/db/fleet-session-role-schema.ts` delete the local `hasTable`, add `hasTable` to the existing import from `./session-launch-profile-schema`, and replace the two lines `if (db.inTransaction) run();` and `else db.transaction(run).immediate();` with `db.transaction(run).immediate();`. Keep `hasColumns`.

**Verify.** `rg -n "inTransaction" lib/db/fleet-session-ownership-schema.ts lib/db/fleet-merge-provenance-schema.ts lib/db/fleet-session-role-schema.ts` prints nothing · `npm run test:unit -- test/fleet-migrations.test.ts test/fleet-queries.test.ts test/fleet-service.test.ts` (unchanged) · `npx tsc --noEmit`

**Risk.** Do not change any SQL text, trigger, index or entry in `lib/db/migrations.ts` or `lib/db/schema.ts`.

**Commit.** `refactor(db): share schema probes in Fleet schema helpers`

## Deferred — needs a human decision (do not implement)

- `POST /api/fleet/runs/[id]/supervisor` with its parser and append code in `lib/fleet/supervisor.ts` (≈ −650 lines with tests): nothing in the repository has called it since #463 removed the managed supervisor, and nothing reads its artifacts back. But it is an admin HTTP API for external advisers, and the #463 commit message says that live APIs and advisory supervision are preserved, so a human must decide whether to drop it.
