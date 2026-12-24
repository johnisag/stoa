# 17 · Session automation and cost: auto-features, watchdog, rate limits, cost, monitor

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `session-automation`
- **Scope:** Session automation and cost: auto-features, watchdog, rate limits, cost, monitor.
- **Tasks:** 2 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −130 lines

## Task index

| ID                      | Type      | Severity | Title                                                                                                                                                           | Lines removed |
| ----------------------- | --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `session-automation-B2` | bug       | high     | Current Claude Code limit notices ("You've hit your 5-hour limit · resets 3pm") are not detected as rate-limited                                                |             0 |
| `session-automation-B5` | bug       | medium   | After /compact the context reading keeps the pre-compact value until the next assistant turn, so auto-compact sends /compact again and again to an idle session |             0 |
| `session-automation-D1` | dead-code | medium   | Fork-baseline netting of split standard/long-context token buckets can never run                                                                                |           130 |

## Bug fixes

### `session-automation-B2` · Current Claude Code limit notices ("You've hit your 5-hour limit · resets 3pm") are not detected as rate-limited

- **Severity:** high · **Confidence:** high
- **Files:** `lib/rate-limit.ts`, `test/rate-limit.test.ts`
- **Find:** in `lib/rate-limit.ts`, the line `const LIMIT_PATTERNS: { re: RegExp; reason: string }[] = [`
- **Symbol:** `LIMIT_PATTERNS, parseAbsoluteReset`

**Problem.** The patterns want '5-hour limit reached', or hit/reached followed by `(rate|usage|message|daily|weekly)\s+limit`, or 'resets ... at|in <digit>'. The current notice has none of these. Running the real detectRateLimit on the exact wording (11:00 local) returns null for: "You've hit your 5-hour limit · resets 12:30pm (<tz>)", "You've hit your 5-hour limit · resets 3pm (<tz>)", "You've hit your session limit · resets 3pm (<tz>)" and "You've hit your limit · resets 3pm (<tz>)". '5-hour limit reached ∙ resets 3pm' is detected but with resetAt null, because parseAbsoluteReset requires the word 'at'.

Where the wording comes from: CLI-written notices in local Claude Code transcripts use "You've hit your 5-hour limit · resets <time> (<tz>)", and the installed Claude Code 2.1.357 binary contains "You've hit your session limit" and "You've hit your limit".

I ran the proposed patch from a scratch copy. All of the notices above are detected with the right time, including when the notice wraps onto two lines. All 126 string literals in test/rate-limit.test.ts give identical detectRateLimit and parseResetTime results before and after. "You've hit your fast limit", 'Fast limit reached, fast mode paused' and "You've hit your monthly spend limit" stay null.

**Failure scenario.** Default settings: a Claude session with queued prompts reaches its 5-hour limit and sits idle on "You've hit your 5-hour limit · resets 3pm". s.rateLimit is null, so there is no 'Rate limited' signal. queueActor (always on) pastes and dequeues the next queued prompt into the limited session (lib/status-tick.ts:249-257), which only answers with the same notice, so queued work is lost. With STOA_AUTO_RESUME=1 the resume actor never sees the limit.

**Change.**

Two additions in lib/rate-limit.ts.

1. In LIMIT_PATTERNS, directly after the 'Generic "you've hit/reached your … limit"' entry (after line 40):

```ts
  // Claude Code's current wording: "You've hit your 5-hour limit · resets 3pm".
  {
    re: /\byou['’]ve (?:hit|reached) your (?:(?:\d+-hour|session)\s+)?limit\b/i,
    reason: "usage limit reached",
  },
```

2. In parseAbsoluteReset, add one alternative to the `const m =` chain, between the existing first regex and the `(resetCued ? ... : null)` fallback:

```ts
    // "resets 3pm" / "resets 12:30pm": no "at", so am/pm is mandatory.
    /\bresets?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text) ||
```

The capture groups are the same (hour, minutes, am/pm), so the rest of the function is unchanged. Apply together with the finding that keeps the first parsed reset; without it auto-resume still will not fire.

**Regression test.** test/rate-limit.test.ts, describe('detectRateLimit'):

```ts
it("detects Claude Code's current wording and its 'resets 3pm' time", () => {
  for (const s of [
    "You've hit your 5-hour limit · resets 3pm (America/New_York)",
    "You've hit your session limit · resets 3pm (America/New_York)",
    "You've hit your limit · resets 3pm (America/New_York)",
  ]) {
    const r = detectRateLimit(s, NOW);
    expect(r).not.toBeNull();
    expect(new Date(r!.resetAt!).getHours()).toBe(15);
  }
  expect(detectRateLimit("You've hit your fast limit")).toBeNull();
});
```

All existing cases must stay unchanged.

**Verify.** `npm run test:unit -- test/rate-limit.test.ts` · `npx tsc --noEmit`

**Risk.** A detected limit holds the prompt queue until the notice leaves the last 8 screen lines. With STOA_AUTO_RESUME off that means until someone touches the session, exactly as for the older wording today. The time is read in the host's local zone, like the other absolute forms; the zone name in brackets is ignored. The weekly form 'resets Oct 24 at 6pm' stays detected with resetAt null.

**Commit.** `fix(session-automation): Current Claude Code limit notices ("You've hit your 5-hour limit · resets 3pm") are not de`

### `session-automation-B5` · After /compact the context reading keeps the pre-compact value until the next assistant turn, so auto-compact sends /compact again and again to an idle session

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/session-cost.ts`, `test/session-cost.test.ts`
- **Find:** in `lib/session-cost.ts`, the line `if (entry?.type !== "assistant") continue;`
- **Symbol:** `parseClaudeTranscriptUsage`

**Problem.** The parser reads only assistant entries: `if (entry?.type !== "assistant") continue;` (line 93). Claude Code records a compaction as a `type:"system", subtype:"compact_boundary"` entry with the new size in `compactMetadata.postTokens`. Local transcripts contain 24 of them, all with isSidechain false and integer preTokens/postTokens (e.g. 814686 -> 21416, 973586 -> 22501), and in all 24 the next assistant turn is a new message with a much smaller context.

lib/auto-compact.ts:13-15 and :139 admit the problem ('e.g. the post-compact transcript reads stale') and answer it only with a 5-minute cooldown and a cap of 12 per day.

I ran the patched function from a scratch copy: turn of 170000, then boundary postTokens 21000 -> 21000 (today 170000); a later real turn still wins; cumulative tokens are unchanged for all 71 local transcripts.

**Failure scenario.** STOA_AUTO_COMPACT=1 and a Claude session goes idle above the threshold. The tick (server.ts:963-1049) sends /compact and it succeeds, but no assistant turn follows. contextTokens still reads above the threshold, so after each 5-minute cooldown the tick sends /compact again, up to 12 times in about an hour. The summary is summarized repeatedly and the day's cap is used up, so later compactions that are really needed are refused. With STOA_COMPACT_MEMORY=1 the 'read the memory file' pointer waits for the reading to drop and expires after 30 minutes, so it is never delivered.

**Change.**

In parseClaudeTranscriptUsage insert directly before the comment `// Only assistant turns carry the authoritative per-turn usage; gating on` (line 91):

```ts
// /compact shrinks the window, but the next assistant turn (and its usage)
// may be hours away: take the post-compact size from the boundary entry.
if (entry?.subtype === "compact_boundary" && !entry.isSidechain) {
  contextTokens = entry.compactMetadata?.postTokens || 0;
}
```

The assistant gate on the next line then skips the entry as before. Do not change lib/auto-compact.ts; its cooldown and cap stay as backstops.

**Regression test.** test/session-cost.test.ts, describe('parseClaudeTranscriptUsage (#42 — single-pass core)'), using the existing usageLine helper:

```ts
it("takes the post-compact size from a compact_boundary until the next turn", () => {
  const turn = usageLine("m1", {
    cache_read_input_tokens: 170_000,
    output_tokens: 1,
  });
  const boundary = JSON.stringify({
    type: "system",
    subtype: "compact_boundary",
    isSidechain: false,
    compactMetadata: { preTokens: 170_000, postTokens: 21_000 },
  });
  expect(
    parseClaudeTranscriptUsage([turn, boundary].join("\n")).contextTokens
  ).toBe(21_000);
  const next = usageLine("m2", { input_tokens: 30_000 });
  expect(
    parseClaudeTranscriptUsage([turn, boundary, next].join("\n")).contextTokens
  ).toBe(30_000);
});
```

**Verify.** `npm run test:unit -- test/session-cost.test.ts` · `npx tsc --noEmit`

**Risk.** Low. If a CLI version writes no postTokens the reading becomes 0, which hides the meter and makes auto-compact do nothing until the next turn. Same function as the zero-usage finding below; apply both.

**Commit.** `fix(session-automation): After /compact the context reading keeps the pre-compact value until the next assistant tu`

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
