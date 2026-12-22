/**
 * The pure prompt-history budget (MY-012) and the bounded search-text
 * normalization: the latest messages that fit BOTH the 20-message and the
 * 64 KiB bound, chosen deterministically newest-first, with exact omission
 * disclosure. Pure — no database.
 */
import { describe, it, expect } from "vitest";
import {
  selectPromptHistory,
  normalizeSearchText,
  escapeLike,
  type AssistantHistoryItem,
} from "@/lib/assistant/history";
import {
  ASSISTANT_HISTORY_MAX_BYTES,
  ASSISTANT_HISTORY_MAX_MESSAGES,
} from "@/lib/assistant/contract";

function items(n: number, content = "m"): AssistantHistoryItem[] {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `${content}${i}`,
  }));
}

describe("selectPromptHistory — message bound", () => {
  it("keeps the newest 20 messages, oldest first", () => {
    const all = items(30);
    const picked = selectPromptHistory(all);
    expect(picked.history).toHaveLength(ASSISTANT_HISTORY_MAX_MESSAGES);
    expect(picked.history[0].content).toBe("m10");
    expect(picked.history[19].content).toBe("m29");
    expect(picked.historyMessages).toBe(20);
    expect(picked.olderMessagesOmitted).toBe(10);
  });

  it("returns everything when under the bound", () => {
    const picked = selectPromptHistory(items(3));
    expect(picked.history).toHaveLength(3);
    expect(picked.olderMessagesOmitted).toBe(0);
  });

  it("orders the picked window oldest-first even when byte-capped", () => {
    // 65500 bytes for the newest message leaves room for only the two most
    // recent 14-byte smalls (65500 + 28 = 65528 ≤ 64 KiB; a third would spill).
    const big = { role: "user" as const, content: "x".repeat(65_500) };
    const smalls = items(5, "small-message");
    const picked = selectPromptHistory([...smalls, big]);
    expect(picked.history).toHaveLength(3);
    expect(picked.history[0].content).toBe("small-message3");
    expect(picked.history[1].content).toBe("small-message4");
    expect(picked.history[2].content).toBe(big.content);
    expect(picked.historyBytes).toBe(65_500 + 28);
    expect(picked.olderMessagesOmitted).toBe(3);
  });
});

describe("selectPromptHistory — byte bound", () => {
  it("stops at the oldest message that would exceed 64 KiB", () => {
    const tooBig = "y".repeat(ASSISTANT_HISTORY_MAX_BYTES - 1); // 65535 > remaining
    const picked = selectPromptHistory([
      ...items(3),
      { role: "user", content: tooBig },
      { role: "assistant", content: "newest fits" },
    ]);
    // The newest message fits; the next-older one alone busts the budget, so
    // the walk stops there and everything older is disclosed as omitted.
    expect(picked.history).toHaveLength(1);
    expect(picked.history[0].content).toBe("newest fits");
    expect(picked.historyBytes).toBe("newest fits".length);
    expect(picked.olderMessagesOmitted).toBe(4);
  });

  it("counts bytes exactly for multi-byte content", () => {
    const content = "é".repeat(10); // 2 bytes each
    const picked = selectPromptHistory([{ role: "user", content }]);
    expect(picked.historyBytes).toBe(20);
    expect(picked.historyMessages).toBe(1);
  });

  it("omits everything when the newest message alone exceeds the budget", () => {
    const picked = selectPromptHistory([
      ...items(4),
      { role: "user", content: "z".repeat(ASSISTANT_HISTORY_MAX_BYTES + 1) },
    ]);
    expect(picked.history).toHaveLength(0);
    expect(picked.historyBytes).toBe(0);
    expect(picked.olderMessagesOmitted).toBe(5);
  });
});

describe("normalizeSearchText / escapeLike", () => {
  it("lower-cases, collapses whitespace, and caps at 4 KiB", () => {
    expect(normalizeSearchText("  Hello\t\tWORLD\n\nagain ")).toBe(
      "hello world again"
    );
    expect(normalizeSearchText("a".repeat(5000))).toHaveLength(4096);
  });

  it("escapes the LIKE wildcards so a term matches itself literally", () => {
    expect(escapeLike("50%_off\\d")).toBe("50\\%\\_off\\\\d");
  });
});
