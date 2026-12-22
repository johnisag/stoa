import { describe, expect, it } from "vitest";
import type { AssistantConversation } from "@/lib/assistant/contract";
import {
  conversationDetail,
  groupConversationsByRecency,
} from "@/components/views/MyStoaView/grouping";
import { deriveConversationTitle } from "@/components/views/MyStoaView/message-bodies";

function conversation(
  over: Partial<AssistantConversation> = {}
): AssistantConversation {
  return {
    id: "c1",
    title: "Ship the release",
    projectId: null,
    defaultProvider: "claude",
    defaultModel: "opus",
    attachments: [],
    activeTurnId: null,
    status: "active",
    revision: 1,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
    lastMessageAt: "2026-12-01T10:00:00Z",
    ...over,
  };
}

describe("conversation recency grouping (V3 §3.2)", () => {
  const now = new Date("2026-12-21T15:00:00").getTime();

  it("buckets today / yesterday / previous 7 days / older and drops empties", () => {
    const today = new Date("2026-12-21T09:30:00").toISOString();
    const yesterday = new Date("2026-12-20T23:59:00").toISOString();
    const inWeek = new Date("2026-12-16T12:00:00").toISOString();
    const ancient = new Date("2026-11-02T12:00:00").toISOString();
    const groups = groupConversationsByRecency(
      [
        conversation({ id: "old", lastMessageAt: ancient }),
        conversation({ id: "week", lastMessageAt: inWeek }),
        conversation({ id: "yest", lastMessageAt: yesterday }),
        conversation({ id: "tod", lastMessageAt: today }),
      ],
      now
    );
    expect(groups.map((g) => g.label)).toEqual([
      "Today",
      "Yesterday",
      "Previous 7 days",
      "Older",
    ]);
    expect(groups[0].conversations.map((c) => c.id)).toEqual(["tod"]);
    expect(groups[3].conversations.map((c) => c.id)).toEqual(["old"]);
  });

  it("sorts newest first inside a bucket", () => {
    const earlier = new Date("2026-12-21T08:00:00").toISOString();
    const later = new Date("2026-12-21T14:00:00").toISOString();
    const groups = groupConversationsByRecency(
      [
        conversation({ id: "a", lastMessageAt: earlier }),
        conversation({ id: "b", lastMessageAt: later }),
      ],
      now
    );
    expect(groups[0].conversations.map((c) => c.id)).toEqual(["b", "a"]);
  });

  it("falls back to updatedAt when a conversation has no messages", () => {
    const groups = groupConversationsByRecency(
      [
        conversation({
          id: "fresh-empty",
          lastMessageAt: null,
          updatedAt: new Date("2026-12-21T14:59:00").toISOString(),
        }),
      ],
      now
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Today");
  });

  it("never mixes an empty set into groups", () => {
    expect(groupConversationsByRecency([], now)).toEqual([]);
  });
});

describe("conversation row detail", () => {
  const now = new Date("2026-12-21T15:00:00").getTime();

  it("state words come from the server status, drafts from the local flag", () => {
    expect(
      conversationDetail(conversation({ status: "generating" }), false, now)
    ).toBe("Generating…");
    expect(
      conversationDetail(conversation({ status: "needs_approval" }), false, now)
    ).toBe("Needs approval");
    expect(
      conversationDetail(conversation({ status: "error" }), false, now)
    ).toBe("Error");
    expect(conversationDetail(conversation(), true, now)).toBe(
      "Draft — not sent"
    );
  });

  it("otherwise a short recency stamp: the time of day inside Today and Yesterday, then a date", () => {
    const stamp = (local: string) =>
      conversationDetail(
        conversation({ lastMessageAt: new Date(local).toISOString() }),
        false,
        now
      );
    // The clock is fixed: the stamp never depends on the day the suite runs.
    const timeOf = (local: string) =>
      new Date(local).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      });
    expect(stamp("2026-12-21T09:30:00")).toBe(timeOf("2026-12-21T09:30:00"));
    // Under the "Yesterday" heading the day is already said.
    expect(stamp("2026-12-20T23:59:00")).toBe(timeOf("2026-12-20T23:59:00"));
    expect(stamp("2026-12-02T12:00:00")).toBe(
      new Date("2026-12-02T12:00:00").toLocaleDateString([], {
        month: "short",
        day: "numeric",
      })
    );
    expect(
      conversationDetail(
        conversation({ lastMessageAt: null, updatedAt: "" }),
        false,
        now
      )
    ).toBe("");
  });
});

describe("deriveConversationTitle", () => {
  it("uses the first line, clamped", () => {
    expect(deriveConversationTitle("Fix the flake\n\nand more")).toBe(
      "Fix the flake"
    );
    expect(deriveConversationTitle("x".repeat(200))).toHaveLength(80);
  });
});
