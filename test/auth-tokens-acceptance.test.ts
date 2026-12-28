/**
 * Auth and hash-only admin device tokens acceptance (docs/acceptance.md).
 *
 * Real route handlers against a real in-memory SQLite DB with the clean schema;
 * real lib/auth decision functions using their DEFAULT device-token resolver
 * (resolveTokenScope → getDb) backed by the mocked @/lib/db handle below — no
 * server.ts process, no mocked scope resolver. Every DB handle is closed after
 * each test.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import {
  decideHttpAuth,
  decideWsAuth,
  buildAuthCookie,
  safeRedirectPath,
  type AuthScope,
} from "@/lib/auth";
import { hashToken, TOKEN_NAME_MAX } from "@/lib/tokens";
import { SCOPE_HEADER } from "@/lib/api-security";
import { GET as tokensGET, POST as tokensPOST } from "@/app/api/tokens/route";
import { DELETE as tokensDELETE } from "@/app/api/tokens/[id]/route";
import { GET as whoamiGET } from "@/app/api/whoami/route";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

const SERVER_TOKEN = "master-server-token-for-tests-0123456789abcdef";

beforeEach(() => {
  state.db = new Database(":memory:");
  createSchema(state.db);
});

afterEach(() => {
  if (state.db?.open) state.db.close();
});

function req(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    rawBody?: string;
    scope?: string | null;
    headers?: Record<string, string>;
  } = {}
): NextRequest {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    headers["content-type"] = "application/json";
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  if (opts.scope !== undefined && opts.scope !== null) {
    headers[SCOPE_HEADER] = opts.scope;
  }
  return new Request(`http://localhost:3011${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  }) as unknown as NextRequest;
}

function tokenCount(): number {
  return (
    state.db.prepare(`SELECT COUNT(*) AS n FROM auth_tokens`).get() as {
      n: number;
    }
  ).n;
}

function tokenRowById(id: string): Record<string, unknown> {
  return state.db
    .prepare(`SELECT * FROM auth_tokens WHERE id = ?`)
    .get(id) as Record<string, unknown>;
}

async function mintToken(name = "Pixel 9"): Promise<{
  id: string;
  token: string;
  name: string;
}> {
  const res = await tokensPOST(
    req("POST", "/api/tokens", { body: { name }, scope: "admin" })
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string; name: string };
}

async function revokeByRoute(id: string): Promise<{
  status: number;
  body: { revoked: boolean };
}> {
  const res = await tokensDELETE(
    req("DELETE", `/api/tokens/${encodeURIComponent(id)}`, { scope: "admin" }),
    { params: Promise.resolve({ id }) }
  );
  return {
    status: res.status,
    body: (await res.json()) as { revoked: boolean },
  };
}

describe("POST /api/tokens and GET /api/tokens (hash-only, admin-only)", () => {
  it("POST returns 201 with plaintext token once, stores only 64-hex SHA-256 hash, GET never leaks plaintext or hash", async () => {
    const created = await mintToken("Phone");
    expect(created.id).toBeTruthy();
    expect(created.name).toBe("Phone");
    expect(created.token.length).toBeGreaterThan(20);
    expect("scope" in created).toBe(false);

    const row = tokenRowById(created.id);
    const hash = row.token_hash as string;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashToken(created.token));
    expect(hash).not.toBe(created.token);
    expect("scope" in row).toBe(false);
    expect(row.last_used_at).toBeNull();
    expect(row.revoked_at).toBeNull();
    expect(JSON.stringify(row)).not.toContain(created.token);

    const getRes = await tokensGET(
      req("GET", "/api/tokens", { scope: "admin" })
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      tokens: Array<Record<string, unknown>>;
    };
    expect(getBody.tokens).toHaveLength(1);
    const item = getBody.tokens[0];
    expect(item.id).toBe(created.id);
    expect(item.name).toBe("Phone");
    for (const forbidden of ["token", "token_hash", "scope"]) {
      expect(forbidden in item).toBe(false);
    }
    const serialized = JSON.stringify(getBody);
    expect(serialized).not.toContain(created.token);
    expect(serialized).not.toContain(hash);
  });

  it("rejects any scope field (even 'admin' or null) with 400 and creates nothing", async () => {
    for (const scope of ["admin", "observer", "read", null, 1]) {
      const res = await tokensPOST(
        req("POST", "/api/tokens", {
          body: { name: "Scoped", scope },
          scope: "admin",
        })
      );
      expect(res.status).toBe(400);
    }
    expect(tokenCount()).toBe(0);
  });

  it("rejects blank, missing, non-string, and >64-char names with 400; accepts exact 64-char boundary", async () => {
    for (const bad of ["", "   ", "\t\n ", 123, null, undefined]) {
      const res = await tokensPOST(
        req("POST", "/api/tokens", {
          body: bad === undefined ? {} : { name: bad },
          scope: "admin",
        })
      );
      expect(res.status).toBe(400);
    }
    expect(TOKEN_NAME_MAX).toBe(64);
    const tooLong = await tokensPOST(
      req("POST", "/api/tokens", {
        body: { name: "n".repeat(65) },
        scope: "admin",
      })
    );
    expect(tooLong.status).toBe(400);

    const malformed = await tokensPOST(
      req("POST", "/api/tokens", { rawBody: "{not json", scope: "admin" })
    );
    expect(malformed.status).toBe(400);
    expect(tokenCount()).toBe(0);

    const exact = await tokensPOST(
      req("POST", "/api/tokens", {
        body: { name: "n".repeat(64) },
        scope: "admin",
      })
    );
    expect(exact.status).toBe(201);
    expect(tokenCount()).toBe(1);
  });

  it("refuses token routes without exact server-injected admin scope (403)", async () => {
    for (const scope of [null, "", "observer", "ADMIN", "admin,observer"]) {
      const opts = { scope };
      const postRes = await tokensPOST(
        req("POST", "/api/tokens", {
          ...opts,
          body: { name: "x" },
        })
      );
      expect(postRes.status).toBe(403);
      const getRes = await tokensGET(req("GET", "/api/tokens", opts));
      expect(getRes.status).toBe(403);
      const delRes = await tokensDELETE(
        req("DELETE", "/api/tokens/whatever", opts),
        { params: Promise.resolve({ id: "whatever" }) }
      );
      expect(delRes.status).toBe(403);
    }
    expect(tokenCount()).toBe(0);
  });
});

describe("GET /api/whoami and AuthScope", () => {
  it("AuthScope is only 'admin' and whoami returns { scope: 'admin' } for admin requests", async () => {
    expectTypeOf<AuthScope>().toEqualTypeOf<"admin">();
    const adminRes = await whoamiGET(
      req("GET", "/api/whoami", { scope: "admin" })
    );
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toEqual({ scope: "admin" });

    const noScopeRes = await whoamiGET(req("GET", "/api/whoami"));
    expect(await noScopeRes.json()).toEqual({ scope: null });
    const forgedScope = await whoamiGET(
      req("GET", "/api/whoami", { scope: "observer" })
    );
    expect(await forgedScope.json()).toEqual({ scope: null });
  });
});

describe("DELETE /api/tokens/[id] revocation + real HTTP/WS decisions with device tokens", () => {
  it("revokes idempotently ({revoked:true} then {revoked:false}) and blocks the next HTTP/WS use", async () => {
    const { id, token } = await mintToken("Laptop");

    // Live token authenticates HTTP (Bearer, cookie, query bootstrap) and WS as admin.
    const httpBearer = decideHttpAuth({
      serverToken: SERVER_TOKEN,
      remoteAddr: "203.0.113.20",
      trustLoopback: false,
      authHeader: `Bearer ${token}`,
    });
    expect(httpBearer).toEqual({ type: "allow", scope: "admin" });
    expect(tokenRowById(id).last_used_at).toEqual(expect.any(String));

    const httpCookie = decideHttpAuth({
      serverToken: SERVER_TOKEN,
      remoteAddr: "198.51.100.7",
      trustLoopback: false,
      cookieHeader: buildAuthCookie(token, false),
    });
    expect(httpCookie).toEqual({ type: "allow", scope: "admin" });

    const httpBootstrap = decideHttpAuth({
      serverToken: SERVER_TOKEN,
      remoteAddr: "203.0.113.20",
      trustLoopback: false,
      queryToken: token,
    });
    expect(httpBootstrap).toEqual({
      type: "bootstrap",
      token,
      scope: "admin",
    });
    expect(safeRedirectPath("/settings?x=1")).toBe("/settings?x=1");
    expect(safeRedirectPath("//evil.example/x")).toBe("/");

    const wsOk = decideWsAuth({
      serverToken: SERVER_TOKEN,
      origin: "http://127.0.0.1:3011",
      host: "127.0.0.1:3011",
      allowedOrigins: [],
      remoteAddr: "192.0.2.30",
      trustLoopback: false,
      cookieHeader: `other=1; ${buildAuthCookie(token, false).split(";")[0]}`,
    });
    expect(wsOk).toEqual({ type: "allow", scope: "admin" });

    // Revocation via route → subsequent HTTP and WS attempts are denied.
    const first = await revokeByRoute(id);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ revoked: true });
    const revokedAt = tokenRowById(id).revoked_at as string;
    expect(revokedAt).toEqual(expect.any(String));

    const second = await revokeByRoute(id);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ revoked: false });
    expect(tokenRowById(id).revoked_at).toBe(revokedAt);

    // Untrusted peer + STOA_REQUIRE_AUTH=1-equivalent (trustLoopback:false) → deny
    // (server.ts maps {type:"deny"} to HTTP 401 and WS deny to 401 upgrade refusal).
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "203.0.113.20",
        trustLoopback: false,
        authHeader: `Bearer ${token}`,
      })
    ).toEqual({ type: "deny" });
    expect(
      decideWsAuth({
        serverToken: SERVER_TOKEN,
        origin: "http://localhost:3011",
        host: "localhost:3011",
        allowedOrigins: [],
        remoteAddr: "203.0.113.20",
        trustLoopback: false,
        queryToken: token,
      })
    ).toEqual({ type: "deny", reason: "token" });
  });

  it("updates last_used_at from null on first device-token auth and keeps it populated", async () => {
    const { id, token } = await mintToken("Tablet");
    expect(tokenRowById(id).last_used_at).toBeNull();

    const d1 = decideWsAuth({
      serverToken: SERVER_TOKEN,
      origin: "http://127.0.0.1:3011",
      host: "127.0.0.1:3011",
      allowedOrigins: [],
      remoteAddr: "127.0.0.1", // trusted loopback would skip token; force explicit check below
      trustLoopback: false,
      authHeader: `Bearer ${token}`,
    });
    expect(d1).toEqual({ type: "allow", scope: "admin" });
    const firstUsed = tokenRowById(id).last_used_at;
    expect(firstUsed).toEqual(expect.any(String));

    const d2 = decideHttpAuth({
      serverToken: SERVER_TOKEN,
      remoteAddr: "10.0.0.9",
      trustLoopback: false,
      cookieHeader: buildAuthCookie(token, true),
    });
    expect(d2).toEqual({ type: "allow", scope: "admin" });
    const secondUsed = tokenRowById(id).last_used_at;
    expect(secondUsed).toEqual(expect.any(String));
    expect(Date.parse(secondUsed as string)).toBeGreaterThanOrEqual(
      Date.parse(firstUsed as string)
    );
  });
});

describe("trusted loopback vs untrusted peers and Origin CSWSH checks", () => {
  it("trusted loopback allows without a token check; untrusted peers and STOA_REQUIRE_AUTH=1 loopback still deny invalid/revoked tokens", async () => {
    const { id, token } = await mintToken("Loopback");
    await revokeByRoute(id);

    // Trusted loopback (trustLoopback true / STOA_REQUIRE_AUTH=0): allowed WITHOUT token.
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "127.0.0.1",
        trustLoopback: true,
      })
    ).toEqual({ type: "allow", scope: "admin" });
    // By design, trusted loopback bypasses token checks even with an invalid/revoked token.
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "127.0.0.1",
        trustLoopback: true,
        authHeader: `Bearer ${token}`,
      })
    ).toEqual({ type: "allow", scope: "admin" });
    expect(
      decideWsAuth({
        serverToken: SERVER_TOKEN,
        origin: "http://localhost:3011",
        host: "localhost:3011",
        allowedOrigins: [],
        remoteAddr: "::1",
        trustLoopback: true,
      })
    ).toEqual({ type: "allow", scope: "admin" });

    // STOA_REQUIRE_AUTH=1 (trustLoopback: false) loopback: NO token or invalid token denied.
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "127.0.0.1",
        trustLoopback: false,
      })
    ).toEqual({ type: "deny" });
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "127.0.0.1",
        trustLoopback: false,
        authHeader: "Bearer completely-wrong-token",
      })
    ).toEqual({ type: "deny" });
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "127.0.0.1",
        trustLoopback: false,
        authHeader: `Bearer ${token}`,
      })
    ).toEqual({ type: "deny" });
    expect(
      decideWsAuth({
        serverToken: SERVER_TOKEN,
        origin: "http://localhost:3011",
        host: "localhost:3011",
        allowedOrigins: [],
        remoteAddr: "127.0.0.1",
        trustLoopback: false,
        queryToken: "completely-wrong-token",
      })
    ).toEqual({ type: "deny", reason: "token" });

    // LAN peer is never trusted by trustLoopback alone.
    expect(
      decideHttpAuth({
        serverToken: SERVER_TOKEN,
        remoteAddr: "192.168.1.50",
        trustLoopback: true,
      })
    ).toEqual({ type: "deny" });

    // Auth-off (serverToken null) still allows HTTP and WS.
    expect(
      decideHttpAuth({
        serverToken: null,
        remoteAddr: "203.0.113.1",
        trustLoopback: false,
      })
    ).toEqual({ type: "allow", scope: "admin" });
  });

  it("decideWsAuth denies disallowed Origin on trusted loopback (and even with valid token or auth off)", async () => {
    const { token } = await mintToken("Origin");
    for (const serverToken of [SERVER_TOKEN, null]) {
      expect(
        decideWsAuth({
          serverToken,
          origin: "https://evil.example.com",
          host: "localhost:3011",
          allowedOrigins: [],
          remoteAddr: "127.0.0.1",
          trustLoopback: true,
          authHeader: `Bearer ${token}`,
        })
      ).toEqual({ type: "deny", reason: "origin" });
      expect(
        decideWsAuth({
          serverToken,
          origin: "http://evil.example.com",
          host: "127.0.0.1:3011",
          allowedOrigins: [],
          remoteAddr: "::1",
          trustLoopback: true,
          cookieHeader: buildAuthCookie(token, false),
        })
      ).toEqual({ type: "deny", reason: "origin" });
    }
  });
});

describe("buildAuthCookie flags", () => {
  it("sets HttpOnly, SameSite=Lax and Path=/, and adds Secure only when secure is true", () => {
    const insecure = buildAuthCookie("tok value/with+chars", false);
    expect(insecure).toContain("stoa_token=");
    expect(insecure).toContain("Path=/");
    expect(insecure).toContain("HttpOnly");
    expect(insecure).toContain("SameSite=Lax");
    expect(insecure).not.toContain("Secure");
    expect(insecure).not.toContain("tok value"); // URL-encoded value

    const secure = buildAuthCookie("secret-token", true);
    expect(secure).toContain("stoa_token=secret-token");
    expect(secure).toContain("HttpOnly");
    expect(secure).toContain("SameSite=Lax");
    expect(secure).toContain("Secure");
  });
});
