/**
 * My Stoa conversation-list grouping (V3 §3.2): conversations group by RECENCY
 * (today / yesterday / previous 7 days / older) and are never mixed into the
 * repository session groups. Pure functions — no React, no I/O.
 */
import type { AssistantConversation } from "@/lib/assistant/contract";

export interface ConversationGroup {
  label: string;
  conversations: AssistantConversation[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** A conversation's most recent activity (its last message, else its update). */
export function conversationActivityMs(c: AssistantConversation): number {
  const t = Date.parse(c.lastMessageAt ?? c.updatedAt);
  return Number.isNaN(t) ? 0 : t;
}

/** The four recency buckets, newest first; empty groups are dropped. */
export function groupConversationsByRecency(
  conversations: AssistantConversation[],
  now: number = Date.now()
): ConversationGroup[] {
  const today = startOfLocalDay(now);
  const groups: ConversationGroup[] = [
    { label: "Today", conversations: [] },
    { label: "Yesterday", conversations: [] },
    { label: "Previous 7 days", conversations: [] },
    { label: "Older", conversations: [] },
  ];
  const sorted = [...conversations].sort(
    (a, b) => conversationActivityMs(b) - conversationActivityMs(a)
  );
  for (const c of sorted) {
    const t = conversationActivityMs(c);
    if (t >= today) groups[0].conversations.push(c);
    else if (t >= today - DAY_MS) groups[1].conversations.push(c);
    else if (t >= today - 7 * DAY_MS) groups[2].conversations.push(c);
    else groups[3].conversations.push(c);
  }
  return groups.filter((g) => g.conversations.length > 0);
}

/**
 * The row's one quiet status/detail (the session-row pattern): state words come
 * from the server record only, "Draft — not sent" from the local unsent draft,
 * and otherwise a short recency stamp.
 */
export function conversationDetail(
  c: AssistantConversation,
  hasDraft: boolean,
  now: number = Date.now()
): string {
  if (hasDraft) return "Draft — not sent";
  switch (c.status) {
    case "generating":
      return "Generating…";
    case "needs_approval":
      return "Needs approval";
    case "error":
      return "Error";
    default:
      break;
  }
  const t = conversationActivityMs(c);
  if (!t) return "";
  const d = new Date(t);
  // The list is grouped by day (Today / Yesterday / …), so inside those two
  // groups only the time of day is needed; beyond them, the date.
  if (t >= startOfLocalDay(now) - DAY_MS) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
