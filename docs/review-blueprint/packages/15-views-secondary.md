# 15 · Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `views-secondary`
- **Scope:** Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics.
- **Tasks:** 1 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −40 lines

## Task index

| ID                   | Type | Severity | Title                                                                                 | Lines removed |
| -------------------- | ---- | -------- | ------------------------------------------------------------------------------------- | ------------: |
| `views-secondary-B4` | bug  | medium   | Cost panel "By provider" lists models and session-name fragments instead of providers |            40 |

## Bug fixes

### `views-secondary-B4` · Cost panel "By provider" lists models and session-name fragments instead of providers

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/AnalyticsView/CostPanel.tsx`, `lib/session-cost.ts`, `test/analytics-cost-panel.test.ts`, `test/agent-monitor.test.ts`, `test/cost-history.test.ts`, `test/analytics-queries.test.ts`
- **Find:** in `components/views/AnalyticsView/CostPanel.tsx`, the line `export function aggregateByProvider(`
- **Symbol:** `aggregateByProvider`

**Problem.** The function takes the text before " — " in the session NAME as the provider and otherwise falls back to the model. Nothing in the repo names sessions that way: names are "Session N" or chosen by the user. `SessionCost` (lib/session-cost.ts:18-40) carries no agent type, although `computeSessionCosts` has `s.agent_type` at hand (line 359).
Ran the real function on "Session 1" (claude-opus-4), "Session 2" (gpt-5) and "Refactor — auth" (claude-opus-4). It returned the providers "Refactor", "claude-opus-4" and "gpt-5".

**Failure scenario.** Open Insight > Cost > "By provider" with Claude and Codex sessions. The Provider column repeats the model table, and a session named "Refactor — auth" appears as a provider called "Refactor". Claude and Codex totals are never shown.

**Change.**

1. lib/session-cost.ts: add `agentType: string;` to `interface SessionCost` after `model`, and change line 358 to `const base = { name: s.name, model: s.model, agentType: s.agent_type };`. All three return paths spread `base`.
2. CostPanel.tsx: in `aggregateByProvider` delete lines 56-62 (comment, name, hasProviderPrefix, prefix, provider) and use `s.agentType` in the `map.get(...)` and `map.set(...)` calls. Change the doc comment to "Aggregate session costs by agent provider, sorted by cost descending."
3. Fixtures typed as SessionCost need `agentType: "claude"`: `makeCost` in test/analytics-cost-panel.test.ts, `cost()` in test/agent-monitor.test.ts and test/cost-history.test.ts, and the object at test/analytics-queries.test.ts:205-212.
4. In test/analytics-cost-panel.test.ts delete the four cases that pin the name heuristic (lines 102-153) and add the case below. Keep "ignores non-finite and negative costs" unchanged.

**Regression test.** In test/analytics-cost-panel.test.ts, `it("groups by agent type, not by session name or model")`: two sessions with agentType "claude" (one named "Refactor — auth", different models, costs 1.0 and 0.5) and one with agentType "codex" (cost 0.7). Expect `[{ provider: "claude", costUsd: 1.5, sessions: 2 }, { provider: "codex", costUsd: 0.7, sessions: 1 }]`.

**Verify.** `npm run test:unit -- test/analytics-cost-panel.test.ts test/agent-monitor.test.ts test/cost-history.test.ts test/analytics-queries.test.ts` · `npx tsc --noEmit`

**Risk.** GET /api/sessions/cost gains one extra field per session. No test compares a whole computeSessionCosts entry exactly; they check single fields or use toMatchObject.

**Commit.** `fix(views-secondary): Cost panel "By provider" lists models and session-name fragments instead of providers`
