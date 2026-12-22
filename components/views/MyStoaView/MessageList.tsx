"use client";

import { useEffect, useRef } from "react";
import {
  Check,
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal,
  TriangleAlert,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  AssistantActionResultBody,
  AssistantMessage,
  AssistantTurnContext,
} from "@/lib/assistant/contract";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import { cn } from "@/lib/utils";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { PlanCard } from "./PlanCard";
import { ProposalCard } from "./ProposalCard";
import {
  openGeneratedDocInDesigner,
  openSavedWorkflowInDesigner,
} from "./workflow-handoff";
import {
  extractResultLinks,
  openTaskInTasks,
  readActionResult,
  readErrorBody,
  readPlan,
  readProposal,
  readUserMessage,
} from "./message-bodies";

/**
 * The message column: each turn renders per kind — the user text, assistant
 * prose (markdown), a proposal as a structured card, a plan as a step list, an
 * action result with its canonical links, and an error with a linked retry.
 * While the conversation generates, an inline indicator offers Cancel.
 */
export function MessageList({
  conversationId,
  messages,
  resultsByActionId,
  generating,
  canceling,
  onCancel,
  onRetry,
  onNavigate,
  onOpenBonRun,
  onOpenWorkflows,
  onOpenSession,
  onOpenRun,
  onSelectTurnContext,
  hasMore,
  loadingEarlier,
  onLoadEarlier,
  loading = false,
  loadError = null,
  retryDisabled = false,
}: {
  conversationId: string;
  /** Ascending sequence order (the latest page, with earlier pages prepended). */
  messages: AssistantMessage[];
  resultsByActionId: Map<string, AssistantActionResultBody>;
  generating: boolean;
  canceling: boolean;
  onCancel: () => void;
  /** Send a NEW turn linked to the failed one through retryOfTurnId. */
  onRetry: (retryOfTurnId: string) => void;
  onNavigate?: (view: string) => void;
  onOpenBonRun?: (runId: string) => void;
  onOpenWorkflows?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenRun?: (runId: string) => void;
  /** A clicked user bubble selects its turn for the context panel's disclosure. */
  onSelectTurnContext: (ctx: AssistantTurnContext) => void;
  hasMore: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  /** The first page is still on its way (UI-008: a skeleton, never a false
   * empty conversation). */
  loading?: boolean;
  /** The first page failed and nothing is cached: an explicit error with
   * Retry. Saved messages already on screen are never replaced by it. */
  loadError?: { offline: boolean; onRetry: () => void } | null;
  /** A send is in flight: a retry clicked now could not be sent. */
  retryDisabled?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const previous = useRef({
    conversationId: "",
    firstId: null as string | null,
    newestId: null as string | null,
    height: 0,
  });

  // A new latest turn follows the bottom; an older-page PREPEND instead keeps
  // the reader's current content stationary by applying the scroll-height delta.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstId = messages[0]?.id ?? null;
    const newestId = messages[messages.length - 1]?.id ?? null;
    const prior = previous.current;
    if (
      prior.conversationId !== conversationId ||
      prior.newestId !== newestId
    ) {
      el.scrollTop = el.scrollHeight;
    } else if (prior.firstId !== firstId) {
      el.scrollTop += el.scrollHeight - prior.height;
    }
    previous.current = {
      conversationId,
      firstId,
      newestId,
      height: el.scrollHeight,
    };
  }, [conversationId, messages]);

  return (
    <div
      ref={scrollRef}
      role="log"
      aria-label="Conversation messages"
      aria-live="polite"
      className="min-h-0 flex-1 overflow-y-auto px-3 md:px-4"
    >
      <div className="mx-auto w-full max-w-[760px] space-y-3 py-4">
        {hasMore && (
          <div className="flex justify-center">
            <Button
              size="sm"
              variant="ghost"
              className="h-8"
              onClick={onLoadEarlier}
              disabled={loadingEarlier}
            >
              {loadingEarlier ? (
                <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
              ) : null}
              Load earlier messages
            </Button>
          </div>
        )}

        {loadError ? (
          <div
            role="alert"
            className="flex flex-col items-center gap-2 py-8 text-center text-sm"
          >
            <TriangleAlert
              className="text-destructive h-4 w-4"
              aria-hidden="true"
            />
            <p>
              {loadError.offline
                ? "You're offline — this conversation's messages can't be reached right now."
                : "Couldn't load this conversation's messages."}
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={loadError.onRetry}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Retry
            </Button>
          </div>
        ) : loading ? (
          <div aria-busy="true">
            <p role="status" className="sr-only">
              Loading conversation…
            </p>
            <div className="space-y-3" aria-hidden="true">
              <div className="bg-muted ml-auto h-10 w-2/3 animate-pulse rounded-2xl rounded-br-sm" />
              <div className="bg-muted w-3/4 animate-pulse space-y-2 rounded-2xl px-4 py-3">
                <div className="bg-background/60 h-3 w-full rounded" />
                <div className="bg-background/60 h-3 w-5/6 rounded" />
              </div>
            </div>
          </div>
        ) : null}

        {!loadError &&
          !loading &&
          messages.map((m) => {
            const user = readUserMessage(m);
            if (user) {
              return (
                <div key={m.id} className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => onSelectTurnContext(user.context)}
                    title="Show what this turn sent (context panel)"
                    className="bg-secondary text-secondary-foreground max-w-[85%] rounded-2xl rounded-br-sm px-3 py-2 text-left text-sm whitespace-pre-wrap"
                  >
                    {user.text}
                  </button>
                </div>
              );
            }

            const proposal = readProposal(m);
            if (proposal) {
              return (
                <div key={m.id} className="flex justify-start">
                  <div className="max-w-full min-w-0 flex-1">
                    <ProposalCard
                      message={m}
                      conversationId={conversationId}
                      settledResult={
                        resultsByActionId.get(proposal.actionId) ?? null
                      }
                      onNavigate={onNavigate}
                      onOpenBonRun={onOpenBonRun}
                      onOpenWorkflows={onOpenWorkflows}
                      onOpenSession={onOpenSession}
                      onOpenRun={onOpenRun}
                    />
                  </div>
                </div>
              );
            }

            const plan = readPlan(m);
            if (plan) {
              return (
                <div key={m.id} className="flex justify-start">
                  <div className="max-w-full min-w-0 flex-1">
                    <PlanCard message={m} conversationId={conversationId} />
                  </div>
                </div>
              );
            }

            const result = readActionResult(m);
            if (result) {
              return (
                <ActionResultBubble
                  key={m.id}
                  body={result}
                  onNavigate={onNavigate}
                  onOpenBonRun={onOpenBonRun}
                  onOpenWorkflows={onOpenWorkflows}
                  onOpenSession={onOpenSession}
                  onOpenRun={onOpenRun}
                />
              );
            }

            const error = readErrorBody(m);
            if (error) {
              return (
                <div key={m.id} className="flex justify-start">
                  <div className="bg-destructive/10 text-destructive flex max-w-[90%] items-start gap-2 rounded-2xl rounded-bl-sm px-3 py-2 text-sm">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="min-w-0 space-y-1.5">
                      <p className="[&_p]:m-0">{error.message}</p>
                      {error.retryOfTurnId && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8"
                          onClick={() => onRetry(error.retryOfTurnId!)}
                          disabled={retryDisabled || generating}
                        >
                          <RefreshCw className="mr-1 h-3.5 w-3.5" />
                          Retry
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              );
            }

            if (m.kind === "approval") {
              const body = m.body as { action?: string; approvedAt?: string };
              return (
                <p
                  key={m.id}
                  className="text-muted-foreground flex items-center gap-1.5 px-1 text-xs"
                >
                  <Check className="h-3.5 w-3.5" />
                  {body.action ? `${body.action} approved` : "Approved"}
                  {body.approvedAt
                    ? ` · ${new Date(body.approvedAt).toLocaleString()}`
                    : ""}
                </p>
              );
            }

            // Assistant prose (MY-005): shown as prose only.
            const body = m.body as { text?: unknown };
            const text = typeof body?.text === "string" ? body.text : "";
            return (
              <div key={m.id} className="flex justify-start">
                <div className="bg-muted/40 max-w-[90%] min-w-0 rounded-2xl rounded-bl-sm px-3 py-2">
                  <AssistantMarkdown text={text} />
                </div>
              </div>
            );
          })}

        {generating && (
          <div className="flex justify-start">
            <div className="bg-muted/40 text-muted-foreground flex items-center gap-2 rounded-2xl rounded-bl-sm px-3 py-2 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Thinking…</span>
              <Button
                size="sm"
                variant="ghost"
                className="h-8"
                onClick={onCancel}
                disabled={canceling}
              >
                <X className="mr-1 h-3.5 w-3.5" />
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** An action's canonical record: status + the links to what it created. */
function ActionResultBubble({
  body,
  onNavigate,
  onOpenBonRun,
  onOpenWorkflows,
  onOpenSession,
  onOpenRun,
}: {
  body: AssistantActionResultBody;
  onNavigate?: (view: string) => void;
  onOpenBonRun?: (runId: string) => void;
  onOpenWorkflows?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenRun?: (runId: string) => void;
}) {
  const links = extractResultLinks(body);
  return (
    <div className="flex justify-start">
      <div
        className={cn(
          "flex max-w-[90%] min-w-0 items-start gap-2 rounded-2xl rounded-bl-sm px-3 py-2 text-sm [&_p]:m-0",
          body.ok
            ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
            : "bg-destructive/10 text-destructive"
        )}
      >
        {body.ok ? (
          <Check className="mt-0.5 h-4 w-4 shrink-0" />
        ) : (
          <X className="mt-0.5 h-4 w-4 shrink-0" />
        )}
        <div className="min-w-0 space-y-1.5">
          <p className="whitespace-pre-wrap">
            {body.ok ? "Action completed." : (body.error ?? "Action failed.")}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {links.sessionId && onOpenSession && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => onOpenSession(links.sessionId!)}
              >
                <Terminal className="mr-1 h-3.5 w-3.5" />
                Open terminal
              </Button>
            )}
            {links.runId && onOpenRun && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => onOpenRun(links.runId!)}
              >
                <ExternalLink className="mr-1 h-3.5 w-3.5" />
                Open run
              </Button>
            )}
            {links.bonRunId && onOpenBonRun && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => onOpenBonRun(links.bonRunId!)}
              >
                <ExternalLink className="mr-1 h-3.5 w-3.5" />
                Open comparison
              </Button>
            )}
            {(links.workflowId != null || links.draftDoc != null) &&
              onOpenWorkflows && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8"
                  onClick={() => {
                    if (links.workflowId) {
                      openSavedWorkflowInDesigner(
                        links.workflowId,
                        undefined,
                        onOpenWorkflows
                      ).catch(() => {});
                    } else if (links.draftDoc) {
                      openGeneratedDocInDesigner(
                        links.draftDoc as BuilderDoc,
                        onOpenWorkflows
                      );
                    }
                  }}
                >
                  <ExternalLink className="mr-1 h-3.5 w-3.5" />
                  Open in Workflows
                </Button>
              )}
            {links.scheduleId && onNavigate && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => openTaskInTasks(links, onNavigate)}
              >
                <ExternalLink className="mr-1 h-3.5 w-3.5" />
                Open task
              </Button>
            )}
            {links.view && onNavigate && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => onNavigate(links.view!)}
              >
                <ExternalLink className="mr-1 h-3.5 w-3.5" />
                Open view
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
