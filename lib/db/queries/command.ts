import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

// Proposal confirmations (MY-021). A proposal is an assistant message of kind
// "proposal"; its approval is a second message of role "action", kind
// "approval", carrying the same action_id. The proposal lookup below plus the
// approval lookup make an approval single-use: a second execute for the same
// action finds the existing approval and is refused.

export const commandQueries = {
  // The proposal a confirmation refers to, by its action id.
  getProposalByActionId: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE action_id = ? AND kind = 'proposal'
       ORDER BY sequence DESC LIMIT 1`
    ),

  getApprovalByActionId: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE action_id = ? AND kind = 'approval'
       ORDER BY sequence DESC LIMIT 1`
    ),

  // The action_result that records what the approved action actually did.
  getActionResultByActionId: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE action_id = ? AND kind = 'action_result'
       ORDER BY sequence DESC LIMIT 1`
    ),

  getConversationForUpdate: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM assistant_conversations WHERE id = ?`),

  getNextMessageSequence: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT COALESCE(MAX(sequence), 0) AS n FROM assistant_messages
       WHERE conversation_id = ?`
    ),

  // role is always "action" here: an approval or an action_result record.
  insertActionMessage: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO assistant_messages
         (id, conversation_id, sequence, turn_id, role, kind, body, search_text,
          provider, model, idempotency_key, action_id, created_at)
       VALUES (?, ?, ?, ?, 'action', ?, ?, '', NULL, NULL, NULL, ?, ?)`
    ),

  // A settled action frees the conversation that was waiting on its approval.
  setConversationStatus: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE assistant_conversations
       SET status = ?, revision = revision + 1, updated_at = ?, last_message_at = ?
       WHERE id = ?`
    ),

  // Same, but guarded: only a conversation still waiting on THIS approval moves
  // (needs_approval → active). A conversation that moved on (a new turn is
  // generating, or it was archived meanwhile) is left untouched.
  setConversationStatusIf: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE assistant_conversations
       SET status = ?, revision = revision + 1, updated_at = ?, last_message_at = ?
       WHERE id = ? AND status = ?`
    ),
};
