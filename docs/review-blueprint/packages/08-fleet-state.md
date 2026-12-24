# 08 · Fleet: types, git state, cost/budgets, reports, status, durable writes

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `fleet-state`
- **Scope:** Fleet: types, git state, cost/budgets, reports, status, durable writes.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −35 lines

## Task index

| ID               | Type | Severity | Title                                                                                                                                                                                       | Lines removed |
| ---------------- | ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `fleet-state-B1` | bug  | high     | Fleet budget holds grow about 20% per generation: the live fleetReservationHistory feeds reservation-sized charges back as history, while the correct copy is private to the approval panel |            35 |

## Bug fixes

### `fleet-state-B1` · Fleet budget holds grow about 20% per generation: the live fleetReservationHistory feeds reservation-sized charges back as history, while the correct copy is private to the approval panel

- **Severity:** high · **Confidence:** high
- **Files:** `lib/fleet/cost-runtime.ts`, `lib/fleet/approval-controls.ts`, `test/fleet-cost-runtime.test.ts`
- **Find:** in `lib/fleet/cost-runtime.ts`, the line `export function fleetReservationHistory(`
- **Symbol:** `fleetReservationHistory`

**Problem.** Two functions with the same name differ. Live copy (cost-runtime.ts:718-736, used by reserveFleetCostOwner:253 and scheduler.ts:1085): `COALESCE(t.task_type, 'task') AS taskType` and `CASE WHEN a.charged_tokens > 0 THEN a.charged_tokens ELSE NULL END AS actualTokens`. Private copy (approval-controls.ts:1700-1742, used only for the panel's estimate): maps owner_type to 'planning'/'review'/'fix' and uses observed tokens only (`peak_input_tokens + peak_output_tokens + peak_cache_read_tokens + peak_cache_write_tokens`). charged_tokens is not an observation: settleFleetCostOwner passes `terminalFallbackTokens: before.reservation_tokens, terminalCompletedAt: nowIso`, and budgets.ts:479 sets `chargedTokens = Math.max(previousChargedTokens, fallbackTokens, observedTokens)`, so every settled planner, reviewer and fixer is charged at least its own hold. estimateFleetTaskReservation then reserves `p90(history) * HISTORY_PADDING` (1.2). The live labels also never match what callers ask for: plan-review.ts:1321 and task-review.ts:1619 ask for "review", planner.ts:757 for "planning", task-fix-runtime.ts:1021 for "fix". No test covers either query.

**Failure scenario.** Each generation of Fleet sessions holds 1.2 times the previous one's hold, whatever was really used, and the USD hold grows with it because it is priced from the token hold. Replaying the two functions in a small script (one 150k-token worker plus four 40k-token reviews per task): after 20 tasks the live query holds 1.6M tokens per session and has charged 68.9M; the approval-panel query holds 240k/80k and charges 9.8M; real use is 6.2M. A run with a token or USD budget is therefore paused by pauseFleetForBudget long before the budget is used, while the approval panel, using the other copy, still says the plan is within budget.

**Change.**

Keep one function, with the approval panel's query. Replace the cost-runtime.ts body with: `export function fleetReservationHistory(db: Database.Database): FleetReservationHistorySample[] { return db.prepare(`SELECT a.provider, a.model, CASE a.owner_type WHEN 'planner' THEN 'planning' WHEN 'plan_review' THEN 'review' WHEN 'task_review' THEN 'review' WHEN 'fixer' THEN 'fix' ELSE COALESCE(t.task_type, 'implementation') END AS taskType, a.observed_cost_usd AS actualUsd, NULLIF(a.peak_input_tokens + a.peak_output_tokens + a.peak_cache_read_tokens + a.peak_cache_write_tokens, 0) AS actualTokens FROM fleet_cost_accounts a LEFT JOIN fleet_tasks t ON t.id = a.task_id WHERE a.terminal_at IS NOT NULL ORDER BY a.updated_at DESC, a.id DESC LIMIT 256`).all() as FleetReservationHistorySample[]; }` (no caller passes the `limit` argument). Then delete approval-controls.ts:1700-1742, import `fleetReservationHistory` from "./cost-runtime" there, and drop its unused `FleetReservationHistorySample` import.

**Regression test.** In test/fleet-cost-runtime.test.ts, using the existing `fixture()`: for ownerIds r1..r4 call reserveFleetCostOwner (ownerType "plan_review", taskType "review", provider "codex", model "gpt-5.4") and then settleFleetCostOwner, with no cost samples. Assert all four `reservation.tokens` are equal. Today they are 80000, 96000, 115200, 138240.

**Verify.** `npm run test:unit -- test/fleet-cost-runtime.test.ts` · `npx tsc --noEmit`

**Risk.** Holds become smaller, so runs that paused early will continue. The charge when no final sample arrives is unchanged. The panel's estimate query is unchanged apart from an id tiebreak. Re-run the fleet-cost-runtime, fleet-scheduler, fleet-session-admission and fleet-approval-controls tests.

**Commit.** `fix(fleet-state): Fleet budget holds grow about 20% per generation: the live fleetReservationHistory feeds r`
