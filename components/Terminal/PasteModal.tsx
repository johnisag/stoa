"use client";

import { useState } from "react";
import { X, Send } from "lucide-react";
import { useEscapeToClose } from "@/hooks/useEscapeToClose";

// Manual paste modal for when the Clipboard API is unavailable or denied.
// Rendered once by Terminal (shared by desktop floating actions, the mobile
// toolbar, and imperative pasteFromClipboard). Callers pass xterm `term.paste`
// as `onPaste` so multi-line text lands as ONE paste — never char-by-char
// keystrokes. Every close path (Send, X, backdrop, Escape) clears the draft;
// only Send injects terminal bytes.
export function PasteModal({
  open,
  onClose,
  onPaste,
}: {
  open: boolean;
  onClose: () => void;
  onPaste: (text: string) => void;
}) {
  const [text, setText] = useState("");

  const handleClose = () => {
    setText("");
    onClose();
  };

  // Escape closes without pasting (parity with SnippetsModal / SnippetFillInDialog).
  useEscapeToClose(open, handleClose);

  if (!open) return null;

  const handleSend = () => {
    if (!text) return;
    onPaste(text);
    handleClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Paste text"
        className="bg-background w-[90%] max-w-md rounded-xl p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="text-sm font-medium">Paste text</span>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close paste dialog"
            className="hover:bg-muted rounded-md p-1"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const pasted = e.clipboardData?.getData("text");
            if (pasted) {
              e.preventDefault();
              const ta = e.currentTarget;
              setText(
                ta.value.slice(0, ta.selectionStart) +
                  pasted +
                  ta.value.slice(ta.selectionEnd)
              );
            }
          }}
          aria-label="Manual paste text"
          placeholder="Tap here, then long-press to paste..."
          autoFocus
          className="bg-muted focus:ring-primary h-24 w-full resize-none rounded-lg px-3 py-2 text-sm focus:ring-2 focus:outline-none"
        />
        <button
          type="button"
          onClick={handleSend}
          disabled={!text}
          className="bg-primary text-primary-foreground mt-3 flex w-full items-center justify-center gap-2 rounded-lg py-2.5 font-medium disabled:opacity-50"
        >
          <Send className="h-4 w-4" />
          Send to Terminal
        </button>
      </div>
    </div>
  );
}
