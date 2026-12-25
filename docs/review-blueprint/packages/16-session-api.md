# 16 · Sessions: API routes (app/api/sessions, tmux, backend)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `session-api`
- **Scope:** Sessions: API routes (app/api/sessions, tmux, backend).
- **Tasks:** 0 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −575 lines

## Task index

| ID               | Type      | Severity | Title                                                         | Lines removed |
| ---------------- | --------- | -------- | ------------------------------------------------------------- | ------------: |
| `session-api-D1` | dead-code | high     | Three session routes nothing calls: /pr, /preview and /events |           515 |

## Bug fixes

## Dead code

### `session-api-D1` · Three session routes nothing calls: /pr, /preview and /events

- **Payoff:** high (≈ −515 lines) · **Confidence:** high
- **Files:** `app/api/sessions/[id]/pr/route.ts`, `app/api/sessions/[id]/preview/route.ts`, `app/api/sessions/[id]/events/route.ts`, `test/bugfix-b025.test.ts`, `test/internal-session-route-guards.test.ts`, `test/audit-routes.test.ts`, `lib/audit/response.ts`
- **Find:** in `app/api/sessions/[id]/pr/route.ts`, the line `export async function GET(request: NextRequest, { params }: RouteParams) {`
- **Symbol:** `GET, POST, parsePRCreateOutput`

**What is dead.** Three session routes nothing calls: /pr, /preview and /events.

**Proof.** `git grep -nE "sessions/.*/(pr|preview|events)"` over every tracked file returns only one comment (lib/audit/response.ts:3) and tests: audit-routes.test.ts:17,83; bugfix-b025.test.ts:22; internal-session-route-guards.test.ts:85,220.

A search for template-literal paths ending in /pr, /preview or /events in app, components, data, hooks, lib, mcp, public, scripts and server.ts finds only the Fleet approvals preview and the /ws/events socket. docs/ and README.md do not mention the three routes, while docs/api.md does document /read, /wait and /send-keys.

Replacements in use:

- PRs go through /api/git/pr (PRCreationModal.tsx:83, data/git/queries.ts:180).
- The activity view uses /api/audit, which supports `?session=` (data/audit/queries.ts:41,71).

`parsePRCreateOutput` is used only inside the pr route and by its own test. `updateSessionPR` stays, because ceremony/route.ts uses it.

**Change.**

Delete app/api/sessions/[id]/pr/route.ts (277 lines), preview/route.ts (50) and events/route.ts (72). Then:

- Delete test/bugfix-b025.test.ts (it tests only parsePRCreateOutput).
- In test/internal-session-route-guards.test.ts remove the preview import (85), the `preview(...)` call (198), one of the four `409`s (201) and the `"app/api/sessions/[id]/pr/route.ts"` entry (220). Drop "and preview" from the test name (190).
- In test/audit-routes.test.ts remove the sessionEvents import (17), the now-unused `ctx` helper (22) and the `GET /api/sessions/[id]/events` describe (83-131).
- In lib/audit/response.ts reword the header comment so it names only /api/audit.

**Verify.** `npm run test:unit -- test/bugfix-b025.test.ts test/internal-session-route-guards.test.ts test/audit-routes.test.ts` · `npx tsc --noEmit`

**Risk.** Only a caller outside the repo using these undocumented URLs would notice (404). Before deleting, check that `ctx` in audit-routes.test.ts has no other use.

**Commit.** `chore(session-api): Three session routes nothing calls: /pr, /preview and /events`
