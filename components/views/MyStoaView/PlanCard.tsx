"use client";

import { useRef, useState } from "react";
import { Check, Circle, Loader2, X, XCircle, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PlanStep, CreateSessionParams } from "@/lib/command/actions";
import type { AssistantMessage } from "@/lib/assistant/contract";
import { AssistantApiError } from "@/data/assistant/queries";
import {
  useExecuteConfirmedCommand,
  usePreviewCommand,
} from "@/data/assistant/commands";
import { readPlan } from "./message-bodies";

export interface StepProgress {
  stepId: string;
  status: "waiting" | "running" | "done" | "failed";
  summary?: string;
}

/** Icon for a step's execution status. */
function StepIcon({ status }: { status: StepProgress["status"] }) {
  if (status === "done") {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-green-500" />;
  }
  if (status === "failed") {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />;
  }
  if (status === "running") {
    return (
      <Loader2 className="text-muted-foreground h-3.5 w-3.5 shrink-0 animate-spin" />
    );
  }
  // waiting
  return (
    <Circle className="text-muted-foreground h-3.5 w-3.5 shrink-0 opacity-50" />
  );
}

type PlanPhase =
  "pending" | "previewing" | "executing" | "confirmed" | "failed" | "stale";

/**
 * The plan confirm card (MY-021): a step list whose confirmation is bound to
 * the server-computed plan digest carried on the persisted plan message.
 * Confirm POSTs /api/command/execute ONCE with `{ kind: "plan", …, digest }`;
 * a refused confirmation (stale or consumed digest) offers a fresh preview
 * rather than a silent retry.
 */
export function PlanCard({
  message,
  conversationId,
}: {
  message: AssistantMessage;
  conversationId: string;
}) {
  const plan = readPlan(message)?.plan ?? null;
  const [phase, setPhase] = useState<PlanPhase>("pending");
  const [failure, setFailure] = useState<string | null>(null);
  // A re-preview replaces the digest; the earlier confirmation no longer counts.
  const [fresh, setFresh] = useState<{
    digest: string;
    steps: PlanStep[];
  } | null>(null);
  const [progress, setProgress] = useState<StepProgress[] | undefined>(
    undefined
  );
  // Synchronous re-entrancy lock (a ref, not state): a fast double-tap must not
  // fire two executes before React re-renders the disabled state.
  const executingRef = useRef(false);

  const preview = usePreviewCommand();
  const execute = useExecuteConfirmedCommand();

  if (!plan) return null;

  const name = plan.name;
  const steps = (fresh?.steps ?? plan.steps) as unknown as PlanStep[];
  const projectNames = plan.projectNames ?? {};
  const digest = fresh?.digest ?? plan.digest;

  function requestFreshPreview() {
    if (preview.isPending) return;
    setPhase("previewing");
    setFailure(null);
    preview.mutate(
      { kind: "plan", name, steps },
      {
        onSuccess: (res) => {
          setFresh({ digest: res.digest, steps: res.steps as PlanStep[] });
          setPhase("pending");
        },
        onError: (err) => {
          setFailure(err instanceof Error ? err.message : "Preview failed");
          setPhase("stale");
        },
      }
    );
  }

  function confirm() {
    if (executingRef.current || phase === "executing") return;
    executingRef.current = true;
    setPhase("executing");
    setFailure(null);
    setProgress(steps.map((s) => ({ stepId: s.stepId, status: "waiting" })));
    execute.mutate(
      { conversationId, kind: "plan", name, steps, digest },
      {
        onSuccess: (res) => {
          const results = (res.results ?? []) as {
            stepId: string;
            ok: boolean;
            summary?: string;
          }[];
          setProgress(
            results.map((r) => ({
              stepId: r.stepId,
              status: r.ok ? ("done" as const) : ("failed" as const),
              summary: r.summary,
            }))
          );
          setPhase("confirmed");
        },
        onError: (err) => {
          const code = err instanceof AssistantApiError ? err.code : "";
          setFailure(
            code === "CONFIRMATION_MISMATCH"
              ? "The plan changed since it was confirmed — review it again."
              : code === "CONFIRMATION_CONSUMED"
                ? "This confirmation was already used — review it again."
                : err instanceof Error
                  ? err.message
                  : "Failed to execute the plan"
          );
          setPhase(code ? "stale" : "failed");
        },
        onSettled: () => {
          executingRef.current = false;
        },
      }
    );
  }

  function decline() {
    // Local-only: nothing runs; the plan message stays as history evidence.
    setPhase("stale");
    setFailure(null);
  }

  const confirmable = phase === "pending";

  return (
    <div className="border-border bg-muted/30 max-w-full space-y-3 rounded-2xl rounded-bl-sm border px-4 py-3">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">Stoa has a plan</p>
        <p className="text-muted-foreground text-sm">{name}</p>
      </div>

      <ol className="space-y-1.5">
        {steps.map((step, si) => {
          const prog = progress?.find((p) => p.stepId === step.stepId);
          const stepStatus: StepProgress["status"] = prog?.status ?? "waiting";

          let where = "";
          if (step.action === "create_session") {
            const p = step.params as CreateSessionParams;
            const projName = projectNames[p.projectId];
            if (projName) where = projName;
          }

          return (
            <li key={step.stepId} className="flex items-start gap-2 text-sm">
              {progress ? (
                <span className="mt-0.5 shrink-0">
                  <StepIcon status={stepStatus} />
                </span>
              ) : (
                <span className="text-muted-foreground mt-0.5 w-4 shrink-0 text-right text-xs">
                  {si + 1}.
                </span>
              )}

              <div className="min-w-0">
                <span className="font-medium">{step.description}</span>
                <span className="text-muted-foreground ml-1.5 text-xs">
                  via{" "}
                  {step.action === "create_session"
                    ? `${(step.params as CreateSessionParams).agentType} session`
                    : "dispatch"}
                  {where ? ` in ${where}` : ""}
                </span>
                {prog?.summary && (
                  <p className="text-muted-foreground mt-0.5 truncate text-xs">
                    {prog.summary}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {phase === "pending" ||
      phase === "previewing" ||
      phase === "executing" ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            onClick={confirm}
            disabled={!confirmable || execute.isPending}
            className="h-8"
          >
            {phase === "executing" ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="mr-1 h-3.5 w-3.5" />
            )}
            {phase === "executing"
              ? "Executing…"
              : `Run ${steps.length} step${steps.length === 1 ? "" : "s"}`}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={decline}
            disabled={phase === "executing"}
            className="h-8"
          >
            <X className="mr-1 h-3.5 w-3.5" />
            Cancel
          </Button>
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">
          {phase === "confirmed" ? "Plan confirmed." : "Declined."}
        </p>
      )}

      {(phase === "stale" || phase === "failed") && failure && (
        <div className="space-y-2">
          <p className="text-destructive text-xs">{failure}</p>
          <Button
            size="sm"
            variant="outline"
            className="h-8"
            onClick={requestFreshPreview}
          >
            Get a fresh preview
          </Button>
        </div>
      )}
      {phase === "previewing" && (
        <p className="text-muted-foreground text-xs">
          Building a fresh preview…
        </p>
      )}
    </div>
  );
}
