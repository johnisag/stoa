import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

interface ResolvedAuthTokenRow {
  id: string;
}

interface ListedAuthTokenRow {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

// Admin-only per-device named revocable tokens. Only the SHA-256 hash is stored
// (never plaintext); resolution matches the hash of a live, unrevoked row.
export const tokensQueries = {
  // Params: id, name, token_hash
  createAuthToken: (db: Database.Database) =>
    getStmt<[string, string, string]>(
      db,
      `INSERT INTO auth_tokens (id, name, token_hash) VALUES (?, ?, ?)`
    ),

  resolveAuthToken: (db: Database.Database) =>
    getStmt<[string], ResolvedAuthTokenRow>(
      db,
      `SELECT id FROM auth_tokens
       WHERE token_hash = ? AND revoked_at IS NULL`
    ),

  touchAuthToken: (db: Database.Database) =>
    getStmt<[string]>(
      db,
      `UPDATE auth_tokens SET last_used_at = datetime('now') WHERE id = ?`
    ),

  // NEVER selects token_hash (must not leave the DB layer).
  listAuthTokens: (db: Database.Database) =>
    getStmt<[], ListedAuthTokenRow>(
      db,
      `SELECT id, name, created_at, last_used_at, revoked_at
       FROM auth_tokens ORDER BY created_at DESC`
    ),

  revokeAuthToken: (db: Database.Database) =>
    getStmt<[string]>(
      db,
      `UPDATE auth_tokens SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL`
    ),
};
