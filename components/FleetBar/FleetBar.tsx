"use client";

/**
 * Attention bar (#15): the sessions that need you (blocked on your input, or
 * errored), most urgent first, as clickable chips. It shows only while a session
 * other than the one in view needs you; otherwise it renders nothing, so there is
 * no "All caught up" and no idle or running totals. Clicking a chip focuses that
 * session. On a phone it is one 44 px button that goes to the session after the
 * one in view, wrapping round, so repeated taps reach every session that needs
 * you. Reads the SAME live `sessionStatuses` the sidebar does (no new polling);
 * the show/hide rule is `attentionBarState`.
 */

import { memo, useMemo } from "react";
import type { Session } from "@/lib/db";
import type { SessionStatus } from "@/components/views/types";
import {
  attentionBarState,
  nextAttentionSession,
} from "@/lib/session-attention";
import { statusGlyph } from "@/components/status-glyph";
import { cn } from "@/lib/utils";

interface FleetBarProps {
  sessions: Session[];
  sessionStatuses: Record<string, SessionStatus>;
  /** The currently-focused session id — its chip is marked current. */
  activeSessionId?: string;
  onSelect: (id: string) => void;
}

function FleetBarComponent({
  sessions,
  sessionStatuses,
  activeSessionId,
  onSelect,
}: FleetBarProps) {
  const { chips, count, visible } = useMemo(
    () => attentionBarState(sessions, sessionStatuses, activeSessionId),
    [sessions, sessionStatuses, activeSessionId]
  );

  if (!visible) return null;

  const label = count === 1 ? "1 needs you" : `${count} need you`;
  // The chip after the one in view, wrapping round (the first chip when the
  // session in view is not one), so repeated taps reach every chip. The same
  // jump primitive as Ctrl/Cmd+Shift+A. `visible` means there is a chip and
  // the target is never the session in view.
  const nextId =
    nextAttentionSession(
      chips.map((s) => s.id),
      activeSessionId,
      sessionStatuses
    ) ?? chips[0].id;
  const next = chips.find((s) => s.id === nextId) ?? chips[0];

  return (
    <>
      {/* No scrollbar: the app's desktop scrollbar would leave the 24 px
          chips too little of the 32 px strip and add a vertical bar. It is
          the app's unlayered `scrollbar-none` class, because a bracketed
          Tailwind utility loses to the unlayered thin-scrollbar rule in
          Firefox. Tab, trackpad and shift+wheel still scroll it. */}
      <div
        role="toolbar"
        aria-label={`Sessions that need you: ${label}`}
        className="bg-background scrollbar-none hidden h-8 shrink-0 items-center gap-1.5 overflow-x-auto border-b px-2 text-xs md:flex"
      >
        <span className="text-status-waiting shrink-0 px-1 font-medium">
          {label}
        </span>
        {chips.map((session) => {
          const isActive = session.id === activeSessionId;
          const status = sessionStatuses[session.id]?.status;
          const words = status === "error" ? "failed" : "needs you";
          return (
            <button
              key={session.id}
              type="button"
              onClick={() => onSelect(session.id)}
              title={`${session.name}: ${words}`}
              aria-label={`${session.name}, ${words}`}
              aria-current={isActive ? "true" : undefined}
              className={cn(
                "text-foreground focus-visible:ring-ring/60 flex h-6 max-w-[16ch] shrink-0 items-center gap-1.5 rounded-md px-1.5 transition-colors outline-none focus-visible:ring-2",
                isActive ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60"
              )}
            >
              {statusGlyph(status)}
              <span className="truncate">{session.name}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => onSelect(next.id)}
        aria-label={`${label}. Go to ${next.name}`}
        className="bg-background focus-visible:ring-ring/60 flex h-11 w-full shrink-0 items-center gap-2 border-b px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset md:hidden"
      >
        {statusGlyph(sessionStatuses[next.id]?.status)}
        <span className="text-status-waiting shrink-0 font-medium">
          {label}
        </span>
        <span className="text-muted-foreground min-w-0 truncate">
          {next.name}
        </span>
      </button>
    </>
  );
}

export const FleetBar = memo(FleetBarComponent);
