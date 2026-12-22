/**
 * My Stoa — the pure prompt-history budget (MY-012) and the bounded search-text
 * normalization used by message search. No node imports beyond Buffer so the
 * selection is trivially unit-testable: the latest messages that fit BOTH the
 * 20-message and the 64 KiB bound, taken newest-first (deterministic).
 */
import {
  ASSISTANT_HISTORY_MAX_BYTES,
  ASSISTANT_HISTORY_MAX_MESSAGES,
} from "./contract";

/** One prior turn as it rides into the prompt. */
export interface AssistantHistoryItem {
  role: "user" | "assistant";
  content: string;
}

export interface SelectedHistory {
  /** Oldest-first, ready for buildCommandPrompt. */
  history: AssistantHistoryItem[];
  historyMessages: number;
  historyBytes: number;
  /** Older messages that exist but did not fit the budget. */
  olderMessagesOmitted: number;
}

export function selectPromptHistory(
  items: AssistantHistoryItem[]
): SelectedHistory {
  // Walk newest→oldest; a message that would exceed the byte bound stops the
  // walk (older ones are never considered, so the pick is always a suffix).
  const picked: AssistantHistoryItem[] = [];
  let bytes = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (picked.length >= ASSISTANT_HISTORY_MAX_MESSAGES) break;
    const size = Buffer.byteLength(items[i].content, "utf8");
    if (bytes + size > ASSISTANT_HISTORY_MAX_BYTES) break;
    bytes += size;
    picked.push(items[i]);
  }
  picked.reverse();
  return {
    history: picked,
    historyMessages: picked.length,
    historyBytes: bytes,
    olderMessagesOmitted: items.length - picked.length,
  };
}

/** The normalized plain-text copy a message search runs over: lower-case,
 * whitespace collapsed, capped at 4 KiB. */
export function normalizeSearchText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 4096);
}

/** Escape the LIKE wildcards so a search term matches itself literally. */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
