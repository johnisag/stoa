"use client";

import { useEffect, useRef } from "react";
import { Loader2, Send, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  CHAT_PROVIDER_OPTIONS,
  defaultChatModel,
  type ChatProvider,
} from "@/lib/chat-settings";
import { getAskModelOptions } from "@/lib/ask-provider";
import { useViewport } from "@/hooks/useViewport";

/**
 * The My Stoa composer: multiline, Enter sends on desktop (Shift+Enter inserts
 * a newline); on phones Enter inserts a newline and the explicit Send button
 * sends — the keyboard's Enter and dismissal are never trapped (UI-006/007).
 * The harness/model pick is a per-send override recorded on that turn (MY-018):
 * it never changes the conversation's default and never claims to migrate a
 * provider-native transcript.
 */
export function Composer({
  value,
  onChange,
  onSend,
  sending,
  locked,
  generating,
  provider,
  model,
  onProviderChange,
  onModelChange,
  draftMarked,
  offline,
}: {
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  sending: boolean;
  /** THIS conversation's send is in flight: the text stays as sent until the
   * server answers, so an acceptance clears exactly what was sent and a
   * failure keeps all of it as the draft. */
  locked: boolean;
  /** Another turn is generating — a send would be refused (one active turn). */
  generating: boolean;
  provider: ChatProvider;
  model: string;
  onProviderChange: (p: ChatProvider) => void;
  onModelChange: (m: string) => void;
  /** An unsent local draft is kept for this conversation (MY-016). */
  draftMarked: boolean;
  offline: boolean;
}) {
  const { isMobile } = useViewport();
  const taRef = useRef<HTMLTextAreaElement>(null);

  // Auto-grow the composer up to a cap (mirrors the old chat pane's grow()).
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Desktop: Enter sends, Shift+Enter inserts a newline. On phones Enter
    // falls through — the soft keyboard's newline must work and the Send
    // button is the explicit send.
    if (e.key === "Enter" && !e.shiftKey && !isMobile) {
      e.preventDefault();
      onSend();
    }
  }

  const canSend = value.trim().length > 0 && !sending && !generating;

  return (
    <div className="border-t px-3 py-2 md:px-4 md:py-3">
      <div className="mx-auto w-full max-w-[760px] space-y-1.5">
        {(draftMarked || offline || generating) && (
          <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
            {offline && (
              <>
                <WifiOff className="h-3.5 w-3.5" /> Offline — your draft is kept
                and marked not sent.
              </>
            )}
            {!offline && draftMarked && (
              <span>
                Draft — not sent. It enters history once the server accepts it.
              </span>
            )}
            {generating && <span>Replying… (one turn at a time)</span>}
          </p>
        )}
        <div className="flex items-end gap-2">
          <textarea
            ref={taRef}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={1}
            readOnly={locked}
            aria-busy={locked}
            placeholder="Ask My Stoa, or tell it what to do…"
            aria-label="Message My Stoa"
            className={cn(
              "border-input bg-background focus-visible:ring-ring/60 max-h-40 min-h-[44px] flex-1 resize-none rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2",
              locked && "opacity-60"
            )}
          />
          <Button
            onClick={onSend}
            disabled={!canSend}
            className="h-11"
            aria-label="Send message"
          >
            {sending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="mr-1 h-4 w-4" />
            )}
            Send
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Select
            value={provider}
            onValueChange={(v) => onProviderChange(v as ChatProvider)}
          >
            <SelectTrigger
              className="h-8 w-auto gap-1.5 text-xs"
              aria-label="Answering harness"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CHAT_PROVIDER_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={model} onValueChange={onModelChange}>
            <SelectTrigger
              className="h-8 w-auto gap-1.5 text-xs"
              aria-label="Model"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {getAskModelOptions(provider).map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                  {option.value === defaultChatModel(provider) && (
                    <span className="text-muted-foreground ml-1.5 text-xs">
                      · default
                    </span>
                  )}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-muted-foreground ml-auto hidden text-xs md:inline">
            {isMobile
              ? "Send button sends · Enter adds a line"
              : "Enter sends · Shift+Enter adds a line"}
          </span>
        </div>
      </div>
    </div>
  );
}
