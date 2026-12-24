# 10 · Fleet: FleetManagementView (single 5k-line React view)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-ui`
- **Scope:** Fleet: FleetManagementView (single 5k-line React view).
- **Tasks:** 3 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID            | Type | Severity | Title                                                                                                                | Lines removed |
| ------------- | ---- | -------- | -------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-ui-B1` | bug  | high     | Attention queue reports "Claim drift" for every task whose approved claim is a directory                             |             0 |
| `fleet-ui-B2` | bug  | medium   | A refused "Cancel and clean" or "Clean worktrees" shows no error and can never succeed until the preview is reloaded |             0 |
| `fleet-ui-B3` | bug  | medium   | One failed background poll replaces the run page with an error and discards unsaved edits                            |             0 |

## Bug fixes

### `fleet-ui-B1` · Attention queue reports "Claim drift" for every task whose approved claim is a directory

- **Severity:** high · **Confidence:** high
- **Files:** `components/views/FleetManagementView/index.tsx`, `test/fleet-management-view.test.tsx`
- **Find:** in `components/views/FleetManagementView/index.tsx`, the line `const addedClaims = task.actualFileClaims.filter(`
- **Symbol:** `buildFleetAttention`

**Problem.** The view compares approved claims and touched files by exact string: `const addedClaims = task.actualFileClaims.filter((claim) => !task.fileClaims.includes(claim));` and then pushes `claim-drift:${task.id}` with priority 4 and the text `N unapproved actual claim(s)`. The two lists hold different things. Approved claims are PATH PREFIXES: the planner prompt (lib/fleet/planner-plan.ts:85) says "Use repo-relative forward-slash path prefixes without globs for fileClaims." with the example `fileClaims: ["app/api/"]`, and lib/dispatch/claims.ts documents a claim as "a repo-relative PATH PREFIX". Actual claims are the touched FILE paths (lib/fleet/scheduler.ts writes `actual_file_claims_json` from `gitState.allTouchedPaths`). The server decides drift by prefix: `compareFleetPathClaims` (lib/fleet/git-state.ts:558-569) accepts `pathKey === claimKey || pathKey.startsWith(`${claimKey}/`)` and treats `*` as covering everything. A client-safe helper with that rule already exists: `fleetClaimsConflict` in lib/fleet/conflicts.ts, whose only import is the string-only lib/dispatch/claims.ts (already used in the browser by components/views/DispatchView/PlanConsole.tsx).

**Failure scenario.** The planner gives a task the claim `app/api` (the normal format). The worker edits `app/api/foo/route.ts`. The server accepts it and the task gets verified and merged. The Fleet run page still shows "Claim drift: <task>: 1 unapproved actual claim". These false items have priority 4, while failed or waiting tasks and workers get 10 and up, and only `attention.slice(0, 8)` is rendered. With 8 or more such tasks, the real "failed" and "waiting for operator" items are pushed out of the list. Expected: a file inside an approved directory is not drift.

**Change.**

1. Add `import { fleetClaimsConflict } from "@/lib/fleet/conflicts";` next to the other `@/lib/fleet/*` imports. 2) Replace only the filter at lines 473-475 with:

```ts
const addedClaims = task.actualFileClaims.filter(
  (path) => !fleetClaimsConflict(task.fileClaims, [path])
);
```

Leave the rest of the block unchanged. Do not import lib/fleet/git-state.ts here: it is server-only.

**Regression test.** Extend test/fleet-management-view.test.tsx: copy the setup of "distinguishes every documented attention category" (l.2383), but give the drifting task `fileClaims: ["src/fleet"]` and `actualFileClaims: ["src/fleet/view.tsx"]`. Assert that `attention-items` contains no text matching /unapproved actual claim/. The existing case (`fileClaims: []`, `actualFileClaims: ["src/unplanned.ts"]`) must still show "Claim drift"; it does, because an empty claim list never matches.

**Verify.** `npm run test:unit -- test/fleet-management-view.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. Real drift stays visible: tasks the server quarantined are pushed separately from `approvalPreview.tasks[].quarantinedForClaimApproval` (lines 427-450). test/fleet-client-imports.test.ts forbids server-only imports in this file; lib/fleet/conflicts.ts matches none of its patterns.

**Commit.** `fix(fleet-ui): Attention queue reports "Claim drift" for every task whose approved claim is a directory`

### `fleet-ui-B2` · A refused "Cancel and clean" or "Clean worktrees" shows no error and can never succeed until the preview is reloaded

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/FleetManagementView/index.tsx`, `test/fleet-management-view.test.tsx`
- **Find:** in `components/views/FleetManagementView/index.tsx`, the line `async function handleDestructiveAction() {`
- **Symbol:** `handleDestructiveAction`

**Problem.** The handler sends `previewDigest: preview.targetDigest` and its catch block holds only `// React Query owns the rendered error state.`. The dialog's `error` prop gets only `cancellationPreview.error?.message` or `cleanupPreview.error?.message`. `cancelRun.error` and `cleanupRun.error` are rendered only through `lifecycleError` (line 2672), which sits behind the modal overlay. On the server, `confirmFleetDestructiveAction` (lib/fleet/lifecycle.ts, about 1228-1262) answers 409 "destructive targets changed; refresh and confirm the new preview" when the digest differs. The digest covers active session ids and worktree state, so it changes when a worker or reviewer session starts or ends. Neither preview refreshes by itself: `useFleetCancellationPreview` and `useFleetCleanupPreview` (data/fleet/queries.ts:424-472) have no `refetchInterval`, and the mutations invalidate queries only in `onSuccess`.

**Failure scenario.** On a running run, open "Cancel and clean owned worktrees". A worker session finishes while the operator types the run id. Confirm returns 409: the spinner stops, the dialog shows nothing, and every further click sends the same stale digest and gets 409 again, while the agents keep running. Expected: the dialog shows the reason, loads the new target list and asks for confirmation again.

**Change.**

1. Replace the catch body in `handleDestructiveAction` with:

```ts
    } catch {
      // The server refuses a stale digest: load the new targets and ask again.
      setDestructiveConfirmation("");
      void (destructiveAction === "cancel-and-clean"
        ? cancellationPreview.refetch()
        : cleanupPreview.refetch());
    }
```

2. In the `error` prop of `<DestructiveFleetActionDialog>` put the mutation error first: `(cancelRun.error?.message ?? cancellationPreview.error?.message ?? null)` for cancel-and-clean and `(cleanupRun.error?.message ?? cleanupPreview.error?.message ?? null)` for cleanup. No other change is needed: the dialog renders `error` above the preview without disabling the confirm button, and `resetLifecycleErrors()` already clears old errors when the dialog opens and at the start of the handler.

**Regression test.** Extend test/fleet-management-view.test.tsx. Add hoisted `cancellationRefetch: vi.fn()` and `cancelError: null as Error | null`; return `refetch: state.cancellationRefetch` from the `useFleetCancellationPreview` mock (and a `refetch: vi.fn()` from `useFleetCleanupPreview`), and `error: state.cancelError` from `useCancelFleetRun`. Reuse the setup of "shows exact destructive-cancel impact and requires the typed run id" (l.1205) with `state.cancelMutation.mockRejectedValueOnce(new Error("destructive targets changed"))` and `state.cancelError` set. Type the run id, confirm, then assert: refetch was called, the dialog is still open, the confirmation input is empty, and the message is inside the dialog.

**Verify.** `npm run test:unit -- test/fleet-management-view.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. The current preview mocks have no `refetch`, so add it to both mocks or a rejected mutation will throw inside the catch. The operator must retype the run id after a refusal, which is what the server message asks for.

**Commit.** `fix(fleet-ui): A refused "Cancel and clean" or "Clean worktrees" shows no error and can never succeed unt`

### `fleet-ui-B3` · One failed background poll replaces the run page with an error and discards unsaved edits

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/FleetManagementView/index.tsx`, `test/fleet-management-view.test.tsx`
- **Find:** in `components/views/FleetManagementView/index.tsx`, the line `) : detail.isLoading ? (`
- **Symbol:** `FleetManagementView`

**Problem.** The render order is `detail.isLoading ? ... : detail.isError ? (<error/>) : detail.data ? (<RunDetail .../>) : null`. When a refetch fails, React Query keeps the old `data` and sets `status: "error"`, so `isError` is true while valid data exists. `useFleetRunQuery` polls every 5 s (`refetchInterval: 5000`) and the default is 2 retries (lib/query-client.ts), so an outage of a few seconds is enough. RunDetail then unmounts, and all of its text lives in local state (`planText`, `artifactTitle`, `artifactBody`, approval edits).

**Failure scenario.** The operator is editing "Fleet plan input" or a critic finding when Stoa restarts or the VPN drops for a few seconds. The page is replaced by an error line. The next successful poll mounts a new RunDetail filled with the server text, and everything typed is lost. Expected: a failed refresh keeps showing the last known run.

**Change.**

Change line 5090 from `) : detail.isError ? (` to `) : detail.isError && !detail.data ? (`. Nothing else changes: the error screen still appears when the run never loaded.

**Regression test.** Extend test/fleet-management-view.test.tsx. Add hoisted `detailError: null as Error | null` (reset it in beforeEach) and return `isError: state.detailError !== null, error: state.detailError` from the `useFleetRunQuery` mock. Use a draft run so the plan field is editable, type into "Fleet plan input", set `state.detailError = new Error("offline")`, rerender, and assert the typed value is still in the field.

**Verify.** `npm run test:unit -- test/fleet-management-view.test.tsx` · `npx tsc --noEmit`

**Risk.** During an outage the page shows the last known state instead of the run query's error text. Actions still report their own errors.

**Commit.** `fix(fleet-ui): One failed background poll replaces the run page with an error and discards unsaved edits`
