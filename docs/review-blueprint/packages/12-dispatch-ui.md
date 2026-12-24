# 12 · Dispatch: API routes, client data, DispatchView, webhooks

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `dispatch-ui`
- **Scope:** Dispatch: API routes, client data, DispatchView, webhooks.
- **Tasks:** 6 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −0 lines

## Task index

| ID               | Type | Severity | Title                                                                                                               | Lines removed |
| ---------------- | ---- | -------- | ------------------------------------------------------------------------------------------------------------------- | ------------: |
| `dispatch-ui-B1` | bug  | high     | Switching Dispatch tabs or opening Help throws away a running plan and orphans the planner                          |             0 |
| `dispatch-ui-B2` | bug  | high     | GitHub cannot reach the webhook intake on a token-protected server: the auth gate answers 401 before the HMAC check |             0 |
| `dispatch-ui-B3` | bug  | high     | Every In flight and Backlog action (approve, cancel, retry, dismiss, re-check, merge) returns 403 from a phone      |             0 |
| `dispatch-ui-B4` | bug  | medium   | Dispatch "x ago" labels are wrong by the viewer's UTC offset                                                        |             0 |
| `dispatch-ui-B5` | bug  | medium   | A worker that fails to start is reported as "Dispatched"                                                            |             0 |
| `dispatch-ui-B6` | bug  | medium   | Approving a plan again after a mid-way failure files duplicate GitHub issues                                        |             0 |

## Bug fixes

### `dispatch-ui-B1` · Switching Dispatch tabs or opening Help throws away a running plan and orphans the planner

- **Severity:** high · **Confidence:** high
- **Files:** `components/views/DispatchView/index.tsx`, `components/views/DispatchView/PlanConsole.tsx`
- **Find:** in `components/views/DispatchView/index.tsx`, the line `<div className="flex-1 overflow-y-auto px-4 pb-4">`
- **Symbol:** `DispatchView`

**Problem.** `{tab === "plan" && <PlanConsole open={true} />}` sits inside `showHelp ? <DispatchHelp/> : <>...</>`, so changing tab or opening Help unmounts PlanConsole. PlanConsole keeps `spec`, `planId` and `drafts` in useState (PlanConsole.tsx:74-78) and nothing else stores the plan id. The planner session and its `plan-...` worktree are reclaimed only by the approve and DELETE plan routes, both of which need that id; the orphan sweep covers surveys only. DispatchView itself stays mounted when its pane tab is hidden (lib/panes.ts:52-54), so this inner unmount is the only place the state is lost.

**Failure scenario.** The user clicks Propose partition, the planner runs for minutes, the user taps "In flight" (or the ? button) and comes back to Plan. The form is blank, the plan id and any edited drafts are gone, and the planner session and worktree keep running with no way to read, approve or cancel them. Expected: the plan is still there.

**Change.**

Keep PlanConsole mounted and hide it with CSS. Replace the contents of the scroll container (lines 123-132) with: `{showHelp && <DispatchHelp onClose={() => setShowHelp(false)} />}` then `<div className={showHelp || tab !== "plan" ? "hidden" : undefined}><PlanConsole open={true} /></div>` then `{!showHelp && (<>{tab === "allocation" && <AllocationConsole open={true} />}{tab === "backlog" && <Backlog open={true} />}{tab === "board" && <InFlightBoard open={true} />}</>)}`. No other file changes.

**Regression test.** New jsdom test (`// @vitest-environment jsdom`, same pattern as test/workflow-build-home.test.tsx) that mocks `@/data/dispatch/queries` and the AllocationConsole, Backlog, InFlightBoard and DispatchHelp modules. Render DispatchView, click the "Plan" tab (role=tab), type into the spec textarea, click "Backlog", click "Plan" again, then toggle "How Dispatch works" on and off. The textarea must still hold the typed text.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. PlanConsole's repos query now also runs on the other Dispatch tabs, but it shares its cache key with the panels that already run it. The plan poll continuing in the background is the desired behaviour.

**Commit.** `fix(dispatch-ui): Switching Dispatch tabs or opening Help throws away a running plan and orphans the planner`

### `dispatch-ui-B2` · GitHub cannot reach the webhook intake on a token-protected server: the auth gate answers 401 before the HMAC check

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/webhooks/intake/route.ts`, `server.ts`, `lib/fleet/http.ts`, `docs/api.md`, `docs/v3/architecture.md`, `test/webhook-intake.test.ts`
- **Find:** in `app/api/webhooks/intake/route.ts`, the line `export async function POST(request: NextRequest) {`
- **Symbol:** `POST`

**Problem.** The route header calls it a "Public webhook receiver" and WebhookIntakePanel tells users to paste its URL as GitHub's Payload URL. server.ts:200-203 exempts only `/api/fleet/capabilities/action` from the gate (`if (AUTH_ENABLED && !isFleetCapabilityAction)`). Everything else goes through decideHttpAuth, which answers 401 HTML to an untrusted address without a Bearer token or cookie, and turns `?token=` into a 302 redirect. GitHub can send neither. Token auth is on by default (lib/auth.ts:33-45; off only with STOA_AUTH=off). `stoa share` refuses to run unless STOA_REQUIRE_AUTH=1, so tunnelled traffic is not trusted either. `git log -S"webhooks/intake" -- server.ts lib/auth.ts` is empty, so the exemption was never there.

**Failure scenario.** The user sets STOA_WEBHOOK_SECRET, exposes Stoa with `stoa share` or a LAN/Tailscale address, and configures the GitHub webhook as the panel says. Every delivery gets 401 from server.ts and no task is ever recorded. Expected: the request reaches the route, which authenticates itself (503 without a secret, 401 on a bad HMAC, 60 requests per minute).

**Change.**

1. server.ts, after the isFleetCapabilityAction constant (line 202): `const isWebhookIntake = (req.method || "GET").toUpperCase() === "POST" && parsedUrl.pathname === "/api/webhooks/intake";` and change line 203 to `if (AUTH_ENABLED && !isFleetCapabilityAction && !isWebhookIntake) {`. 2) The route now accepts anonymous callers, but `request.text()` buffers the whole body before the 64 KB check, so cap it while reading. In lib/fleet/http.ts move the content-length check and the stream loop of readCappedJsonBody into an exported `readCappedText(request: Request, maxBytes: number): Promise<{ text: string } | { error: string; status: number }>` that returns `{ text: "" }` when there is no body, and let readCappedJsonBody call it and JSON.parse the text (an empty string still yields the same 400 "Invalid JSON body"). 3) In the intake route move the secret check (lines 73-80) above the body read, and replace lines 54-71 with a try/catch that calls `readCappedText(request, MAX_BODY_BYTES)`, returns its error/status if present, otherwise sets rawBody = read.text; keep the existing 400 in the catch. 4) Add the webhook intake to the exemption sentence in docs/api.md:12-13 and docs/v3/architecture.md:433-434. server.ts is not listed in security/surface-pins.json, so no re-pin is needed.

**Regression test.** a) Source assertion that server.ts exempts the path: read server.ts and expect it to contain `parsedUrl.pathname === "/api/webhooks/intake"` and `!isWebhookIntake` (precedent: test/internal-session-route-guards.test.ts:232 reads server.ts). b) test/webhook-intake.test.ts: a signed body larger than 64 KB returns 413. The existing tests build real Request objects, so the streamed read works with them.

**Verify.** `npm run test:unit -- test/webhook-intake.test.ts` · `npx tsc --noEmit`

**Risk.** Security-sensitive: keep the exact path and POST-only match. The route fails closed without a secret. Land after the label-filter finding. The rate-limit bucket is per IP and shared with web-fetch and the Fleet capability action, so behind a tunnel anonymous requests can use up the loopback bucket; the already-exempt Fleet endpoint has the same property today.

**Commit.** `fix(dispatch-ui): GitHub cannot reach the webhook intake on a token-protected server: the auth gate answers`

### `dispatch-ui-B3` · Every In flight and Backlog action (approve, cancel, retry, dismiss, re-check, merge) returns 403 from a phone

- **Severity:** high · **Confidence:** medium
- **Files:** `app/api/dispatch/dispatches/[id]/route.ts`, `app/api/dispatch/dispatches/[id]/merge/route.ts`
- **Find:** in `app/api/dispatch/dispatches/[id]/route.ts`, the line `export async function POST(request: NextRequest, { params }: RouteParams) {`
- **Symbol:** `POST`

**Problem.** Both routes begin with `const auth = requireLocalhost(request); if (!auth.ok) return auth.response;` (merge/route.ts:18-19). requireLocalhost rejects any non-loopback connection address even with a valid admin token (lib/api-security.ts:81-142). The README advertises use "from any browser, including your phone" over Tailscale. Sibling POST routes that also spawn workers or file issues (repos/[id]/open-issues, issues/create, plan/[id]/approve) have no such gate. The gate was added in 618fcf8 (2026-06-14), before scoped tokens existed (aab5c13, 2026-07-03). app/api/git/check/route.ts:35-39 already falls back to requireAdmin for remote callers so the mobile flow works. No test pins a 403 on the dispatch routes.

**Failure scenario.** The user opens Stoa on a phone over Tailscale or the LAN with an admin token, goes to Dispatch, and taps Approve or Merge. The toast says "This endpoint is only available from localhost." and nothing happens. Expected: it works for an admin caller.

**Change.**

In both files replace the two gate lines with `const adminError = requireAdmin(request); if (adminError) return adminError;` and import `requireAdmin` instead of `requireLocalhost` from "@/lib/api-security" (keep `parseJsonBody` in dispatches/[id]/route.ts). server.ts overwrites `x-stoa-scope` on every request, denies unauthenticated remote callers, and blocks observer tokens on every method except GET, HEAD and OPTIONS.

**Regression test.** New route test with an in-memory database: POST `{ "action": "cancel" }` on a pending row with headers `x-stoa-scope: admin` and `x-stoa-remote-addr: 100.64.0.5` returns 200 and the row becomes 'cancelled'. The same request without the scope header returns 403. Repeat the 403/not-403 check for the merge route.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Unverified assumption (hence medium confidence): the localhost gate was a stop-gap from before scoped tokens, not a deliberate product rule. If the owner wants merges to be local-only, change only dispatches/[id]/route.ts.

**Commit.** `fix(dispatch-ui): Every In flight and Backlog action (approve, cancel, retry, dismiss, re-check, merge) retu`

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
