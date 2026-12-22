"use client";

import { ChevronDown, Loader2, RotateCw } from "lucide-react";
import { useListRuns } from "@/data/pipelines/queries";
import type { WorkflowRunSummary } from "@/lib/pipeline/run-contract";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Centered, runStatusMeta, timeAgoIso } from "./shared";

/** Terminal steps no longer count as outstanding work. */
function doneCount(steps: WorkflowRunSummary["steps"]): number {
  return steps.succeeded + steps.failed + steps.skipped;
}

function totalSteps(steps: WorkflowRunSummary["steps"]): number {
  return Object.values(steps).reduce((a, b) => a + b, 0);
}

/** A layout-stable loading skeleton (never a bare spinner): three run-row shapes. */
function RunsSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden>
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="bg-card h-[62px] animate-pulse rounded-md border"
        />
      ))}
    </div>
  );
}

/**
 * The recent-runs list (paginated summaries — Load more fetches the next page
 * via `nextOffset`). Click a row to open its detail. A failed load shows an
 * explicit error with Retry — never the empty state, which would read as
 * "no runs" (UI-008).
 */
export function RunsList({
  open,
  onOpen,
}: {
  open: boolean;
  onOpen: (id: string) => void;
}) {
  const {
    data,
    isLoading,
    isError,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useListRuns(open);
  const runs = data?.pages.flatMap((p) => p.runs) ?? [];

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3">
        <RunsSkeleton />
        <p className="text-muted-foreground text-center text-xs">
          Loading runs…
        </p>
      </div>
    );
  }
  if (isError) {
    return (
      <Centered className="flex-col text-red-500">
        <span>Couldn&apos;t load runs. Check that Stoa is running.</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void refetch();
          }}
        >
          <RotateCw className="mr-1.5 h-3.5 w-3.5" /> Retry
        </Button>
      </Centered>
    );
  }
  if (runs.length === 0) {
    return <Centered>No runs yet — start one from the Build tab.</Centered>;
  }

  return (
    <div className="flex flex-col gap-2">
      {runs.map((run) => {
        const meta = runStatusMeta(run.status);
        return (
          <button
            key={run.id}
            type="button"
            onClick={() => onOpen(run.id)}
            className="bg-card hover:border-foreground/20 flex flex-col gap-1.5 rounded-md border p-3 text-left text-sm transition-colors"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium">{run.name}</span>
              <span
                className={cn(
                  "flex-shrink-0 rounded px-1.5 py-0.5 text-[11px]",
                  meta.badge
                )}
              >
                {meta.label}
              </span>
            </div>
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <span>
                {doneCount(run.steps)}/{totalSteps(run.steps)} steps
              </span>
              <span>·</span>
              <span>{timeAgoIso(run.createdAt)}</span>
              {run.definitionRevision != null && (
                <>
                  <span>·</span>
                  <span>rev {run.definitionRevision}</span>
                </>
              )}
            </div>
          </button>
        );
      })}
      {hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-center"
          disabled={isFetchingNextPage}
          onClick={() => {
            void fetchNextPage();
          }}
        >
          {isFetchingNextPage ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
          ) : (
            <ChevronDown className="mr-1.5 h-3.5 w-3.5" />
          )}
          Load more
        </Button>
      )}
    </div>
  );
}
