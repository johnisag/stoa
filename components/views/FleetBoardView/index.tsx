"use client";

import { useState } from "react";
import {
  Columns3,
  HelpCircle,
  Loader2,
  AlertCircle,
  MessageCircleQuestion,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { fleetNavEntry, NavIconButton } from "@/components/nav/fleet-nav";
import { useFleetBoard } from "@/data/fleet-board/useFleetBoard";
import { useListRuns } from "@/data/pipelines/queries";
import { LANES, cardNeedsMe } from "@/lib/fleet-board/lanes";
import type { Session } from "@/lib/db";
import { RunsList } from "@/components/views/WorkflowsView/RunsList";
import { RunDetail } from "@/components/views/WorkflowsView/RunDetail";
import { FleetCard } from "./FleetCard";
import { FleetBoardHelp } from "./FleetBoardHelp";

/**
 * Runs (V3 §3.1) — the execution-evidence destination. The Fleet Board's lanes
 * stay the attention-first top half; a compact "Workflow runs" section below
 * reuses the Workflows view's RunsList/RunDetail, so workflow and Fleet
 * execution sit under one destination. A first-class pane TAB (like a
 * session), not a dialog. Mobile: lanes stack vertically; desktop: columns.
 */
export function FleetBoardView({
  onOpenSession,
  onOpenDispatch,
  onOpenWorkflows,
  onOpenVerdictInbox,
  onOpenFleetRun,
  sessions,
  onClose,
}: {
  /** Jump into a card's live worker session (ceremony rows carry a session id).
   * Threaded through FleetCard -> InboxCard; wired in the pane like WorkflowsView. */
  onOpenSession?: (sessionId: string) => void;
  /** Jump to a sibling fleet view — each renders an icon in the header; wired in
   * the pane (opens that view's tab / dialog). Optional. */
  onOpenDispatch?: () => void;
  onOpenWorkflows?: () => void;
  onOpenVerdictInbox?: () => void;
  /** Open an exact durable Fleet Management run/task in the sibling view. */
  onOpenFleetRun?: (runId: string, taskId?: string) => void;
  /** All Stoa sessions — RunDetail joins worker ids against it to gate
   * "Open session" and show each step's worktree. Optional. */
  sessions?: Session[];
  /** Optional close affordance, used on mobile where the tab strip is hidden. */
  onClose?: () => void;
}) {
  const [showHelp, setShowHelp] = useState(false);
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const {
    lanes,
    repoById,
    total,
    needsMeCount,
    elicitationCount,
    elicitationError,
    elicitationFetching,
    fleetError,
    fleetFetching,
    isLoading,
    isError,
    isFetching,
    refetch,
    refetchFleetRuns,
    refetchElicitations,
  } = useFleetBoard(true);
  // Workflow runs share the Workflows view's query (React Query dedupes), so
  // this only feeds the active count beside the section heading — no new hook.
  const { data: runsData } = useListRuns(true);
  const activeWorkflowRuns = (
    runsData?.pages.flatMap((p) => p.runs) ?? []
  ).filter((r) => r.status === "running" || r.status === "pending").length;
  // Surfaced in the header so "what needs me?" is answered without scrolling.
  // Includes Verdict Inbox cards, one card for every Fleet run with at least one
  // durable run/task/worker signal, and pending operator questions surfaced
  // above the lanes.
  const attentionCount = needsMeCount;

  return (
    <div className="bg-background flex h-full min-h-0 w-full flex-col gap-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <span className="flex min-w-0 items-center gap-2">
          <Columns3 className="h-4 w-4 flex-shrink-0" />
          <span className="text-sm font-medium">Runs</span>
          <span className="text-muted-foreground flex items-center gap-1.5 truncate text-xs">
            {isLoading ? (
              "…"
            ) : (
              <>
                {total} on the board
                {attentionCount > 0 && (
                  <span className="rounded-full bg-amber-500/15 px-1.5 text-amber-600 dark:text-amber-400">
                    {attentionCount} need you
                  </span>
                )}
              </>
            )}
          </span>
        </span>
        <div className="flex items-center gap-0.5">
          {/* Jump to a sibling fleet view. */}
          {onOpenDispatch && (
            <NavIconButton
              entry={fleetNavEntry("dispatch")}
              onClick={onOpenDispatch}
              variant="header"
              tooltipSide="bottom"
            />
          )}
          {onOpenWorkflows && (
            <NavIconButton
              entry={fleetNavEntry("workflows")}
              onClick={onOpenWorkflows}
              variant="header"
              tooltipSide="bottom"
            />
          )}
          {onOpenVerdictInbox && (
            <NavIconButton
              entry={fleetNavEntry("verdict-inbox")}
              onClick={onOpenVerdictInbox}
              variant="header"
              tooltipSide="bottom"
            />
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="How Runs works"
            title="How Runs works"
            aria-pressed={showHelp}
            onClick={() => setShowHelp((v) => !v)}
            className="h-11 w-11 md:h-8 md:w-8"
          >
            <HelpCircle className="h-4 w-4" />
          </Button>
          {onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close Runs"
              title="Close Runs"
              onClick={onClose}
              className="h-11 w-11 md:h-8 md:w-8"
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto px-4 pb-4">
        {!showHelp && fleetError && (
          <div
            className="border-destructive/30 bg-destructive/5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            data-testid="fleet-board-runs-error"
            role="status"
            aria-atomic="true"
          >
            <span className="flex min-w-0 items-center gap-2 text-sm">
              <AlertCircle
                aria-hidden="true"
                className="text-destructive h-4 w-4 flex-shrink-0"
              />
              <span>
                Fleet Management runs could not be loaded. Dispatch and inbox
                lanes remain available.
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={refetchFleetRuns}
              disabled={fleetFetching}
            >
              {fleetFetching && (
                <Loader2
                  aria-hidden="true"
                  className="mr-1 h-3.5 w-3.5 animate-spin"
                />
              )}
              Retry Fleet runs
            </Button>
          </div>
        )}
        {!showHelp && elicitationError && (
          <div
            className="border-destructive/30 bg-destructive/5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            data-testid="fleet-board-elicitations-error"
            role="status"
            aria-atomic="true"
          >
            <span className="flex min-w-0 items-center gap-2 text-sm">
              <AlertCircle
                aria-hidden="true"
                className="text-destructive h-4 w-4 flex-shrink-0"
              />
              <span>
                Operator questions could not be loaded. Fleet lanes remain
                available.
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={refetchElicitations}
              disabled={elicitationFetching}
            >
              {elicitationFetching && (
                <Loader2
                  aria-hidden="true"
                  className="mr-1 h-3.5 w-3.5 animate-spin"
                />
              )}
              Retry operator questions
            </Button>
          </div>
        )}
        {!showHelp && elicitationCount > 0 && (
          <div
            className="border-border bg-primary/5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            data-testid="fleet-board-elicitations"
          >
            <span className="flex min-w-0 items-center gap-2 text-sm">
              <MessageCircleQuestion
                aria-hidden="true"
                className="text-primary h-4 w-4 flex-shrink-0"
              />
              <span>
                {elicitationCount} operator{" "}
                {elicitationCount === 1
                  ? "question needs an answer"
                  : "questions need answers"}{" "}
                in Verdict Inbox.
              </span>
            </span>
            {onOpenVerdictInbox && (
              <Button variant="outline" size="sm" onClick={onOpenVerdictInbox}>
                Open Verdict Inbox
              </Button>
            )}
          </div>
        )}
        {showHelp ? (
          <FleetBoardHelp onClose={() => setShowHelp(false)} />
        ) : isLoading ? (
          <div className="text-muted-foreground flex items-center justify-center gap-2 py-10 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : isError ? (
          <div className="flex flex-col items-center justify-center px-4 py-12">
            <AlertCircle className="text-destructive/50 mb-3 h-10 w-10" />
            <p className="text-destructive mb-2 text-sm">
              Failed to load the board
            </p>
            <p className="text-muted-foreground mb-4 text-xs">
              {isFetching ? "Retrying…" : "Tap retry to try again."}
            </p>
            <Button
              variant="outline"
              onClick={() => refetch()}
              disabled={isFetching}
              className="gap-2"
            >
              {isFetching && <Loader2 className="h-4 w-4 animate-spin" />}
              Retry
            </Button>
          </div>
        ) : total === 0 ? (
          <div className="text-muted-foreground py-10 text-center text-sm">
            {elicitationCount > 0
              ? "No delivery work is on the board."
              : "Fleet idle — create a Fleet run or dispatch a task."}
          </div>
        ) : (
          // Mobile: lanes stack vertically (each full-width), no horizontal scroll
          // (it fights the swipe-to-open sidebar). Desktop: sm:w-max makes the row
          // wider than the pane so the OUTER overflow-auto scrolls both axes —
          // which keeps the sticky lane headers pinned (an inner overflow-x-auto
          // would break them). NOTE: sm: keys off VIEWPORT width, so a narrow split
          // pane on a wide screen still gets columns + horizontal scroll (not the
          // stacked layout) — a container-query limitation; the scroll still works.
          <div className="flex flex-col gap-4 sm:w-max sm:flex-row sm:gap-3">
            {LANES.map((lane) => {
              const all = lanes[lane.id];
              // The merged lane is the full (unbounded) history — cap it.
              const cards = lane.id === "merged" ? all.slice(0, 12) : all;
              const hidden = all.length - cards.length;
              // Highlight a lane iff it actually holds cards that need the human.
              // This is the card portion of the header count; pending operator
              // questions are represented by the separate banner above.
              const attention = all.some(cardNeedsMe);
              return (
                <div
                  key={lane.id}
                  className="flex shrink-0 flex-col gap-2 sm:w-80"
                >
                  <div className="bg-background/95 sticky top-0 z-10 flex items-center gap-2 py-1 text-xs font-medium">
                    <span
                      className={cn(
                        attention ? "text-foreground" : "text-muted-foreground"
                      )}
                    >
                      {lane.label}
                    </span>
                    <span
                      className={cn(
                        "rounded-full px-1.5 text-[11px]",
                        attention
                          ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                          : "bg-foreground/10 text-muted-foreground"
                      )}
                    >
                      {all.length}
                    </span>
                  </div>
                  {all.length === 0 ? (
                    <p className="text-muted-foreground/60 px-1 text-xs">—</p>
                  ) : (
                    <>
                      {cards.map((card) => (
                        <FleetCard
                          key={card.key}
                          card={card}
                          repoById={repoById}
                          onOpenSession={onOpenSession}
                          onOpenFleetRun={onOpenFleetRun}
                        />
                      ))}
                      {hidden > 0 && (
                        <p className="text-muted-foreground/60 px-1 text-xs">
                          +{hidden} more
                        </p>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Workflow execution evidence under the same Runs roof (V3 §3.1),
            attention first: the lanes above. Reuses the Workflows view's
            RunsList/RunDetail — no second run engine. */}
        {!showHelp && (
          <section
            className="mt-6 border-t pt-3"
            aria-label="Workflow runs"
            data-testid="workflow-runs-section"
          >
            <div className="flex items-center justify-between gap-2 py-1">
              <h2 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
                Workflow runs
              </h2>
              {activeWorkflowRuns > 0 && (
                <span className="rounded-full bg-amber-500/15 px-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                  {activeWorkflowRuns} active
                </span>
              )}
            </div>
            {openRunId ? (
              <RunDetail
                runId={openRunId}
                open={true}
                onBack={() => setOpenRunId(null)}
                onOpenSession={onOpenSession}
                sessions={sessions}
              />
            ) : (
              <RunsList open={true} onOpen={setOpenRunId} />
            )}
          </section>
        )}
      </div>
    </div>
  );
}
