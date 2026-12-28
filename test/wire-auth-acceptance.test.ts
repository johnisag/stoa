/**
 * Wire-level auth + header-injection acceptance for server.ts's custom server
 * (docs/acceptance.md line 26 server-side gaps):
 *  - SCOPE_HEADER / REMOTE_ADDR_HEADER overwrite (pure + real HTTP socket)
 *  - valid ?token= → 302 bootstrap: local Location with token stripped, cookie
 *    HttpOnly / SameSite=Lax / Secure flags, follow-up cookie auth
 *  - real WS upgrade 401 refusals (missing/invalid/revoked token, disallowed
 *    Origin even on trusted loopback or STOA_AUTH=off) and real 101 acceptance
 *    with device tokens (last_used_at updated) and cookie/Bearer credentials
 *
 * Uses real node:http servers + real `ws` WebSocketServers/clients on ephemeral
 * loopback ports and a per-test in-memory SQLite database. Never touches a live
 * DB, PTY, or daemon.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import {
  createServer,
  request as httpRequestNode,
  type IncomingMessage,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "http";
import type { AddressInfo } from "net";
import net from "net";
import type { Duplex } from "stream";
import { WebSocketServer, WebSocket } from "ws";
import type { NextRequest } from "next/server";
import type { UrlWithParsedQuery } from "url";

import { createSchema } from "@/lib/db/schema";
import { REMOTE_ADDR_HEADER, SCOPE_HEADER } from "@/lib/api-security";
import { buildAuthCookie, type ScopeResolver } from "@/lib/auth";
import { createToken, hashToken, revokeToken } from "@/lib/tokens";
import {
  applyServerRequestHeaders,
  handleServerHttpRequest,
  handleWsUpgrade,
  type ServerHttpAuthOptions,
  type ServerWsAuthOptions,
} from "@/lib/server-http";
import { GET as tokensGET } from "@/app/api/tokens/route";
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

const SERVER_TOKEN = "master-wire-token-0123456789abcdef0123456789";
const LOOPBACK = "127.0.0.1";

beforeEach(() => {
  state.db = new Database(":memory:");
  createSchema(state.db);
});

afterEach(() => {
  if (state.db?.open) state.db.close();
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort teardown.
    }
  }
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function startHttpGate(
  auth: ServerHttpAuthOptions,
  handle?: (
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: UrlWithParsedQuery
  ) => Promise<unknown> | unknown
): Promise<{ server: Server; port: number }> {
  const handleSpy =
    handle ??
    vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  const server = createServer((req, res) => {
    void handleServerHttpRequest(req, res, { ...auth, handle: handleSpy });
  });
  cleanups.push(() => closeServer(server));
  return listen(server).then((port) => ({ server, port }));
}

interface RawHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function httpRequest(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequestNode(
      {
        host: LOOPBACK,
        port,
        method: "GET",
        path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function writeFetchResponse(
  res: ServerResponse,
  nextRes: Response
): Promise<void> {
  res.statusCode = nextRes.status;
  nextRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  res.end(await nextRes.text());
}

function toNextRequest(req: IncomingMessage, method = "GET", body?: string) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      headers.append(key, item);
    }
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  }) as unknown as NextRequest;
}

function rawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ statusLine: string; body: string; raw: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: LOOPBACK, port }, () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${LOOPBACK}:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "\r\n",
      ];
      sock.write(lines.join("\r\n"));
    });
    sock.setEncoding("utf8");
    sock.setTimeout(5000, () => {
      sock.destroy(new Error("upgrade read timeout"));
    });
    let raw = "";
    sock.on("data", (chunk) => {
      raw += chunk;
    });
    sock.on("error", reject);
    sock.on("close", () => {
      const sep = raw.indexOf("\r\n\r\n");
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const body = sep >= 0 ? raw.slice(sep + 4) : "";
      resolve({ statusLine: head.split("\r\n")[0] ?? "", body, raw });
    });
  });
}

describe("applyServerRequestHeaders (unit)", () => {
  function fakeReq(
    headers: Record<string, string | string[] | undefined>,
    remoteAddress?: string
  ): IncomingMessage {
    return {
      headers: { ...headers },
      socket: { remoteAddress },
    } as unknown as IncomingMessage;
  }

  it("overwrites forged SCOPE_HEADER values with 'admin' and forged REMOTE_ADDR_HEADER with the TCP address", () => {
    for (const forged of [
      "observer",
      "",
      "read-only",
      "ADMIN",
      ["observer", "admin"],
      "admin,observer",
    ]) {
      const req = fakeReq(
        {
          [SCOPE_HEADER]: forged,
          [REMOTE_ADDR_HEADER]: "203.0.113.99",
        },
        "198.51.100.7"
      );
      const remote = applyServerRequestHeaders(req);
      expect(remote).toBe("198.51.100.7");
      expect(req.headers[SCOPE_HEADER]).toBe("admin");
      expect(req.headers[REMOTE_ADDR_HEADER]).toBe("198.51.100.7");
    }
  });

  it("sets admin scope when client sent none, and deletes remote-addr header when socket has no address", () => {
    const noHeaders = fakeReq({}, "127.0.0.1");
    applyServerRequestHeaders(noHeaders);
    expect(noHeaders.headers[SCOPE_HEADER]).toBe("admin");
    expect(noHeaders.headers[REMOTE_ADDR_HEADER]).toBe("127.0.0.1");

    const noAddr = fakeReq({ [REMOTE_ADDR_HEADER]: "1.2.3.4" }, undefined);
    applyServerRequestHeaders(noAddr);
    expect(noAddr.headers[SCOPE_HEADER]).toBe("admin");
    expect(REMOTE_ADDR_HEADER in noAddr.headers).toBe(false);
  });
});

describe("real HTTP server: scope-header overwrite + token gate + 302 bootstrap", () => {
  it("forged client SCOPE_HEADER and REMOTE_ADDR_HEADER are overwritten before real admin-only routes run", async () => {
    const { port } = await startHttpGate(
      {
        serverToken: SERVER_TOKEN,
        trustLoopback: false,
        trustTailscale: false,
      },
      async (req, res) => {
        // Bridge the post-injection headers into the real Next route handlers,
        // exactly as Next's `handle(req, res, parsedUrl)` consumes req.headers.
        const parsed = new URL(req.url ?? "/", `http://${LOOPBACK}`);
        const nextReq = toNextRequest(req);
        const nextRes =
          parsed.pathname === "/api/whoami"
            ? await whoamiGET(nextReq)
            : await tokensGET(nextReq);
        expect(req.headers[SCOPE_HEADER]).toBe("admin");
        expect(req.headers[REMOTE_ADDR_HEADER]).toBe(LOOPBACK);
        await writeFetchResponse(res, nextRes);
      }
    );

    for (const forgedScope of ["observer", "read", "", "ADMIN"]) {
      const headers: Record<string, string> = {
        [SCOPE_HEADER]: forgedScope,
        [REMOTE_ADDR_HEADER]: "203.0.113.99",
        authorization: `Bearer ${SERVER_TOKEN}`,
      };
      const who = await httpRequest(port, "/api/whoami", headers);
      expect(who.status).toBe(200);
      expect(JSON.parse(who.body)).toEqual({ scope: "admin" });

      const list = await httpRequest(port, "/api/tokens", headers);
      expect(list.status).toBe(200);
      expect(JSON.parse(list.body)).toEqual({ tokens: [] });
    }
  });

  it("untrusted peer without/invalid token gets real 401 and never reaches Next handle", async () => {
    const handleSpy = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 200;
      res.end("should not be reached");
    });
    const { port } = await startHttpGate(
      {
        serverToken: SERVER_TOKEN,
        trustLoopback: false,
        trustTailscale: false,
      },
      handleSpy
    );

    const badHeaderSets: Array<Record<string, string>> = [
      {},
      { authorization: "Bearer wrong-token" },
      { cookie: buildAuthCookie("wrong-token", false).split(";")[0] },
    ];
    for (const headers of badHeaderSets) {
      const res = await httpRequest(port, "/api/whoami", headers);
      expect(res.status).toBe(401);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.body).toContain("Stoa needs a token");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    expect(handleSpy).not.toHaveBeenCalled();

    // Control: same path with valid Bearer reaches handle (200).
    const ok = await httpRequest(port, "/api/whoami", {
      authorization: `Bearer ${SERVER_TOKEN}`,
    });
    expect(ok.status).toBe(200);
    expect(handleSpy).toHaveBeenCalledTimes(1);
  });

  it("valid ?token= yields real 302 with local stripped Location and HttpOnly SameSite=Lax cookie (+Secure on https); cookie then authenticates", async () => {
    const { port } = await startHttpGate({
      serverToken: SERVER_TOKEN,
      trustLoopback: false,
      trustTailscale: false,
    });

    const res = await httpRequest(
      port,
      `/settings/general?foo=one&token=${encodeURIComponent(SERVER_TOKEN)}&foo=two&bar=b%20c`,
      { "x-forwarded-proto": "http" }
    );
    expect(res.status).toBe(302);
    const location = String(res.headers.location);
    expect(location.startsWith("/")).toBe(true);
    expect(location.startsWith("//")).toBe(false);
    expect(location).not.toContain("token");
    expect(location).toBe("/settings/general?foo=one&foo=two&bar=b+c");

    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toContain(`stoa_token=${encodeURIComponent(SERVER_TOKEN)}`);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Secure");

    // Follow-up with ONLY the bootstrap cookie (no query token, no Bearer) → 200.
    const cookieOnly = await httpRequest(port, location, {
      cookie: cookie.split(";")[0],
    });
    expect(cookieOnly.status).toBe(200);

    // Root path with only token → Location "/" without dangling "?".
    const root = await httpRequest(
      port,
      `/?token=${encodeURIComponent(SERVER_TOKEN)}`
    );
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe("/");
    expect(String(root.headers["set-cookie"])).toContain("HttpOnly");

    // Open-redirect attempt in pathname is neutralized to a local path.
    const evil = await httpRequest(
      port,
      `//evil.example.com/phish?token=${encodeURIComponent(SERVER_TOKEN)}`
    );
    expect(evil.status).toBe(302);
    expect(String(evil.headers.location).startsWith("/")).toBe(true);
    expect(String(evil.headers.location).startsWith("//")).toBe(false);

    // Secure flag present when x-forwarded-proto is https.
    const https = await httpRequest(
      port,
      `/?token=${encodeURIComponent(SERVER_TOKEN)}`,
      { "x-forwarded-proto": "https" }
    );
    expect(https.status).toBe(302);
    const secureCookie = String(https.headers["set-cookie"]);
    expect(secureCookie).toContain("Secure");
    expect(secureCookie).toContain("HttpOnly");
    expect(secureCookie).toContain("SameSite=Lax");
  });

  it("minted device token works for real 302 bootstrap with default resolver against in-memory DB", async () => {
    const minted = createToken("Pixel");
    const row = state.db
      .prepare(`SELECT last_used_at, token_hash FROM auth_tokens WHERE id = ?`)
      .get(minted.id) as { last_used_at: string | null; token_hash: string };
    expect(row.token_hash).toBe(hashToken(minted.token));
    expect(row.last_used_at).toBeNull();

    const { port } = await startHttpGate({
      serverToken: SERVER_TOKEN,
      trustLoopback: false,
      trustTailscale: false,
    });
    const res = await httpRequest(
      port,
      `/tasks?token=${encodeURIComponent(minted.token)}`
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/tasks");
    expect(String(res.headers["set-cookie"])).toContain(
      `stoa_token=${encodeURIComponent(minted.token)}`
    );
    const after = state.db
      .prepare(`SELECT last_used_at FROM auth_tokens WHERE id = ?`)
      .get(minted.id) as { last_used_at: string | null };
    expect(after.last_used_at).toEqual(expect.any(String));
  });
});

function startUpgradeServer(auth: ServerWsAuthOptions): {
  portPromise: Promise<number>;
  server: Server;
  terminalWss: WebSocketServer;
  eventsWss: WebSocketServer;
} {
  const terminalWss = new WebSocketServer({ noServer: true });
  const eventsWss = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    handleWsUpgrade(request, socket, head, {
      terminalWss,
      eventsWss,
      auth,
    });
  });
  cleanups.push(async () => {
    for (const ws of [...terminalWss.clients, ...eventsWss.clients]) {
      ws.terminate();
    }
    terminalWss.close();
    eventsWss.close();
    await closeServer(server);
  });
  return {
    server,
    terminalWss,
    eventsWss,
    portPromise: listen(server),
  };
}

function wsUpgrade401ViaClient(
  port: number,
  path: string,
  options: { origin?: string; headers?: Record<string, string> } = {}
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${LOOPBACK}:${port}${path}`, {
      origin: options.origin,
      headers: options.headers,
      handshakeTimeout: 5000,
    });
    ws.on("open", () => {
      ws.terminate();
      reject(new Error("upgrade unexpectedly succeeded"));
    });
    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        ws.terminate();
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    ws.on("error", () => {
      // ws emits 'error' after 'unexpected-response' or socket close.
    });
  });
}

describe("real WS upgrades on ephemeral loopback: 401 refusals and 101 acceptance", () => {
  it("untrusted loopback (STOA_REQUIRE_AUTH=1) without/invalid token → real 401 on upgrade via raw TCP and real ws client", async () => {
    const { portPromise, eventsWss } = startUpgradeServer({
      serverToken: SERVER_TOKEN,
      allowedOrigins: [],
      trustLoopback: false,
      trustTailscale: false,
    });
    const port = await portPromise;
    const connectionSpy = vi.fn();
    eventsWss.on("connection", connectionSpy);

    const raw = await rawUpgrade(port, "/ws/events");
    expect(raw.statusLine).toBe("HTTP/1.1 401 Unauthorized");
    expect(raw.body).toBe("token");

    for (const path of ["/ws/events", "/ws/terminal?token=wrong-secret"]) {
      const res = await wsUpgrade401ViaClient(port, path);
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe("token");
    }
    expect(connectionSpy).not.toHaveBeenCalled();
  });

  it("disallowed Origin is refused with real 401 ('origin') even with valid token, on trusted loopback, or with auth off", async () => {
    const cases: ServerWsAuthOptions[] = [
      {
        serverToken: SERVER_TOKEN,
        allowedOrigins: [],
        trustLoopback: false,
        trustTailscale: false,
      },
      {
        serverToken: SERVER_TOKEN,
        allowedOrigins: [],
        trustLoopback: true,
        trustTailscale: false,
      },
      {
        serverToken: null, // STOA_AUTH=off
        allowedOrigins: [],
        trustLoopback: true,
        trustTailscale: true,
      },
    ];

    for (const auth of cases) {
      const { portPromise, eventsWss } = startUpgradeServer(auth);
      const port = await portPromise;
      const onConn = vi.fn();
      eventsWss.on("connection", onConn);

      const raw = await rawUpgrade(port, "/ws/events?token=" + SERVER_TOKEN, {
        Origin: "http://evil.example.com",
      });
      expect(raw.statusLine).toBe("HTTP/1.1 401 Unauthorized");
      expect(raw.body).toBe("origin");

      const viaClient = await wsUpgrade401ViaClient(port, "/ws/events", {
        origin: "https://evil.example.com",
        headers: { Cookie: `stoa_token=${SERVER_TOKEN}` },
      });
      expect(viaClient.statusCode).toBe(401);
      expect(viaClient.body).toBe("origin");
      expect(onConn).not.toHaveBeenCalled();
    }
  });

  it("trusted loopback without Origin or same-origin upgrade succeeds with 101 and no token", async () => {
    const { portPromise, eventsWss } = startUpgradeServer({
      serverToken: SERVER_TOKEN,
      allowedOrigins: [],
      trustLoopback: true,
      trustTailscale: false,
    });
    const port = await portPromise;
    eventsWss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "hello" }));
    });

    const ws = new WebSocket(`ws://${LOOPBACK}:${port}/ws/events`);
    const message = await new Promise<string>((resolve, reject) => {
      ws.on("message", (data, isBinary) => {
        expect(isBinary).toBe(false);
        resolve(data.toString());
      });
      ws.on("error", reject);
      ws.on("unexpected-response", (_r, res) =>
        reject(new Error(`unexpected status ${res.statusCode}`))
      );
    });
    expect(JSON.parse(message)).toEqual({ type: "hello" });
    ws.close();
    await new Promise<void>((r) => ws.on("close", () => r()));
  });

  it("device tokens authenticate real WS upgrade via ?token=, Bearer, and cookie (last_used_at set); revocation → real 401", async () => {
    const minted = createToken("Tablet");
    const { portPromise } = startUpgradeServer({
      serverToken: SERVER_TOKEN,
      allowedOrigins: [],
      trustLoopback: false,
      trustTailscale: false,
    });
    const port = await portPromise;

    const connectAndClose = async (
      url: string,
      opts: { headers?: Record<string, string> } = {}
    ) => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url, opts);
        ws.on("open", () => {
          ws.close();
          ws.on("close", () => resolve());
        });
        ws.on("unexpected-response", (_r, res) =>
          reject(new Error(`expected open, got ${res.statusCode}`))
        );
        ws.on("error", () => {});
      });
    };

    await connectAndClose(
      `ws://${LOOPBACK}:${port}/ws/events?token=${encodeURIComponent(minted.token)}`
    );
    await connectAndClose(`ws://${LOOPBACK}:${port}/ws/terminal`, {
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    await connectAndClose(`ws://${LOOPBACK}:${port}/ws/events`, {
      headers: { Cookie: `other=1; stoa_token=${minted.token}` },
    });

    const row = state.db
      .prepare(`SELECT last_used_at FROM auth_tokens WHERE id = ?`)
      .get(minted.id) as { last_used_at: string | null };
    expect(row.last_used_at).toEqual(expect.any(String));

    expect(revokeToken(minted.id)).toBe(true);
    for (const url of [
      `ws://${LOOPBACK}:${port}/ws/events?token=${minted.token}`,
      `ws://${LOOPBACK}:${port}/ws/terminal?token=${minted.token}`,
    ]) {
      const denied = await wsUpgrade401ViaClient(
        port,
        new URL(url).pathname + new URL(url).search
      );
      expect(denied.statusCode).toBe(401);
      expect(denied.body).toBe("token");
    }
  });

  it("non-Stoa upgrade paths pass through untouched (no 401 write, no handleUpgrade)", () => {
    const handleUpgradeSpy = vi.fn();
    const fakeWss = { handleUpgrade: handleUpgradeSpy } as never;
    const socket = {
      write: vi.fn(),
      destroy: vi.fn(),
    };
    const request = {
      url: "/_next/webpack-hmr",
      headers: { host: "127.0.0.1:3000" },
      socket: { setNoDelay: vi.fn(), remoteAddress: LOOPBACK },
    } as unknown as IncomingMessage;

    handleWsUpgrade(request, socket as unknown as Duplex, Buffer.alloc(0), {
      terminalWss: fakeWss,
      eventsWss: fakeWss,
      auth: {
        serverToken: SERVER_TOKEN,
        allowedOrigins: [],
        trustLoopback: false,
        trustTailscale: false,
      },
    });

    expect(handleUpgradeSpy).not.toHaveBeenCalled();
    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it("injected resolveScope seam is honored without touching default resolver", () => {
    const resolveScope = vi.fn<ScopeResolver>(() => "admin");
    const fakeSocket = {
      setNoDelay: vi.fn(),
      remoteAddress: "203.0.113.50",
      write: vi.fn(),
      destroy: vi.fn(),
    };
    const fakeWss = {
      handleUpgrade: vi.fn(
        (_req: unknown, _s: unknown, _h: unknown, cb: (ws: object) => void) =>
          cb({ fake: true })
      ),
      emit: vi.fn(),
    };
    handleWsUpgrade(
      {
        url: "/ws/events",
        headers: {
          host: "127.0.0.1:3011",
          origin: "http://127.0.0.1:3011",
          authorization: "Bearer custom-resolved-token",
        },
        socket: fakeSocket,
      } as unknown as IncomingMessage,
      fakeSocket as unknown as Duplex,
      Buffer.alloc(0),
      {
        terminalWss: fakeWss as never,
        eventsWss: fakeWss as never,
        auth: {
          serverToken: SERVER_TOKEN,
          allowedOrigins: [],
          trustLoopback: false,
          trustTailscale: false,
          resolveScope,
        },
      }
    );
    expect(resolveScope).toHaveBeenCalledWith("custom-resolved-token");
    expect(fakeWss.handleUpgrade).toHaveBeenCalledTimes(1);
  });
});
