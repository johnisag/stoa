"use client";

import { useMemo, useRef, useState } from "react";
import { Loader2, Play } from "lucide-react";
import { toast } from "sonner";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type { WorkflowFieldError } from "@/lib/pipeline/run-contract";
import { useStartRun } from "@/data/pipelines/queries";
import { WorkflowApiError } from "@/data/pipelines/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  summarizeWorkerProfiles,
  worktreeBehaviorText,
} from "./builder-helpers";

/** A fresh UUID for one Start intent (falls back when crypto.randomUUID is unavailable). */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `start-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** One review row: muted label, value, stacked on a phone. */
function ReviewRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <dt className="text-muted-foreground flex-shrink-0 text-xs">{label}</dt>
      <dd className="min-w-0 text-xs">{children}</dd>
    </div>
  );
}

/**
 * WF-050's dirty-canvas gate: Start always runs a SAVED revision, so unsaved
 * work must first be saved ("Save and review start") or the operator cancels.
 * The builder performs the save itself; this dialog is only the choice.
 */
export function StartSaveGate({
  saving,
  onConfirm,
  onCancel,
}: {
  saving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onCancel();
      }}
    >
      <DialogContent>
        <DialogTitle>Save and review start?</DialogTitle>
        <DialogDescription>
          Start always runs a saved revision of the workflow. Your canvas has
          unsaved changes — save them first to continue, or cancel.
        </DialogDescription>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" onClick={onConfirm} disabled={saving}>
            {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Save and review start
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * WF-050's Start review: everything the operator consents to before a run —
 * the pinned name + revision, project/working directory and worktree behavior,
 * node count vs maximum parallel workers, the worker harness/model summary with
 * per-node overrides, the unattended/auto-approve notice, and the explicit
 * notice that generation has not executed work. Confirm creates exactly ONE
 * run (WF-051): one idempotency key per (workflow id, revision) intent, minted
 * on first confirm and reused across double-clicks and operator retries — the
 * start mutation itself never auto-retries.
 */
export function StartReviewDialog({
  workflowId,
  revision,
  name,
  doc,
  agentCount,
  projectName,
  onCancel,
  onStarted,
}: {
  workflowId: string | null;
  revision: number | null;
  name: string;
  doc: BuilderDoc;
  /** The saved definition's Agents (maximum parallel workers). */
  agentCount: number;
  projectName?: string;
  onCancel: () => void;
  onStarted: (runId: string) => void;
}) {
  const start = useStartRun();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<WorkflowFieldError[]>([]);
  // One key per Start intent: minted lazily (an unsaved draft only gains its
  // id/revision after the gate saves), then REUSED for every confirm click.
  const intentRef = useRef<{ intent: string; key: string } | null>(null);
  const intent = `${workflowId}:${revision}`;
  function startKey(): string {
    if (!intentRef.current || intentRef.current.intent !== intent) {
      intentRef.current = { intent, key: newIdempotencyKey() };
    }
    return intentRef.current.key;
  }

  const workers = useMemo(() => summarizeWorkerProfiles(doc), [doc]);
  const overrides = useMemo(
    () =>
      doc.nodes
        .filter((n) => n.step.model)
        .map((n) => `${n.step.name || n.step.id} → ${n.step.model}`),
    [doc]
  );
  const directory = doc.worktreePath
    ? `${doc.worktreePath} (Stoa worktree)`
    : doc.workingDirectory || "—";

  async function confirmStart() {
    if (!workflowId || revision == null) return;
    setError(null);
    setFieldErrors([]);
    try {
      const run = await start.mutateAsync({
        workflowId,
        revision,
        idempotencyKey: startKey(),
      });
      toast.success(`Started "${name}"`);
      onStarted(run.id);
    } catch (e) {
      if (e instanceof WorkflowApiError && e.code === "INVALID_WORKFLOW") {
        setFieldErrors(e.errors);
        setError(
          "The saved workflow failed server validation — fix it and save before starting."
        );
      } else if (
        e instanceof WorkflowApiError &&
        e.code === "REVISION_CONFLICT"
      ) {
        setError(
          "The saved workflow changed since it loaded — close this review, reload the workflow, and start again."
        );
      } else if (
        e instanceof WorkflowApiError &&
        e.code === "IDEMPOTENCY_CONFLICT"
      ) {
        setError("A start for this workflow is already in flight.");
      } else {
        setError(e instanceof Error ? e.message : "Failed to start the run");
      }
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onCancel();
      }}
    >
      <DialogContent>
        <DialogTitle>Start run</DialogTitle>
        <DialogDescription>
          Review what will execute, then confirm. This creates one run of the
          saved revision below.
        </DialogDescription>

        <dl className="flex flex-col gap-2">
          <ReviewRow label="Workflow">
            <span className="font-medium">{name}</span>
            {revision != null && (
              <span className="text-muted-foreground">
                {" "}
                · revision {revision}
              </span>
            )}
          </ReviewRow>
          <ReviewRow label="Project">{projectName || "No project"}</ReviewRow>
          <ReviewRow label="Working directory">
            <span className="block truncate" title={directory}>
              {directory}
            </span>
          </ReviewRow>
          <ReviewRow label="Worktrees">{worktreeBehaviorText(doc)}</ReviewRow>
          <ReviewRow label="Steps">
            {doc.nodes.length} step{doc.nodes.length === 1 ? "" : "s"}
          </ReviewRow>
          <ReviewRow label="Max parallel workers">{agentCount}</ReviewRow>
          <ReviewRow label="Workers">{workers}</ReviewRow>
          {overrides.length > 0 && (
            <ReviewRow label="Model overrides">
              {overrides.join(", ")}
            </ReviewRow>
          )}
        </dl>

        <div className="flex flex-col gap-1.5 rounded-md bg-amber-500/10 px-3 py-2 text-xs leading-relaxed">
          <p className="text-amber-700 dark:text-amber-400">
            Workers run unattended with auto-approve — the runtime&apos;s
            existing policy for workflow workers. Nothing prompts for approval
            mid-run.
          </p>
          <p className="text-amber-700 dark:text-amber-400">
            Generation has not executed work — starting this run executes the
            graph for the first time.
          </p>
        </div>

        {error && (
          <p className="text-xs text-red-600 dark:text-red-400" role="alert">
            {error}
          </p>
        )}
        {fieldErrors.length > 0 && (
          <ul className="flex flex-col gap-1 rounded-md bg-red-500/10 p-2.5 text-xs text-red-600 dark:text-red-400">
            {fieldErrors.map((e, i) => (
              <li key={i}>
                {e.stepId ? (
                  <span className="font-medium">{e.stepId}: </span>
                ) : null}
                {e.message}
              </li>
            ))}
          </ul>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={confirmStart}
            disabled={!workflowId || start.isPending}
          >
            {start.isPending ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-1.5 h-4 w-4" />
            )}
            Start run
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
