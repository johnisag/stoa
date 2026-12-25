# 17 · Session automation and cost: auto-features, watchdog, rate limits, cost, monitor

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `session-automation`
- **Scope:** Session automation and cost: auto-features, watchdog, rate limits, cost, monitor.
- **Tasks:** 0 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −130 lines

## Task index

| ID                      | Type      | Severity | Title                                                                            | Lines removed |
| ----------------------- | --------- | -------- | -------------------------------------------------------------------------------- | ------------: |
| `session-automation-D1` | dead-code | medium   | Fork-baseline netting of split standard/long-context token buckets can never run |           130 |

## Bug fixes

## Dead code

### `session-automation-D1` · Fork-baseline netting of split standard/long-context token buckets can never run

- **Payoff:** medium (≈ −130 lines) · **Confidence:** high
- **Files:** `lib/session-cost.ts`, `lib/codex-usage.ts`, `test/session-cost.test.ts`, `test/codex-usage.test.ts`
- **Find:** in `lib/session-cost.ts`, the line `const TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;`
- **Symbol:** `TOKEN_KEYS, netForkUsageBuckets, splitTokens block, UsageReading.longContext`

**What is dead.** Fork-baseline netting of split standard/long-context token buckets can never run.

**Proof.** netForkUsageBuckets does work only when a session has BOTH split buckets and a fork baseline.

- Split buckets come only from Codex: parseCodexRolloutUsage is the only producer of standardTokens/longContextTokens, and USAGE_READERS has only claude and codex.
- A baseline exists only on Claude forks: fork_cost_baseline is written only through queries.updateSessionForkBaseline, in app/api/sessions/[id]/fork/route.ts:135 and app/api/sessions/[id]/snapshots/[seq]/fork/route.ts:152, both only for forkMode 'native' and from readClaudeSessionUsage. lib/fork.ts:31-36 returns 'native' only when supportsFork is true, which only the claude provider has (lib/providers/registry.ts:116). test/fork.test.ts:31-32 locks claude 'native' and codex 'scrollback'.
- No query changes the agent_type of an existing session.
  Without a baseline the function returns its inputs, and the summed `tokens` equals usage.tokens, because lib/codex-usage.ts:415-416 builds tokens as standard + long.
- The `longContext` flag is read only by the last return of computeUsageCostUsd, which is reached only when there are no split buckets, i.e. for Claude, where the flag is never set.

**Change.**

lib/session-cost.ts:

- Delete `longContext?: boolean;` from UsageReading (line 57).
- Delete TOKEN_KEYS and netForkUsageBuckets (lines 301-330).
- computeUsageCostUsd: remove the fifth parameter `usage` and end with `return computeCostUsd(tokens, model);`.
- Replace lines 397-422 (rawStandardTokens through the end of the `const tokens = ...` expression) with `const tokens = netForkUsage(usage?.tokens ?? ZERO_USAGE, baseline);`.
- In the returned object use `costUsd: computeUsageCostUsd(model, usage?.standardTokens ?? null, usage?.longContextTokens ?? null, tokens)`, `standardTokens: usage?.standardTokens` and `longContextTokens: usage?.longContextTokens`.
  lib/codex-usage.ts: delete `longContext?: boolean;` (line 20) and the `longContext:` property (lines 424-429).
  test/session-cost.test.ts: delete the test 'nets a fork baseline across Codex standard and long-context buckets' (lines 517-574) and the two remaining `longContext: true,` fixture lines (478, 509).
  test/codex-usage.test.ts lines 119-120 and 129-130: replace `.longContext).toBe(false)` with `.longContextTokens.input).toBe(0)` and `.longContext).toBe(true)` with `.longContextTokens.input).toBe(300_000)`.
  Keep netForkUsage, parseForkBaseline, addCosts, and the `longContext` option in lib/pricing.ts, which is still used to price the long bucket.

**Verify.** `npm run test:unit -- test/session-cost.test.ts test/codex-usage.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The deleted test builds a Codex session with a baseline by hand, a state no code path creates. If Codex ever gets native forks, its cost netting must be written then. About 69 of the lines are production code.

**Commit.** `chore(session-automation): Fork-baseline netting of split standard/long-context token buckets can never run`
