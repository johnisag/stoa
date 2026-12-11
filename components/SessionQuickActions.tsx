"use client";

import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { toast } from "sonner";
import type { SessionStatus } from "@/lib/status-detector";
import { useRespondToSession } from "@/data/sessions/queries";
import { triggerHaptic } from "@/hooks/useHaptics";

/**
 * Stop a session through the same /respond endpoint as the lock-screen
 * notification's Stop button. Shared by the row's hover Stop and the row menu's
 * "Stop session" item, so both give the same haptic and the same error toast.
 */
export function useStopSession(sessionId: string, name: string) {
  const respond = useRespondToSession();
  const stop = () => {
    // #41: subtle tactile confirmation on the tap (no-op off mobile — vibrate
    // is unsupported there).
    triggerHaptic("kill");
    respond.mutate(
      { sessionId, action: "stop" },
      {
        onError: (err) => toast.error(`Couldn't stop ${name}: ${err.message}`),
      }
    );
  };
  return { stop, isPending: respond.isPending };
}

/**
 * Per-row Stop — one icon button, revealed on hover and keyboard focus with a
 * desktop pointer (on touch, Stop lives in the row's More menu). Self-contained
 * (reads its own mutation hook) so it doesn't thread a callback through every
 * list view and preserves the SessionCard memo. Offered for every session that
 * is not stopped: a finished turn reads idle and must stay stoppable, and the
 * server accepts stop for any live session.
 */
export function SessionQuickActions({
  sessionId,
  status,
  hasPrompt,
  name,
}: {
  sessionId: string;
  status: SessionStatus;
  hasPrompt?: boolean;
  name: string;
}) {
  const { stop, isPending } = useStopSession(sessionId, name);
  // Optimistic dismiss: hide the button the instant it is tapped (don't wait
  // for a status change that may never come — e.g. a conductor that's "waiting"
  // for your next message, not at a prompt). Reset when the status changes, so a
  // genuinely new actionable state surfaces a fresh button.
  const [acted, setActed] = useState(false);
  // Re-arm the button when the actionable state changes — a new status OR a prompt
  // appearing/clearing (a prompt can arrive while status stays "waiting"). (A direct
  // prompt→prompt swap with no gap doesn't re-arm here — threading the prompt line
  // would; tracked as a follow-up — but the button returns on the next status tick.)
  useEffect(() => setActed(false), [status, hasPrompt]);

  if (status === "dead" || acted) return null;

  return (
    <span
      className="contents"
      // Stop both click (card select/open) and pointerdown (the card's
      // ContextMenuTrigger long-press on touch) from bubbling to the row.
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        disabled={isPending}
        aria-label={`Stop ${name}`}
        title="Stop"
        className="text-muted-foreground hover:bg-background hover:text-status-error focus-visible:ring-ring/60 hidden h-6 w-6 shrink-0 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:inline-flex md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:hidden"
        onClick={(e) => {
          e.stopPropagation();
          // The button unmounts below; hand focus to the row's own button so a
          // keyboard user keeps their place instead of landing on <body>.
          e.currentTarget
            .closest("[data-session-row]")
            ?.querySelector<HTMLElement>("[data-row-primary]")
            ?.focus();
          setActed(true); // vanish immediately on tap
          stop();
        }}
      >
        <Square className="h-3.5 w-3.5" />
      </button>
    </span>
  );
}
