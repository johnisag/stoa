"use client";

import { useMemo } from "react";
import {
  ArrowLeft,
  Ban,
  GitBranch,
  Loader2,
  RotateCw,
  Terminal,
} from "lucide-react";
import { useCancelRun, usePollRun } from "@/data/pipelines/queries";
import { isWorkflowRunTerminal } from "@/lib/pipeline/run-contract";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Session } from "@/lib/db";
import { describeStepWorktree } from "@/lib/pipeline/worktree-display";
import { PipelineGraph } from "./PipelineGraph";
import {
  AGENT_BADGE,
  Centered,
  formatDuration,
  runStatusMeta,
  stepStatusMeta,
  timeAgoMs,
} from "./shared";

/**
 * One run's live step board. Polls via usePollRun (fast while active, stops once
 * terminal — runs are durable server-side, so a kept run never changes). Steps
 * are rendered in the spec's authored order so the DAG reads top-down; each row
 * shows its evidence — status, worker session id, start/end, and any failure/
 * skip detail. A status dot pulses while a step is running.
 *
 * "Open session" appears ONLY for a worker that is an interactive session in
 * the `sessions` prop: workflow workers are internal sessions the generic
 * terminal can't attach to, so their ids stay as text evidence.
 */
export function RunDetail({
  runId,
  open,
  onBack,
  onOpenSession,
  sessions,
}: {
  runId: string;
  open: boolean;
  onBack: () => void;
  /**
   * Jump to a step's spawned worker session by its Stoa session id. Optional —
   * supplied from app/page.tsx (it owns the attach/terminal machinery); absent
   * in contexts that can't drive a terminal, where the affordance is hidden.
   */
  onOpenSession?: (sessionId: string) => void;
  /**
   * All Stoa sessions — gates "Open session" (only an interactive session
   * present here is attachable) and surfaces each step's git worktree (branch +
   * path) by joining the step's worker sessionId to its session row. Optional;
   * both affordances are simply omitted when absent.
   */
  sessions?: Session[];
}) {
  const { data: run, isError, refetch } = usePollRun(runId, open);
  const cancel = useCancelRun();
  const meta = run ? runStatusMeta(run.status) : null;
  // WF-056: an active run (pending/running) exposes Cancel; terminal runs can't change.
  const cancelable = run != null && !isWorkflowRunTerminal(run.status);

  // sessionId → session, so each step row can show its worker's worktree and
  // tell an attachable interactive session from an internal workflow worker.
  const sessionsById = useMemo(
    () => new Map((sessions ?? []).map((s) => [s.id, s])),
    [sessions]
  );

  return (
    <div className="flex flex-col gap-4">
      <button
        type="button"
        onClick={onBack}
        className="text-muted-foreground hover:text-foreground inline-flex w-fit items-center gap-1 text-xs"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> All runs
      </button>

      {!run ? (
        isError ? (
          <Centered className="flex-col text-red-500">
            <span>Couldn&apos;t load this run.</span>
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
        ) : (
          <Centered>
            <Loader2 className="h-4 w-4 animate-spin" /> Loading run…
          </Centered>
        )
      ) : (
        <>
          <div>
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate text-sm font-medium">{run.spec.name}</h3>
              <div className="flex flex-shrink-0 items-center gap-2">
                {meta && (
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[11px]",
                      meta.badge
                    )}
                  >
                    {meta.label}
                  </span>
                )}
                {cancelable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    // Disabled while the request is in flight; the endpoint is
                    // idempotent, so repeating after a failure is safe.
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate(run.id)}
                  >
                    {cancel.isPending ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Ban className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Cancel
                  </Button>
                )}
              </div>
            </div>
            <p className="text-muted-foreground text-xs">
              started {timeAgoMs(run.createdAt)} · {run.spec.steps.length} steps
              {run.definitionRevision != null
                ? ` · definition rev ${run.definitionRevision}`
                : ""}
            </p>
            {run.status === "canceled" && (
              <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                Canceled — in-flight workers were stopped and remaining steps
                were skipped.
              </p>
            )}
            {run.status === "interrupted" && (
              <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                Stoa stopped while this run was active (for example a server
                restart). Interrupted runs are not resumed or replayed — their
                workers were stopped, and the session ids below remain as
                evidence.
              </p>
            )}
          </div>

          {/* DAG overview — the same steps as the list below, laid out by
              dependency depth so the topology (fan-out/fan-in) reads at a glance,
              colored live by each step's status. Collapsed by default so the
              actionable step list (with its Open-session jumps) stays the first
              thing on a phone; the list already shows each step's "depends on". */}
          <details className="bg-card/40 rounded-md border">
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer px-3 py-2 text-xs font-medium select-none">
              Dependency graph
            </summary>
            <div className="border-t p-2">
              <PipelineGraph
                spec={run.spec}
                statusById={Object.fromEntries(
                  run.spec.steps.map((s) => [s.id, run.steps[s.id]?.status])
                )}
              />
            </div>
          </details>

          <ol className="flex flex-col gap-2">
            {run.spec.steps.map((step) => {
              const st = run.steps[step.id];
              const sm = stepStatusMeta(st?.status);
              const stepSessionId = st?.sessionId ?? null;
              const worker = stepSessionId
                ? sessionsById.get(stepSessionId)
                : undefined;
              const worktree = describeStepWorktree({
                worktreePath: worker?.worktree_path,
                branchName: worker?.branch_name,
                worktreePolicy: step.worktreePolicy,
              });
              return (
                <li
                  key={step.id}
                  className="bg-card flex flex-col gap-1 rounded-md border p-3 text-sm"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "h-2 w-2 flex-shrink-0 rounded-full",
                          sm.dot,
                          st?.status === "running" && "animate-pulse"
                        )}
                      />
                      <span className="truncate font-medium">
                        {step.name || step.id}
                      </span>
                      <span
                        className={cn(
                          "flex-shrink-0 rounded px-1 py-0.5 text-[10px]",
                          AGENT_BADGE[step.agent] ??
                            "bg-muted text-muted-foreground"
                        )}
                      >
                        {step.agent}
                      </span>
                    </div>
                    <span
                      className={cn(
                        "flex-shrink-0 rounded px-1.5 py-0.5 text-[11px]",
                        sm.badge
                      )}
                    >
                      {sm.label}
                    </span>
                  </div>

                  {step.dependsOn && step.dependsOn.length > 0 && (
                    <span className="text-muted-foreground text-[11px]">
                      depends on: {step.dependsOn.join(", ")}
                    </span>
                  )}
                  {st?.detail && (
                    <span className="text-muted-foreground text-xs leading-relaxed">
                      {st.detail}
                    </span>
                  )}
                  {/* Evidence: the worker's session id, kept even when the run
                      was canceled/interrupted (nothing resumes it — the ids
                      stay inspectable by exact id). */}
                  {stepSessionId && (
                    <span className="text-muted-foreground text-[11px]">
                      session {stepSessionId}
                    </span>
                  )}
                  {st?.startedAt != null && (
                    <span className="text-muted-foreground text-[11px]">
                      started {new Date(st.startedAt).toLocaleTimeString()}
                      {st.endedAt != null
                        ? ` · ended ${new Date(st.endedAt).toLocaleTimeString()} (${formatDuration(st.startedAt, st.endedAt)})`
                        : ` · ${formatDuration(st.startedAt, st.endedAt)} elapsed`}
                    </span>
                  )}
                  {/* The step's git worktree — its on-disk isolation. An "own"
                      step shows its branch + worktree folder; a shared step
                      notes it runs in the one shared workflow worktree. */}
                  {worktree &&
                    (worktree.kind === "own" ? (
                      // Branch only in the row (matching WorkerCard / SessionCard
                      // / the Git panel); the full worktree path is the tooltip.
                      <span
                        className="text-muted-foreground inline-flex w-fit max-w-full items-center gap-1 text-[11px]"
                        title={worktree.path}
                      >
                        <GitBranch className="h-3 w-3 flex-shrink-0" />
                        <span className="truncate">
                          {worktree.branch ?? "(detached)"}
                        </span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground inline-flex w-fit items-center gap-1 text-[11px]">
                        <GitBranch className="h-3 w-3 flex-shrink-0" />
                        shared workflow worktree
                      </span>
                    ))}
                  {/* Hand off to the step's worker — ONLY when it's an
                      interactive session in the `sessions` prop. Workflow
                      workers are internal sessions the generic terminal 409s
                      on; their id above stays as the evidence. */}
                  {onOpenSession && stepSessionId && worker && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-1 w-fit"
                      onClick={() => onOpenSession(stepSessionId)}
                    >
                      <Terminal className="mr-1.5 h-3 w-3" />
                      Open session
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </div>
  );
}
