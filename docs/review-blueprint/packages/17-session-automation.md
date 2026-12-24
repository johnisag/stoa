# 17 · Session automation and cost: auto-features, watchdog, rate limits, cost, monitor

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `session-automation`
- **Scope:** Session automation and cost: auto-features, watchdog, rate limits, cost, monitor.
- **Tasks:** 5 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −130 lines

## Task index

| ID                      | Type      | Severity | Title                                                                                                                                                           | Lines removed |
| ----------------------- | --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `session-automation-B1` | bug       | high     | Rate-limit auto-resume almost never fires: the reset time is re-parsed against a fresh 'now' on every tick, so it keeps moving into the future                  |             0 |
| `session-automation-B2` | bug       | high     | Current Claude Code limit notices ("You've hit your 5-hour limit · resets 3pm") are not detected as rate-limited                                                |             0 |
| `session-automation-B3` | bug       | high     | Opus context window is capped at 200k, but Claude Code runs Opus with 1M: the meter shows 'full' and auto-compact fires at about 17% of the real window         |             0 |
| `session-automation-B4` | bug       | high     | Claude price table is outdated: Opus cost is overstated about 5x, and Fleet USD budgets stop runs early because of it                                           |             0 |
| `session-automation-B5` | bug       | medium   | After /compact the context reading keeps the pre-compact value until the next assistant turn, so auto-compact sends /compact again and again to an idle session |             0 |
| `session-automation-D1` | dead-code | medium   | Fork-baseline netting of split standard/long-context token buckets can never run                                                                                |           130 |

## Bug fixes

### `session-automation-B1` · Rate-limit auto-resume almost never fires: the reset time is re-parsed against a fresh 'now' on every tick, so it keeps moving into the future

- **Severity:** high · **Confidence:** high
- **Files:** `lib/rate-limit.ts`, `lib/status-detector.ts`, `test/status-detector-screen.test.ts`
- **Find:** in `lib/rate-limit.ts`, the line `export function detectRateLimit(`
- **Symbol:** `detectRateLimit / parseRelativeReset / parseAbsoluteReset (consumed by SessionStatusDetector.getStatusDetail)`

**Problem.** The limit notice is static text on the screen, but it is parsed again every 2.5s. lib/status-detector.ts:433 `rateLimit: detectRateLimit(content)` uses the default `nowMs: number = Date.now()`. Relative form, lib/rate-limit.ts:133: `return nowMs + totalMs;` (always now + 2h5m). Absolute form, lines 178-187: `if (t <= nowMs) { t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, ...` (rolls to tomorrow as soon as 3pm passes). lib/status-tick.ts:298 passes that value on (`resetAtMs: s.rateLimit.resetAt`) and lib/rate-limit.ts:254 needs `input.nowMs >= effectiveReset`. A repo-wide search for resetAt shows that nothing keeps the first value.

Measured by importing the real module from a scratch folder, with 2.5s ticks and 250 tick phases: 'Try again in 2h 5m' resumes in 0 of 250. 'Try again at 3pm' resumes in 2 of 250 with 20 ms between the capture and server.ts:714 `Date.now()`, and in 20 of 250 with 200 ms, i.e. only when the reset instant falls inside that gap.

The 5-minute fallback does not help: `input.resetAtMs ?? (...)` uses it only when no time was parsed. The existing test 'rolls to tomorrow when the time already passed today' (test/rate-limit.test.ts:157) covers a first sighting after the time has passed and stays valid. No test covers a notice that stays on screen across its reset.

**Failure scenario.** STOA_AUTO_RESUME=1 and a session shows 'Claude usage limit reached. Try again at 3pm.' At 14:59:58 resetAt is today 15:00, so the action is wait. At 15:00:01 the same text parses to tomorrow 15:00, so the action is wait again, every day. The session never gets its Enter or queued prompt, and its prompt queue stays blocked (queueDispatchBlocked, rateLimited). The sidebar (lib/session-row.ts:62-73) goes from 'resets in about 1m' to 'resets in about 1440m'.

**Change.**

Keep the first parsed reset per session for as long as the notice stays on screen. Change only lib/status-detector.ts.

1. Add a field next to `lastStatuses`:

```ts
  // First parsed reset per session while its limit notice stays on screen. The
  // notice is static text: re-parsing it against a later "now" would push the
  // reset into the future forever.
  private rateLimitResets = new Map<string, number>();
```

2. In getStatusDetail, after `const { status, content } = await this.evaluate(sessionName);`:

```ts
const rateLimit = detectRateLimit(content);
if (!rateLimit) {
  this.rateLimitResets.delete(sessionName);
} else if (rateLimit.resetAt != null) {
  const first = this.rateLimitResets.get(sessionName) ?? rateLimit.resetAt;
  this.rateLimitResets.set(sessionName, first);
  rateLimit.resetAt = first;
}
```

and return `rateLimit` instead of `rateLimit: detectRateLimit(content)`. 3) In cleanup(), prune the map like the others:

```ts
for (const [name] of this.rateLimitResets) {
  if (!this.sessionExists(name)) this.rateLimitResets.delete(name);
}
```

Do not change lib/rate-limit.ts for this finding. Do not pass a first-seen time as nowMs instead: that would break notices whose countdown text updates.

**Regression test.** test/status-detector-screen.test.ts, describe 'getStatusDetail — status + last line from a single capture'. The file already mocks capture and uses fake timers; use a far-future date so the clock never goes backwards:

```ts
it("keeps the first parsed reset while the same limit notice stays on screen", async () => {
  const name = "unit-rl-anchor";
  const reset = new Date(2040, 0, 1, 15, 0, 0).getTime();
  vi.setSystemTime(reset - 60_000);
  screens.set(name, "Claude usage limit reached. Try again at 3pm.\n");
  expect((await statusDetector.getStatusDetail(name)).rateLimit?.resetAt).toBe(
    reset
  );
  vi.setSystemTime(reset + 5_000);
  expect((await statusDetector.getStatusDetail(name)).rateLimit?.resetAt).toBe(
    reset
  ); // before the fix: 3pm the next day
  screens.set(name, "> \n");
  vi.advanceTimersByTime(5_000);
  expect((await statusDetector.getStatusDetail(name)).rateLimit).toBeNull();
});
```

**Verify.** `npm run test:unit -- test/status-detector-screen.test.ts` · `npx tsc --noEmit`

**Risk.** Low. I tried the anchor logic in a scratch simulation, not in the detector class itself. The server tick and the Next route have separate detector instances, so each anchors at its own first sighting. If the server starts after the reset has passed, the first sighting already says tomorrow, as today. A capture that misses the notice restarts the anchor, like the existing rateLimitParkedAt guard. A second notice that replaces the first without a clean screen in between keeps the first time; the existing once-per-episode resume guard has the same limit.

**Commit.** `fix(session-automation): Rate-limit auto-resume almost never fires: the reset time is re-parsed against a fresh 'no`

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

### `session-automation-B3` · Opus context window is capped at 200k, but Claude Code runs Opus with 1M: the meter shows 'full' and auto-compact fires at about 17% of the real window

- **Severity:** high · **Confidence:** high
- **Files:** `lib/context-window.ts`, `test/context-window.test.ts`
- **Find:** in `lib/context-window.ts`, the line `{ match: /opus/i, window: 200_000 },`
- **Symbol:** `CONTEXT_WINDOWS (opus row)`

**Problem.** `{ match: /opus/i, window: 200_000 }` with the comment `// Sonnet's 1M-token beta is opt-in; the default surface is 200k like the rest.` The row dates from 2026-06-12 (733b4fc).

Measured on local Claude Code transcripts (input + cache read + cache write per turn): claude-opus-5-5 has 14,956 of 29,557 turns above 200k, max 966,672. claude-opus-5-6 has 3,757 of 5,337 above 200k, max 966,720. claude-opus-4-8 has 23 of 23 above 200k, max 308,441. Anthropic's model table (claude-api reference, cached 2026-12-10) lists 1M for every Opus from 4.6 to 5.6.

Consumers with no other source for Claude: components/ContextMeter.tsx:66-70, lib/agent-monitor.ts:117-121 and the auto-compact tick at server.ts:970-975. The default auto-compact threshold is 0.85 (lib/auto-compact.ts:103), i.e. 170k tokens.

test/context-window.test.ts:12 does expect 200_000 for 'opus', but as a sample value in a test named "matches Stoa's stored model values: bare aliases, full ids, and free-text", so I read it as a fixture that went stale, not a decision.

**Failure scenario.** Any Opus session at 300k tokens (30% of its window) shows a red 100% gauge with 'Near the limit — use “Fresh start” to summarize into a new session'. With STOA_AUTO_COMPACT=1, Stoa sends /compact at 170k tokens every time the session refills, throwing away detail that still had about 800k tokens of room.

**Change.**

In lib/context-window.ts replace lines 26-27 with:

```ts
  // Claude Code runs Opus with its full 1M window; Sonnet and Haiku keep the
  // conservative 200k.
  { match: /opus/i, window: 1_000_000 },
```

Leave the sonnet and haiku rows as they are. In test/context-window.test.ts line 12 change the expected value for "opus" from 200_000 to 1_000_000. No other test uses an Opus window (test/agent-monitor.test.ts uses claude-sonnet-4-6).

**Regression test.** test/context-window.test.ts: `expect(contextWindowFor("opus")).toBe(1_000_000);` and `expect(contextWindowFor("claude-opus-4-7")).toBe(1_000_000);` (both return 200_000 today). Keep the Sonnet and Haiku expectations at 200_000.

**Verify.** `npm run test:unit -- test/context-window.test.ts` · `npx tsc --noEmit`

**Risk.** Low. An account whose plan gives Opus only 200k, or the deprecated Opus 4.5, would see a gauge that reads low; Claude Code's own auto-compaction still protects those sessions. Sonnet and Haiku are deliberately left out (see out_of_scope_notes).

**Commit.** `fix(session-automation): Opus context window is capped at 200k, but Claude Code runs Opus with 1M: the meter shows`

### `session-automation-B4` · Claude price table is outdated: Opus cost is overstated about 5x, and Fleet USD budgets stop runs early because of it

- **Severity:** high · **Confidence:** high
- **Files:** `lib/pricing.ts`, `test/pricing.test.ts`
- **Find:** in `lib/pricing.ts`, the line `match: /opus/i,`
- **Symbol:** `MODEL_PRICES (opus / sonnet / haiku rows)`

**Problem.** Current rows, in $/Mtok as input/output/cacheWrite/cacheRead: opus 15/75/18.75/1.5, sonnet 3/15/3.75/0.3, haiku 0.8/4/1/0.08. The Opus row dates from 2026-06-04 (2343541).

Anthropic's price table (claude-api reference, cached 2026-12-10): Opus 5.5 and 5.6 $4/$20, cache read $0.20. Opus 4.6 to 5 $5/$25. Sonnet 5.5 and 5.6 $2/$10, cache read $0.10. Sonnet 4.6 $3/$15. Haiku 5.5 $0.10/$0.50. Haiku 4.5 $1/$5. Five-minute cache writes are 1.25x input. Cache reads are 0.1x input except the values given above.

Stoa stores bare aliases, and lib/model-catalog.ts:9-10 says `'opus' resolves to the latest Opus`. Pricing the local Opus transcripts with both tables gives 5.44x (Opus 5.5) and 4.95x (Opus 5.6) the list price.

The number is acted on, not only shown: lib/fleet/scheduler.ts:176-181 persists computeSessionCosts output as run spend, and lib/fleet/budgets.ts:249 reserves budget from the same table. The file header says 'Prices move; update them here', and test/pricing.test.ts:14-20 and 71-76 use the old numbers as sample values in name-matching and arithmetic tests.

**Failure scenario.** A Fleet run on Opus with a $10 budget reaches its budget stop after roughly $2 of list-price usage and pauses, or interrupts its workers in hard-stop mode. Every Opus session in the UI shows about five times its API list-price cost.

**Change.**

Data change only. In lib/pricing.ts replace the three Claude rows (lines 74-85) with six. The first match wins, so each `-4` row must come before the bare tier row:

```ts
  // 4.x ids keep their own list price; bare aliases follow the current 5.x models.
  { match: /opus-4/i, price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: /opus/i, price: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  { match: /sonnet-4/i, price: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
  { match: /sonnet/i, price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { match: /haiku-4/i, price: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } },
  { match: /haiku/i, price: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
```

(run prettier on the file). In the header comment change 'cache read ≈ 0.1× input' to 'cache read ≈ 0.05-0.1× input'. Update test/pricing.test.ts as listed under regression_test. Tests that use claude-sonnet-4-6 keep their numbers (test/agent-monitor.test.ts:72, test/session-cost.test.ts, test/pricing.test.ts:64-68 and 151-157).

**Regression test.** test/pricing.test.ts: line 14 opus -> 4; line 15 sonnet -> 2; line 16 haiku -> 0.1; line 18 claude-opus-4-8 -> 5; line 19 claude-sonnet-4-6 stays 3; line 20 anthropic/claude-haiku-4.5 -> 1. In 'prices cache read + write at their discounted/premium rates' (lines 71-76, claude-opus-4-8) change the comment and expected total from 20.25 to 6.75 (0.50 + 6.25). The changed assertions fail against today's table.

**Verify.** `npm run test:unit -- test/pricing.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Spend already stored in session_costs keeps the old numbers. The fleet history chart books increases over the previous peak, so a session that spans the change shows no new spend until its recomputed cumulative cost passes the old one. Haiku 5.5 costs $0.50/$2.50 for prompts over 100K tokens, which this table cannot express, so long Haiku sessions read low. An exact 'claude-opus-5' id ($5/$25, not offered by Stoa) would be priced at $4/$20.

**Commit.** `fix(session-automation): Claude price table is outdated: Opus cost is overstated about 5x, and Fleet USD budgets st`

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
