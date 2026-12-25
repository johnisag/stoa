# 09 · Fleet: API routes, client data hooks, DB queries, Fleet board

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md). Read "Rules for implementers" in the README before starting. Delete this file when all of its tasks are done.

- **Package key:** `fleet-api`
- **Scope:** The Fleet HTTP routes in `app/api/fleet/`, the client hooks in `data/fleet/` and `data/fleet-board/`, the Fleet SQL and schema helpers in `lib/db/`, and the Fleet board and nav components.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −50 lines

## Task index

| ID             | Type     | Severity | Title                                                                          | Lines removed |
| -------------- | -------- | -------- | ------------------------------------------------------------------------------ | ------------: |
| `fleet-api-S3` | simplify | medium   | Fleet schema helpers copy hasTable/hasColumn and hand-roll nested transactions |            50 |

## Bug fixes

## Dead code

## Simplifications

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
