import "./lib/als-global"; // FIRST: set globalThis.AsyncLocalStorage before Next loads (E504 guard)
import "./lib/load-env"; // load a cwd .env so `npm run dev` honours it
import { createServer } from "http";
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
import {
  getHostClient,
  ptyHostFailureAllowsTier1Fallback,
} from "./lib/session-backend/pty/host-client";
import { computeManagedStatuses } from "./lib/session-status";
import {
  peekPrompt,
  dequeuePrompt,
  hasAnyQueued,
  enqueuePrompt,
  listQueue,
} from "./lib/prompt-queue";
import { startScheduler } from "./lib/schedule-lifecycle";
import { registerEventBroadcaster } from "./lib/server-events";
import { getDb, queries, type Session } from "./lib/db";
import { isSessionDeletionBackendKeyFenced } from "./lib/session-deletion";
import { statusDetector } from "./lib/status-detector";
import {
  getServerToken,
  trustLoopback,
  trustTailscale,
  configuredAllowedOrigins,
} from "./lib/auth";
import { handleServerHttpRequest, handleWsUpgrade } from "./lib/server-http";
import {
  handleTmuxTerminalConnection,
  handlePtyTerminalConnection,
} from "./lib/server-terminal";
import { createServerEventLoop } from "./lib/server-events-loop";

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

const STATUS_TICK_INTERVAL_MS = 2500;

// Support: npm run dev -- -p 3012
const pFlagIndex = process.argv.indexOf("-p");
const portArg = pFlagIndex !== -1 ? process.argv[pFlagIndex + 1] : undefined;
const port = parseInt(portArg || process.env.PORT || "3011", 10);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

app
  .prepare()
  .then(() => {
    const server = createServer((req, res) => {
      void handleServerHttpRequest(req, res, {
        serverToken: SERVER_TOKEN,
        trustLoopback: TRUST_LOOPBACK,
        trustTailscale: TRUST_TAILSCALE,
        handle: (request, response, parsedUrl) =>
          handle(request, response, parsedUrl),
      });
    });

    // Terminal WebSocket server and read-only status-events WebSocket server.
    const terminalWss = new WebSocketServer({ noServer: true });
    const eventsWss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (request, socket, head) => {
      handleWsUpgrade(request, socket, head, {
        terminalWss,
        eventsWss,
        auth: {
          serverToken: SERVER_TOKEN,
          allowedOrigins: ALLOWED_ORIGINS,
          trustLoopback: TRUST_LOOPBACK,
          trustTailscale: TRUST_TAILSCALE,
        },
      });
    });

    terminalWss.on("connection", (ws: WebSocket) => {
      if (getBackendType() !== "pty") {
        handleTmuxTerminalConnection(ws, {
          spawnPty: (file, args, opts) => pty.spawn(file, args, opts),
        });
        return;
      }
      handlePtyTerminalConnection(ws, getPtyTransport(), {
        listSessions: () => queries.getAllSessions(getDb()).all() as Session[],
        isFenced: (key) => isSessionDeletionBackendKeyFenced(getDb(), key),
      });
    });

    // ── read-only live status events (/ws/events) ──
    // Pushes rendered-screen session status deltas alongside the client's status
    // poll backstop, plus id-only invalidations from durable Tasks via
    // broadcastServerEvent. Ticks only do work while a client listens or a queue
    // is pending.
    const eventLoop = createServerEventLoop({
      computeManagedStatuses,
      hasAnyQueued,
      peekPrompt,
      dequeuePrompt: (id, expectedText) => {
        dequeuePrompt(id, expectedText);
      },
      getBackend: getSessionBackend,
      acknowledge: (name) => statusDetector.acknowledge(name),
    });
    registerEventBroadcaster(eventLoop.broadcast);

    eventsWss.on("connection", (ws: WebSocket) => {
      eventLoop.addClient(ws);
    });

    const statusTimer = setInterval(() => {
      void eventLoop.tick();
    }, STATUS_TICK_INTERVAL_MS);
    statusTimer.unref?.();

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
