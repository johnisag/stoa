import "./lib/als-global"; // FIRST: set globalThis.AsyncLocalStorage before Next loads (E504 guard)
import "./lib/load-env"; // load a cwd .env so `npm run dev` honours it
import { createServer } from "http";
import { parse } from "url";
import next from "next";
import { WebSocketServer, WebSocket } from "ws";
import * as pty from "node-pty";
import {
  getBackendType,
  usePtyHost,
  getPtyTransport,
  resetSessionBackend,
  getSessionBackend,
} from "./lib/session-backend";
import type { PtyTransport } from "./lib/session-backend/pty/transport";
import { AttachSession } from "./lib/session-backend/pty/attach-session";
import {
  getHostClient,
  ptyHostFailureAllowsTier1Fallback,
} from "./lib/session-backend/pty/host-client";
import {
  computeManagedStatuses,
  diffStatuses,
  snapshotStatuses,
} from "./lib/session-status";
import {
  peekPrompt,
  dequeuePrompt,
  hasAnyQueued,
  enqueuePrompt,
  listQueue,
} from "./lib/prompt-queue";
import { startScheduler } from "./lib/schedule-lifecycle";
import { registerEventBroadcaster } from "./lib/server-events";
import {
  makeClaimWrite,
  runWriteActor,
  queueActor,
  type TickContext,
} from "./lib/status-tick";
import { homeDir, defaultInteractiveShell } from "./lib/platform";
import { getDb, queries, type Session } from "./lib/db";
import { genericBackendKeyAccessFailure } from "./lib/session-route-access";
import { isSessionDeletionBackendKeyFenced } from "./lib/session-deletion";
import { REMOTE_ADDR_HEADER, SCOPE_HEADER } from "./lib/api-security";
import { statusDetector } from "./lib/status-detector";
import {
  getServerToken,
  trustLoopback,
  trustTailscale,
  configuredAllowedOrigins,
  buildAuthCookie,
  safeRedirectPath,
  decideHttpAuth,
  decideWsAuth,
} from "./lib/auth";

const dev = process.env.NODE_ENV !== "production";
// Bind to localhost by default so a dev server is never accidentally exposed to
// the network. Override with STOA_HOST=0.0.0.0 if you genuinely need remote access
// (pair with STOA_REQUIRE_AUTH=1 as documented).
const hostname = process.env.STOA_HOST || "127.0.0.1";

// Auth (Jupyter-style token; loopback trusted unless STOA_REQUIRE_AUTH=1). The
// Origin allowlist on WS upgrades runs even when the token gate is disabled.
const SERVER_TOKEN = getServerToken();
const AUTH_ENABLED = SERVER_TOKEN !== null;
const TRUST_LOOPBACK = trustLoopback();
const TRUST_TAILSCALE = trustTailscale();
const ALLOWED_ORIGINS = configuredAllowedOrigins();

const AUTH_REQUIRED_HTML = `<!doctype html><meta charset="utf-8"><title>Stoa — token required</title><body style="font-family:system-ui;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#ddd;background:#111"><h1 style="font-size:1.3rem">Stoa needs a token</h1><p>This server requires an access token for non-local connections. Open the tokenized URL printed in the server console, or append <code>?token=YOUR_TOKEN</code> to the address.</p></body>`;

// Bound on a browser WebSocket's queued-but-unacknowledged outbound bytes before
// the server drops the viewer instead of buffering unbounded terminal output or
// status frames in Node's socket queue. A closed viewer reconnects and recovers
// from a coherent snapshot (PTY reset+snapshot on re-attach, or a fresh full
// status broadcast on /ws/events) rather than continuing across silent gaps.
// Matches AttachSession's 4 MiB attach-backlog ceiling.
const WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const STATUS_TICK_INTERVAL_MS = 2500;

const isPositiveInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n > 0;

const firstQueryValue = (
  v: string | string[] | undefined
): string | undefined => (Array.isArray(v) ? v[0] : v);

function closeViewerSocket(ws: WebSocket, beforeClose?: () => void): void {
  try {
    beforeClose?.();
  } catch {
    // Detach is best-effort during teardown.
  }
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
  }
}

/**
 * Bounded JSON sender for a browser-facing WebSocket. Once `bufferedAmount`
 * exceeds the cap (or a send throws), the socket is closed WITHOUT emitting an
 * `error` or `exit` frame: clients treat a bare close as a reconnect signal and
 * repaint from a fresh snapshot. Returns false once no more frames may be sent.
 */
function makeBoundedSender(
  ws: WebSocket,
  onBackpressureClose?: () => void
): (obj: unknown) => boolean {
  return (obj: unknown): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
      closeViewerSocket(ws, onBackpressureClose);
      return false;
    }
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      closeViewerSocket(ws, onBackpressureClose);
      return false;
    }
  };
}

// Support: npm run dev -- -p 3012
const pFlagIndex = process.argv.indexOf("-p");
const portArg = pFlagIndex !== -1 ? process.argv[pFlagIndex + 1] : undefined;
const port = parseInt(portArg || process.env.PORT || "3011", 10);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

app
  .prepare()
  .then(() => {
    const server = createServer(async (req, res) => {
      try {
        const parsedUrl = parse(req.url!, true);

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

        if (AUTH_ENABLED) {
          const decision = decideHttpAuth({
            serverToken: SERVER_TOKEN,
            remoteAddr,
            trustLoopback: TRUST_LOOPBACK,
            trustTailscale: TRUST_TAILSCALE,
            authHeader: req.headers.authorization,
            cookieHeader: req.headers.cookie,
            queryToken: firstQueryValue(parsedUrl.query.token),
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
            res.setHeader(
              "Set-Cookie",
              buildAuthCookie(decision.token, secure)
            );
            res.setHeader(
              "Location",
              safeRedirectPath(parsedUrl.pathname) + (qs ? `?${qs}` : "")
            );
            res.end();
            return;
          }
        }

        await handle(req, res, parsedUrl);
      } catch (err) {
        console.error("Error occurred handling", req.url, err);
        res.statusCode = 500;
        res.end("internal server error");
      }
    });

    // Terminal WebSocket server and read-only status-events WebSocket server.
    const terminalWss = new WebSocketServer({ noServer: true });
    const eventsWss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (request, socket, head) => {
      const { pathname, query } = parse(request.url || "", true);

      const wss =
        pathname === "/ws/terminal"
          ? terminalWss
          : pathname === "/ws/events"
            ? eventsWss
            : null;
      // Let HMR and other WebSocket connections pass through to Next.js.
      if (!wss) return;

      // Disable Nagle's algorithm on terminal/events sockets so single-character
      // keystrokes flush immediately instead of waiting on delayed ACKs.
      request.socket.setNoDelay(true);

      // Origin allowlist (always — CSWSH defense) + token gate. The browser sends
      // the auth cookie on a same-origin upgrade, so no client wiring is needed.
      const decision = decideWsAuth({
        serverToken: SERVER_TOKEN,
        origin: request.headers.origin,
        host: request.headers.host,
        allowedOrigins: ALLOWED_ORIGINS,
        remoteAddr: request.socket.remoteAddress,
        trustLoopback: TRUST_LOOPBACK,
        trustTailscale: TRUST_TAILSCALE,
        authHeader: request.headers.authorization,
        cookieHeader: request.headers.cookie,
        queryToken: firstQueryValue(query.token),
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
    });

    terminalWss.on("connection", (ws: WebSocket) => {
      if (getBackendType() !== "pty") {
        handleTmuxConnection(ws);
        return;
      }
      handlePtyTerminal(ws, getPtyTransport());
    });

    // ── read-only live status events (/ws/events) ──
    // Pushes rendered-screen session status deltas alongside the client's status
    // poll backstop, plus id-only invalidations from durable Tasks via
    // broadcastServerEvent. Ticks only do work while a client listens or a queue
    // is pending.
    const eventClients = new Set<WebSocket>();
    let lastStatusSnapshot = new Map<string, string>();
    // Sessions with a queued prompt already sent this idle period (cleared when
    // the session next goes non-idle) — one prompt dispatch per idle, not per tick.
    const queueDispatched = new Set<string>();

    const broadcastEvent = (obj: unknown) => {
      const data = JSON.stringify(obj);
      for (const ws of eventClients) {
        if (ws.readyState !== WebSocket.OPEN) {
          if (ws.readyState === WebSocket.CLOSED) eventClients.delete(ws);
          continue;
        }
        if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
          // Slow consumer: drop it so its client reconnects and receives a fresh
          // full status snapshot instead of unbounded memory or silent gaps.
          eventClients.delete(ws);
          closeViewerSocket(ws);
          continue;
        }
        try {
          ws.send(data);
        } catch {
          eventClients.delete(ws);
          closeViewerSocket(ws);
        }
      }
    };
    registerEventBroadcaster(broadcastEvent);

    eventsWss.on("connection", (ws: WebSocket) => {
      eventClients.add(ws);
      // Force the next tick to re-broadcast everything so the just-connected
      // client gets the current state (it merges deltas into its status cache).
      lastStatusSnapshot = new Map();
      ws.on("close", () => eventClients.delete(ws));
      ws.on("error", () => eventClients.delete(ws));
    });

    let statusTickBusy = false;
    const statusTimer = setInterval(async () => {
      const wsListening = eventClients.size > 0;
      const queuesPending = hasAnyQueued();
      if (!wsListening && !queuesPending) {
        if (lastStatusSnapshot.size) lastStatusSnapshot = new Map();
        if (queueDispatched.size) queueDispatched.clear();
        return;
      }
      if (statusTickBusy) return; // don't stack ticks if a capture runs slow
      statusTickBusy = true;
      try {
        const curr = await computeManagedStatuses();
        if (eventClients.size > 0) {
          const deltas = diffStatuses(lastStatusSnapshot, curr);
          lastStatusSnapshot = snapshotStatuses(curr);
          if (deltas.length) broadcastEvent({ type: "status", deltas });
        } else if (lastStatusSnapshot.size) {
          lastStatusSnapshot = new Map();
        }

        // Lightweight idle prompt-queue delivery (the durable Tasks
        // `queue_prompt` path): one queued prompt per idle boundary, pasted only
        // into an "idle" session with no open prompt, dequeued only after the
        // paste succeeds.
        if (hasAnyQueued() || queueDispatched.size > 0) {
          const liveIds = new Set(curr.map((s) => s.id));
          for (const id of [...queueDispatched]) {
            if (!liveIds.has(id)) queueDispatched.delete(id);
          }
          const ctx: TickContext = {
            maps: { queueDispatched },
            deps: {
              backend: getSessionBackend,
              peekPrompt,
              dequeuePrompt: (id, expectedText) => {
                dequeuePrompt(id, expectedText);
              },
              acknowledge: (name) => statusDetector.acknowledge(name),
            },
            claimWrite: makeClaimWrite(),
          };
          for (const s of curr) runWriteActor(queueActor, ctx, s);
        }
      } catch (err) {
        console.error("status tick failed:", err);
      } finally {
        statusTickBusy = false;
      }
    }, STATUS_TICK_INTERVAL_MS);
    statusTimer.unref?.();

    // ── tmux mode: one disposable attach shell pty per socket ──
    // Closing the socket (including a backpressure close) kills only this
    // viewer's shell pty; the underlying tmux session survives for reconnect.
    function handleTmuxConnection(ws: WebSocket) {
      let ptyProcess: pty.IPty;
      let ptyCols = 80;
      let ptyRows = 24;
      try {
        const shell = defaultInteractiveShell();
        const home = homeDir();
        const minimalEnv: { [key: string]: string } = {
          PATH: process.env.PATH || "",
          HOME: home,
          USER: process.env.USER || "",
          SHELL: shell,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
          LANG: process.env.LANG || "en_US.UTF-8",
        };

        ptyProcess = pty.spawn(shell, [], {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          cwd: home,
          env: minimalEnv,
        });
      } catch (err) {
        console.error("Failed to spawn pty:", err);
        ws.send(
          JSON.stringify({ type: "error", message: "Failed to start terminal" })
        );
        ws.close();
        return;
      }

      const send = makeBoundedSender(ws);

      ptyProcess.onData((data: string) => {
        send({ type: "output", data });
      });

      ptyProcess.onExit(({ exitCode }) => {
        if (send({ type: "exit", code: exitCode })) ws.close();
      });

      ws.on("message", (message: Buffer) => {
        try {
          const msg = JSON.parse(message.toString());
          switch (msg.type) {
            case "input":
              if (typeof msg.data === "string") ptyProcess.write(msg.data);
              break;
            case "resize":
              // Skip a no-op resize: an identical SIGWINCH makes tmux repaint.
              if (
                isPositiveInt(msg.cols) &&
                isPositiveInt(msg.rows) &&
                (msg.cols !== ptyCols || msg.rows !== ptyRows)
              ) {
                ptyProcess.resize(msg.cols, msg.rows);
                ptyCols = msg.cols;
                ptyRows = msg.rows;
              }
              break;
            case "command":
              if (typeof msg.data === "string")
                ptyProcess.write(msg.data + "\r");
              break;
          }
        } catch (err) {
          console.error("Error parsing message:", err);
        }
      });

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
          ptyProcess.kill();
        } catch {
          // Shell pty already exited.
        }
      };
      ws.on("close", cleanup);
      ws.on("error", (err) => {
        console.error("WebSocket error:", err);
        cleanup();
      });
    }

    // ── pty mode: subscribe a socket to a session via the shared transport ──
    // One handler for both Tier 1 (in-process registry) and Tier 2 (host daemon).
    // attachStream gives a snapshot + per-client resize/detach handle; AttachSession
    // guarantees reset+snapshot before live bytes with no dropped/dup'd span.
    function handlePtyTerminal(ws: WebSocket, transport: PtyTransport) {
      let session: AttachSession | null = null;
      const send = makeBoundedSender(ws, () => session?.detach());

      session = new AttachSession(
        transport,
        {
          output: (data) => {
            send({ type: "output", data });
          },
          exit: (code) => {
            send({ type: "exit", code });
          },
          error: (message) => {
            send({ type: "error", message });
          },
          reset: () => {
            send({ type: "reset" });
          },
          close: () => {
            closeViewerSocket(ws, () => session?.detach());
          },
        },
        (key) => isSessionDeletionBackendKeyFenced(getDb(), key)
      );
      const activeSession = session;

      ws.on("message", (message: Buffer) => {
        try {
          const msg = JSON.parse(message.toString());
          switch (msg.type) {
            case "attach":
              if (typeof msg.key !== "string") {
                send({ type: "error", message: "Invalid session key" });
                break;
              }
              {
                const stored = queries
                  .getAllSessions(getDb())
                  .all() as Session[];
                const failure = genericBackendKeyAccessFailure(stored, msg.key);
                if (failure) {
                  send({ type: "error", message: failure });
                  break;
                }
              }
              void activeSession.attach(
                msg.key,
                msg.spawn,
                msg.observer,
                msg.cols,
                msg.rows
              );
              break;
            case "input":
              if (typeof msg.data === "string") activeSession.write(msg.data);
              break;
            case "command":
              if (typeof msg.data === "string")
                activeSession.write(msg.data + "\r");
              break;
            case "resize":
              activeSession.resize(msg.cols, msg.rows);
              break;
          }
        } catch (err) {
          console.error("Error parsing message:", err);
        }
      });

      // Disconnect or backpressure close detaches this viewer but leaves the
      // durable PTY session running.
      ws.on("close", () => activeSession.detach());
      ws.on("error", (err) => {
        console.error("WebSocket error:", err);
        activeSession.detach();
      });
    }

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        console.error(
          `[stoa] Port ${port} is already in use. Stop the other server, then start again.`
        );
      } else {
        console.error("[stoa] Fatal server error:", err);
      }
      process.exit(1);
    });

    server.once("close", () => {
      clearInterval(statusTimer);
    });

    // Graceful stop on normal termination signals: stop ticking and listening,
    // close viewer sockets (detaching PTY viewers without killing durable PTYs),
    // and let the server "close" handler stop the scheduler.
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(statusTimer);
      for (const wss of [terminalWss, eventsWss]) {
        for (const client of wss.clients) {
          try {
            client.close();
          } catch {
            // Already closing.
          }
        }
        try {
          wss.close();
        } catch {
          // Not listening.
        }
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    void (async () => {
      // Finalize the pty-host (Tier 2) decision ONCE, before listening, so the
      // terminal path and getSessionBackend() share one ownership domain. An
      // unreachable daemon falls back to the in-process registry (Tier 1) for
      // this whole process. An incompatible daemon may still own live sessions,
      // so that case stays on Tier 2 and fails terminal operations closed.
      if (usePtyHost()) {
        try {
          await getHostClient().ensureReady();
          console.log(
            "> pty-host daemon ready (Tier 2: sessions survive server restarts)"
          );
        } catch (err) {
          if (ptyHostFailureAllowsTier1Fallback(err)) {
            process.env.STOA_PTY_HOST = "0";
            resetSessionBackend();
            console.error(
              "> pty-host daemon unavailable; using in-process sessions (Tier 1) for this Stoa process. Restart Stoa after restoring the daemon to recover restart-surviving sessions:",
              err instanceof Error ? err.message : err
            );
          } else {
            console.error(
              "> incompatible pty-host daemon may still own live sessions; refusing Tier 1 fallback to prevent duplicate agents. Restart the daemon, then restart Stoa before using terminal sessions:",
              err instanceof Error ? err.message : err
            );
          }
        }
      }

      // Durable Tasks scheduler: startup recovery runs before its first tick;
      // due queue_prompt targets enqueue into the idle-boundary prompt queue.
      const scheduler = startScheduler({
        enqueuePrompt: (sessionId, prompt) => {
          enqueuePrompt(sessionId, prompt);
        },
        isQueued: (sessionId, prompt) => listQueue(sessionId).includes(prompt),
      });
      server.once("close", () => scheduler.stop());

      server.listen(port, hostname, () => {
        console.log(`> Stoa ready on http://${hostname}:${port}`);
        if (AUTH_ENABLED) {
          console.log(
            `> Auth on${TRUST_LOOPBACK ? " (localhost trusted)" : " (token required everywhere)"}. Remote access:`
          );
          console.log(`>   http://<this-host>:${port}/?token=${SERVER_TOKEN}`);
          if (TRUST_TAILSCALE)
            console.log(
              `>   Tailscale range (100.64.0.0/10) is trusted — no token over the tailnet.`
            );
          console.log(
            `>   STOA_AUTH=off disables it; STOA_REQUIRE_AUTH=1 requires it on localhost too.`
          );
        } else {
          console.log(
            "> Auth DISABLED (STOA_AUTH=off) — anyone who can reach this port has full access."
          );
        }
      });
    })().catch((err) => {
      console.error("[stoa] Fatal startup error:", err);
      process.exit(1);
    });
  })
  .catch((err) => {
    console.error("[stoa] Failed to prepare Next.js app:", err);
    process.exit(1);
  });
