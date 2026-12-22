/**
 * My Stoa — the public service surface (V3-07). Routes and cross-packet
 * callers (the scheduler's `assistant_turn` target) go through THIS module —
 * never through a private path or direct table access. The names here are the
 * stable API:
 *
 *  - sendAssistantMessage: accept one turn (transaction) and start the
 *    background provider call; rejects with AssistantError (404/409/422).
 *  - cancelActiveTurn: abort the active one-shot call (404/409 as above).
 *  - getAssistantTurn: a turn's durable state, or null.
 *  - findTurnByIdempotencyKey: the turn an accepted send created (MY-014
 *    crash recovery — e.g. the scheduler looks its occurrence up through the
 *    idempotency key), or null. A repeat send with the same key returns the
 *    EXISTING turn and never starts a second provider call.
 */
import { db, queries, type AssistantMessageRow } from "@/lib/db";
import type { AssistantTurn } from "./contract";
import { cancelAssistantTurn, getTurn } from "./turns";

export {
  /** The exact function the POST …/messages route calls. */
  sendAssistantMessage,
  type SendAssistantInput as SendAssistantMessageInput,
} from "./turns";

export {
  /** server.ts calls this once at startup, before listening (see ./turns). */
  reconcileAssistantTurnsAtStartup,
} from "./turns";

/** The exact function the POST …/cancel route calls. */
export function cancelActiveTurn(
  conversationId: string,
  expectedTurnId?: string
): {
  ok: true;
  conversationId: string;
} {
  return cancelAssistantTurn(conversationId, expectedTurnId);
}

/** A turn's durable state (status + messages), or null. */
export function getAssistantTurn(
  conversationId: string,
  turnId: string
): AssistantTurn | null {
  return getTurn(conversationId, turnId) ?? null;
}

/** The turn a previous send accepted under this idempotency key, or null. */
export function findTurnByIdempotencyKey(
  conversationId: string,
  idempotencyKey: string
): AssistantTurn | null {
  const existing = queries
    .getMessageByIdempotencyKey(db)
    .get(conversationId, idempotencyKey) as AssistantMessageRow | undefined;
  if (!existing) return null;
  return getTurn(conversationId, existing.turn_id) ?? null;
}
