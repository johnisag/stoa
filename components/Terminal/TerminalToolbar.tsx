"use client";

import { useCallback, useState } from "react";
import {
  Clipboard,
  Mic,
  MicOff,
  Paperclip,
  FileText,
  MousePointer2,
  Copy,
  FileCode,
  MessageSquarePlus,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { toMarkdownBlock } from "@/lib/markdown-block";
import { useSpeechRecognition } from "@/hooks/useSpeechRecognition";
import { triggerHaptic } from "@/hooks/useHaptics";
import { SnippetsModal } from "./SnippetsModal";
import { SnippetChipBar } from "./SnippetChipBar";
import { copyTextWithFallback } from "./copy-selection";

// ANSI escape sequences
const SPECIAL_KEYS = {
  UP: "\x1b[A",
  DOWN: "\x1b[B",
  LEFT: "\x1b[D",
  RIGHT: "\x1b[C",
  ESC: "\x1b",
  TAB: "\t",
  CTRL_C: "\x03",
  CTRL_D: "\x04",
  CTRL_Z: "\x1a",
  CTRL_L: "\x0c",
} as const;

interface TerminalToolbarProps {
  onKeyPress: (key: string) => void;
  /** Bracketed-paste injector (the Terminal's xterm `paste`). Snippet inserts
   * go through THIS so a multi-line snippet lands as ONE paste — char-by-char
   * onKeyPress would submit at every newline, auto-executing lines the user
   * never confirmed (the desktop Pane already inserts snippets via
   * terminalRef.paste for the same reason). The ESC[200~/201~ wrapping only
   * applies when the running app enables bracketed paste (mode 2004) — the
   * same residual as the desktop path. Falls back to key-by-key sending
   * when absent. */
  onPaste?: (text: string) => void;
  onFilePicker?: () => void;
  /** Copies the selection; resolves/returns true ONLY when the copy landed. */
  onCopy?: () => boolean | Promise<boolean>;
  onAttachSelection?: () => boolean; // Inject the selection into the agent's prompt
  selectMode?: boolean;
  onSelectModeChange?: (enabled: boolean) => void;
  visible?: boolean;
  onPasteFromClipboard?: () => Promise<void>;
  /** Opens the manual paste modal when `onPasteFromClipboard` is not wired. */
  onOpenManualPaste?: () => void;
}

export function TerminalToolbar({
  onKeyPress,
  onPaste,
  onFilePicker,
  onCopy,
  onAttachSelection,
  selectMode = false,
  onSelectModeChange,
  visible = true,
  onPasteFromClipboard,
  onOpenManualPaste,
}: TerminalToolbarProps) {
  const [showSnippetsModal, setShowSnippetsModal] = useState(false);
  const [shiftActive, setShiftActive] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState(false);
  const [markdownFeedback, setMarkdownFeedback] = useState(false);

  // Send text character-by-character to terminal
  const sendText = useCallback(
    (text: string) => {
      for (const char of text) {
        onKeyPress(char);
      }
    },
    [onKeyPress]
  );

  const {
    isListening,
    isSupported: isMicSupported,
    toggle: toggleMic,
  } = useSpeechRecognition(sendText);

  // Handle copy with visual feedback — flash success only after onCopy confirms
  // the clipboard write actually landed (never on a rejected/failed copy).
  const handleCopy = useCallback(() => {
    if (!onCopy) return;
    void Promise.resolve(onCopy()).then(
      (ok) => {
        if (!ok) return;
        triggerHaptic("copy"); // #41: light tick on a landed copy (mobile toolbar)
        setCopyFeedback(true);
        setTimeout(() => setCopyFeedback(false), 1000);
      },
      () => {}
    );
  }, [onCopy]);

  // Copy the selection as a fenced Markdown code block (ANSI/control bytes
  // stripped), ready to paste into an issue / notes / channel. Reads the DOM
  // selection directly: this action only renders in select mode, where the
  // selectable text is the overlay <pre>. An empty selection is a silent no-op;
  // a failed write shows an honest error and never flashes green.
  const handleCopyMarkdown = useCallback(() => {
    const markdown = toMarkdownBlock(window.getSelection()?.toString() ?? "");
    if (!markdown) return;
    void copyTextWithFallback(markdown).then((ok) => {
      if (ok) {
        triggerHaptic("copy"); // #41: light tick only once the write LANDED
        setMarkdownFeedback(true);
        setTimeout(() => setMarkdownFeedback(false), 1000);
      } else {
        toast.error("Could not copy to clipboard");
      }
    });
  }, []);

  if (!visible) return null;

  const buttons = [
    { label: "Esc", key: SPECIAL_KEYS.ESC },
    { label: "^C", key: SPECIAL_KEYS.CTRL_C, highlight: true },
    { label: "Tab", key: SPECIAL_KEYS.TAB },
    { label: "^D", key: SPECIAL_KEYS.CTRL_D },
    { label: "←", key: SPECIAL_KEYS.LEFT },
    { label: "→", key: SPECIAL_KEYS.RIGHT },
    { label: "↑", key: SPECIAL_KEYS.UP },
    { label: "↓", key: SPECIAL_KEYS.DOWN },
  ];

  return (
    <>
      <SnippetsModal
        open={showSnippetsModal}
        onClose={() => setShowSnippetsModal(false)}
        onInsert={onPaste ?? sendText}
      />
      {/* #33: one-tap snippet chips, above the key row. This toolbar only
          mounts on mobile (isMobile in the parent Terminal), so the chips are
          desktop-hidden for free; the bar hides itself when no snippets.
          Inserts route through onPaste (bracketed paste) — see the prop doc. */}
      <SnippetChipBar onInsert={onPaste ?? sendText} />
      <div
        className="bg-background/95 border-border scrollbar-none flex items-center gap-1 overflow-x-auto border-t px-2 py-1.5 backdrop-blur"
        onTouchEnd={(e) => e.stopPropagation()}
      >
        {/* Mic button */}
        {isMicSupported && (
          <button
            type="button"
            title={isListening ? "Stop dictation" : "Dictate to terminal"}
            aria-label={isListening ? "Stop dictation" : "Dictate to terminal"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              toggleMic();
            }}
            className={cn(
              "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
              isListening
                ? "animate-pulse bg-red-500 text-white"
                : "bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground"
            )}
          >
            {isListening ? (
              <MicOff className="h-4 w-4" />
            ) : (
              <Mic className="h-4 w-4" />
            )}
          </button>
        )}

        {/* Paste button */}
        <button
          type="button"
          title="Paste from clipboard"
          aria-label="Paste from clipboard"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            if (onPasteFromClipboard) {
              void onPasteFromClipboard();
            } else {
              onOpenManualPaste?.();
            }
          }}
          className="bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium"
        >
          <Clipboard className="h-4 w-4" />
        </button>

        {/* Select mode toggle */}
        {onSelectModeChange && (
          <button
            type="button"
            title="Select text"
            aria-label="Select text"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onSelectModeChange(!selectMode);
            }}
            className={cn(
              "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
              selectMode
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground"
            )}
          >
            <MousePointer2 className="h-4 w-4" />
          </button>
        )}

        {/* Copy button - shown when in select mode */}
        {selectMode && onCopy && (
          <button
            type="button"
            title="Copy selection"
            aria-label="Copy selection"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              handleCopy();
            }}
            className={cn(
              "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
              copyFeedback
                ? "bg-green-500 text-white"
                : "bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground"
            )}
          >
            <Copy className="h-4 w-4" />
          </button>
        )}

        {/* Copy-as-Markdown button - shown next to Copy in select mode. Wraps
            the selection in a fenced code block ready to paste into an
            issue/Notes/channel. */}
        {selectMode && onCopy && (
          <button
            type="button"
            title="Copy selection as Markdown"
            aria-label="Copy selection as Markdown"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              handleCopyMarkdown();
            }}
            className={cn(
              "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
              markdownFeedback
                ? "bg-green-500 text-white"
                : "bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground"
            )}
          >
            <FileCode className="h-4 w-4" />
          </button>
        )}

        {/* Attach-to-agent button - shown when in select mode. Injects the
            selected text into the active agent's prompt (toast comes from the
            handler in the parent Terminal). */}
        {selectMode && onAttachSelection && (
          <button
            type="button"
            title="Attach selection to running agent"
            aria-label="Attach selection to running agent"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onAttachSelection();
            }}
            className="bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>
        )}

        {/* File picker button */}
        {onFilePicker && (
          <button
            type="button"
            title="Attach file"
            aria-label="Attach file"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onFilePicker();
            }}
            className="bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <Paperclip className="h-4 w-4" />
          </button>
        )}

        {/* Snippets button */}
        <button
          type="button"
          title="Insert snippet"
          aria-label="Insert snippet"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            setShowSnippetsModal(true);
          }}
          className="bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium"
        >
          <FileText className="h-4 w-4" />
        </button>

        {/* Divider */}
        <div className="bg-border mx-1 h-6 w-px" />

        {/* Shift toggle — tap first, then ↵ to send a newline (Shift+Enter) */}
        <button
          type="button"
          title="Shift+Enter for newline — tap ⇧ then ↵"
          aria-label="Shift modifier — tap then press Enter to send a newline"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            setShiftActive(!shiftActive);
          }}
          className={cn(
            "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
            shiftActive
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground"
          )}
        >
          ⇧
        </button>

        {/* Enter key - sends \n if shift active, \r otherwise */}
        <button
          type="button"
          title={shiftActive ? "Send newline (Shift+Enter)" : "Send Enter"}
          aria-label={shiftActive ? "Send newline (Shift+Enter)" : "Send Enter"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            triggerHaptic("send"); // #41: crisp tick when submitting to the terminal
            onKeyPress(shiftActive ? "\n" : "\r");
            setShiftActive(false);
          }}
          className="bg-secondary text-secondary-foreground active:bg-primary active:text-primary-foreground inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium"
        >
          ↵
        </button>

        {/* Special keys */}
        {buttons.map((btn) => (
          <button
            type="button"
            key={btn.label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onKeyPress(btn.key);
            }}
            className={cn(
              "inline-flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium",
              "active:bg-primary active:text-primary-foreground",
              btn.highlight
                ? "bg-red-500/20 text-red-500"
                : "bg-secondary text-secondary-foreground"
            )}
          >
            {btn.label}
          </button>
        ))}
      </div>
    </>
  );
}
