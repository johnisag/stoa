/**
 * My Stoa — query contracts and hooks for the assistant routes (V3-08 renders
 * the UI on top of these). Types come only from lib/assistant/contract.ts
 * (client-safe: no node builtins), so nothing server-only reaches the bundle.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AssistantAttachment,
  AssistantConversation,
  AssistantConversationPage,
  AssistantMessagePage,
  AssistantSendResponse,
} from "@/lib/assistant/contract";
import { assistantKeys } from "./keys";

/** A refusal from the assistant API: the contract code plus its status. */
export class AssistantApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly activeTurnId: string | null;
  readonly currentRevision: number | null;

  constructor(
    status: number,
    body: {
      error?: string;
      code?: string;
      activeTurnId?: string;
      current?: { revision?: number };
    }
  ) {
    super(body.error || "The assistant request failed");
    this.name = "AssistantApiError";
    this.status = status;
    this.code = body.code || "UNKNOWN";
    this.activeTurnId = body.activeTurnId ?? null;
    this.currentRevision = body.current?.revision ?? null;
  }
}

async function readBody(res: Response): Promise<never> {
  throw await readAssistantError(res);
}

/** Build the typed refusal from a non-ok response (shared with commands.ts). */
export async function readAssistantError(
  res: Response
): Promise<AssistantApiError> {
  const body = await res.json().catch(() => ({}));
  return new AssistantApiError(res.status, body);
}

async function fetchConversations(
  search?: string
): Promise<AssistantConversation[]> {
  const params = new URLSearchParams();
  if (search) params.set("q", search);
  const res = await fetch(`/api/assistant/conversations?${params.toString()}`);
  if (!res.ok) throw await readBody(res);
  const page = (await res.json()) as AssistantConversationPage;
  return page.conversations ?? [];
}

export function useAssistantConversations(search?: string, enabled = true) {
  return useQuery({
    queryKey: assistantKeys.list(search),
    queryFn: () => fetchConversations(search),
    enabled,
    staleTime: 15000,
  });
}

/** Poll/refetch tuning the My Stoa view passes per MY-015: focus + reconnect
 * refetch, a short interval while a turn generates, a slow one otherwise. */
export interface AssistantPollOptions {
  enabled?: boolean;
  /** Fixed poll interval in ms, false to disable, or a callback reading the
   * cached data (undefined → React Query's default, no interval). */
  refetchInterval?:
    | number
    | false
    | ((query: { state: { data?: unknown } }) => number | false | undefined);
}

export function useAssistantConversation(
  id: string,
  options: AssistantPollOptions = {}
) {
  const { enabled = true, refetchInterval } = options;
  return useQuery({
    queryKey: assistantKeys.detail(id),
    queryFn: async () => {
      const res = await fetch(`/api/assistant/conversations/${id}`);
      if (!res.ok) throw await readBody(res);
      return ((await res.json()) as { conversation: AssistantConversation })
        .conversation;
    },
    enabled: enabled && !!id,
    // MY-015: refetch when the window regains focus and when the browser
    // comes back online (React Query reconnect refetch), plus on mount.
    refetchOnWindowFocus: true,
    refetchInterval,
  });
}

export function useAssistantMessages(
  id: string,
  before?: number | null,
  options: AssistantPollOptions = {}
) {
  const { enabled = true, refetchInterval } = options;
  return useQuery({
    queryKey: [...assistantKeys.messages(id), before ?? "latest"],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (before != null) params.set("before", String(before));
      const res = await fetch(
        `/api/assistant/conversations/${id}/messages?${params.toString()}`
      );
      if (!res.ok) throw await readBody(res);
      return (await res.json()) as AssistantMessagePage;
    },
    enabled: enabled && !!id,
    refetchOnWindowFocus: true,
    refetchInterval,
  });
}

export function useCreateAssistantConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      title?: string;
      projectId?: string | null;
      defaultProvider?: string;
      defaultModel?: string | null;
      attachments?: AssistantAttachment[];
    }) => {
      const res = await fetch("/api/assistant/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw await readBody(res);
      return ((await res.json()) as { conversation: AssistantConversation })
        .conversation;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: assistantKeys.all }),
  });
}

export function usePatchAssistantConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      ...input
    }: {
      id: string;
      revision: number;
      title?: string;
      projectId?: string | null;
      defaultProvider?: string;
      defaultModel?: string | null;
      attachments?: AssistantAttachment[];
    }) => {
      const res = await fetch(`/api/assistant/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw await readBody(res);
      return ((await res.json()) as { conversation: AssistantConversation })
        .conversation;
    },
    onSuccess: (conversation) => {
      qc.setQueryData(assistantKeys.detail(conversation.id), conversation);
      void qc.invalidateQueries({ queryKey: assistantKeys.list() });
    },
  });
}

/** Archive — the normal DELETE. Linked sessions/runs stay untouched. */
export function useArchiveAssistantConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/assistant/conversations/${id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw await readBody(res);
      return ((await res.json()) as { conversation: AssistantConversation })
        .conversation;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: assistantKeys.all }),
  });
}

/** The separate confirmed physical delete: the conversation and its messages
 * are gone for good. */
export function usePurgeAssistantConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/assistant/conversations/${id}/purge`, {
        method: "DELETE",
      });
      if (!res.ok) throw await readBody(res);
      return (await res.json()) as { id: string };
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: assistantKeys.all }),
  });
}

/** Send one turn: the server accepts (202) with the user message + turn, and
 * the provider call runs in the background — poll the messages query for the
 * result (the /ws/events `assistant` invalidation arrives with ids only). */
export function useSendAssistantMessage() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      conversationId: string;
      text: string;
      revision: number;
      idempotencyKey?: string;
      attachments?: AssistantAttachment[];
      provider?: string;
      model?: string | null;
      retryOfTurnId?: string;
    }): Promise<AssistantSendResponse> => {
      const { conversationId, ...body } = input;
      const res = await fetch(
        `/api/assistant/conversations/${conversationId}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      if (!res.ok) throw await readBody(res);
      return (await res.json()) as AssistantSendResponse;
    },
    onSuccess: (_data, input) => {
      void qc.invalidateQueries({
        queryKey: assistantKeys.messages(input.conversationId),
      });
      void qc.invalidateQueries({ queryKey: assistantKeys.list() });
    },
  });
}

/** Abort the active one-shot call; the turn settles `canceled` server-side. */
export function useCancelAssistantTurn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      conversationId: string;
    }): Promise<{ ok: true; conversationId: string }> => {
      const res = await fetch(
        `/api/assistant/conversations/${input.conversationId}/cancel`,
        { method: "POST" }
      );
      if (!res.ok) throw await readBody(res);
      return (await res.json()) as { ok: true; conversationId: string };
    },
    onSuccess: (_data, input) => {
      void qc.invalidateQueries({
        queryKey: assistantKeys.messages(input.conversationId),
      });
      void qc.invalidateQueries({
        queryKey: assistantKeys.detail(input.conversationId),
      });
    },
  });
}
