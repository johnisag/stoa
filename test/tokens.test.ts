/**
 * Admin-only named revocable local device tokens. Security contract: only a
 * SHA-256 hash of the secret is persisted (never plaintext), every minted token
 * is an admin credential with no scope field, resolution checks hash + live
 * non-revoked status, revocation is immediate, and lists never leak secrets.
 */
import { afterAll, beforeAll, beforeEach, describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import {
  hashToken,
  createToken,
  resolveTokenScope,
  listTokens,
  revokeToken,
  TokenValidationError,
} from "@/lib/tokens";

let d: InstanceType<typeof Database>;

beforeAll(() => {
  d = new Database(":memory:");
  createSchema(d);
});

beforeEach(() => {
  d.exec(`DELETE FROM auth_tokens`);
});

afterAll(() => {
  d.close();
});

describe("hashToken", () => {
  it("is a deterministic 64-hex SHA-256 that differs per secret", () => {
    expect(hashToken("abc")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken("abc")).toBe(hashToken("abc"));
    expect(hashToken("abc")).not.toBe(hashToken("abd"));
  });
});

describe("createToken", () => {
  it("mints an admin secret, stores only its HASH, and never persists plaintext", () => {
    const created = createToken("Phone", d);
    const { id, token, name } = created;
    expect(name).toBe("Phone");
    expect(token.length).toBeGreaterThan(20);
    expect("scope" in created).toBe(false);

    const row = d
      .prepare(`SELECT token_hash FROM auth_tokens WHERE id = ?`)
      .get(id) as { token_hash: string };
    expect(row.token_hash).toBe(hashToken(token));
    expect(row.token_hash).not.toContain(token);
  });

  it("normalizes whitespace and validates device names", () => {
    expect(createToken("  My   Phone ", d).name).toBe("My Phone");
    expect(() => createToken("", d)).toThrow(TokenValidationError);
    expect(() => createToken("", d)).toThrow(/name is required/);
    expect(() => createToken("   ", d)).toThrow(/name is required/);
    expect(() => createToken("x".repeat(65), d)).toThrow(/exceeds/);
    expect(() => createToken(123, d)).toThrow(TokenValidationError);
  });
});

describe("resolveTokenScope", () => {
  it("resolves a live admin token to 'admin' and stamps last_used_at", () => {
    const admin = createToken("Laptop", d);
    expect(resolveTokenScope(admin.token, d)).toBe("admin");
    const row = d
      .prepare(`SELECT last_used_at FROM auth_tokens WHERE id = ?`)
      .get(admin.id) as { last_used_at: string | null };
    expect(row.last_used_at).not.toBeNull();
  });

  it("returns null for an unknown, wrong, or empty token", () => {
    createToken("x", d);
    expect(resolveTokenScope("not-a-real-token", d)).toBeNull();
    expect(resolveTokenScope("", d)).toBeNull();
  });

  it("a REVOKED token resolves to null immediately (live revocation)", () => {
    const t = createToken("Old Phone", d);
    expect(resolveTokenScope(t.token, d)).toBe("admin");
    expect(revokeToken(t.id, d)).toBe(true);
    expect(resolveTokenScope(t.token, d)).toBeNull();
  });
});

describe("listTokens / revokeToken", () => {
  it("lists tokens with no secret, hash, or scope field", () => {
    const t = createToken("Phone", d);
    const list = listTokens(d);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: t.id, name: "Phone" });
    expect(Object.keys(list[0]).sort()).toEqual([
      "created_at",
      "id",
      "last_used_at",
      "name",
      "revoked_at",
    ]);
    expect(JSON.stringify(list)).not.toContain(t.token);
    expect(JSON.stringify(list)).not.toContain("token_hash");
    expect(JSON.stringify(list)).not.toContain(hashToken(t.token));
  });

  it("revoke is idempotent (a second revoke changes nothing)", () => {
    const t = createToken("x", d);
    expect(revokeToken(t.id, d)).toBe(true);
    expect(revokeToken(t.id, d)).toBe(false);
    expect(revokeToken("no-such-id", d)).toBe(false);
    expect(revokeToken("", d)).toBe(false);
    expect(revokeToken(null, d)).toBe(false);
  });
});
