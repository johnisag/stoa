# 10 · Fleet: FleetManagementView (single 5k-line React view)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-ui`
- **Scope:** Fleet: FleetManagementView (single 5k-line React view).
- **Tasks:** 2 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID            | Type | Severity | Title                                                                                                                | Lines removed |
| ------------- | ---- | -------- | -------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-ui-B2` | bug  | medium   | A refused "Cancel and clean" or "Clean worktrees" shows no error and can never succeed until the preview is reloaded |             0 |
| `fleet-ui-B3` | bug  | medium   | One failed background poll replaces the run page with an error and discards unsaved edits                            |             0 |

## Bug fixes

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
