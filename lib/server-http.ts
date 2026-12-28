/**
 * HTTP and WebSocket-upgrade gate wiring for the custom server (server.ts).
 *
 * Extracted verbatim from server.ts with `handle` and auth options injected so
 * tests can drive the exact header-injection, 401, 302 bootstrap, and 401 upgrade
 * paths on a real ephemeral loopback HTTP server (or with fakes) without Next.js.
 */
import type { IncomingMessage, ServerResponse } from "http";
import type { Duplex } from "stream";
import { parse, type UrlWithParsedQuery } from "url";
import type { WebSocketServer } from "ws";
import {
  buildAuthCookie,
  safeRedirectPath,
  decideHttpAuth,
  decideWsAuth,
  type ScopeResolver,
} from "./auth";
import { REMOTE_ADDR_HEADER, SCOPE_HEADER } from "./api-security";

const AUTH_REQUIRED_HTML = `<!doctype html><meta charset="utf-8"><title>Stoa — token required</title><body style="font-family:system-ui;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#ddd;background:#111"><h1 style="font-size:1.3rem">Stoa needs a token</h1><p>This server requires an access token for non-local connections. Open the tokenized URL printed in the server console, or append <code>?token=YOUR_TOKEN</code> to the address.</p></body>`;

export interface ServerHttpAuthOptions {
  serverToken: string | null;
  trustLoopback: boolean;
  trustTailscale: boolean;
  /** Optional device-token scope resolver (tests); defaults to lib/tokens. */
  resolveScope?: ScopeResolver;
}

export interface ServerWsAuthOptions {
  serverToken: string | null;
  allowedOrigins: string[];
  trustLoopback: boolean;
  trustTailscale: boolean;
  /** Optional device-token scope resolver (tests); defaults to lib/tokens. */
  resolveScope?: ScopeResolver;
}

const firstQueryValue = (
  v: string | string[] | undefined
): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Inject trusted server-owned headers, OVERWRITING any client-supplied copy.
 * Returns the real TCP remote address read from the socket.
 */
export function applyServerRequestHeaders(
  req: IncomingMessage
): string | undefined {
  // Inject the real TCP remote address as a trusted header so API routes can
  // gate on the connection IP (Next doesn't populate NextRequest.ip).
  // OVERWRITE any client-supplied copy so a remote caller can't spoof it.
  const remoteAddr = req.socket.remoteAddress;
  if (remoteAddr) req.headers[REMOTE_ADDR_HEADER] = remoteAddr;
  else delete req.headers[REMOTE_ADDR_HEADER];

  // Server-set scope header for requireAdmin route guards; unspoofable
  // because any client-supplied value is overwritten first. Token/cookie
  // auth resolves a single full-access credential (no observer tokens).
  delete req.headers[SCOPE_HEADER];
  req.headers[SCOPE_HEADER] = "admin";
  return remoteAddr;
}

/** Handle one HTTP request: header injection, token gate/bootstrap, then Next. */
export async function handleServerHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ServerHttpAuthOptions & {
    handle: (
      req: IncomingMessage,
      res: ServerResponse,
      parsedUrl: UrlWithParsedQuery
    ) => Promise<unknown> | unknown;
  }
): Promise<void> {
  try {
    const parsedUrl = parse(req.url!, true);
    const remoteAddr = applyServerRequestHeaders(req);

    if (opts.serverToken !== null) {
      const decision = decideHttpAuth({
        serverToken: opts.serverToken,
        remoteAddr,
        trustLoopback: opts.trustLoopback,
        trustTailscale: opts.trustTailscale,
        authHeader: req.headers.authorization,
        cookieHeader: req.headers.cookie,
        queryToken: firstQueryValue(parsedUrl.query.token),
        ...(opts.resolveScope ? { resolveScope: opts.resolveScope } : {}),
      });
      if (decision.type === "deny") {
        res.statusCode = 401;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(AUTH_REQUIRED_HTML);
        return;
      }
      if (decision.type === "bootstrap") {
        // Valid ?token= → set the HttpOnly cookie and redirect to the same URL
        // without the token in it (so it doesn't linger in history/logs).
        const secure = req.headers["x-forwarded-proto"] === "https";
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(parsedUrl.query)) {
          if (key === "token" || value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) {
            params.append(key, item);
          }
        }
        const qs = params.toString();
        res.statusCode = 302;
        res.setHeader("Set-Cookie", buildAuthCookie(decision.token, secure));
        res.setHeader(
          "Location",
          safeRedirectPath(parsedUrl.pathname) + (qs ? `?${qs}` : "")
        );
        res.end();
        return;
      }
    }

    await opts.handle(req, res, parsedUrl);
  } catch (err) {
    console.error("Error occurred handling", req.url, err);
    res.statusCode = 500;
    res.end("internal server error");
  }
}

/**
 * Upgrade gate for `/ws/terminal` and `/ws/events`; all other paths are left for
 * Next.js HMR pass-through. Origin allowlist (CSWSH) always runs before token.
 */
export function handleWsUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: {
    terminalWss: WebSocketServer;
    eventsWss: WebSocketServer;
    auth: ServerWsAuthOptions;
  }
): void {
  const { pathname, query } = parse(request.url || "", true);

  const wss =
    pathname === "/ws/terminal"
      ? deps.terminalWss
      : pathname === "/ws/events"
        ? deps.eventsWss
        : null;
  // Let HMR and other WebSocket connections pass through to Next.js.
  if (!wss) return;

  // Disable Nagle's algorithm on terminal/events sockets so single-character
  // keystrokes flush immediately instead of waiting on delayed ACKs.
  request.socket.setNoDelay(true);

  // Origin allowlist (always — CSWSH defense) + token gate. The browser sends
  // the auth cookie on a same-origin upgrade, so no client wiring is needed.
  const decision = decideWsAuth({
    serverToken: deps.auth.serverToken,
    origin: request.headers.origin,
    host: request.headers.host,
    allowedOrigins: deps.auth.allowedOrigins,
    remoteAddr: request.socket.remoteAddress,
    trustLoopback: deps.auth.trustLoopback,
    trustTailscale: deps.auth.trustTailscale,
    authHeader: request.headers.authorization,
    cookieHeader: request.headers.cookie,
    queryToken: firstQueryValue(query.token),
    ...(deps.auth.resolveScope ? { resolveScope: deps.auth.resolveScope } : {}),
  });
  if (decision.type === "deny") {
    socket.write(
      `HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n${decision.reason}`
    );
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
}
