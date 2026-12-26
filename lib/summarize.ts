// How Stoa reads a Claude Code JSONL transcript into text turns. No I/O and no
// node builtins, so it is unit-testable and shareable between the server routes
// that read transcripts off disk and the code that matches turns. The caller
// owns the side effects (finding and reading the JSONL); this file owns parsing.

/** One searchable/flattenable turn extracted from a Claude transcript. */
export interface TranscriptEntry {
  role: "user" | "assistant";
  text: string;
}

/**
 * Extract the text turns from a Claude Code JSONL transcript: user messages
 * (string or stringified structured content) and assistant TEXT blocks only --
 * tool calls and thinking are dropped. One entry per qualifying line; malformed
 * and blank lines are skipped. The single source of truth for "how Stoa reads a
 * transcript into text", shared by the cross-session output search (per-turn
 * snippet matching). Pure.
 */
export function extractTranscriptEntries(jsonl: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);

      // User messages -- content is either a raw string or a structured array.
      if (entry.type === "user" && entry.message?.content) {
        const content =
          typeof entry.message.content === "string"
            ? entry.message.content
            : JSON.stringify(entry.message.content);
        out.push({ role: "user", text: content });
      }

      // Assistant text responses (skip tool calls and thinking).
      if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
        const textBlocks = entry.message.content
          .filter((block: { type: string }) => block.type === "text")
          .map((block: { text: string }) => block.text)
          .join("\n");
        if (textBlocks) out.push({ role: "assistant", text: textBlocks });
      }
    } catch {
      // Skip malformed lines
    }
  }
  return out;
}
