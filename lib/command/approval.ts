/**
 * Command Stoa — confirmation bound to a digest (MY-021) and the single-use
 * approval ledger (MY-022).
 *
 * A persisted proposal (an assistant message of kind "proposal") is confirmed
 * against the digest it was proposed with. This module is the only writer of
 * the approval/action_result rows and owns the fail-closed checks the execute
 * route re-plays before ANY executor runs:
 *   - the actionId must name an existing proposal (else 404);
 *   - the proposal's stored digest must equal the confirmed digest (else 409);
 *   - the conversation must not be archived (else 409);
 *   - the approval must not already be consumed (else 409).
 *
 * The check + approval INSERT run in ONE transaction, so a second execute for
 * the same actionId can never slip past the single-use gate. The approval row
 * is written BEFORE the action runs; the action_result row (what actually
 * happened) is written after. Bookkeeping only ever INSERTs a message and
 * flips a conversation status — it never deletes or kills a session.
 */

import { randomUUID } from "crypto";
import { getDb, queries } from "@/lib/db";
import type {
  AssistantApprovalBody,
  AssistantActionResultBody,
} from "@/lib/assistant/contract";
import { proposalDigest } from "./proposal-digest";

/** The canonical action name a plan's digest is computed over (executePlan is
 * not on COMMAND_ACTION_IDS — plans travel the parallel kind:"plan" path). */
export const PLAN_DIGEST_ACTION = "execute_plan";

/** The digest of a validated plan — the same value the propose reply carries. */
export function planDigest(name: string, steps: unknown): string {
  return proposalDigest(PLAN_DIGEST_ACTION, { name, steps });
}

export type ConfirmationFailureCode =
  | "NOT_FOUND"
  | "DIGEST_MISMATCH"
  | "CONFIRMATION_CONSUMED"
  | "CONVERSATION_ARCHIVED";

export interface ApprovalContext {
  actionId: string;
  conversationId: string;
  /** The turn the proposal belongs to (the approval links to the same turn). */
  turnId: string;
}

export type ConfirmationResult =
  | { ok: true; context: ApprovalContext }
  | { ok: false; code: ConfirmationFailureCode; message: string };

interface ProposalMessageRow {
  conversation_id: string;
  turn_id: string;
  body: string;
}

interface ConversationRow {
  status: string;
  archived_at: string | null;
}

/**
 * Verify a confirmation and consume it atomically: inside one transaction the
 * proposal is looked up, its stored digest compared, the conversation checked
 * for archive, the single-use gate enforced, and the approval row written —
 * all BEFORE the caller runs the action. A second call for the same actionId
 * finds the approval row and is refused.
 */
export function consumeApproval(input: {
  actionId: string;
  /** The digest the operator confirmed (already equal to the recomputed one). */
  digest: string;
  action: string;
}): ConfirmationResult {
  const db = getDb();
  const outcome = db.transaction((): ConfirmationResult => {
    const proposal = queries.getProposalByActionId(db).get(input.actionId) as
      ProposalMessageRow | undefined;
    if (!proposal) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `no persisted proposal is named "${input.actionId}"`,
      };
    }

    // The proposal's stored digest must equal the confirmed one — the assistant
    // body carries it (AssistantProposalBody.digest).
    let storedDigest: unknown;
    try {
      const body = JSON.parse(proposal.body) as { digest?: unknown };
      storedDigest = body && typeof body === "object" ? body.digest : undefined;
    } catch {
      storedDigest = undefined;
    }
    if (storedDigest !== input.digest) {
      return {
        ok: false,
        code: "DIGEST_MISMATCH",
        message:
          "the stored proposal no longer matches this confirmation — ask for a new proposal",
      };
    }

    const conversation = queries
      .getConversationForUpdate(db)
      .get(proposal.conversation_id) as ConversationRow | undefined;
    if (
      !conversation ||
      conversation.archived_at !== null ||
      conversation.status === "archived"
    ) {
      return {
        ok: false,
        code: "CONVERSATION_ARCHIVED",
        message: "the conversation that holds this proposal is archived",
      };
    }

    const existing = queries.getApprovalByActionId(db).get(input.actionId);
    if (existing) {
      return {
        ok: false,
        code: "CONFIRMATION_CONSUMED",
        message: "this confirmation was already used",
      };
    }

    const seqRow = queries
      .getNextMessageSequence(db)
      .get(proposal.conversation_id) as { n: number };
    const nowIso = new Date().toISOString();
    const body: AssistantApprovalBody = {
      actionId: input.actionId,
      action: input.action,
      approvedAt: nowIso,
    };
    queries
      .insertActionMessage(db)
      .run(
        randomUUID(),
        proposal.conversation_id,
        seqRow.n + 1,
        proposal.turn_id,
        "approval",
        JSON.stringify(body),
        input.actionId,
        nowIso
      );
    return {
      ok: true,
      context: {
        actionId: input.actionId,
        conversationId: proposal.conversation_id,
        turnId: proposal.turn_id,
      },
    };
  });
  return outcome();
}

/**
 * Record what an approved action actually did (MY-026): an `action_result`
 * message linked to the same actionId, and — only if it is still waiting — the
 * conversation flipping from `needs_approval` back to `active`. One
 * transaction; a missing conversation (deleted mid-flight) touches nothing.
 */
export function settleAction(input: {
  context: ApprovalContext;
  action: string;
  ok: boolean;
  /** The canonical ids the action produced (sessionId, runId, workflowId…). */
  result: Record<string, unknown>;
  error?: string;
}): void {
  const db = getDb();
  db.transaction(() => {
    const seqRow = queries
      .getNextMessageSequence(db)
      .get(input.context.conversationId) as { n: number };
    const nowIso = new Date().toISOString();
    const body: AssistantActionResultBody = {
      actionId: input.context.actionId,
      action: input.action,
      ok: input.ok,
      result: input.result,
      ...(input.error ? { error: input.error } : {}),
    };
    queries
      .insertActionMessage(db)
      .run(
        randomUUID(),
        input.context.conversationId,
        seqRow.n + 1,
        input.context.turnId,
        "action_result",
        JSON.stringify(body),
        input.context.actionId,
        nowIso
      );
    queries
      .setConversationStatusIf(db)
      .run(
        "active",
        nowIso,
        nowIso,
        input.context.conversationId,
        "needs_approval"
      );
  })();
}
