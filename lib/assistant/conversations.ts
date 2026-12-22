/**
 * My Stoa — the conversation service (V3-07): create/get/list/search/patch,
 * archive (the normal DELETE) and the separate confirmed physical delete, over
 * migration 89's tables. A project-free conversation needs no repository,
 * worktree, or terminal — nothing here touches a session backend.
 *
 * Concurrency: mutations run inside ONE better-sqlite3 transaction and check
 * the caller's `revision` (a stale one is a 409 REVISION_CONFLICT). The send
 * path lives in ./turns; this file owns conversation + message reads/rows.
 */
import { randomUUID } from "crypto";
import {
  db,
  queries,
  type AssistantConversationRow,
  type AssistantMessageRow,
} from "@/lib/db";
import { getProject } from "@/lib/projects";
import {
  ASK_PROVIDERS,
  isAskModel,
  type AskProvider,
} from "@/lib/ask-provider";
import { broadcastServerEvent } from "@/lib/server-events";
import {
  ASSISTANT_CONVERSATION_PAGE_MAX,
  ASSISTANT_MESSAGE_PAGE_MAX,
  ASSISTANT_TITLE_MAX_LENGTH,
  type AssistantAttachment,
  type AssistantConversation,
  type AssistantConversationPage,
  type AssistantConversationStatus,
  type AssistantMessage,
  type AssistantMessagePage,
} from "./contract";
import { AssistantError } from "./errors";
import { escapeLike, normalizeSearchText } from "./history";
import { resolveAttachments } from "./attachments";

function nowIso(): string {
  return new Date().toISOString();
}

function invalid(message: string): never {
  throw new AssistantError("VALIDATION", 422, message);
}

// ─── Row mapping ──────────────────────────────────────────────────────────────

function parseAttachmentsJson(raw: string): AssistantAttachment[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as AssistantAttachment[]) : [];
  } catch {
    return []; // A corrupt row must never fail a load.
  }
}

export function toConversation(
  row: AssistantConversationRow
): AssistantConversation {
  return {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    defaultProvider: row.default_provider,
    defaultModel: row.default_model,
    attachments: parseAttachmentsJson(row.attachments_json),
    activeTurnId: row.active_turn_id,
    status: row.status as AssistantConversationStatus,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at,
  };
}

export function toMessage(row: AssistantMessageRow): AssistantMessage {
  let body: unknown;
  try {
    body = JSON.parse(row.body);
  } catch {
    body = { text: "" };
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sequence: row.sequence,
    turnId: row.turn_id,
    role: row.role as AssistantMessage["role"],
    kind: row.kind as AssistantMessage["kind"],
    body,
    provider: row.provider,
    model: row.model,
    idempotencyKey: row.idempotency_key,
    actionId: row.action_id,
    createdAt: row.created_at,
  };
}

export function getConversationRow(id: string): AssistantConversationRow {
  const row = queries.getConversation(db).get(id) as
    AssistantConversationRow | undefined;
  if (!row) {
    throw new AssistantError("NOT_FOUND", 404, `Unknown conversation "${id}"`);
  }
  return row;
}

function updateConversationRow(
  row: AssistantConversationRow,
  changes: Partial<
    Pick<
      AssistantConversationRow,
      | "title"
      | "project_id"
      | "default_provider"
      | "default_model"
      | "attachments_json"
      | "active_turn_id"
      | "status"
      | "revision"
      | "archived_at"
      | "updated_at"
      | "last_message_at"
    >
  >
): void {
  const next = { ...row, ...changes };
  queries
    .updateConversation(db)
    .run(
      next.title,
      next.project_id,
      next.default_provider,
      next.default_model,
      next.attachments_json,
      next.active_turn_id,
      next.status,
      next.revision,
      next.archived_at,
      next.updated_at,
      next.last_message_at,
      next.id
    );
}

// ─── Shared field validation (create + patch) ─────────────────────────────────

function titleOf(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") invalid("title must be a string");
  return raw.trim().slice(0, ASSISTANT_TITLE_MAX_LENGTH);
}

function projectIdOf(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !raw.trim()) {
    invalid("projectId must be a non-empty string or null");
  }
  if (!getProject(raw)) {
    invalid(`projectId references unknown project "${raw}"`);
  }
  return raw;
}

function providerOf(raw: unknown, fallback: AskProvider): AskProvider {
  if (raw === undefined || raw === null) return fallback;
  if (
    typeof raw !== "string" ||
    !(ASK_PROVIDERS as readonly string[]).includes(raw)
  ) {
    invalid(`Unknown provider — choose one of: ${ASK_PROVIDERS.join(", ")}`);
  }
  return raw as AskProvider;
}

/** A model is honored only when the provider's Ask catalog knows it. */
function modelOf(provider: AskProvider, raw: unknown): string | null {
  return isAskModel(provider, raw) ? (raw as string) : null;
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export async function createConversation(input: {
  title?: unknown;
  projectId?: unknown;
  defaultProvider?: unknown;
  defaultModel?: unknown;
  attachments?: unknown;
}): Promise<AssistantConversation> {
  const title = titleOf(input.title);
  const projectId = projectIdOf(input.projectId);
  const provider = providerOf(input.defaultProvider, "claude");
  const model = modelOf(provider, input.defaultModel);
  const { attachments } = await resolveAttachments(input.attachments);

  const id = randomUUID();
  const now = nowIso();
  queries
    .insertConversation(db)
    .run(
      id,
      title,
      projectId,
      provider,
      model,
      JSON.stringify(attachments),
      null,
      "active",
      1,
      null,
      now,
      now,
      null
    );
  broadcast([id]);
  return toConversation(getConversationRow(id));
}

export function getConversation(id: string): AssistantConversation {
  return toConversation(getConversationRow(id));
}

/** List (or bounded title/message search when `search` is non-empty). */
export function listConversations(opts: {
  search?: unknown;
  limit: number;
  offset: number;
}): AssistantConversationPage {
  const limit = Math.max(
    1,
    Math.min(ASSISTANT_CONVERSATION_PAGE_MAX, opts.limit)
  );
  const term =
    typeof opts.search === "string"
      ? normalizeSearchText(opts.search).slice(0, 200)
      : "";
  const like = term ? `%${escapeLike(term)}%` : "";
  const rows = (
    term
      ? queries
          .searchConversations(db)
          .all(like, like, like, limit + 1, opts.offset)
      : queries.listConversations(db).all(limit + 1, opts.offset)
  ) as AssistantConversationRow[];
  const hasMore = rows.length > limit;
  return {
    conversations: rows.slice(0, limit).map(toConversation),
    nextOffset: hasMore ? opts.offset + limit : null,
  };
}

export async function patchConversation(
  id: string,
  input: {
    revision: unknown;
    title?: unknown;
    projectId?: unknown;
    defaultProvider?: unknown;
    defaultModel?: unknown;
    attachments?: unknown;
  }
): Promise<AssistantConversation> {
  if (typeof input.revision !== "number" || !Number.isInteger(input.revision)) {
    invalid("revision must be an integer");
  }
  // Attachment validation reads the filesystem (spec importer), so it runs
  // before the synchronous compare-and-set transaction.
  const { attachments } = await resolveAttachments(input.attachments);
  const attachmentsJson =
    input.attachments === undefined ? null : JSON.stringify(attachments);
  const title = input.title === undefined ? undefined : titleOf(input.title);
  const projectId =
    input.projectId === undefined ? undefined : projectIdOf(input.projectId);
  const providerPatch =
    input.defaultProvider === undefined
      ? undefined
      : providerOf(input.defaultProvider, "claude");

  const updated = db.transaction((): AssistantConversationRow => {
    const row = getConversationRow(id);
    if (row.revision !== input.revision) {
      throw new AssistantError(
        "REVISION_CONFLICT",
        409,
        "The conversation changed since you loaded it; reload and retry.",
        { currentRevision: row.revision }
      );
    }
    // The effective provider decides whether a model token is honored — a
    // provider switch may invalidate the previous default model.
    const provider = providerPatch ?? (row.default_provider as AskProvider);
    const model =
      input.defaultModel === undefined
        ? // Keep the stored model only if the (possibly new) provider still
          // lists it; an unknown pair drops to the provider's own default.
          modelOf(provider, row.default_model)
        : modelOf(provider, input.defaultModel);

    updateConversationRow(row, {
      ...(title !== undefined ? { title } : {}),
      ...(projectId !== undefined ? { project_id: projectId } : {}),
      ...(providerPatch !== undefined
        ? { default_provider: providerPatch }
        : {}),
      default_model: model,
      ...(attachmentsJson !== null
        ? { attachments_json: attachmentsJson }
        : {}),
      revision: row.revision + 1,
      updated_at: nowIso(),
    });
    return queries.getConversation(db).get(id) as AssistantConversationRow;
  });
  const next = updated();
  broadcast([id]);
  return toConversation(next);
}

/** The normal DELETE: hide the conversation, keep every linked session/run. */
export function archiveConversation(id: string): AssistantConversation {
  const archived = db.transaction((): AssistantConversationRow => {
    const row = getConversationRow(id);
    if (row.active_turn_id) {
      throw new AssistantError(
        "TURN_ACTIVE",
        409,
        "A turn is still generating; cancel it before archiving.",
        { activeTurnId: row.active_turn_id }
      );
    }
    if (row.archived_at) return row; // Idempotent.
    updateConversationRow(row, {
      archived_at: nowIso(),
      status: "archived",
      updated_at: nowIso(),
    });
    return queries.getConversation(db).get(id) as AssistantConversationRow;
  });
  const next = archived();
  broadcast([id]);
  return toConversation(next);
}

/** The separate confirmed delete: physically remove the conversation and its
 * messages (the FK cascades). Linked sessions/runs are never touched. */
export function purgeConversation(id: string): { id: string } {
  const row = getConversationRow(id);
  if (row.active_turn_id) {
    throw new AssistantError(
      "TURN_ACTIVE",
      409,
      "A turn is still generating; cancel it before deleting permanently.",
      { activeTurnId: row.active_turn_id }
    );
  }
  if (queries.deleteConversation(db).run(id).changes === 0) {
    throw new AssistantError("NOT_FOUND", 404, `Unknown conversation "${id}"`);
  }
  broadcast([id]);
  return { id };
}

// ─── Message reads ────────────────────────────────────────────────────────────

/** One page of messages, ascending within the page, ending at `before`
 * (or the latest page when before is null). */
export function listMessagesPage(
  conversationId: string,
  opts: { before?: number | null; limit: number }
): AssistantMessagePage {
  getConversationRow(conversationId); // 404 for an unknown conversation.
  const limit = Math.max(1, Math.min(ASSISTANT_MESSAGE_PAGE_MAX, opts.limit));
  const before =
    typeof opts.before === "number" && Number.isFinite(opts.before)
      ? opts.before
      : Number.MAX_SAFE_INTEGER;
  const fetched = queries
    .listMessagesBefore(db)
    .all(conversationId, before, limit + 1) as AssistantMessageRow[];
  const hasMore = fetched.length > limit;
  const page = fetched.slice(0, limit);
  page.reverse();
  return {
    messages: page.map(toMessage),
    hasMore,
    nextBefore: hasMore ? page[0].sequence : null,
  };
}

// ─── Invalidation ─────────────────────────────────────────────────────────────

/** Announce the change on /ws/events so every connected browser refetches. */
export function broadcast(conversationIds: string[]): void {
  if (conversationIds.length === 0) return;
  broadcastServerEvent({ type: "assistant", conversationIds });
}
