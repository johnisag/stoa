/**
 * Named, revocable, hash-only ADMIN local device tokens.
 *
 * The single local Stoa token in $STOA_HOME/token (lib/auth.ts) is the primary
 * admin credential. A device token minted here is a random secret of which only
 * the SHA-256 hash is persisted in `auth_tokens`, so a database read can never
 * recover a usable token. Every device token is an admin credential: rows have
 * no scope column or scope variant. Revocation is live (lookup requires
 * revoked_at IS NULL).
 */
import { createHash, randomBytes } from "crypto";
import type Database from "better-sqlite3";
import { getDb, queries } from "./db";

export const TOKEN_NAME_MAX = 64;

/** A token row as surfaced to the settings UI — NEVER carries the hash/secret. */
export interface TokenInfo {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** Thrown on invalid input (a route maps this to a 400). */
export class TokenValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenValidationError";
  }
}

/** SHA-256 hash (hex) of a token secret. The ONLY form we persist. Pure. */
export function hashToken(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Normalize + validate a device name. */
function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new TokenValidationError("name is required");
  }
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) throw new TokenValidationError("name is required");
  if (name.length > TOKEN_NAME_MAX) {
    throw new TokenValidationError(`name exceeds ${TOKEN_NAME_MAX} characters`);
  }
  return name;
}

/**
 * Mint a new admin device token: a random 256-bit secret stored ONLY as its
 * hash. Returns the plaintext secret ONCE (it can never be recovered afterwards)
 * plus the public id used to revoke it.
 */
export function createToken(
  rawName: unknown,
  db: Database.Database = getDb()
): { id: string; token: string; name: string } {
  const name = normalizeName(rawName);
  const id = randomBytes(9).toString("base64url"); // public row id (not a secret)
  const token = randomBytes(32).toString("base64url"); // the secret
  queries.createAuthToken(db).run(id, name, hashToken(token));
  return { id, token, name };
}

/**
 * Resolve a presented device token secret to admin scope ("admin") or null.
 * Validates only the SHA-256 hash and live (non-revoked) status, and stamps
 * last_used_at best-effort.
 */
export function resolveTokenScope(
  presented: string,
  db: Database.Database = getDb()
): "admin" | null {
  if (typeof presented !== "string" || presented.length === 0) return null;
  const row = queries.resolveAuthToken(db).get(hashToken(presented));
  if (!row) return null;
  try {
    queries.touchAuthToken(db).run(row.id);
  } catch {
    // last-use stamping is best-effort — never fail auth because of it.
  }
  return "admin";
}

/** The token list for the settings UI (no secrets or hashes). */
export function listTokens(db: Database.Database = getDb()): TokenInfo[] {
  const rows = queries.listAuthTokens(db).all() as Array<{
    id: string;
    name: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  }));
}

/** Revoke a token by id. Returns true if a live token was revoked (idempotent). */
export function revokeToken(
  id: unknown,
  db: Database.Database = getDb()
): boolean {
  if (typeof id !== "string" || !id) return false;
  const info = queries.revokeAuthToken(db).run(id);
  return info.changes > 0;
}
