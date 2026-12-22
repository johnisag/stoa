/**
 * My Stoa — the turn service (MY-010…017): the send transaction, the background
 * one-shot provider call, the settle transaction, cancel, and startup
 * reconciliation. The provider call reuses the extracted propose service —
 * there is no second parser and no second allowlist gate. NOTHING here creates
 * a terminal or executes a proposal; execution stays with /api/command/execute.
 *
 * Ordering invariant: the user message + turn claim commit BEFORE any provider
 * process starts; the parsed reply (or bounded error) is written before
 * active_turn_id is cleared; then the /ws/events invalidation is broadcast.
 */
import { randomUUID } from "crypto";
import {
  db,
  queries,
  type AssistantConversationRow,
  type AssistantMessageRow,
} from "@/lib/db";
import {
  ASK_PROVIDERS,
  isAskModel,
  type AskProvider,
} from "@/lib/ask-provider";
import { AskCanceledError } from "@/lib/ask";
import { auditCommand } from "@/lib/command/audit";
import {
  ASSISTANT_HISTORY_MAX_MESSAGES,
  ASSISTANT_IDEMPOTENCY_KEY_MAX_LENGTH,
  ASSISTANT_USER_MESSAGE_MAX_BYTES,
  type AssistantErrorBody,
  type AssistantMessageBody,
  type AssistantSendResponse,
  type AssistantTurn,
  type AssistantTurnContext,
  type AssistantTurnStatus,
} from "./contract";
import { AssistantError } from "./errors";
import {
  normalizeSearchText,
  selectPromptHistory,
  type AssistantHistoryItem,
} from "./history";
import { resolveAttachments } from "./attachments";
import { ProposeProviderError, runPropose, type ProposeReply } from "./propose";
import {
  broadcast,
  getConversationRow,
  toConversation,
  toMessage,
} from "./conversations";

function nowIso(): string {
  return new Date().toISOString();
}

function invalid(message: string): never {
  throw new AssistantError("VALIDATION", 422, message);
}

/** Injectable one-shot ask so tests never spawn a real agent CLI. */
export interface AssistantTurnDeps {
  runPropose?: typeof runPropose;
}

// ─── Turn reads ───────────────────────────────────────────────────────────────

/** Derive a turn's status from its messages: the conversation's active turn is
 * still generating; a settled turn reads back from its assistant message. */
function turnStatusOf(
  row: AssistantConversationRow,
  turnId: string,
  messages: AssistantMessageRow[]
): AssistantTurnStatus {
  if (row.active_turn_id === turnId) return "generating";
  const assistant = [...messages].reverse().find((m) => m.role === "assistant");
  if (!assistant) return "generating";
  if (assistant.kind === "error") {
    try {
      const body = JSON.parse(assistant.body) as AssistantErrorBody;
      return body.code === "CANCELED" ? "canceled" : "failed";
    } catch {
      return "failed";
    }
  }
  return assistant.kind === "proposal" || assistant.kind === "plan"
    ? "needs_approval"
    : "completed";
}

function turnOf(
  row: AssistantConversationRow,
  turnId: string,
  messages: AssistantMessageRow[]
): AssistantTurn {
  const mapped = messages.map(toMessage);
  const user = mapped.find((m) => m.role === "user");
  const context =
    user && user.body && typeof user.body === "object"
      ? ((user.body as { context?: AssistantTurnContext }).context ?? {
          attachments: [],
          historyMessages: 0,
          historyBytes: 0,
          olderMessagesOmitted: 0,
        })
      : {
          attachments: [],
          historyMessages: 0,
          historyBytes: 0,
          olderMessagesOmitted: 0,
        };
  return {
    id: turnId,
    status: turnStatusOf(row, turnId, messages),
    context,
    messages: mapped,
  };
}

/** Reattach to a turn (an idempotent send retry, or a reconnect). */
export function getTurn(
  conversationId: string,
  turnId: string
): AssistantTurn | undefined {
  const row = queries.getConversation(db).get(conversationId) as
    AssistantConversationRow | undefined;
  if (!row) return undefined;
  const messages = queries
    .listMessagesForTurn(db)
    .all(conversationId, turnId) as AssistantMessageRow[];
  if (messages.length === 0) return undefined;
  return turnOf(row, turnId, messages);
}

// ─── Send (MY-010, MY-011, MY-014) ────────────────────────────────────────────

export interface SendAssistantInput {
  conversationId: string;
  text: unknown;
  revision: unknown;
  idempotencyKey?: unknown;
  attachments?: unknown;
  provider?: unknown;
  model?: unknown;
  /** Explicit retry: the failed turn this new turn supersedes (same conversation). */
  retryOfTurnId?: unknown;
  deps?: AssistantTurnDeps;
}

export async function sendAssistantMessage(
  input: SendAssistantInput
): Promise<AssistantSendResponse & { completion: Promise<void> }> {
  if (typeof input.text !== "string" || !input.text.trim()) {
    invalid("A non-empty text is required");
  }
  const text = input.text.trim();
  if (Buffer.byteLength(text, "utf8") > ASSISTANT_USER_MESSAGE_MAX_BYTES) {
    invalid(
      "text exceeds the 64 KiB UTF-8 limit; import a specification instead"
    );
  }
  if (typeof input.revision !== "number" || !Number.isInteger(input.revision)) {
    invalid("revision must be an integer");
  }
  let idempotencyKey: string | null = null;
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
    if (
      typeof input.idempotencyKey !== "string" ||
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.length > ASSISTANT_IDEMPOTENCY_KEY_MAX_LENGTH
    ) {
      invalid(
        `idempotencyKey must be a non-empty string of at most ${ASSISTANT_IDEMPOTENCY_KEY_MAX_LENGTH} characters`
      );
    }
    idempotencyKey = input.idempotencyKey;
  }
  if (
    input.provider !== undefined &&
    input.provider !== null &&
    (typeof input.provider !== "string" ||
      !(ASK_PROVIDERS as readonly string[]).includes(input.provider))
  ) {
    invalid(`Unknown provider — choose one of: ${ASK_PROVIDERS.join(", ")}`);
  }
  const providerOverride =
    typeof input.provider === "string" ? (input.provider as AskProvider) : null;
  const modelOverride = typeof input.model === "string" ? input.model : null;
  const retryOfTurnId =
    typeof input.retryOfTurnId === "string" && input.retryOfTurnId.trim()
      ? input.retryOfTurnId
      : null;

  // A repeated send answers before anything reads a file (MY-014): the
  // existing turn comes back even when a specification source it once attached
  // has since moved or changed.
  const replayed = replayedSend(input.conversationId, idempotencyKey);
  if (replayed) return { ...replayed, completion: Promise.resolve() };

  // Attachment validation reads files (the sandboxed specification importer),
  // so it runs before the synchronous send transaction. The context disclosure
  // is computed from the messages present now — a conversation has at most one
  // active turn, so nothing else can append until this one settles.
  const { attachments, contextText } = await resolveAttachments(
    input.attachments
  );
  const historyRows = queries
    .listRecentHistory(db)
    .all(
      input.conversationId,
      ASSISTANT_HISTORY_MAX_MESSAGES
    ) as AssistantMessageRow[];
  const historyTotal = (
    queries.countPromptHistory(db).get(input.conversationId) as { n: number }
  ).n;
  const items: AssistantHistoryItem[] = historyRows
    .map((m) => {
      let content = "";
      try {
        const body = JSON.parse(m.body) as { text?: unknown };
        content = typeof body.text === "string" ? body.text : "";
      } catch {
        content = "";
      }
      return { role: m.role as "user" | "assistant", content };
    })
    .reverse();
  const selected = selectPromptHistory(items);

  const accepted = db.transaction(
    (): {
      response: AssistantSendResponse;
      replay: boolean;
      provider: AskProvider;
      model: string | null;
    } => {
      const row = getConversationRow(input.conversationId);
      // Idempotent retry first (MY-014): a repeated send returns the existing
      // turn regardless of the (stale) revision the duplicate carries — and
      // never starts a second provider call for it. Re-checked inside the
      // transaction: a send may have landed while attachments were read.
      const replay = replayedSend(input.conversationId, idempotencyKey);
      if (replay) {
        return {
          response: replay,
          replay: true,
          provider: row.default_provider as AskProvider,
          model: row.default_model,
        };
      }
      if (row.archived_at) throw archivedConversation();
      if (row.active_turn_id) {
        throw new AssistantError(
          "TURN_ACTIVE",
          409,
          "That conversation already has a turn generating.",
          { activeTurnId: row.active_turn_id }
        );
      }
      if (row.revision !== input.revision) {
        throw new AssistantError(
          "REVISION_CONFLICT",
          409,
          "The conversation changed since you loaded it; reload and retry.",
          { currentRevision: row.revision }
        );
      }
      if (retryOfTurnId) {
        const prior = queries
          .listMessagesForTurn(db)
          .all(input.conversationId, retryOfTurnId) as AssistantMessageRow[];
        if (prior.length === 0) {
          invalid(
            `retryOfTurnId "${retryOfTurnId}" is not a turn of this conversation`
          );
        }
      }

      // The turn's actual profile: the request override, else the conversation
      // default; a model only counts when the provider's Ask catalog lists it.
      const provider =
        providerOverride ?? (row.default_provider as AskProvider);
      const model =
        modelOverride !== null && isAskModel(provider, modelOverride)
          ? modelOverride
          : null;

      const turnId = randomUUID();
      const sequence =
        (queries.getNextSequence(db).get(input.conversationId) as { n: number })
          .n + 1;
      const now = nowIso();
      const context: AssistantTurnContext = {
        attachments,
        historyMessages: selected.historyMessages,
        historyBytes: selected.historyBytes,
        olderMessagesOmitted: Math.max(
          0,
          historyTotal - selected.historyMessages
        ),
      };
      const body: AssistantMessageBody = { text, context };
      queries.insertMessage(db).run(
        randomUUID(),
        input.conversationId,
        sequence,
        turnId,
        "user",
        "text",
        JSON.stringify(body),
        normalizeSearchText(text),
        // The actual profile is recorded on the assistant reply; the user row
        // stays null.
        null,
        null,
        idempotencyKey,
        null,
        now
      );
      queries
        .updateConversation(db)
        .run(
          row.title,
          row.project_id,
          row.default_provider,
          row.default_model,
          row.attachments_json,
          turnId,
          "generating",
          row.revision,
          row.archived_at,
          now,
          now,
          row.id
        );

      const updatedRow = queries
        .getConversation(db)
        .get(input.conversationId) as AssistantConversationRow;
      return {
        response: {
          conversation: toConversation(updatedRow),
          turn: {
            id: turnId,
            status: "generating",
            context,
            messages: (
              queries
                .listMessagesForTurn(db)
                .all(input.conversationId, turnId) as AssistantMessageRow[]
            ).map(toMessage),
          },
        },
        replay: false,
        provider,
        model,
      };
    }
  );

  const { response, replay, provider, model } = accepted();
  broadcast([input.conversationId]);

  // An idempotent replay reattaches to the existing turn; it never starts a
  // second background provider call for it (MY-014).
  if (replay) return { ...response, completion: Promise.resolve() };

  // Background turn (MY-013): the request never awaits the provider call. The
  // abort controller is registered per conversation so cancel can reach it.
  const controller = new AbortController();
  activeCalls.set(input.conversationId, controller);
  const completion = runTurn({
    conversationId: input.conversationId,
    turnId: response.turn.id,
    text,
    history: selected.history,
    contextText,
    provider,
    model,
    signal: controller.signal,
    deps: input.deps,
  }).finally(() => {
    activeCalls.delete(input.conversationId);
  });
  return { ...response, completion };
}

function archivedConversation(): AssistantError {
  return new AssistantError(
    "VALIDATION",
    409,
    "That conversation is archived; unarchive it or start a new one."
  );
}

/** The existing turn of a repeated send (MY-014), or null when the key is new
 * in this conversation. Resolves the conversation first, so an unknown or
 * archived one throws the same 404/409 the send itself throws. */
function replayedSend(
  conversationId: string,
  idempotencyKey: string | null
): AssistantSendResponse | null {
  const row = getConversationRow(conversationId);
  if (!idempotencyKey) return null;
  if (row.archived_at) throw archivedConversation();
  const existing = queries
    .getMessageByIdempotencyKey(db)
    .get(conversationId, idempotencyKey) as AssistantMessageRow | undefined;
  const turn = existing ? getTurn(conversationId, existing.turn_id) : undefined;
  return turn ? { conversation: toConversation(row), turn } : null;
}

// ─── Background turn (MY-013, MY-017) ─────────────────────────────────────────

const activeCalls = new Map<string, AbortController>();

interface RunTurnArgs {
  conversationId: string;
  turnId: string;
  text: string;
  history: AssistantHistoryItem[];
  contextText: string;
  provider: AskProvider;
  model: string | null;
  signal: AbortSignal;
  deps?: AssistantTurnDeps;
}

async function runTurn(args: RunTurnArgs): Promise<void> {
  let reply: ProposeReply;
  try {
    reply = await (args.deps?.runPropose ?? runPropose)({
      message: args.text,
      history: args.history,
      provider: args.provider,
      model: args.model ?? undefined,
      signal: args.signal,
      // The conversation itself is named context: an assistant_turn schedule
      // targets it by id, and that id may come from nowhere else.
      extraContext: [
        `=== CURRENT CONVERSATION ===\n- id: ${args.conversationId}`,
        args.contextText,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  } catch (error) {
    if (error instanceof AskCanceledError) {
      settleTurn(
        args.conversationId,
        args.turnId,
        "error",
        {
          code: "CANCELED",
          message: "The turn was canceled before the agent replied.",
          retryOfTurnId: args.turnId,
        },
        "turn canceled",
        "active",
        args.provider,
        args.model
      );
      return;
    }
    if (error instanceof ProposeProviderError) {
      settleTurn(
        args.conversationId,
        args.turnId,
        "error",
        {
          code: "PROVIDER_FAILED",
          message: error.message,
          retryOfTurnId: args.turnId,
        },
        `provider failed: ${error.provider}`,
        "error",
        args.provider,
        args.model
      );
      return;
    }
    // Unexpected — audit so the ledger has no blind spot, then settle failed.
    const message = (
      error instanceof Error ? error.message : "Unknown error"
    ).slice(0, 500);
    console.error(`[assistant] turn ${args.turnId} failed:`, error);
    auditCommand("command_failed", {
      stage: "assistant_turn",
      conversationId: args.conversationId,
      turnId: args.turnId,
      error: message,
    });
    settleTurn(
      args.conversationId,
      args.turnId,
      "error",
      { code: "UNKNOWN", message, retryOfTurnId: args.turnId },
      "turn failed",
      "error",
      args.provider,
      args.model
    );
    return;
  }
  settleReply(
    args.conversationId,
    args.turnId,
    reply,
    args.provider,
    args.model
  );
}

/** Settle one turn in ONE transaction: the assistant message plus the
 * conversation status and active-turn release. Idempotent — a turn whose
 * active claim is gone (already settled, or reconciled after a crash) is left
 * alone, so no provider output can ever be written twice. */
function settleTurn(
  conversationId: string,
  turnId: string,
  kind: AssistantMessageRow["kind"],
  body: AssistantMessageBody,
  searchText: string,
  conversationStatus: "active" | "needs_approval" | "error",
  provider: string | null,
  model: string | null
): void {
  const actionId = extractActionId(body);
  db.transaction(() => {
    const row = getConversationRow(conversationId);
    if (!row.active_turn_id || row.active_turn_id !== turnId) return;
    const sequence =
      (queries.getNextSequence(db).get(conversationId) as { n: number }).n + 1;
    const now = nowIso();
    queries
      .insertMessage(db)
      .run(
        randomUUID(),
        conversationId,
        sequence,
        turnId,
        "assistant",
        kind,
        JSON.stringify(body),
        normalizeSearchText(searchText),
        provider,
        model,
        null,
        actionId,
        now
      );
    queries
      .updateConversation(db)
      .run(
        row.title,
        row.project_id,
        row.default_provider,
        row.default_model,
        row.attachments_json,
        null,
        conversationStatus,
        row.revision,
        row.archived_at,
        now,
        now,
        conversationId
      );
  })();
  broadcast([conversationId]);
}

function extractActionId(body: AssistantMessageBody): string | null {
  return body && typeof body === "object" && "actionId" in body
    ? ((body as { actionId?: string }).actionId ?? null)
    : null;
}

/** Persist a parsed answer/proposal/plan (MY-019: the propose service's reply
 * is the only content that ever lands here) and flip the conversation to
 * `needs_approval` when a confirmation card awaits the operator. */
function settleReply(
  conversationId: string,
  turnId: string,
  reply: ProposeReply,
  provider: AskProvider,
  model: string | null
): void {
  if (reply.kind === "answer") {
    settleTurn(
      conversationId,
      turnId,
      "text",
      { text: reply.text },
      reply.text,
      "active",
      provider,
      model
    );
    return;
  }
  if (reply.kind === "plan") {
    settleTurn(
      conversationId,
      turnId,
      "plan",
      {
        plan: {
          name: reply.name,
          steps: reply.steps as unknown as Record<string, unknown>[],
          projectNames: reply.projectNames,
          digest: reply.digest,
        },
      },
      reply.name,
      "needs_approval",
      provider,
      model
    );
    return;
  }
  const body: AssistantMessageBody = {
    action: reply.action,
    params: reply.params,
    // The confirmation digest (MY-021) computed over the validated params by
    // the propose service; execute binds to exactly this pair.
    digest: reply.digest,
    actionId: randomUUID(),
    // The server-built preview (MY-020), resolved by the same server-side
    // resolver the preview route uses — never from model prose.
    preview: reply.preview,
  };
  settleTurn(
    conversationId,
    turnId,
    "proposal",
    body,
    reply.summary,
    "needs_approval",
    provider,
    model
  );
}

// ─── Cancel ───────────────────────────────────────────────────────────────────

/** Abort the active one-shot call through the existing Ask cancellation
 * boundary (AbortController → runAsk's signal). Never touches linked sessions;
 * the turn settles `canceled` when the provider call unwinds. */
export function cancelAssistantTurn(
  conversationId: string,
  expectedTurnId?: string
): {
  ok: true;
  conversationId: string;
} {
  const row = getConversationRow(conversationId); // 404 when unknown.
  if (expectedTurnId !== undefined && row.active_turn_id !== expectedTurnId) {
    throw new AssistantError(
      "VALIDATION",
      409,
      "That occurrence's turn is no longer active; refresh the task before canceling."
    );
  }
  const controller = activeCalls.get(conversationId);
  if (!row.active_turn_id || !controller) {
    throw new AssistantError(
      "VALIDATION",
      409,
      "That conversation has no active turn to cancel."
    );
  }
  controller.abort();
  return { ok: true, conversationId };
}

// ─── Startup reconciliation ───────────────────────────────────────────────────

/** Every conversation still `generating` with an active turn was killed by a
 * restart: settle it failed/INTERRUPTED with a bounded message and clear the
 * claim. NEVER relaunches a provider (MY-017 — an explicit retry is a new
 * turn). server.ts calls this once before serving. */
export function reconcileAssistantTurnsAtStartup(): string[] {
  const rows = queries
    .listGeneratingConversations(db)
    .all() as AssistantConversationRow[];
  if (rows.length === 0) return [];
  const settled = db.transaction((): string[] => {
    const ids: string[] = [];
    for (const stale of rows) {
      const row = queries.getConversation(db).get(stale.id) as
        AssistantConversationRow | undefined;
      if (!row || !row.active_turn_id || row.status !== "generating") continue;
      const turnId = row.active_turn_id;
      const sequence =
        (queries.getNextSequence(db).get(row.id) as { n: number }).n + 1;
      const now = nowIso();
      const body: AssistantErrorBody = {
        code: "INTERRUPTED",
        message:
          "This turn was interrupted by a server restart before it completed. Send it again to retry.",
        retryOfTurnId: turnId,
      };
      queries
        .insertMessage(db)
        .run(
          randomUUID(),
          row.id,
          sequence,
          turnId,
          "assistant",
          "error",
          JSON.stringify(body),
          normalizeSearchText("turn interrupted"),
          null,
          null,
          null,
          null,
          now
        );
      queries
        .updateConversation(db)
        .run(
          row.title,
          row.project_id,
          row.default_provider,
          row.default_model,
          row.attachments_json,
          null,
          "error",
          row.revision,
          row.archived_at,
          now,
          now,
          row.id
        );
      ids.push(row.id);
    }
    return ids;
  });
  const ids = settled();
  broadcast(ids);
  return ids;
}
