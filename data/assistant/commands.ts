/**
 * My Stoa → command-action boundary hooks (MY-020/MY-021): the server-built
 * PREVIEW of a proposal (POST /api/command/preview) and the confirmation-gated
 * EXECUTE (POST /api/command/execute, which requires the preview's digest and,
 * for a persisted proposal, its single-use actionId). Nothing here executes
 * without a digest; refusals (409 CONFIRMATION_MISMATCH / CONFIRMATION_CONSUMED)
 * surface as AssistantApiError with their codes.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ProposalPreview } from "@/lib/assistant/contract";
import { sessionKeys } from "@/data/sessions/keys";
import { readAssistantError } from "./queries";
import { assistantKeys } from "./keys";

/** POST /api/command/preview's reply (action or plan shape). */
export interface CommandPreviewResult {
  action?: string;
  kind?: "plan";
  params?: Record<string, unknown>;
  name?: string;
  steps?: unknown[];
  /** SHA-256 of the canonical validated body — what execute requires. */
  digest: string;
  preview?: ProposalPreview;
}

export function usePreviewCommand() {
  return useMutation({
    retry: 0,
    mutationFn: async (
      body: Record<string, unknown>
    ): Promise<CommandPreviewResult> => {
      const res = await fetch("/api/command/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readAssistantError(res);
      return (await res.json()) as CommandPreviewResult;
    },
  });
}

/** The confirmed execute: exactly one digest, exactly one actionId use. */
export type ExecuteConfirmedInput =
  | {
      conversationId: string;
      action: string;
      params: Record<string, unknown>;
      digest: string;
      actionId?: string;
    }
  | {
      conversationId: string;
      kind: "plan";
      name: string;
      steps: unknown[];
      digest: string;
    };

export function useExecuteConfirmedCommand() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (
      input: ExecuteConfirmedInput
    ): Promise<Record<string, unknown>> => {
      const { conversationId: _c, ...body } = input;
      const res = await fetch("/api/command/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readAssistantError(res);
      return (await res.json()) as Record<string, unknown>;
    },
    onSuccess: (_data, input) => {
      // A created session must appear in the sidebar immediately; the server
      // has already appended the action_result row for this conversation.
      void qc.invalidateQueries({ queryKey: sessionKeys.list() });
      void qc.invalidateQueries({
        queryKey: assistantKeys.messages(input.conversationId),
      });
      void qc.invalidateQueries({
        queryKey: assistantKeys.detail(input.conversationId),
      });
    },
  });
}
