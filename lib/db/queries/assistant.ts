import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

// My Stoa conversations (migration 89). Prepared statements are grouped by the
// write they serve so every multi-row change can run inside one transaction:
// the send transaction (user message + turn claim) and the settle transaction
// (assistant message + status + active-turn release).

export const assistantQueries = {
  insertConversation: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO assistant_conversations
         (id, title, project_id, default_provider, default_model, attachments_json,
          active_turn_id, status, revision, archived_at, created_at, updated_at,
          last_message_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  getConversation: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM assistant_conversations WHERE id = ?`),

  updateConversation: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE assistant_conversations
       SET title = ?, project_id = ?, default_provider = ?, default_model = ?,
           attachments_json = ?, active_turn_id = ?, status = ?, revision = ?,
           archived_at = ?, updated_at = ?, last_message_at = ?
       WHERE id = ?`
    ),

  // Newest activity first; a conversation with no messages uses its creation
  // time so a fresh draft does not sort behind years-old activity.
  listConversations: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_conversations
       WHERE archived_at IS NULL
       ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC
       LIMIT ? OFFSET ?`
    ),

  // Substring search over the title, attached project name, and normalized
  // message text; the caller escapes LIKE wildcards and bounds the term.
  searchConversations: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT DISTINCT c.* FROM assistant_conversations c
       LEFT JOIN projects p ON p.id = c.project_id
       LEFT JOIN assistant_messages m ON m.conversation_id = c.id
       WHERE c.archived_at IS NULL
         AND (c.title LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\'
              OR m.search_text LIKE ? ESCAPE '\\')
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
       LIMIT ? OFFSET ?`
    ),

  deleteConversation: (db: Database.Database) =>
    getStmt(db, `DELETE FROM assistant_conversations WHERE id = ?`),

  insertMessage: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO assistant_messages
         (id, conversation_id, sequence, turn_id, role, kind, body, search_text,
          provider, model, idempotency_key, action_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  getMessage: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM assistant_messages WHERE id = ?`),

  // A page ending at `beforeSequence` (newest first inside the page).
  listMessagesBefore: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE conversation_id = ? AND sequence < ?
       ORDER BY sequence DESC LIMIT ?`
    ),

  listMessagesForTurn: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE conversation_id = ? AND turn_id = ?
       ORDER BY sequence ASC`
    ),

  getMessageByIdempotencyKey: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE conversation_id = ? AND idempotency_key = ?`
    ),

  // The most recent eligible prompt-history messages, oldest first. Approval,
  // proposal, and action-result rows stay visible in Stoa but do not consume
  // the provider's 20-message history window.
  listRecentHistory: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_messages
       WHERE conversation_id = ?
         AND (role = 'user' OR (role = 'assistant' AND kind = 'text'))
       ORDER BY sequence DESC LIMIT ?`
    ),

  countPromptHistory: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT COUNT(*) AS n FROM assistant_messages
       WHERE conversation_id = ?
         AND (role = 'user' OR (role = 'assistant' AND kind = 'text'))`
    ),

  countMessages: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id = ?`
    ),

  // Next ordered position; only ever read inside the send/settle transaction.
  getNextSequence: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT COALESCE(MAX(sequence), 0) AS n FROM assistant_messages
       WHERE conversation_id = ?`
    ),

  // Startup reconciliation: turns still marked active after a restart.
  listGeneratingConversations: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM assistant_conversations
       WHERE active_turn_id IS NOT NULL AND status = 'generating'`
    ),
};
