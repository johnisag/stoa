# 12 · Dispatch: API routes, client data, DispatchView, webhooks

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `dispatch-ui`
- **Scope:** Dispatch: API routes, client data, DispatchView, webhooks.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID               | Type | Severity | Title                                                                        | Lines removed |
| ---------------- | ---- | -------- | ---------------------------------------------------------------------------- | ------------: |
| `dispatch-ui-B6` | bug  | medium   | Approving a plan again after a mid-way failure files duplicate GitHub issues |             0 |

## Bug fixes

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
