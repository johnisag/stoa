/**
 * My Stoa — the contract shared by the assistant service, its routes and the
 * UI. Types and small constants only: no node builtins, so client code can
 * import it.
 */

export type AssistantConversationStatus =
  "active" | "generating" | "needs_approval" | "error" | "archived";

export type AssistantRole = "user" | "assistant" | "system" | "action";

export type AssistantMessageKind =
  "text" | "proposal" | "plan" | "action_result" | "approval" | "error";

export type AssistantTurnStatus =
  "generating" | "completed" | "needs_approval" | "failed" | "canceled";

export const ASSISTANT_TITLE_MAX_LENGTH = 120;
/** One user message, measured as UTF-8; larger specification inputs go through the workflow importer. */
export const ASSISTANT_USER_MESSAGE_MAX_BYTES = 64 * 1024;
export const ASSISTANT_IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export const ASSISTANT_MESSAGE_PAGE_DEFAULT = 50;
export const ASSISTANT_MESSAGE_PAGE_MAX = 100;
export const ASSISTANT_CONVERSATION_PAGE_DEFAULT = 50;
export const ASSISTANT_CONVERSATION_PAGE_MAX = 100;

/** Prompt budget: the latest history that fits BOTH bounds is sent. */
export const ASSISTANT_HISTORY_MAX_MESSAGES = 20;
export const ASSISTANT_HISTORY_MAX_BYTES = 64 * 1024;

/** Why a send, an edit or an execute was refused. */
export type AssistantErrorCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "REVISION_CONFLICT"
  | "TURN_ACTIVE"
  | "PROVIDER_FAILED"
  | "CANCELED"
  | "INTERRUPTED"
  | "UNKNOWN";

export interface AssistantConversation {
  id: string;
  title: string;
  projectId: string | null;
  defaultProvider: string;
  defaultModel: string | null;
  /** Explicit per-conversation context (MY-012); every turn revalidates it. */
  attachments: AssistantAttachment[];
  activeTurnId: string | null;
  status: AssistantConversationStatus;
  revision: number;
  /** UTC ISO. */
  createdAt: string;
  updatedAt: string;
  lastMessageAt: string | null;
}

/** Explicit, per-turn context. Every reference is validated when a turn is sent. */
export type AssistantAttachment =
  | { kind: "project"; id: string }
  | { kind: "session"; id: string }
  | { kind: "run"; id: string }
  | { kind: "workflow"; id: string; revision?: number }
  | {
      kind: "specifications";
      projectId: string;
      source: { kind: "file" | "folder"; path: string };
    }
  | { kind: "note"; id: string }
  | { kind: "memory"; key: string };

/** The server-built preview of one mutating proposal (MY-020). */
export interface ProposalPreview {
  action: string;
  /** One sentence: what will happen. */
  summary: string;
  /** What the action acts on (session name, workflow name, schedule name…). */
  target: string;
  workingDirectory: string | null;
  provider: string | null;
  model: string | null;
  /** The pinned definition the confirmation is bound to, when the action has one. */
  revision: {
    kind: "workflow" | "schedule";
    id: string;
    value: number;
  } | null;
  /** Unattended / auto-approve consequences, one sentence each. Empty when none. */
  unattended: string[];
}

export interface AssistantTextBody {
  text: string;
}

/** A user message: the typed text plus the context disclosure of its turn
 * (MY-012), persisted together so history evidence stays complete. */
export interface AssistantUserMessageBody {
  text: string;
  context: AssistantTurnContext;
}

export interface AssistantProposalBody {
  action: string;
  params: Record<string, unknown>;
  /** SHA-256 of the canonical `{ action, params }` after validation. */
  digest: string;
  actionId: string;
  preview: ProposalPreview;
}

export interface AssistantPlanBody {
  plan: {
    name: string;
    steps: Record<string, unknown>[];
    /** projectId/repoId → resolved display name, as the plan card shows it. */
    projectNames: Record<string, string>;
    /** The confirmation digest of the exact `{ name, steps }` pair (MY-021). */
    digest: string;
  };
}

export interface AssistantActionResultBody {
  actionId: string;
  action: string;
  ok: boolean;
  result: Record<string, unknown>;
  error?: string;
}

export interface AssistantApprovalBody {
  actionId: string;
  action: string;
  approvedAt: string;
}

export interface AssistantErrorBody {
  code: AssistantErrorCode;
  message: string;
  /** The turn an explicit retry should link back to. */
  retryOfTurnId: string | null;
}

export type AssistantMessageBody =
  | AssistantTextBody
  | AssistantUserMessageBody
  | AssistantProposalBody
  | AssistantPlanBody
  | AssistantErrorBody;

export interface AssistantMessage {
  id: string;
  conversationId: string;
  /** Unique ordered position within the conversation; allocated by the server. */
  sequence: number;
  turnId: string;
  role: AssistantRole;
  kind: AssistantMessageKind;
  /** Shape follows `kind`; see the body interfaces above. */
  body: unknown;
  provider: string | null;
  model: string | null;
  idempotencyKey: string | null;
  /** Link to the canonical command/audit record. */
  actionId: string | null;
  /** UTC ISO. */
  createdAt: string;
}

/** What the prompt builder disclosed about one turn's context. */
export interface AssistantTurnContext {
  attachments: AssistantAttachment[];
  historyMessages: number;
  historyBytes: number;
  /** Older messages that exist but did not fit the prompt budget. */
  olderMessagesOmitted: number;
}

export interface AssistantTurn {
  id: string;
  status: AssistantTurnStatus;
  context: AssistantTurnContext;
  /** This turn's messages in sequence order. */
  messages: AssistantMessage[];
}

export interface AssistantMessagePage {
  /** Ascending sequence order within the page. */
  messages: AssistantMessage[];
  hasMore: boolean;
  /** `before` value for the next (older) page, or null. */
  nextBefore: number | null;
}

export interface AssistantConversationPage {
  conversations: AssistantConversation[];
  nextOffset: number | null;
}

export interface AssistantSendResponse {
  conversation: AssistantConversation;
  turn: AssistantTurn;
}

export const ASSISTANT_WS_EVENT_TYPE = "assistant";
/** Broadcast on `/ws/events` when a conversation or its messages change. Ids only. */
export interface AssistantInvalidationEvent {
  type: typeof ASSISTANT_WS_EVENT_TYPE;
  conversationIds: string[];
}
