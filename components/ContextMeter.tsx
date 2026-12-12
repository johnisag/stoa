"use client";

import { Gauge } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSessionCosts } from "@/hooks/useSessionCosts";
import {
  contextWindowFor,
  tokenMeter,
  type ContextTone,
} from "@/lib/context-window";

const fmt = (n: number) => n.toLocaleString();
const pctLabel = (pct: number) => `${Math.round(pct * 100)}%`;

// Quiet text on the pane bar; colour only when the window is nearly full
// (amber from 70%, red from 90%). Complete literals: Tailwind only generates
// classes it sees as whole strings.
const TEXT: Record<ContextTone, string> = {
  ok: "text-muted-foreground flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
  warn: "text-status-waiting flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
  full: "text-status-error flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
};

/**
 * Per-session context-window meter for the pane bar: how full the agent's
 * context is (live occupancy ÷ the model's approximate window), quiet text
 * that turns amber, then red, as it fills so silent context exhaustion is
 * visible. Self-contained (reads useSessionCosts, the same transcript-token
 * signal as the spend figure) so it doesn't thread token counts through every
 * view. Hidden until a tracked provider has a non-zero reading. Not the fleet
 * spend figure (Settings & tools > Spend).
 */
export function ContextMeter({ sessionId }: { sessionId: string }) {
  const { data } = useSessionCosts();
  const cost = data?.sessions[sessionId];
  if (!cost) return null;

  if (cost.trackable && !cost.supported) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            aria-label="Context window tracking unavailable"
            className={TEXT.ok}
          >
            <Gauge className="h-3 w-3" />?
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-xs">
          <p className="font-medium">Context window unavailable</p>
          <p className="text-muted-foreground mt-1 text-[10px]">
            Tracking is paused until Stoa can verify this provider session.
          </p>
        </TooltipContent>
      </Tooltip>
    );
  }

  // Hide for untracked agents / before the first reading lands.
  if (!cost.supported || cost.contextTokens <= 0) return null;

  const window =
    cost.contextWindow && cost.contextWindow > 0
      ? cost.contextWindow
      : contextWindowFor(cost.model);
  const { pct, tone } = tokenMeter(cost.contextTokens, window);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={`Context window ${pctLabel(pct)} full`}
          className={TEXT[tone]}
        >
          <Gauge className="h-3 w-3" />
          {pctLabel(pct)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <p className="font-medium">Context window · {pctLabel(pct)} full</p>
        <p className="tabular-nums">
          ~{fmt(cost.contextTokens)} / {fmt(window)} tokens
        </p>
        {tone !== "ok" && (
          <p className="text-muted-foreground mt-1 text-[10px]">
            Near the limit — use “Fresh start” to summarize into a new session.
          </p>
        )}
        <p className="text-muted-foreground mt-1 text-[10px]">
          Estimate from the last turn’s input vs an approximate model cap.
        </p>
      </TooltipContent>
    </Tooltip>
  );
}
