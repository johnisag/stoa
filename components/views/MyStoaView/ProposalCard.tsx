"use client";

import { useMemo, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  Loader2,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getModelOptions } from "@/lib/model-catalog";
import type { ModelOption } from "@/lib/model-catalog";
import { isValidProviderId } from "@/lib/providers/registry";
import type {
  AssistantActionResultBody,
  AssistantMessage,
  ProposalPreview,
} from "@/lib/assistant/contract";
import { setPendingPrompt } from "@/stores/initialPrompt";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import { AssistantApiError } from "@/data/assistant/queries";
import {
  useExecuteConfirmedCommand,
  usePreviewCommand,
} from "@/data/assistant/commands";
import {
  openGeneratedDocInDesigner,
  openSavedWorkflowInDesigner,
} from "./workflow-handoff";
import {
  actionLabel,
  extractResultLinks,
  openTaskInTasks,
  readProposal,
} from "./message-bodies";

/**
 * The ONE table of editable fields per action (MY-020): a proposal card is a
 * structured form, never model-generated controls. Actions missing here are
 * read-only; an edit always re-previews and replaces the digest, so the
 * earlier confirmation no longer counts.
 */
interface EditableFieldSpec {
  key: string;
  label: string;
  kind: "text" | "textarea" | "model";
}

const EDITABLE_FIELDS: Record<string, readonly EditableFieldSpec[]> = {
  create_session: [
    { key: "name", label: "Session name", kind: "text" },
    { key: "model", label: "Model", kind: "model" },
  ],
  dispatch_issue: [
    { key: "title", label: "Title", kind: "text" },
    { key: "body", label: "Body", kind: "textarea" },
  ],
  save_workflow_draft: [{ key: "name", label: "Workflow name", kind: "text" }],
  create_schedule: [{ key: "name", label: "Task name", kind: "text" }],
};

type ProposalPhase =
  | "pending"
  | "previewing"
  | "executing"
  | "confirmed"
  | "declined"
  | "stale"
  | "failed";

/** The model picker's options for a create_session proposal's agent. */
function modelOptionsFor(params: Record<string, unknown>): ModelOption[] {
  const agent = params.agentType;
  if (typeof agent !== "string" || !isValidProviderId(agent)) return [];
  const options = getModelOptions(agent);
  const current = params.model;
  // The trigger must never render a blank: keep the proposed token selectable
  // even if the static catalog moved on (the preview revalidates server-side).
  if (
    typeof current === "string" &&
    current.length > 0 &&
    !options.some((o) => o.value === current)
  ) {
    return [...options, { value: current, label: current }];
  }
  return options;
}

/**
 * A persisted action proposal (MY-020/MY-021): shows the server-built preview,
 * the editable fields from the one table, and Confirm/Decline. Confirm posts
 * execute ONCE with the digest and the single-use actionId; any refused or
 * consumed confirmation offers a fresh preview — never a silent retry. Once an
 * action_result exists for the proposal, the card reads its state from that
 * record and links to what was created.
 */
export function ProposalCard({
  message,
  conversationId,
  settledResult,
  onNavigate,
  onOpenBonRun,
  onOpenWorkflows,
  onOpenSession,
  onOpenRun,
}: {
  message: AssistantMessage;
  conversationId: string;
  /** The action_result recorded for this proposal, when it has settled. */
  settledResult: AssistantActionResultBody | null;
  onNavigate?: (view: string) => void;
  onOpenBonRun?: (runId: string) => void;
  onOpenWorkflows?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenRun?: (runId: string) => void;
}) {
  const proposal = readProposal(message);
  const [params, setParams] = useState<Record<string, unknown>>(() => ({
    ...(proposal?.params ?? {}),
  }));
  // A re-preview after an edit replaces the digest AND the shown preview.
  const [fresh, setFresh] = useState<{
    digest: string;
    preview: ProposalPreview;
  } | null>(null);
  const [phase, setPhase] = useState<ProposalPhase>("pending");
  const [failure, setFailure] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  // Synchronous re-entrancy lock (a ref, not state) — a fast double-tap must
  // not fire two executes before React re-renders the disabled button.
  const executingRef = useRef(false);

  const preview = usePreviewCommand();
  const execute = useExecuteConfirmedCommand();

  const editable = useMemo(
    () => (proposal ? (EDITABLE_FIELDS[proposal.action] ?? []) : []),
    [proposal]
  );
  const modelOptions = useMemo(
    () => (proposal ? modelOptionsFor(proposal.params) : []),
    [proposal]
  );

  if (!proposal) return null;

  // Closure-stable locals: TS narrowing doesn't reach the handlers below.
  const action = proposal.action;
  const actionId = proposal.actionId;

  const digest = fresh?.digest ?? proposal.digest;
  const shownPreview = fresh?.preview ?? proposal.preview;
  // A settled result is the state (MY-005): the card reads confirmed/failed
  // from the action record, not from its own local bookkeeping.
  const resultLinks = settledResult ? extractResultLinks(settledResult) : null;

  function requestFreshPreview() {
    if (preview.isPending) return;
    setPhase("previewing");
    setFailure(null);
    preview.mutate(
      { action, params },
      {
        onSuccess: (res) => {
          if (res.preview) {
            setFresh({ digest: res.digest, preview: res.preview });
            setPhase("pending");
          } else {
            setFailure("The server returned no preview for these changes.");
            setPhase("stale");
          }
        },
        onError: (err) => {
          setFailure(err instanceof Error ? err.message : "Preview failed");
          setPhase("stale");
        },
      }
    );
  }

  function commitField(key: string, value: string) {
    const next = { ...params };
    if (value.length === 0) delete next[key];
    else next[key] = value;
    setParams(next);
    // Any material edit invalidates the old confirmation: re-preview at once.
    setFresh(null);
    setPhase("previewing");
    setFailure(null);
    preview.mutate(
      { action, params: next },
      {
        onSuccess: (res) => {
          if (res.preview) {
            setFresh({ digest: res.digest, preview: res.preview });
            setPhase("pending");
          } else {
            setFailure("The server returned no preview for these changes.");
            setPhase("stale");
          }
        },
        onError: (err) => {
          setFailure(err instanceof Error ? err.message : "Preview failed");
          setPhase("stale");
        },
      }
    );
  }

  /** What a successful execution opens (MY-004/MY-026): navigation, the
   * comparison pane, or the designer with the validated draft. Nothing ever
   * starts from these handoffs. */
  function openCreated(payload: Record<string, unknown>) {
    if (payload.clientAction === "open_view" && onNavigate) {
      onNavigate(String(payload.view));
      return;
    }
    if (payload.clientAction === "open_best_of_n" && onOpenBonRun) {
      onOpenBonRun(String(payload.runId));
      return;
    }
    if (typeof payload.sessionId === "string" && payload.initialPrompt) {
      // Seed prompt parity with session creation elsewhere in the app.
      setPendingPrompt(payload.sessionId, String(payload.initialPrompt));
    }
    if (payload.draft && onOpenWorkflows) {
      openGeneratedDocInDesigner(payload.draft as BuilderDoc, onOpenWorkflows);
      return;
    }
    if (typeof payload.workflowId === "string" && onOpenWorkflows) {
      setOpening(true);
      openSavedWorkflowInDesigner(
        payload.workflowId,
        typeof payload.changeSummary === "string"
          ? payload.changeSummary
          : undefined,
        onOpenWorkflows
      )
        .catch(() =>
          toast.error("Could not open the workflow — find it in Workflows.")
        )
        .finally(() => setOpening(false));
    }
  }

  function confirm() {
    if (executingRef.current || phase === "executing") return;
    executingRef.current = true;
    setPhase("executing");
    setFailure(null);
    execute.mutate(
      {
        conversationId,
        action,
        params,
        digest,
        actionId,
      },
      {
        onSuccess: (payload) => {
          setPhase("confirmed");
          openCreated(payload);
        },
        onError: (err) => {
          const code = err instanceof AssistantApiError ? err.code : "";
          setFailure(
            code === "CONFIRMATION_MISMATCH"
              ? "The proposal changed since it was confirmed — review it again."
              : code === "CONFIRMATION_CONSUMED"
                ? "This confirmation was already used — review it again."
                : err instanceof Error
                  ? err.message
                  : "Failed to run the action"
          );
          setPhase("stale");
        },
        onSettled: () => {
          executingRef.current = false;
        },
      }
    );
  }

  function decline() {
    // Local-only: nothing runs and nothing is deleted; the proposal message
    // stays as history evidence.
    setPhase("declined");
  }

  const previewRows: { label: string; value: string }[] = shownPreview
    ? [
        { label: "Target", value: shownPreview.target },
        ...(shownPreview.workingDirectory
          ? [
              {
                label: "Working directory",
                value: shownPreview.workingDirectory,
              },
            ]
          : []),
        ...(shownPreview.provider
          ? [
              {
                label: "Harness",
                value: shownPreview.model
                  ? `${shownPreview.provider} · ${shownPreview.model}`
                  : shownPreview.provider,
              },
            ]
          : []),
        ...(shownPreview.revision
          ? [
              {
                label:
                  shownPreview.revision.kind === "workflow"
                    ? "Pinned workflow revision"
                    : "Pinned schedule revision",
                value: String(shownPreview.revision.value),
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className="border-border bg-muted/30 max-w-full space-y-3 rounded-2xl rounded-bl-sm border px-4 py-3">
      <div className="flex items-start gap-2">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 opacity-70" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium">
            Stoa wants to {actionLabel(proposal.action).toLowerCase()}
          </p>
          {shownPreview && (
            <p className="text-muted-foreground text-sm">
              {shownPreview.summary}
            </p>
          )}
        </div>
      </div>

      {shownPreview && (
        <dl className="text-xs">
          {previewRows.map((row) => (
            <div key={row.label} className="flex gap-2 py-0.5">
              <dt className="text-muted-foreground w-32 shrink-0">
                {row.label}
              </dt>
              <dd className="min-w-0 break-words">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {shownPreview && shownPreview.unattended.length > 0 && (
        <ul className="text-muted-foreground space-y-1 text-xs">
          {shownPreview.unattended.map((line) => (
            <li key={line} className="flex items-start gap-1.5">
              <span aria-hidden="true">•</span>
              <span>{line}</span>
            </li>
          ))}
        </ul>
      )}

      {/* The editable fields, from the one table. Read-only actions render none. */}
      {editable.length > 0 &&
        (phase === "pending" ||
          phase === "previewing" ||
          phase === "stale" ||
          phase === "failed") &&
        editable.map((field) => {
          const value = params[field.key];
          if (field.kind === "model") {
            if (modelOptions.length === 0) return null;
            return (
              <div key={field.key} className="space-y-1">
                <label className="text-muted-foreground text-xs font-medium">
                  {field.label}
                </label>
                <Select
                  value={typeof value === "string" ? value : ""}
                  onValueChange={(v) => {
                    if (v) commitField(field.key, v);
                  }}
                >
                  <SelectTrigger
                    className="h-8 w-full text-xs"
                    aria-label={field.label}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {modelOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          }
          if (field.kind === "textarea") {
            return (
              <div key={field.key} className="space-y-1">
                <label className="text-muted-foreground text-xs font-medium">
                  {field.label}
                </label>
                <Textarea
                  defaultValue={typeof value === "string" ? value : ""}
                  onBlur={(e) => {
                    if (e.target.value !== value)
                      commitField(field.key, e.target.value);
                  }}
                  rows={3}
                  className="min-h-[44px] text-sm"
                  aria-label={field.label}
                />
              </div>
            );
          }
          return (
            <div key={field.key} className="space-y-1">
              <label className="text-muted-foreground text-xs font-medium">
                {field.label}
              </label>
              <Input
                defaultValue={typeof value === "string" ? value : ""}
                onBlur={(e) => {
                  if (e.target.value !== value)
                    commitField(field.key, e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                className="h-8 text-sm"
                aria-label={field.label}
              />
            </div>
          );
        })}

      {phase === "previewing" && (
        <p className="text-muted-foreground text-xs">
          Building a fresh preview…
        </p>
      )}
      {failure && (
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

      {/* A settled result decides the terminal state and the links (MY-026). */}
      {settledResult ? (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={
              settledResult.ok !== false
                ? "text-xs font-medium text-emerald-600 dark:text-emerald-400"
                : "text-destructive text-xs font-medium"
            }
          >
            {settledResult.ok !== false ? "Confirmed." : "Failed."}
          </span>
          {settledResult.ok === false && settledResult.error && (
            <span className="text-destructive text-xs">
              {settledResult.error}
            </span>
          )}
          {resultLinks?.sessionId && onOpenSession && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onOpenSession(resultLinks.sessionId!)}
            >
              <Terminal className="mr-1 h-3.5 w-3.5" />
              Open terminal
            </Button>
          )}
          {resultLinks?.runId && onOpenRun && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onOpenRun(resultLinks.runId!)}
            >
              <ExternalLink className="mr-1 h-3.5 w-3.5" />
              Open run
            </Button>
          )}
          {(resultLinks?.workflowId != null || resultLinks?.draftDoc != null) &&
            onOpenWorkflows && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                disabled={opening}
                onClick={() =>
                  resultLinks.workflowId
                    ? openCreated({ workflowId: resultLinks.workflowId })
                    : openCreated({ draft: resultLinks.draftDoc })
                }
              >
                <ExternalLink className="mr-1 h-3.5 w-3.5" />
                Open in Workflows
              </Button>
            )}
          {resultLinks?.bonRunId && onOpenBonRun && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onOpenBonRun(resultLinks.bonRunId!)}
            >
              <ExternalLink className="mr-1 h-3.5 w-3.5" />
              Open comparison
            </Button>
          )}
          {resultLinks?.scheduleId && onNavigate && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => openTaskInTasks(resultLinks, onNavigate)}
            >
              <ExternalLink className="mr-1 h-3.5 w-3.5" />
              Open task
            </Button>
          )}
          {resultLinks?.view && onNavigate && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onNavigate(resultLinks.view!)}
            >
              <ExternalLink className="mr-1 h-3.5 w-3.5" />
              Open view
            </Button>
          )}
        </div>
      ) : phase === "pending" ||
        phase === "previewing" ||
        phase === "executing" ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            onClick={confirm}
            disabled={phase !== "pending" || execute.isPending}
            className="h-8"
          >
            {phase === "executing" ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="mr-1 h-3.5 w-3.5" />
            )}
            {phase === "executing" ? "Executing…" : "Confirm"}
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
          {phase === "declined" ? "Declined." : "Confirmed."}
        </p>
      )}
    </div>
  );
}
