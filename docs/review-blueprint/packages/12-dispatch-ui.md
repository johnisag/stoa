# 12 · Dispatch: API routes, client data, DispatchView, webhooks

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `dispatch-ui`
- **Scope:** Dispatch: API routes, client data, DispatchView, webhooks.
- **Tasks:** 3 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID               | Type | Severity | Title                                                                        | Lines removed |
| ---------------- | ---- | -------- | ---------------------------------------------------------------------------- | ------------: |
| `dispatch-ui-B4` | bug  | medium   | Dispatch "x ago" labels are wrong by the viewer's UTC offset                 |             0 |
| `dispatch-ui-B5` | bug  | medium   | A worker that fails to start is reported as "Dispatched"                     |             0 |
| `dispatch-ui-B6` | bug  | medium   | Approving a plan again after a mid-way failure files duplicate GitHub issues |             0 |

## Bug fixes

### `dispatch-ui-B4` · Dispatch "x ago" labels are wrong by the viewer's UTC offset

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/DispatchView/shared.ts`, `lib/sqlite-time.ts`, `test/agent-badges.test.ts`
- **Find:** in `components/views/DispatchView/shared.ts`, the line `export function timeAgo(iso: string | null | undefined): string {`
- **Symbol:** `timeAgo`

**Problem.** timeAgo calls `Date.parse(iso)`, but it is fed SQLite text such as "2026-01-02 10:00:00", which is UTC without a zone and is parsed as local time. The writers use datetime('now'): claimDispatch sets dispatched_at (lib/db/queries/dispatch.ts:477), verify_ran_at (:145), and the created_at defaults of issue_dispatches and repo_lessons. lib/sqlite-time.ts:1-19 documents this exact trap and exports the correct parser. Checked by running both expressions in Node 22 on a row stamped 2 hours ago: the current code gives an age of 4h in Europe/Athens and -3h in America/New_York; sqliteTimeToMs gives 2h in both and in UTC.

**Failure scenario.** A worker dispatched just now shows "dispatched 2h ago" for a user in Athens. One dispatched 2 hours ago shows "just now" for a user in New York. This affects the In flight board, the lessons dialog and the Fleet board cards.

**Change.**

Add `import { sqliteTimeToMs } from "@/lib/sqlite-time";` and replace the first three statements of timeAgo (lines 5-7) with `const t = sqliteTimeToMs(iso); if (t === null) return "";`. Values that contain a "T" (ISO strings from GitHub or toISOString) pass through unchanged. lib/sqlite-time.ts has no imports, so it is safe in client code.

**Regression test.** In test/agent-badges.test.ts (it already imports this module) or a new file: `vi.stubEnv("TZ", "Europe/Athens")`, take the instant 2 hours ago, and expect `timeAgo(iso.slice(0, 19).replace("T", " "))` to equal `timeAgo(iso)` and to be "2h ago"; call vi.unstubAllEnvs() afterwards. After the fix the result does not depend on the time zone, so the test is stable on all three CI systems.

**Verify.** `npm run test:unit -- test/agent-badges.test.ts` · `npx tsc --noEmit`

**Risk.** None beyond the new import.

**Commit.** `fix(dispatch-ui): Dispatch "x ago" labels are wrong by the viewer's UTC offset`

### `dispatch-ui-B5` · A worker that fails to start is reported as "Dispatched"

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/dispatch/dispatches/[id]/route.ts`, `app/api/dispatch/repos/[id]/open-issues/route.ts`, `components/views/DispatchView/Backlog.tsx`, `data/dispatch/queries.ts`
- **Find:** in `app/api/dispatch/dispatches/[id]/route.ts`, the line `if (action === "retry") {`
- **Symbol:** `POST`

**Problem.** dispatchOne catches every error, runs `updateDispatchStatus(db).run("failed", candidate.id)` and returns void (lib/dispatch/dispatcher.ts:202-227). This route and open-issues (lines 122-129) then return 200 with the failed row. The UI never looks at the status and shows a success toast: "Dispatched" (Backlog.tsx:351), "Re-dispatched" (InFlightBoard.tsx:71), "Dispatched #N" (OpenIssuesBrowser.tsx:44), "#N dispatched" (Backlog.tsx:123).

**Failure scenario.** A repo whose default branch is "master" is tracked with the form's default base branch "main". The user taps Approve, worktree creation throws and the row is marked failed, but the user sees a green "Dispatched" toast while the row disappears from the Backlog. Expected: an error message.

**Change.**

1. dispatches/[id]/route.ts, after `await dispatchOne(repo, row);`: `const updated = queries.getDispatch(db).get(id) as IssueDispatch; if (updated.status === "failed") { return NextResponse.json({ error: "The worker failed to start. Check the server log, then Retry it from In flight." }, { status: 500 }); } return NextResponse.json({ dispatch: updated });`. 2) open-issues/route.ts: inside `if (canDispatchExisting(row.status)) { ... }`, after dispatchOne, set `row = queries.getDispatch(db).get(row.id) as IssueDispatch;` and return the same 500 if `row.status === "failed"`; return `{ dispatch: row }` at the end. 3) data/dispatch/queries.ts: in useDispatchAction change `onSuccess: () => {` to `onSettled: () => {`, and in useTriageDispatch change `onSuccess: (_data, v) => {` to `onSettled: (_data, _error, v) => {`, so the lists refresh after a failure too. 4) issues/create must keep returning 200 because the GitHub issue already exists, and it already returns `dispatch`: change the useCreateIssue return type (line 253) to `{ issue: { number: number; url: string } | null; dispatch: IssueDispatch }`, and in NewIssueForm's onSuccess, when `disposition === "now" && d.dispatch.status === "failed"`, call toast.error(`${what} was created but its worker failed to start. Retry it from In flight.`) instead of the success toast. Leave the form reset as it is.

**Regression test.** New route test with an in-memory database and `@/lib/dispatch/dispatcher` mocked so that dispatchOne sets the row to 'failed': POST `{ "action": "approve" }` returns 500 with the message. With a mock that sets the row to 'dispatched' it returns 200 and the row.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. If another caller already claimed the row, its status is 'dispatched' and the response stays 200. The Verdict Inbox retry uses the same route and already shows the error text of a failed response.

**Commit.** `fix(dispatch-ui): A worker that fails to start is reported as "Dispatched"`

### `dispatch-ui-B6` · Approving a plan again after a mid-way failure files duplicate GitHub issues

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/dispatch/plan/[id]/approve/route.ts`, `components/views/DispatchView/PlanConsole.tsx`, `test/dispatch-create-route-source.test.ts`
- **Find:** in `app/api/dispatch/plan/[id]/approve/route.ts`, the line `const created: { number: number; title: string }[] = [];`
- **Symbol:** `POST`

**Problem.** The loop awaits createIssue for each task. If gh fails on task k, the error goes to the outer catch, which answers 500 "Failed to file the tasks" and drops the `created` list. cleanupPlanRun is not reached, so the plan stays valid. PlanConsole.doApprove (lines 143-150) shows a toast, keeps all drafts and re-enables Approve.

**Failure scenario.** A plan has 5 tasks and gh times out on the third. The user sees a generic error and clicks Approve again. Tasks 1 and 2 are filed as GitHub issues a second time with new dispatch rows, so an auto-mode repo runs two workers for each. Expected: only the tasks that were not filed are retried.

**Change.**

1. In the route wrap only the createIssue call: `let issue: { number: number; url: string }; try { issue = await createIssue({ ...same arguments... }); } catch (error) { console.error("plan approve: createIssue failed:", error); return NextResponse.json({ created, error: `Filed ${created.length} of ${tasks.length} tasks before gh failed. The rest are still here; approve again to retry.` }); }`. Do not call cleanupPlanRun on that path. 2) In PlanConsole.doApprove, right after the mutateAsync call: `if (res.error) { const filed = new Set(res.created.map((c: { title: string }) => c.title)); setDrafts((ds) => ds?.filter((d) => !filed.has(d.title.trim())) ?? null); toast.error(res.error); return; }`.

**Regression test.** Extend test/dispatch-create-route-source.test.ts, which already mocks createIssue, getPlanRun and cleanupPlanRun: add a GitHub repo, make getPlanRun return its repoId, and make createIssue resolve once and then reject. POST two valid tasks to the approve route. The body has one entry in `created` plus an `error`, exactly one dispatch row exists, and cleanupPlanRun was not called.

**Verify.** `npm run test:unit -- test/dispatch-create-route-source.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Two drafts with exactly the same title would both be dropped after a partial failure.

**Commit.** `fix(dispatch-ui): Approving a plan again after a mid-way failure files duplicate GitHub issues`
