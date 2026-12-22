"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  HelpCircle,
  Loader2,
  MessageSquarePlus,
  PanelRight,
  Pencil,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { Session, Project } from "@/lib/db";
import {
  ASSISTANT_TITLE_MAX_LENGTH,
  type AssistantActionResultBody,
  type AssistantAttachment,
  type AssistantConversation,
  type AssistantMessage,
  type AssistantMessagePage,
  type AssistantTurnContext,
} from "@/lib/assistant/contract";
import {
  AssistantApiError,
  useAssistantConversation,
  useAssistantMessages,
  useCancelAssistantTurn,
  useCreateAssistantConversation,
  usePatchAssistantConversation,
  useSendAssistantMessage,
} from "@/data/assistant/queries";
import { assistantKeys } from "@/data/assistant/keys";
import {
  DEFAULT_CHAT_PROVIDER,
  defaultChatModel,
  loadChatModel,
  loadChatProvider,
  saveChatModel,
  saveChatProvider,
  type ChatProvider,
} from "@/lib/chat-settings";
import {
  subscribePendingComposerText,
  takePendingComposerText,
} from "@/lib/composer-intake";
import {
  subscribePendingMyStoaConversation,
  takePendingMyStoaConversation,
} from "@/lib/my-stoa-intake";
import { useViewport } from "@/hooks/useViewport";
import { ConversationList } from "./ConversationList";
import { Composer } from "./Composer";
import { ContextPanel } from "./ContextPanel";
import { MessageList } from "./MessageList";
import { MyStoaHelp } from "./MyStoaHelp";
import { clearDraft, hasDraft, loadDraft, saveDraft } from "./drafts";
import {
  deriveConversationTitle,
  linkedSessionIds,
  readUserMessage,
} from "./message-bodies";

const POLL_GENERATING_MS = 2000;
const POLL_IDLE_MS = 30000;

/** The draft slot of a conversation id (null = the not-yet-created one). */
function draftKey(id: string | null): string {
  return id ?? "new";
}

/** A bounded random idempotency key per send (MY-014). */
function newIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface MyStoaViewProps {
  /** Optional close affordance, used on mobile where the tab strip is hidden. */
  onClose?: () => void;
  /** Navigate to a named view — the open_view action's client half. */
  onNavigate?: (view: string) => void;
  /** Open a Best-of-N run in a dedicated pane tab. */
  onOpenBonRun?: (runId: string) => void;
  /** Open one EXACT interactive session (a session this conversation created). */
  onOpenSession?: (sessionId: string) => void;
  /** Open the Workflows view (the designer handoff target; nothing starts). */
  onOpenWorkflows?: () => void;
  /** Open one workflow run (a run this conversation started). */
  onOpenRun?: (runId: string) => void;
  /** All Stoa sessions — the context panel's session picker. */
  sessions?: Session[];
  /** All projects — the context panel's project/specification pickers. */
  projects?: Project[];
  /** The pane tab id this view lives in (reserved for per-tab persistence). */
  tabId?: string;
}

/**
 * My Stoa (V3-08) — the single persistent assistant surface: a conversation
 * list, a readable message column (~760px measure), and an on-demand context
 * & activity panel. Conversations are durable server records (MY-002); a send
 * is accepted with 202 and polled — never a second WebSocket (MY-015).
 */
export function MyStoaView({
  onClose,
  onNavigate,
  onOpenBonRun,
  onOpenSession,
  onOpenWorkflows,
  onOpenRun,
  sessions = [],
  projects = [],
}: MyStoaViewProps) {
  const { isMobile } = useViewport();
  const qc = useQueryClient();

  // null = a fresh conversation, created on the first send.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [composerText, setComposerText] = useState(() =>
    typeof window === "undefined" ? "" : (loadDraft("new") ?? "")
  );
  const [draftMarked, setDraftMarked] = useState(() =>
    typeof window === "undefined" ? false : hasDraft("new")
  );
  const [provider, setProvider] = useState<ChatProvider>(DEFAULT_CHAT_PROVIDER);
  const [model, setModel] = useState(() =>
    defaultChatModel(DEFAULT_CHAT_PROVIDER)
  );
  const [attachments, setAttachments] = useState<AssistantAttachment[]>([]);
  const [contextOpen, setContextOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [selectedTurnContext, setSelectedTurnContext] =
    useState<AssistantTurnContext | null>(null);
  const [olderPages, setOlderPages] = useState<AssistantMessagePage[]>([]);
  const [olderBefore, setOlderBefore] = useState<number | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleValue, setTitleValue] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const contextToggleRef = useRef<HTMLButtonElement>(null);
  const prevStatusRef = useRef<string | null>(null);
  const attachmentsSeededFor = useRef<string | null>(null);
  // The conversation on screen right now — a send's callbacks land after the
  // user may already have switched away. Updated together with the state (a
  // send accepted right after a selection change must see it before React
  // re-renders).
  const selectedIdRef = useRef<string | null>(selectedId);
  // The composer's current text, for callbacks that land after later renders.
  // Written only through `updateComposerText`, so it never lags the state.
  const composerTextRef = useRef(composerText);

  function selectConversation(id: string | null) {
    selectedIdRef.current = id;
    setSelectedId(id);
  }

  function updateComposerText(next: string) {
    composerTextRef.current = next;
    setComposerText(next);
  }

  // Hydrate the persisted harness defaults once mounted (localStorage is
  // client-only) — the per-send override's starting point; the conversation's
  // own defaults are untouched.
  useEffect(() => {
    const p = loadChatProvider();
    setProvider(p);
    setModel(loadChatModel(p));
  }, []);

  // MY-003: palette free text arrives prefilled and NOTHING is sent. A view
  // tab stays mounted while hidden, so the text is consumed on mount or —
  // through the subscription — while the view is already open.
  const [intakeText, setIntakeText] = useState<string | null>(null);
  useEffect(() => {
    // StrictMode (dev) re-runs a mount effect: a second, empty take must not
    // overwrite the arrival the first one queued.
    const consume = () => {
      const text = takePendingComposerText();
      if (text !== null) setIntakeText(text);
    };
    consume();
    return subscribePendingComposerText(consume);
  }, []);

  // Tasks approval/output links select the exact durable conversation. The
  // handoff works on first mount and while this registered tab stays hidden.
  const [conversationIntake, setConversationIntake] = useState<string | null>(
    null
  );
  useEffect(() => {
    const consume = () => {
      const id = takePendingMyStoaConversation();
      if (id !== null) setConversationIntake(id);
    };
    consume();
    return subscribePendingMyStoaConversation(consume);
  }, []);

  useEffect(() => {
    if (conversationIntake === null) return;
    switchConversation(conversationIntake);
    setAnnouncement("Opened the linked conversation");
    setConversationIntake(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationIntake]);

  // A handoff lands in a fresh conversation: whatever was being typed stays
  // as that conversation's draft instead of being overwritten.
  useEffect(() => {
    if (!intakeText) return;
    switchConversation(null);
    updateComposerText(intakeText);
    // A prefill, not a draft that failed to send (the switch above marked the
    // slot that just took the text being typed).
    setDraftMarked(false);
    // Back to idle, so the same text handed off again runs this again (an
    // identical state value would be a no-op).
    setIntakeText(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intakeText]);

  const detail = useAssistantConversation(selectedId ?? "", {
    enabled: selectedId != null,
    refetchInterval: (query) =>
      (query.state.data as AssistantConversation | undefined)?.status ===
      "generating"
        ? POLL_GENERATING_MS
        : POLL_IDLE_MS,
  });
  const conversation = detail.data ?? null;
  const generating = conversation?.status === "generating";

  const latestPage = useAssistantMessages(selectedId ?? "", null, {
    enabled: selectedId != null,
    refetchInterval: generating ? POLL_GENERATING_MS : POLL_IDLE_MS,
  });
  const olderPage = useAssistantMessages(selectedId ?? "", olderBefore, {
    enabled: selectedId != null && olderBefore != null,
  });

  const messages = useMemo(() => {
    const all = [
      ...olderPages.flatMap((p) => p.messages),
      ...(latestPage.data?.messages ?? []),
    ];
    return all.sort((a, b) => a.sequence - b.sequence);
  }, [olderPages, latestPage.data]);

  const resultsByActionId = useMemo(() => {
    const map = new Map<string, AssistantActionResultBody>();
    for (const m of messages) {
      if (m.kind !== "action_result") continue;
      const body = m.body as AssistantActionResultBody;
      if (body && typeof body.actionId === "string") {
        map.set(body.actionId, body);
      }
    }
    return map;
  }, [messages]);

  const linkedSessions = useMemo(() => linkedSessionIds(messages), [messages]);
  const linkedRuns = useMemo(
    () =>
      messages
        .filter((m) => m.kind === "action_result")
        .map((m) => m.body as AssistantActionResultBody)
        .filter((b) => b.action === "start_workflow" && b.ok !== false)
        .map((b) => {
          const r = (b.result ?? {}) as Record<string, unknown>;
          return typeof r.runId === "string" ? r.runId : null;
        })
        .filter((v): v is string => v != null),
    [messages]
  );

  // Open terminal targets the most recent linked interactive session — an
  // EXACT session this conversation created (never an internal Fleet/run one).
  const openTerminalSessionId = linkedSessions.at(-1) ?? null;

  // Seed the context panel's attachments from the conversation's saved list
  // once per conversation (the panel edits the NEXT turn's list from there).
  useEffect(() => {
    if (conversation && attachmentsSeededFor.current !== conversation.id) {
      attachmentsSeededFor.current = conversation.id;
      setAttachments(conversation.attachments ?? []);
    }
  }, [conversation]);

  // Load-earlier: prepend the fetched older page once, then clear the request.
  useEffect(() => {
    if (olderPage.data && olderBefore != null) {
      setOlderPages((prev) => [olderPage.data!, ...prev]);
      setOlderBefore(null);
    }
  }, [olderPage.data, olderBefore]);

  const hasMore =
    olderPages.length > 0
      ? olderPages[0].hasMore
      : (latestPage.data?.hasMore ?? false);

  // Restrained live-region announcements (UI-010): a word per transition,
  // never per poll.
  useEffect(() => {
    const status = conversation?.status ?? null;
    if (
      prevStatusRef.current === "generating" &&
      status != null &&
      status !== "generating"
    ) {
      setAnnouncement(
        status === "error" ? "The last turn failed" : "Assistant replied"
      );
    }
    prevStatusRef.current = status;
  }, [conversation?.status]);

  // Escape closes the desktop context panel and returns focus to its toggle
  // (UI-004). On phones the panel is a Radix sheet, which handles Escape.
  useEffect(() => {
    if (!contextOpen || isMobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextOpen(false);
        requestAnimationFrame(() => contextToggleRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [contextOpen, isMobile]);

  // ── Send / create / retry / cancel ────────────────────────────────────────

  const create = useCreateAssistantConversation();
  const send = useSendAssistantMessage();
  const cancel = useCancelAssistantTurn();
  const patchTitle = usePatchAssistantConversation();
  const sending = send.isPending || create.isPending;
  // Only the conversation whose own composer send is in flight locks its
  // composer; another one — or a retry, which re-sends an earlier turn's text
  // — stays editable meanwhile.
  const sendingHere =
    (create.isPending && selectedId == null) ||
    (send.isPending &&
      send.variables?.retryOfTurnId === undefined &&
      send.variables.conversationId === selectedId);

  function handleSendFailure(
    err: unknown,
    conversationId: string | null,
    retry = false
  ) {
    if (err instanceof AssistantApiError) {
      // A refused send (409 TURN_ACTIVE, validation, stale revision) is NOT an
      // offline draft — surface it and keep the text for the user to fix.
      toast.error(err.message);
      return;
    }
    if (retry) {
      // The retried text is the failed turn's own and still sits in the
      // conversation: nothing becomes a draft.
      toast.error(
        "Could not send — the failed message stays in this conversation."
      );
      setAnnouncement("Message not sent");
      return;
    }
    // Transport failure: the text stays a local unsent draft (MY-016), under
    // the conversation it was sent from. The user may have left that
    // conversation, or a palette handoff may have replaced its composer —
    // only a composer still showing the failed text gets the marker.
    saveDraft(draftKey(conversationId), composerText);
    if (
      selectedIdRef.current === conversationId &&
      composerTextRef.current.trim() === composerText.trim()
    ) {
      setDraftMarked(true);
    }
    toast.error(
      typeof navigator !== "undefined" && navigator.onLine === false
        ? "Offline — your message is kept as a draft."
        : "Could not send — your message is kept as a draft."
    );
    setAnnouncement("Message not sent — kept as a draft");
  }

  /** Merge the 202-accepted turn's rows into the cached latest page (server
   * truth — no optimistic invention). */
  function mergeTurnMessages(
    conversationId: string,
    turnMessages: AssistantMessage[]
  ) {
    const key = [...assistantKeys.messages(conversationId), "latest"];
    const page = qc.getQueryData<AssistantMessagePage>(key);
    if (!page) {
      qc.setQueryData(key, {
        messages: turnMessages,
        hasMore: false,
        nextBefore: null,
      } satisfies AssistantMessagePage);
      return;
    }
    const ids = new Set(page.messages.map((m) => m.id));
    const merged = [
      ...page.messages,
      ...turnMessages.filter((m) => !ids.has(m.id)),
    ].sort((a, b) => a.sequence - b.sequence);
    qc.setQueryData(key, {
      ...page,
      messages: merged,
    } satisfies AssistantMessagePage);
  }

  function doSend(
    conversationId: string,
    revision: number,
    text: string,
    retryOfTurnId?: string
  ) {
    send.mutate(
      {
        conversationId,
        text,
        revision,
        idempotencyKey: newIdempotencyKey(),
        ...(attachments.length > 0 ? { attachments } : {}),
        provider,
        model,
        ...(retryOfTurnId ? { retryOfTurnId } : {}),
      },
      {
        onSuccess: (resp) => {
          qc.setQueryData(
            assistantKeys.detail(conversationId),
            resp.conversation
          );
          mergeTurnMessages(conversationId, resp.turn.messages);
          // Only the text that was sent is cleared. A composer send locks its
          // composer, so anything else on screen was put there since (a
          // palette handoff, or the user moving on) and stays; a retry's text
          // is an earlier turn's, so the same rule covers it.
          const key = draftKey(conversationId);
          const onScreen = selectedIdRef.current === conversationId;
          const composerIsSent = composerTextRef.current.trim() === text;
          // The stored draft may be an older edit of the sent text (typing is
          // not persisted), which the composer still showing it supersedes.
          const draftCleared =
            (onScreen && composerIsSent) || loadDraft(key)?.trim() === text;
          if (draftCleared) clearDraft(key);
          // Whatever the composer holds now was typed since: not that draft.
          if (onScreen && draftCleared) setDraftMarked(false);
          if (onScreen && composerIsSent) updateComposerText("");
          setAnnouncement("Message sent");
        },
        onError: (error) =>
          handleSendFailure(error, conversationId, retryOfTurnId != undefined),
      }
    );
  }

  function sendCurrent(overrideText?: string, retryOfTurnId?: string) {
    const text = (overrideText ?? composerText).trim();
    if (!text || sending || generating) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      // Never a doomed request: keep the draft locally (MY-016).
      saveDraft(draftKey(selectedId), composerText);
      setDraftMarked(true);
      setAnnouncement("Offline — message kept as a draft");
      return;
    }
    if (selectedId == null) {
      create.mutate(
        {
          title: deriveConversationTitle(text),
          defaultProvider: provider,
          defaultModel: model,
        },
        {
          onSuccess: (conversation) => {
            // The user may have moved to another conversation — or a palette
            // handoff may have replaced the composer — while this one was
            // being created.
            const stillHere =
              selectedIdRef.current === null &&
              composerTextRef.current.trim() === text;
            if (stillHere) {
              selectConversation(conversation.id);
              setMobileOpen(true);
            }
            // The pre-creation draft slot is superseded by this send, unless
            // some other text was kept there since.
            if (stillHere || loadDraft("new")?.trim() === text) {
              clearDraft("new");
            }
            doSend(conversation.id, conversation.revision, text, retryOfTurnId);
          },
          onError: (error) => handleSendFailure(error, null),
        }
      );
      return;
    }
    // A send goes against the conversation's revision. Without a loaded
    // conversation there is nothing to send against — said aloud, never a
    // silent no-op (the conversation may have been deleted elsewhere).
    if (!conversation) {
      toast.error(
        detail.isError
          ? "This conversation couldn't be loaded — nothing was sent."
          : "This conversation is still loading — try again in a moment."
      );
      return;
    }
    doSend(selectedId, conversation.revision, text, retryOfTurnId);
  }

  function retryTurn(retryOfTurnId: string) {
    // A retry sends a NEW turn linked to the failed one (MY-017) — only that
    // turn's own text, never whatever the composer holds.
    const turnUser = messages.find(
      (m) => m.turnId === retryOfTurnId && readUserMessage(m)
    );
    const original = turnUser ? readUserMessage(turnUser)!.text : null;
    if (!original?.trim()) {
      // Its user message sits on an earlier page that was never loaded.
      toast.error(
        "The original message isn't loaded — choose “Load earlier messages”, then retry."
      );
      return;
    }
    sendCurrent(original, retryOfTurnId);
  }

  function cancelTurn() {
    if (selectedId == null) return;
    cancel.mutate({ conversationId: selectedId });
  }

  // ── Conversation switching ────────────────────────────────────────────────

  function switchConversation(next: string | null) {
    // The unsent text of the surface we leave stays its local draft.
    saveDraft(draftKey(selectedId), composerText);
    selectConversation(next);
    setMobileOpen(true);
    updateComposerText(loadDraft(draftKey(next)) ?? "");
    setDraftMarked(hasDraft(draftKey(next)));
    setHelpOpen(false);
    setSelectedTurnContext(null);
    setOlderPages([]);
    setOlderBefore(null);
    // Re-seed from the (new) conversation once its detail arrives.
    attachmentsSeededFor.current = null;
    setAttachments([]);
  }

  function newConversation() {
    switchConversation(null);
    setMobileOpen(true);
  }

  // ── Header helpers ────────────────────────────────────────────────────────

  function commitTitle() {
    setEditingTitle(false);
    const c = conversation;
    const title = titleValue.trim();
    if (!c || !title || title === c.title) return;
    patchTitle.mutate(
      { id: c.id, revision: c.revision, title },
      {
        onSuccess: (updated) =>
          qc.setQueryData(assistantKeys.detail(c.id), updated),
        onError: (err) =>
          toast.error(err instanceof Error ? err.message : "Rename failed"),
      }
    );
  }

  const turnContext: AssistantTurnContext | null =
    selectedTurnContext ??
    (() => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const u = readUserMessage(messages[i]);
        if (u) return u.context;
      }
      return null;
    })();

  // ── Render ────────────────────────────────────────────────────────────────

  const showConversationSurface = !isMobile || mobileOpen;
  const emptyDesktopDraft =
    !isMobile && !selectedId && messages.length === 0 && !helpOpen;

  const header = (
    <div className="flex items-center gap-1 border-b px-2 py-1.5 md:px-4">
      {isMobile && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to conversations"
          onClick={() => {
            saveDraft(draftKey(selectedId), composerText);
            setMobileOpen(false);
          }}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
      )}
      <Sparkles className="text-muted-foreground ml-1 hidden h-4 w-4 shrink-0 md:inline" />
      {editingTitle && conversation ? (
        <Input
          value={titleValue}
          autoFocus
          onChange={(e) => setTitleValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitTitle();
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setEditingTitle(false);
            }
          }}
          onBlur={commitTitle}
          maxLength={ASSISTANT_TITLE_MAX_LENGTH}
          aria-label="Conversation title"
          className="h-8 max-w-[280px] text-sm"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            if (!conversation) return;
            setTitleValue(conversation.title);
            setEditingTitle(true);
          }}
          disabled={!conversation}
          aria-label={
            conversation
              ? `Rename conversation: ${conversation.title}`
              : "New conversation"
          }
          className="hover:bg-accent/60 group flex min-h-11 min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-left text-sm font-medium outline-none md:min-h-0"
        >
          <span className="truncate">
            {conversation?.title ?? "New conversation"}
          </span>
          {conversation && (
            <Pencil className="text-muted-foreground h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
          )}
        </button>
      )}
      {generating && (
        <span className="text-muted-foreground ml-1 flex shrink-0 items-center gap-1 text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          Generating…
        </span>
      )}
      {!generating && conversation?.status === "needs_approval" && (
        <span className="ml-1 shrink-0 text-xs font-medium text-amber-600 dark:text-amber-400">
          Needs approval
        </span>
      )}
      {!generating && conversation?.status === "error" && (
        <span className="text-destructive ml-1 shrink-0 text-xs font-medium">
          Error
        </span>
      )}

      <div className="ml-auto flex items-center gap-0.5">
        {openTerminalSessionId && onOpenSession && (
          <Button
            variant="ghost"
            size="sm"
            // Icon-only on phones so a long title never squeezes out of the bar.
            className="h-11 w-11 px-0 md:h-8 md:w-auto md:px-3"
            onClick={() => onOpenSession(openTerminalSessionId)}
            aria-label="Open terminal"
            title="Open the linked session in the terminal"
          >
            <Terminal className="h-3.5 w-3.5 md:mr-1" />
            <span className="hidden md:inline">Open terminal</span>
          </Button>
        )}
        <Button
          ref={contextToggleRef}
          variant="ghost"
          size="icon-sm"
          aria-label="Context and activity panel"
          aria-pressed={contextOpen}
          onClick={() => setContextOpen((v) => !v)}
        >
          <PanelRight className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="How My Stoa works"
          aria-pressed={helpOpen}
          onClick={() => setHelpOpen((v) => !v)}
        >
          <HelpCircle className="h-4 w-4" />
        </Button>
        {onClose && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close My Stoa"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );

  const messageArea = helpOpen ? (
    <MyStoaHelp onClose={() => setHelpOpen(false)} />
  ) : (
    <MessageList
      conversationId={selectedId ?? ""}
      messages={messages}
      loading={latestPage.isLoading}
      // Saved messages already on screen stay through a failed refresh
      // (stale, not empty); only a conversation with nothing cached shows
      // the error.
      loadError={
        latestPage.isError && !latestPage.data
          ? {
              offline:
                typeof navigator !== "undefined" && navigator.onLine === false,
              onRetry: () => {
                void latestPage.refetch();
              },
            }
          : null
      }
      resultsByActionId={resultsByActionId}
      generating={generating}
      canceling={cancel.isPending}
      onCancel={cancelTurn}
      onRetry={retryTurn}
      retryDisabled={sending}
      onNavigate={onNavigate}
      onOpenBonRun={onOpenBonRun}
      onOpenWorkflows={onOpenWorkflows}
      onOpenSession={onOpenSession}
      onOpenRun={onOpenRun}
      onSelectTurnContext={(ctx) => {
        setSelectedTurnContext(ctx);
        setContextOpen(true);
      }}
      hasMore={hasMore}
      loadingEarlier={olderPage.isFetching}
      onLoadEarlier={() => {
        const oldest = messages[0]?.sequence;
        if (oldest != null) setOlderBefore(oldest);
      }}
    />
  );

  const composer = (
    <Composer
      value={composerText}
      onChange={updateComposerText}
      onSend={() => sendCurrent()}
      sending={sending}
      locked={sendingHere}
      generating={generating}
      provider={provider}
      model={model}
      onProviderChange={(p) => {
        setProvider(p);
        saveChatProvider(p);
        setModel(loadChatModel(p));
      }}
      onModelChange={(m) => {
        setModel(m);
        saveChatModel(provider, m);
      }}
      draftMarked={draftMarked}
      offline={typeof navigator !== "undefined" && navigator.onLine === false}
    />
  );

  const contextPanel = (
    <ContextPanel
      attachments={attachments}
      onAttachmentsChange={setAttachments}
      turnContext={turnContext}
      projects={projects}
      sessions={sessions}
      linkedSessions={linkedSessions}
      onOpenSession={(id) => onOpenSession?.(id)}
      linkedRuns={linkedRuns}
      onOpenRun={(id) => onOpenRun?.(id)}
      canOpenRun={onOpenRun != null}
    />
  );

  return (
    <div className="bg-background flex h-full min-h-0 w-full overflow-hidden">
      {/* Restrained live region for turn/conversation changes (UI-010). */}
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      {/* Desktop: the conversation list is the left column. */}
      {!isMobile && (
        <aside className="flex h-full min-h-0 w-60 shrink-0 flex-col">
          <ConversationList
            selectedId={selectedId}
            onSelect={(id) => switchConversation(id)}
            onNewConversation={newConversation}
            draftVersion={draftMarked ? 1 : 0}
          />
        </aside>
      )}

      {showConversationSurface ? (
        <section className="flex min-w-0 flex-1 flex-col">
          {header}
          {emptyDesktopDraft ? (
            <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm">
              <MessageSquarePlus className="h-8 w-8 opacity-40" />
              <p className="max-w-xs">
                Ask anything — no project needed. Attach context from the panel
                when a question needs it.
              </p>
            </div>
          ) : (
            messageArea
          )}
          {composer}
        </section>
      ) : (
        /* Mobile, no conversation open: the list is the screen. */
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-1 border-b px-2 py-1.5">
            <Sparkles className="text-muted-foreground ml-1 h-4 w-4 shrink-0" />
            <span className="px-1 text-sm font-medium">My Stoa</span>
            <div className="ml-auto flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="How My Stoa works"
                aria-pressed={helpOpen}
                onClick={() => setHelpOpen((v) => !v)}
              >
                <HelpCircle className="h-4 w-4" />
              </Button>
              {onClose && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close My Stoa"
                  onClick={onClose}
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
          {helpOpen ? (
            <MyStoaHelp onClose={() => setHelpOpen(false)} />
          ) : (
            <div className="min-h-0 flex-1">
              <ConversationList
                selectedId={selectedId}
                onSelect={(id) => switchConversation(id)}
                onNewConversation={newConversation}
                draftVersion={draftMarked ? 1 : 0}
              />
            </div>
          )}
        </section>
      )}

      {/* Desktop: the context panel is an inline right column, on demand. */}
      {contextOpen && !isMobile && (
        <aside className="border-border flex h-full min-h-0 w-80 shrink-0 flex-col border-l">
          {contextPanel}
        </aside>
      )}

      {/* Phone: the context panel is a bottom sheet (UI-006). */}
      {isMobile && (
        <Dialog open={contextOpen} onOpenChange={setContextOpen}>
          <DialogContent sheet className="max-h-[85vh]">
            <DialogTitle className="sr-only">Context and activity</DialogTitle>
            <div className="max-h-[70vh] overflow-y-auto">{contextPanel}</div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
