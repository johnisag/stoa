# 10 · Fleet: FleetManagementView (single 5k-line React view)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-ui`
- **Scope:** Fleet: FleetManagementView (single 5k-line React view).
- **Tasks:** 1 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID            | Type | Severity | Title                                                                                     | Lines removed |
| ------------- | ---- | -------- | ----------------------------------------------------------------------------------------- | ------------: |
| `fleet-ui-B3` | bug  | medium   | One failed background poll replaces the run page with an error and discards unsaved edits |             0 |

## Bug fixes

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
