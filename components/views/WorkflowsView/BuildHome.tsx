"use client";

import {
  FilePlus2,
  HelpCircle,
  RotateCw,
  Sparkles,
  WifiOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SavedWorkflowWithSource } from "@/data/saved-workflows/queries";
import { timeAgoIso } from "./shared";

function HomeSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden>
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="bg-muted/50 h-11 animate-pulse rounded-md border"
        />
      ))}
    </div>
  );
}

/**
 * The Build tab's default content (workflows.md 6.1): the saved-workflow list
 * plus "New workflow" with exactly two choices — Blank canvas and From
 * specifications. Defines every async state (UI-008): loading skeletons, an
 * empty state, error-with-retry (a failed load never reads as "no saved
 * workflows"), and an offline notice when showing a possibly-stale list.
 */
export function BuildHome({
  savedList,
  onOpenBlank,
  onOpenSpecs,
  onOpenWorkflow,
  onShowHelp,
}: {
  savedList: {
    data?: SavedWorkflowWithSource[];
    isLoading?: boolean;
    isError?: boolean;
    refetch?: () => void;
  };
  onOpenBlank: () => void;
  onOpenSpecs: () => void;
  onOpenWorkflow: (wf: SavedWorkflowWithSource) => void;
  onShowHelp: () => void;
}) {
  const offline =
    typeof navigator !== "undefined" && navigator.onLine === false;
  const workflows = savedList.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Workflows</h2>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="How Workflows work"
            title="How Workflows work"
            onClick={onShowHelp}
          >
            <HelpCircle className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenBlank}
          >
            <FilePlus2 className="mr-1.5 h-3.5 w-3.5" /> Blank canvas
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenSpecs}
          >
            <Sparkles className="mr-1.5 h-3.5 w-3.5" /> From specifications
          </Button>
        </div>
      </div>

      {offline && (
        <p className="flex items-center gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <WifiOff className="h-3.5 w-3.5 flex-shrink-0" aria-hidden />
          You&apos;re offline — showing the workflows from your last visit.
        </p>
      )}

      {savedList.isLoading ? (
        <div className="flex flex-col gap-3">
          <HomeSkeleton />
          <p className="text-muted-foreground text-center text-xs">
            Loading saved workflows…
          </p>
        </div>
      ) : savedList.isError ? (
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center">
          <p className="text-muted-foreground text-sm">
            Couldn&apos;t load saved workflows. Check that Stoa is running.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => savedList.refetch?.()}
          >
            <RotateCw className="mr-1.5 h-3.5 w-3.5" /> Retry
          </Button>
        </div>
      ) : workflows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center">
          <p className="text-sm font-medium">No saved workflows yet</p>
          <p className="text-muted-foreground max-w-sm text-xs leading-relaxed">
            Start from a <span className="font-medium">Blank canvas</span>, or
            generate a draft{" "}
            <span className="font-medium">From specifications</span> — an agent
            designs the graph; you review it before anything runs.
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2" aria-label="Saved workflows">
          {workflows.map((wf) => (
            <li key={wf.id}>
              <button
                type="button"
                onClick={() => onOpenWorkflow(wf)}
                className="hover:border-foreground/20 hover:bg-accent/40 flex h-11 w-full items-center justify-between gap-3 rounded-md border px-3 text-left transition-colors md:h-8"
              >
                <span className="min-w-0 flex-1 truncate text-sm font-medium">
                  {wf.name}
                </span>
                <span className="text-muted-foreground flex-shrink-0 text-xs">
                  rev {wf.revision} · {wf.doc.nodes.length} step
                  {wf.doc.nodes.length === 1 ? "" : "s"}
                  {wf.updatedAt ? ` · ${timeAgoIso(wf.updatedAt)}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
