/**
 * Pty-host daemon (Tier 2).
 *
 * A standalone, long-lived process that owns the pty registry and serves it
 * over a local socket, so agent sessions survive the Stoa web server
 * restarting. It reuses the exact same registry/PtySession used in-process for
 * Tier 1 — this file only adds the socket server and per-connection output
 * routing.
 *
 * Run via `node scripts/pty-host.js` (or tsx). startHost() is also called by the
 * client when it auto-spawns the daemon, and by tests.
 */

import net from "net";
import fs from "fs";
import {
  spawnSession,
  spawnShellSession,
  getSession,
  killSessionAndWait,
  renameSession,
  listSessions,
} from "./registry";
import {
  hostAddress,
  encode,
  createDecoder,
  currentPtyHostHandshake,
  type ClientMessage,
  type HostMessage,
} from "./protocol";

type GateEvent = { t: "output"; data: string } | { t: "exit"; code: number };

interface AttachGate {
  events: GateEvent[];
  bytes: number;
  /** Resize received WHILE THIS attach gate is armed — the only resizes allowed
   * to supersede the fresh attach's explicit msg.cols/msg.rows on post-flush
   * sizing. Pre-attach resizes are applied immediately to an existing clientId
   * and never carried over to override a newer attach's requested size. */
  lastResize?: { cols: number; rows: number };
}

interface AttachedSub {
  offOutput: () => void;
  offExit: () => void;
  clientId: number | null;
  /** While non-null, live output AND exit events for this key are held in FIFO
   * instead of written to the socket so the attach snapshot + `res` can be
   * written atomically first (exit can never overtake final output). */
  gate: AttachGate | null;
}

interface PendingLifecycle {
  /** True when this op can change the existence or key mapping of `key`
   * (spawn/spawnShell for that key, or rename touching it as old/new key). */
  affects: (key: string) => boolean;
}

interface Conn {
  socket: net.Socket;
  /** Keys this connection is attached to: output/exit unsubscribers + sizing-client id. */
  attached: Map<string, AttachedSub>;
  /** Per-connection ordered chain for stateful lifecycle/subscription ops.
   * Deferred input (input that had an earlier spawn/spawnShell/rename blocker
   * at decode time) is spliced directly onto this chain at its decode-time
   * position so later lifecycle ops (rename/kill/...) queue behind it. Every
   * link catches its own errors so the chain never stays rejected. */
  messageChain: Promise<void>;
  /** Wire-ordered spawn/spawnShell/rename ops currently queued or running on
   * messageChain. Input tracks ONLY whether an earlier op affecting its own key
   * is still pending, so it never overtakes them while still bypassing
   * unrelated slow attach flushes when it has no such blockers. */
  pendingLifecycle: Set<PendingLifecycle>;
}

/** Drop streamed output if a client is this far behind, to bound daemon memory. */
const OUTPUT_BACKPRESSURE_CAP = 8 * 1024 * 1024; // 8 MB

function send(conn: Conn, msg: HostMessage) {
  if (conn.socket.destroyed) return;
  // If a client falls too far behind on the output stream, drop its socket
  // rather than silently shedding frames (which would leave the client's screen
  // permanently corrupted mid-ANSI). The client reconnects and repaints from a
  // fresh serialize() snapshot — clean recovery instead of silent divergence.
  if (
    msg.t === "output" &&
    conn.socket.writableLength > OUTPUT_BACKPRESSURE_CAP
  ) {
    conn.socket.destroy();
    return;
  }
  try {
    conn.socket.write(encode(msg));
  } catch (err) {
    // Drop just this connection on a write/encode failure so it reconnects and
    // repaints from a fresh snapshot, rather than limping along half-broken.
    // (Crash-safety on the output path is already handled at the source:
    // PtySession.fanOut isolates each subscriber and the IPC decoder swallows
    // malformed frames, so a throw here can't escape to crash the daemon — this
    // catch is about connection hygiene, not keeping the process alive.)
    console.error("[pty-host] send failed; dropping connection:", err);
    conn.socket.destroy();
  }
}

/**
 * Stateless per-key input/resize, handshake ping, and safe read-only queries.
 * Runs synchronously OUTSIDE the per-connection `messageChain` so an in-flight
 * async attach snapshot flush never stalls typing or status reads for other
 * sessions sharing this daemon connection.
 *
 * `input` additionally preserves wire FIFO behind any EARLIER queued/running
 * spawn/spawnShell/rename affecting the SAME key (coalesced `[spawn, input]` or
 * input sent while spawn/rename is stuck behind an unrelated slow attach):
 * without blockers it writes immediately and synchronously; with blockers it
 * splices `writeNow` directly into `messageChain` at decode-time position (so
 * it runs after the blockers and before any later rename/kill/lifecycle op, and
 * multiple deferred inputs stay in exact wire order via the chain itself).
 * Other stateless ops (resize/ping/read-only queries) also bypass `messageChain`,
 * while stateful subscription/lifecycle ops (attach/detach/spawn/kill/rename)
 * run inside `handleMessage` on `messageChain`. Returns true when handled.
 */
function handleImmediate(conn: Conn, msg: ClientMessage): boolean {
  switch (msg.t) {
    case "ping":
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: currentPtyHostHandshake(),
      });
      return true;

    case "input": {
      const writeNow = () => {
        if (!conn.socket.destroyed) getSession(msg.key)?.write(msg.data);
      };
      let hasBlocker = false;
      for (const op of conn.pendingLifecycle) {
        if (op.affects(msg.key)) {
          hasBlocker = true;
          break;
        }
      }
      if (!hasBlocker) {
        writeNow();
      } else {
        // Splice into messageChain at decode-time position rather than a
        // free-floating promise after blockers settle: later wire ops (rename,
        // kill, etc.) are appended AFTER this slot, so they cannot overtake it.
        // The callback is synchronous and bounded (one pty write), never awaits
        // other promises, and never rejects messageChain.
        conn.messageChain = conn.messageChain
          .then(() => {
            try {
              writeNow();
            } catch {
              // Drop a failed input write without breaking messageChain.
            }
          })
          .catch(() => {});
      }
      return true;
    }

    case "resize": {
      const sub = conn.attached.get(msg.key);
      const session = getSession(msg.key);
      if (!sub || !session) return true;
      if (
        sub.gate &&
        Number.isInteger(msg.cols) &&
        msg.cols > 0 &&
        Number.isInteger(msg.rows) &&
        msg.rows > 0
      ) {
        sub.gate.lastResize = { cols: msg.cols, rows: msg.rows };
      }
      if (sub.clientId !== null)
        session.resizeClient(sub.clientId, msg.cols, msg.rows);
      return true;
    }

    case "capture": {
      const session = getSession(msg.key);
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: session ? session.capture(msg.lines) : "",
      });
      return true;
    }

    case "exists": {
      const session = getSession(msg.key);
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: !!session && session.alive,
      });
      return true;
    }

    case "list":
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: listSessions()
          .filter((s) => s.alive)
          .map((s) => s.key),
      });
      return true;

    case "listActivity":
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: listSessions()
          .filter((s) => s.alive)
          .map((s) => ({
            name: s.key,
            activity: Math.floor(s.lastActivity / 1000),
          })),
      });
      return true;

    case "panePath": {
      const session = getSession(msg.key);
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: session ? session.cwd : null,
      });
      return true;
    }

    case "pid": {
      const session = getSession(msg.key);
      const pid = session?.pid;
      send(conn, {
        t: "res",
        id: msg.id,
        ok: true,
        value: typeof pid === "number" && pid > 0 ? pid : null,
      });
      return true;
    }

    default:
      return false;
  }
}

async function handleMessage(conn: Conn, msg: ClientMessage) {
  // messageChain keeps draining items queued before a socket close — never run
  // lifecycle side effects (especially attach listener/subscription setup) on
  // an already-dead connection whose close cleanup has run or is about to run.
  if (conn.socket.destroyed) return;
  switch (msg.t) {
    case "spawn":
      try {
        spawnSession(msg.key, msg.spec);
        send(conn, { t: "res", id: msg.id, ok: true });
      } catch (err) {
        send(conn, { t: "res", id: msg.id, ok: false, error: String(err) });
      }
      break;

    case "spawnShell":
      try {
        spawnShellSession(msg.key, msg.cwd, msg.cols, msg.rows);
        send(conn, { t: "res", id: msg.id, ok: true });
      } catch (err) {
        send(conn, { t: "res", id: msg.id, ok: false, error: String(err) });
      }
      break;

    case "attach": {
      const session = getSession(msg.key);
      if (!session || session.dying) {
        send(conn, {
          t: "res",
          id: msg.id,
          ok: false,
          error: "no such session",
        });
        break;
      }

      // Same-key multi-viewer (#2): all browser sockets share ONE HostClient → ONE
      // daemon Conn. Reuse the existing output/exit subscription on re-attach so
      // output never fans out twice; while `sub.gate` is armed, BOTH output and
      // exit go into its FIFO event list (exit never overtakes final output).
      const existing = conn.attached.get(msg.key);
      const initialCols = msg.cols ?? session.cols;
      const initialRows = msg.rows ?? session.rows;
      const gate: AttachGate = {
        events: [],
        bytes: 0,
      };
      const sub: AttachedSub = existing ?? {
        offOutput: () => {},
        offExit: () => {},
        clientId: null,
        gate: null,
      };
      sub.gate = gate;
      let gateTripped = false;

      const tripGateOverflow = () => {
        gateTripped = true;
        sub.gate = null;
        gate.events.length = 0;
        gate.bytes = 0;
        // Bounded fail-safe: never buffer unbounded held bytes and never
        // silently shed them into a partial stream. Detach this sub cleanly and
        // drop the daemon socket — HostClient reconnects and repaints every
        // subscription from a fresh snapshot (no silent VT corruption).
        if (conn.attached.get(msg.key) === sub) detachKey(conn, msg.key);
        conn.socket.destroy();
      };

      const pushGateOutput = (data: string) => {
        const g = sub.gate;
        if (!g) return false;
        if (g.bytes > OUTPUT_BACKPRESSURE_CAP) return true;
        g.events.push({ t: "output", data });
        g.bytes += data.length;
        if (g.bytes > OUTPUT_BACKPRESSURE_CAP) tripGateOverflow();
        return true;
      };

      if (!existing) {
        sub.offOutput = session.onOutput((data) => {
          if (pushGateOutput(data)) return;
          send(conn, { t: "output", key: msg.key, data });
        });
        sub.offExit = session.onExit(({ exitCode }) => {
          if (sub.gate) sub.gate.events.push({ t: "exit", code: exitCode });
          else send(conn, { t: "exit", key: msg.key, code: exitCode });
        });
      }
      // Register sub BEFORE awaiting so socket-close cleanup detaches it on close.
      conn.attached.set(msg.key, sub);

      try {
        // Flush headless writes and serialize at the exact sentinel boundary.
        const snapshot = await session.serializeFlushed();

        // Gate overflow already detached sub + destroyed socket; also bail if
        // socket closed/errored (cleanup detached sub) during the flush — never
        // addClient/resizeClient onto a dead or detached subscription (would
        // leak a permanent sizing slot on the session).
        if (
          gateTripped ||
          conn.attached.get(msg.key) !== sub ||
          conn.socket.destroyed
        ) {
          sub.gate = null;
          gate.events.length = 0;
          gate.bytes = 0;
          // Clean up listeners + sizing + map entry if sub is still registered
          // (e.g. socket.destroyed fired before its async close cleanup event).
          if (conn.attached.get(msg.key) === sub) {
            detachKey(conn, msg.key);
          }
          break;
        }

        // Sizing (pty -> smallest viewer): observers never own a sizing slot.
        // Fresh attach cols/rows win over pre-attach resizes; only a resize
        // received DURING this attach's gate (gate.lastResize) supersedes them.
        if (!msg.observer) {
          const size = gate.lastResize ?? {
            cols: initialCols,
            rows: initialRows,
          };
          if (sub.clientId === null) {
            sub.clientId = session.addClient(size.cols, size.rows);
          } else if (
            gate.lastResize !== undefined ||
            (msg.cols !== undefined && msg.rows !== undefined)
          ) {
            session.resizeClient(sub.clientId, size.cols, size.rows);
          }
        }

        // All synchronous below — no fanOut or other socket write can interleave
        // between `res` and the FIFO `gate.events` flush onto the socket.
        sub.gate = null;
        send(conn, { t: "res", id: msg.id, ok: true, value: { snapshot } });
        for (const ev of gate.events) {
          if (ev.t === "output") {
            send(conn, { t: "output", key: msg.key, data: ev.data });
          } else {
            send(conn, { t: "exit", key: msg.key, code: ev.code });
          }
        }
        gate.events.length = 0;
        gate.bytes = 0;
      } catch (err) {
        // Release the gate and deliver any held events (send() no-ops on a
        // destroyed socket) so existing viewers don't lose output, then rethrow.
        sub.gate = null;
        for (const ev of gate.events) {
          if (ev.t === "output") {
            send(conn, { t: "output", key: msg.key, data: ev.data });
          } else {
            send(conn, { t: "exit", key: msg.key, code: ev.code });
          }
        }
        gate.events.length = 0;
        gate.bytes = 0;
        if (conn.socket.destroyed && conn.attached.get(msg.key) === sub) {
          detachKey(conn, msg.key);
        }
        throw err;
      }
      break;
    }

    case "detach":
      detachKey(conn, msg.key);
      break;

    case "kill":
      await killSessionAndWait(msg.key);
      send(conn, { t: "res", id: msg.id, ok: true });
      break;

    case "rename": {
      const ok = renameSession(msg.oldKey, msg.newKey);
      if (ok) {
        // Migrate any subscription this connection holds under the old key so
        // that a later detach (which the client now sends under the new key)
        // actually cleans up the daemon-side output/exit listeners and sizing
        // client instead of leaking them.
        const sub = conn.attached.get(msg.oldKey);
        if (sub) {
          conn.attached.delete(msg.oldKey);
          conn.attached.set(msg.newKey, sub);
        }
        send(conn, { t: "res", id: msg.id, ok: true });
      } else {
        send(conn, {
          t: "res",
          id: msg.id,
          ok: false,
          error: `rename failed: ${msg.oldKey} -> ${msg.newKey}`,
        });
      }
      break;
    }
  }
}

function detachKey(conn: Conn, key: string) {
  const sub = conn.attached.get(key);
  if (sub) {
    sub.offOutput();
    sub.offExit();
    if (sub.clientId !== null) getSession(key)?.removeClient(sub.clientId);
    conn.attached.delete(key);
  }
}

/** Keys of a lifecycle op whose prior execution input must respect (wire FIFO). */
function lifecycleAffects(
  msg: ClientMessage
): ((key: string) => boolean) | null {
  switch (msg.t) {
    case "spawn":
    case "spawnShell": {
      const target = msg.key;
      return (key) => key === target;
    }
    case "rename": {
      const { oldKey, newKey } = msg;
      return (key) => key === oldKey || key === newKey;
    }
    default:
      return null;
  }
}

let server: net.Server | null = null;

// Idle self-shutdown: the daemon exits once there are NO live sessions and NO
// connected clients for a sustained period, so it never accumulates as a zombie.
// It will never exit while a session is alive (that would kill the agent).
const connections = new Set<net.Socket>();
const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
let lastBusyAt = Date.now();
let idleTimer: NodeJS.Timeout | null = null;

function checkIdle(): void {
  const busy = connections.size > 0 || listSessions().some((s) => s.alive);
  if (busy) {
    lastBusyAt = Date.now();
    return;
  }
  if (Date.now() - lastBusyAt > IDLE_SHUTDOWN_MS) {
    process.exit(0);
  }
}

/**
 * Start the host server. Resolves once listening. If the address is already in
 * use (another host is running), resolves false without starting a second one.
 */
export function startHost(): Promise<boolean> {
  if (server) return Promise.resolve(true);
  const address = hostAddress();

  // On POSIX a stale socket file blocks bind; remove it if no one is listening.
  return new Promise((resolve, reject) => {
    const srv = net.createServer((socket) => {
      const conn: Conn = {
        socket,
        attached: new Map(),
        messageChain: Promise.resolve(),
        pendingLifecycle: new Set(),
      };
      connections.add(socket);
      lastBusyAt = Date.now();
      const decode = createDecoder<ClientMessage>((msg) => {
        if (conn.socket.destroyed) return;
        // Stateless input/resize/ping and read-only queries bypass the chain so
        // an in-flight attach snapshot flush never blocks them (input splices
        // onto the chain only when a prior spawn/spawnShell/rename affecting
        // its own key is still pending).
        try {
          if (handleImmediate(conn, msg)) return;
        } catch (err) {
          if ("id" in msg)
            send(conn, { t: "res", id: msg.id, ok: false, error: String(err) });
          return;
        }
        // Register lifecycle ordering BEFORE scheduling on messageChain so a
        // subsequent input frame in the SAME socket data chunk already sees it.
        const affects = lifecycleAffects(msg);
        let entry: PendingLifecycle | null = null;
        if (affects) {
          entry = { affects };
          conn.pendingLifecycle.add(entry);
        }
        conn.messageChain = conn.messageChain
          .then(async () => {
            try {
              await handleMessage(conn, msg);
            } catch (err) {
              if ("id" in msg)
                send(conn, {
                  t: "res",
                  id: msg.id,
                  ok: false,
                  error: String(err),
                });
            } finally {
              if (entry) conn.pendingLifecycle.delete(entry);
            }
          })
          .catch(() => {});
      });
      // No setEncoding: the decoder reads raw Buffers so length-prefixed frames
      // reassemble byte-exact (multi-byte UTF-8 is never split mid-character).
      socket.on("data", decode);
      // Disconnect detaches this client's subscriptions but does NOT kill the
      // sessions — that's the whole point of the daemon.
      const cleanup = () => {
        for (const key of [...conn.attached.keys()]) detachKey(conn, key);
        connections.delete(socket);
        lastBusyAt = Date.now();
      };
      socket.on("close", cleanup);
      socket.on("error", cleanup);
    });

    srv.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // Another host already owns the address.
        resolve(false);
        return;
      }
      reject(err);
    });

    const listen = () => {
      srv.listen(address, () => {
        server = srv;
        // Periodically self-terminate when fully idle (no sessions, no clients).
        idleTimer = setInterval(checkIdle, 60_000);
        idleTimer.unref?.();
        resolve(true);
      });
    };

    if (!address.startsWith("\\\\")) {
      // POSIX socket file: clear a stale one first.
      fs.unlink(address, () => listen());
    } else {
      listen();
    }
  });
}

export function stopHost(): Promise<void> {
  return new Promise((resolve) => {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (!server) return resolve();
    const srv = server;
    server = null;
    // Destroy any open client sockets first, otherwise srv.close() waits for
    // them to end and never completes.
    for (const sock of connections) sock.destroy();
    connections.clear();
    srv.close(() => resolve());
  });
}

/**
 * Last-resort keep-alive for the Tier-2 daemon.
 *
 * The daemon owns EVERY live agent session in one process, so a single
 * unhandled throw / rejected promise would otherwise crash it and kill them all
 * at once — the largest stability blast-radius in the tree. The hot paths are
 * already guarded at the source (the IPC frame decoder swallows malformed
 * frames, PtySession.fanOut isolates each subscriber, and send() drops a single
 * failing connection), but an exception from some unforeseen async seam must
 * NOT take the process down. Log it and keep serving the surviving sessions.
 *
 * Installed ONLY in the standalone daemon entry point (scripts/pty-host.ts) —
 * never when the host runs in-process under the web server or the test runner,
 * where a process-wide handler would mask real crashes elsewhere.
 */
let guardsInstalled = false;
function onUncaughtException(err: unknown, origin?: string): void {
  console.error(`[pty-host] uncaughtException (kept alive, ${origin}):`, err);
}
function onUnhandledRejection(reason: unknown): void {
  console.error("[pty-host] unhandledRejection (kept alive):", reason);
}

export function installProcessGuards(): void {
  if (guardsInstalled) return;
  guardsInstalled = true;
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);
}

export function uninstallProcessGuards(): void {
  if (!guardsInstalled) return;
  guardsInstalled = false;
  process.removeListener("uncaughtException", onUncaughtException);
  process.removeListener("unhandledRejection", onUnhandledRejection);
}
