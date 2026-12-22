"use client";

import { useEffect, useState } from "react";
import { HelpCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { fleetNavEntry, NavIconButton } from "@/components/nav/fleet-nav";
import { useListRuns } from "@/data/pipelines/queries";
import { useSavedWorkflows } from "@/data/saved-workflows/queries";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type { Session } from "@/lib/db";
import { RunsList } from "./RunsList";
import { RunDetail } from "./RunDetail";
import { WorkflowsHelp } from "./WorkflowsHelp";
import { WorkflowBuilder } from "./WorkflowBuilder";
import { BuildHome } from "./BuildHome";
import {
  loadWorkflowsViewState,
  saveWorkflowsViewState,
  type WorkflowsTab as Tab,
} from "@/lib/workflows-view-state";
import {
  subscribePendingDesignerRequest,
  takePendingDesignerRequest,
  type PendingDesignerRequest,
} from "@/lib/workflow-designer-intake";

/**
 * Workflows control plane — a pane tab with exactly two tabs: Build (default)
 * and Runs. Build's default content is the saved-workflow list plus "New
 * workflow" (Blank canvas / From specifications); opening one shows the
 * designer. Runs owns durable, server-owned runs' live step states. Both ride
 * the /api/pipelines backend.
 */
export function WorkflowsView({
  tabId,
  sessions,
  onOpenSession,
  onOpenSessionInNewTab,
  onOpenDispatch,
  onOpenVerdictInbox,
  onOpenFleetBoard,
  onClose,
}: {
  /**
   * The pane tab id this view lives in. Used to persist the view (sub-tab,
   * open run) per tab so it survives a reload — the way a session tab
   * re-attaches to its backend. Optional for callers that don't have one
   * (persistence is simply skipped).
   */
  tabId?: string;
  /** All Stoa sessions — RunDetail joins worker ids against it to gate
   * "Open session" (only interactive sessions are attachable). */
  sessions: Session[];
  /**
   * Jump to a finished step's spawned worker by its Stoa session id. Optional —
   * threaded down to RunDetail; supplied from the pane (attach machinery).
   */
  onOpenSession?: (sessionId: string) => void;
  /**
   * Open a finished step's worker in a NEW pane tab (side-by-side with this
   * workflows tab) instead of replacing it. Preferred over onOpenSession when
   * supplied — it's the "workflows sit next to sessions" promise.
   */
  onOpenSessionInNewTab?: (sessionId: string) => void;
  /** Jump to a sibling fleet dialog (opens the target while this tab stays open).
   * Optional — each renders an icon in the header; wired in the pane. */
  onOpenDispatch?: () => void;
  onOpenVerdictInbox?: () => void;
  onOpenFleetBoard?: () => void;
  /** Optional close affordance, used on mobile where the tab strip is hidden. */
  onClose?: () => void;
}) {
  // Seed from any persisted per-tab state (restored on reload). Read once on
  // mount — the component is keyed by tab id, so a fresh mount per tab.
  const [restored] = useState(() => loadWorkflowsViewState(tabId));
  const [tab, setTab] = useState<Tab>(restored.tab);
  const [openRunId, setOpenRunId] = useState<string | null>(restored.openRunId);
  // The designer vs the Build home — transient (a reload lands on the home;
  // the canvas doc itself isn't persisted).
  const [designerOpen, setDesignerOpen] = useState(false);
  // The generate form is opened by Build home, the designer's top bar, or a
  // My Stoa "prefill the specification-source form" handoff.
  const [generateOpen, setGenerateOpen] = useState(false);
  // A My Stoa handoff routed to the designer (consumed once by the builder).
  const [intake, setIntake] = useState<PendingDesignerRequest | null>(null);
  // Transient — intentionally not persisted (see workflows-view-state.ts).
  const [showHelp, setShowHelp] = useState(false);

  // Persist the view whenever it changes so a reload lands back where we were.
  useEffect(() => {
    saveWorkflowsViewState(tabId, { tab, openRunId });
  }, [tabId, tab, openRunId]);

  // WF-060/061: consume a pending designer handoff when the Build tab mounts,
  // or while it is already open (subscription). One-shot read per arrival.
  useEffect(() => {
    const consume = () => {
      const request = takePendingDesignerRequest();
      if (!request) return;
      setTab("build");
      setShowHelp(false);
      setDesignerOpen(true);
      setIntake(request);
    };
    consume();
    return subscribePendingDesignerRequest(consume);
  }, []);

  // Drives the "Runs" tab's active-count badge (deduped with RunsList's query;
  // pages flattened — the badge counts every loaded run, not just the first page).
  const { data: runsData } = useListRuns(true);
  const active = (runsData?.pages.flatMap((p) => p.runs) ?? []).filter(
    (r) => r.status === "running" || r.status === "pending"
  ).length;
  // The Build home's saved-workflow list (also feeds the builder's history).
  const savedList = useSavedWorkflows(tab === "build");

  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: "build", label: "Build" },
    { key: "runs", label: "Runs", count: active },
  ];

  // A freshly started run jumps straight to its detail on the Runs tab.
  function goToRun(id: string) {
    setOpenRunId(id);
    setShowHelp(false);
    setTab("runs");
  }

  // Open a saved workflow in the designer. Routed through the same one-shot
  // intake channel so the builder's single consumer handles it (dirty-canvas
  // confirm included); the row's own doc rides along so no extra fetch is
  // needed when the list already has it.
  function openSavedWorkflow(wf: { id: string; doc: BuilderDoc }) {
    setDesignerOpen(true);
    setIntake({
      kind: "document",
      doc: wf.doc,
      savedWorkflowId: wf.id,
    });
  }

  return (
    <div className="bg-background flex h-full min-h-0 w-full flex-col gap-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <SegmentedTabs
          ariaLabel="Workflows sections"
          value={tab}
          onChange={(key) => {
            setTab(key);
            setShowHelp(false);
          }}
          tabs={tabs.map((t) => ({
            key: t.key,
            label: t.label,
            badge: t.count != null ? { count: t.count } : undefined,
          }))}
        />
        <div className="flex items-center gap-0.5">
          {onOpenDispatch && (
            <NavIconButton
              entry={fleetNavEntry("dispatch")}
              onClick={onOpenDispatch}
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
          {onOpenFleetBoard && (
            <NavIconButton
              entry={fleetNavEntry("fleet-board")}
              onClick={onOpenFleetBoard}
              variant="header"
              tooltipSide="bottom"
            />
          )}
          {/* The designer's top bar owns the Build tab's help affordance (and
              Build home has its own); the view-level one covers Runs. */}
          {tab === "runs" && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="How Workflows work"
              title="How Workflows work"
              aria-pressed={showHelp}
              onClick={() => setShowHelp((v) => !v)}
            >
              <HelpCircle className="h-4 w-4" />
            </Button>
          )}
          {onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close workflows"
              title="Close workflows"
              onClick={onClose}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <div
        className={
          tab === "build"
            ? "flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4"
            : "flex-1 overflow-y-auto px-4 pb-4"
        }
      >
        {showHelp ? (
          <WorkflowsHelp onClose={() => setShowHelp(false)} />
        ) : tab === "runs" ? (
          openRunId ? (
            <RunDetail
              runId={openRunId}
              open={true}
              onBack={() => setOpenRunId(null)}
              onOpenSession={onOpenSessionInNewTab ?? onOpenSession}
              sessions={sessions}
            />
          ) : (
            <RunsList open={true} onOpen={setOpenRunId} />
          )
        ) : designerOpen ? (
          <WorkflowBuilder
            onStarted={goToRun}
            onBack={() => setDesignerOpen(false)}
            onShowHelp={() => setShowHelp(true)}
            intake={intake}
            onIntakeConsumed={() => setIntake(null)}
            generateOpen={generateOpen}
            onGenerateOpenChange={setGenerateOpen}
          />
        ) : (
          <BuildHome
            savedList={savedList}
            onOpenBlank={() => {
              setDesignerOpen(true);
              setIntake({ kind: "blank" });
            }}
            onOpenSpecs={() => {
              // The form opens over a fresh canvas; applying its draft asks
              // before replacing anything (WF-028), so no intake is needed.
              setDesignerOpen(true);
              setGenerateOpen(true);
            }}
            onOpenWorkflow={openSavedWorkflow}
            onShowHelp={() => setShowHelp(true)}
          />
        )}
      </div>
    </div>
  );
}
