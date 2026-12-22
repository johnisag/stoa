import { describe, expect, it } from "vitest";
import {
  formatRowTime,
  rowDetailLabel,
  rowSignals,
  statusWords,
  worstTone,
} from "@/lib/session-row";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** SQLite's naive UTC form ("YYYY-MM-DD HH:MM:SS"), `ms` before NOW. */
const dbTime = (ms: number) =>
  new Date(NOW - ms).toISOString().slice(0, 19).replace("T", " ");

describe("rowSignals", () => {
  it("orders signals most severe first", () => {
    const signals = rowSignals(
      {
        verifyStatus: "fail",
        verifyOutput: "2 tests failed",
        verifyRanAt: "2026-12-11 11:59:00",
        rateLimited: true,
        rateLimitResetAt: NOW + 5 * MIN,
        conflictCount: 3,
        prNumber: 12,
        prStatus: "open",
        isFork: true,
        muted: true,
      },
      NOW
    );
    expect(signals.map((s) => s.id)).toEqual([
      "verify",
      "rate-limit",
      "shared-checkout",
      "pr",
      "fork",
      "muted",
    ]);
    expect(signals.map((s) => s.tone)).toEqual([
      "danger",
      "warn",
      "warn",
      "info",
      "info",
      "info",
    ]);
    expect(signals[0].text).toBe("Verify failed");
    expect(signals[1].text).toBe("Rate limited, resets in about 5m");
    expect(signals[3].text).toBe("Pull request #12: open");
    expect(worstTone(signals)).toBe("danger");
  });

  it("one line per family", () => {
    const signals = rowSignals({ verifyStatus: "pass", conflictCount: 2 }, NOW);
    expect(signals.map((s) => [s.id, s.tone])).toEqual([
      ["shared-checkout", "warn"],
      ["verify", "info"],
    ]);
    expect(worstTone(signals)).toBe("warn");
  });

  it("names each verify state", () => {
    const text = (input: Parameters<typeof rowSignals>[0]) =>
      rowSignals(input, NOW).map((s) => `${s.tone}:${s.text}`);
    expect(text({ verifyStatus: "error" })).toEqual([
      "warn:Verify could not run",
    ]);
    expect(text({ verifyStatus: "running" })).toEqual(["info:Verifying"]);
    expect(text({ verifyStatus: "fail" })).toEqual(["danger:Verify failed"]);
    // Anything unknown is no line at all.
    expect(text({ verifyStatus: "skipped" })).toEqual([]);
  });

  it("a legacy budget stage is no line", () => {
    // Session budgets were removed (V3): a stale client or status payload that
    // still carries the old fields must not bring the badge back.
    const legacy = {
      budgetStage: "cap",
      budgetParked: true,
    } as Parameters<typeof rowSignals>[0];
    expect(rowSignals(legacy, NOW)).toEqual([]);
    expect(worstTone(rowSignals(legacy, NOW))).toBeNull();
  });

  it("rate limit text", () => {
    const text = (resetAt: number | null | undefined) =>
      rowSignals({ rateLimited: true, rateLimitResetAt: resetAt }, NOW)[0].text;
    expect(text(NOW + 5 * MIN)).toBe("Rate limited, resets in about 5m");
    expect(text(NOW - MIN)).toBe("Rate limited");
    expect(text(null)).toBe("Rate limited");
    expect(text(undefined)).toBe("Rate limited");
    expect(text(NOW + 10_000)).toBe("Rate limited, resets in about 1m");
    // Not limited: no line, even with a reset time.
    expect(rowSignals({ rateLimitResetAt: NOW + MIN }, NOW)).toEqual([]);
  });

  it("shared checkout needs two", () => {
    for (const conflictCount of [0, 1, undefined]) {
      expect(rowSignals({ conflictCount }, NOW)).toEqual([]);
    }
    expect(rowSignals({ conflictCount: 3 }, NOW)).toEqual([
      {
        id: "shared-checkout",
        tone: "warn",
        text: "3 sessions share this working directory; their edits can overwrite each other. Run agents in separate git worktrees to isolate them",
      },
    ]);
  });

  it("verify detail", () => {
    const [fail] = rowSignals(
      { verifyStatus: "fail", verifyOutput: "expected 1 to be 2" },
      NOW
    );
    expect(fail.detail).toBe("expected 1 to be 2");
    const [error] = rowSignals(
      { verifyStatus: "error", verifyOutput: "command not found" },
      NOW
    );
    expect(error.detail).toBe("command not found");
    const [pass] = rowSignals(
      { verifyStatus: "pass", verifyOutput: "all green" },
      NOW
    );
    expect(pass).not.toHaveProperty("detail");
    const [emptyOutput] = rowSignals(
      { verifyStatus: "fail", verifyOutput: "" },
      NOW
    );
    expect(emptyOutput).not.toHaveProperty("detail");
  });

  it("pull request line without a number", () => {
    expect(rowSignals({ prStatus: "merged", prNumber: null }, NOW)).toEqual([
      { id: "pr", tone: "info", text: "Pull request: merged" },
    ]);
    expect(rowSignals({ prStatus: "", prNumber: 4 }, NOW)).toEqual([]);
  });

  it("nothing gives nothing", () => {
    expect(rowSignals({}, 0)).toEqual([]);
    expect(worstTone([])).toBeNull();
  });
});

describe("row detail and words", () => {
  it("detail label", () => {
    expect(rowDetailLabel("waiting")).toBe("needs you");
    expect(rowDetailLabel("error")).toBe("failed");
    expect(rowDetailLabel("idle")).toBeNull();
    expect(rowDetailLabel("running")).toBeNull();
    expect(rowDetailLabel("dead")).toBeNull();
  });

  it("status words", () => {
    expect(statusWords("running")).toBe("running");
    expect(statusWords("waiting")).toBe("needs you");
    expect(statusWords("error")).toBe("failed");
    expect(statusWords("idle")).toBe("idle");
    expect(statusWords("dead")).toBe("stopped");
  });
});

describe("formatRowTime", () => {
  it("time", () => {
    expect(formatRowTime(dbTime(30_000), NOW)).toBe("now");
    expect(formatRowTime(dbTime(59 * MIN), NOW)).toBe("59m");
    expect(formatRowTime(dbTime(60 * MIN), NOW)).toBe("1h");
    expect(formatRowTime(dbTime(23 * HOUR), NOW)).toBe("23h");
    expect(formatRowTime(dbTime(24 * HOUR), NOW)).toBe("1d");
    expect(formatRowTime(dbTime(6 * DAY), NOW)).toBe("6d");
    const old = formatRowTime(dbTime(8 * DAY), NOW);
    expect(old).not.toBe("8d");
    expect(old).toBe(new Date(NOW - 8 * DAY).toLocaleDateString());
  });

  it("reads the naive SQLite timestamp as UTC", () => {
    // 11:55 UTC is 5 minutes before NOW in every time zone.
    expect(formatRowTime("2026-12-11 11:55:00", NOW)).toBe("5m");
  });

  it("keeps the zone of a timestamp that already has one", () => {
    // toISOString output, and an explicit offset (13:55+02:00 is 11:55 UTC).
    expect(formatRowTime("2026-12-11T11:55:00.000Z", NOW)).toBe("5m");
    expect(formatRowTime("2026-12-11T13:55:00+02:00", NOW)).toBe("5m");
  });
});
