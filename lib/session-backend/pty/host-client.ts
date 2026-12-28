/**
 * Client for the pty-host daemon (Tier 2).
 *
 * Connects to the host over the local socket and exposes async control ops plus
 * an attach() that streams output. Auto-spawns the daemon (detached) if it isn't
 * running yet. Used by HostTransport (PtyBackend) and server.ts when host mode is on.
 *
 * Hardened for "bulletproof" use as the default Windows backend:
 *  - single-flight connect + ping-validate (the daemon is confirmed serving
 *    before we declare it usable; avoids half-open pipes / connect storms),
 *  - request() retries once across a dropped socket,
 *  - input/resize wait for (re)connection before writing,
 *  - active subscriptions are automatically re-attached (and repainted) after a
 *    socket reconnect, so a transient daemon-socket drop is invisible.
 */

import net from "net";
import { spawn } from "child_process";
import path from "path";
import { pathToFileURL } from "url";
import {
  hostAddress,
  encode,
  createDecoder,
  ptyHostCompatibilityError,
  type ClientMessage,
  type HostMessage,
  type SpawnSpecMsg,
} from "./protocol";
import { isValidTerminalSize } from "../../terminal-dimensions";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

/** Distributive Omit so the discriminated union keeps its per-variant fields. */
type DistributiveOmit<T, K extends keyof T> = T extends unknown
  ? Omit<T, K>
  : never;
type ClientRequest = DistributiveOmit<
  Extract<ClientMessage, { id: number }>,
  "id"
>;

export interface AttachResult {
  snapshot: string;
  detach: () => void;
}

const CONNECT_ATTEMPTS = 40;
const CONNECT_RETRY_MS = 100;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * A reachable daemon that speaks an incompatible protocol may still own live
 * sessions. Unlike an unreachable daemon, it must never trigger Tier-1
 * fallback because doing so would create a second process-ownership domain.
 */
export class PtyHostCompatibilityError extends Error {
  constructor(reason: string) {
    super(`incompatible pty-host daemon: ${reason}`);
    this.name = "PtyHostCompatibilityError";
  }
}

export function ptyHostFailureAllowsTier1Fallback(error: unknown): boolean {
  return !(error instanceof PtyHostCompatibilityError);
}

export class HostClient {
  private socket: net.Socket | null = null;
  /** The exact socket that completed the protocol handshake. */
  private negotiatedSocket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private outputListeners = new Map<string, Set<(data: string) => void>>();
  private exitListeners = new Map<string, Set<(code: number) => void>>();
  // Per-key count of NON-observer (sizing) attaches, so resubscribeAll can
  // re-send the right observer flag after a reconnect (else an observer-only
  // key would silently re-register as a sizing client on the daemon).
  private sizingCounts = new Map<string, number>();
  // Last committed valid NON-observer viewport size per key, so a daemon-socket
  // reconnect can re-attach at the browser's real dimensions instead of
  // registering at the pty's current size (which can wrongly shrink the pty via
  // applyMinSize). Written only on attach success (when no newer resize won) or
  // on valid resize — never by observers, invalid sizes, or failed attaches.
  private lastSize = new Map<string, { cols: number; rows: number }>();
  // Per-key sequence number of valid non-observer resizes. In-flight attaches
  // capture it at start and skip committing their own size on success if a
  // resize happened in the meantime (the newer resize already set lastSize).
  private resizeSeq = new Map<string, number>();
  // Per-key count of attaches whose request is IN FLIGHT. Maintained under the
  // CURRENT key (moved by rename()) and cleaned up in attach's finally using
  // keyRef.key so a rename mid-attach can never leak a stale count.
  private attachingKeys = new Map<string, number>();
  private spawnedThisCycle = false;
  // Mutable key refs for active attaches. rename() updates these so detach()
  // always targets the current key for sizing and daemon-detach.
  private attachKeyRefs = new Set<{ key: string }>();

  /** Whether the daemon should treat this key's (re)attach as observer-only. */
  private observerForKey(key: string): boolean {
    return (this.sizingCounts.get(key) ?? 0) === 0;
  }
  private decSizing(key: string): void {
    const n = (this.sizingCounts.get(key) ?? 0) - 1;
    if (n <= 0) this.sizingCounts.delete(key);
    else this.sizingCounts.set(key, n);
  }

  /** Deliver data to all current listeners of key, isolating callback throws. */
  private emitOutput(key: string, data: string): void {
    const set = this.outputListeners.get(key);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(data);
      } catch {
        // One viewer's callback must never starve sibling viewers or corrupt
        // request/connection state.
      }
    }
  }

  private route(msg: HostMessage) {
    if (msg.t === "res") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      try {
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(msg.error));
      } catch {
        // Never let a response handler throw escape into the socket decoder loop.
      }
    } else if (msg.t === "output") {
      this.emitOutput(msg.key, msg.data);
    } else if (msg.t === "exit") {
      const set = this.exitListeners.get(msg.key);
      if (!set) return;
      for (const cb of [...set]) {
        try {
          cb(msg.code);
        } catch {
          // Isolate exit callback errors from other viewers and connection state.
        }
      }
    }
  }

  private connectOnce(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const s = net.connect(hostAddress());
      // No setEncoding: read raw Buffers so the length-prefixed decoder can
      // reassemble frames byte-exact (see protocol.ts framing notes).
      const onError = (err: Error) => {
        s.removeAllListeners();
        s.destroy();
        reject(err);
      };
      s.once("error", onError);
      s.once("connect", () => {
        s.removeListener("error", onError);
        resolve(s);
      });
    });
  }

  /** Spawn the daemon as a detached process that outlives this one. */
  private spawnHost() {
    if (this.spawnedThisCycle) return;
    this.spawnedThisCycle = true;
    const root = path.join(__dirname, "..", "..", "..");
    const script = path.join(root, "scripts", "pty-host.ts");
    const tsxDist = path.join(root, "node_modules", "tsx", "dist");
    // Launch the daemon through tsx's loader directly. Using the tsx CLI adds a
    // second node process which can open a visible console window on Windows.
    const child = spawn(
      process.execPath,
      [
        "--require",
        path.join(tsxDist, "preflight.cjs"),
        "--import",
        pathToFileURL(path.join(tsxDist, "loader.mjs")).href,
        script,
      ],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }
    );
    child.unref();
  }

  private wireSocket(s: net.Socket): void {
    this.socket = s;
    this.negotiatedSocket = null;
    const decode = createDecoder<HostMessage>((m) => this.route(m));
    s.on("data", (chunk: Buffer) => {
      // Ignore frames on a superseded or torn-down socket (error path clears
      // this.socket before close): late pre-drop bytes must never paint over a
      // resubscribed screen on the replacement socket.
      if (this.socket !== s) return;
      decode(chunk);
    });
    // A late socket error (e.g. half-open pipe) must be handled or Node throws
    // an uncaught exception and crashes the process. Treat it like a close.
    s.on("error", () => {
      if (this.socket === s) {
        this.socket = null;
        this.negotiatedSocket = null;
        for (const [, pending] of this.pending) {
          pending.reject(new Error("host closed"));
        }
        this.pending.clear();
      }
    });
    s.on("close", () => {
      // A superseded socket can close after its replacement has negotiated.
      // Never let that stale close reject requests belonging to the new socket.
      if (this.socket !== s) return;
      this.socket = null;
      this.negotiatedSocket = null;
      // Fail in-flight requests so request()'s retry can reconnect.
      for (const [, p] of this.pending) p.reject(new Error("host closed"));
      this.pending.clear();
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (
      this.socket &&
      !this.socket.destroyed &&
      this.negotiatedSocket === this.socket
    )
      return;

    const hadSubscriptions = this.outputListeners.size > 0;

    // Single-flight the entire connect → ping → resubscribe sequence so multiple
    // concurrent callers don't all run redundant pings/resubscribes against the
    // same fresh socket.
    this.connecting = (async () => {
      this.spawnedThisCycle = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
        try {
          const s = await this.connectOnce();
          this.wireSocket(s);
          break;
        } catch (err) {
          lastErr = err as Error;
          // Spawn the daemon once per connect cycle, then keep retrying.
          if (attempt === 0) this.spawnHost();
          await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
        }
      }
      if (!this.socket || this.socket.destroyed) {
        throw lastErr ?? new Error("could not connect to pty host");
      }

      // Validate the wire contract version. A daemon can survive a Stoa upgrade,
      // so a successful TCP/pipe connect alone is insufficient: an older daemon
      // speaks an obsolete spawn/attach contract and may own live sessions.
      try {
        await this.negotiateRaw();
        this.negotiatedSocket = this.socket;
      } catch (err) {
        this.socket?.destroy();
        this.socket = null;
        this.negotiatedSocket = null;
        // Once a peer accepted our socket, an ownership domain may exist behind
        // it even when it ignores, rejects, or closes during negotiation. Every
        // post-connect handshake failure therefore fails closed as incompatible;
        // Tier 1 is safe only when no daemon accepted a connection at all.
        if (err instanceof PtyHostCompatibilityError) throw err;
        const reason =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "protocol handshake failed";
        throw new PtyHostCompatibilityError(reason);
      }

      // If we reconnected while holding live subscriptions, re-attach them so
      // output resumes and the screen repaints — a transient socket drop is then
      // invisible to the browser.
      if (hadSubscriptions) await this.resubscribeAll();
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  /** Low-level handshake that does not recurse through ensureConnected. */
  private negotiateRaw(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error("not connected"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("ping timeout"));
      }, 2000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          const reason = ptyHostCompatibilityError(value);
          if (reason) {
            reject(new PtyHostCompatibilityError(reason));
          } else {
            resolve();
          }
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket.write(encode({ t: "ping", id }));
    });
  }

  /** Re-send attach for every subscribed key and repaint from the snapshot. */
  private async resubscribeAll(): Promise<void> {
    for (const key of [...this.outputListeners.keys()]) {
      // Do NOT skip keys that have an attach in flight: established local viewers
      // on that key still have pre-drop screens and must be repainted with
      // reset+snapshot on this reconnect. The push goes through outputListeners
      // (the per-attach gated wrappers), so only established listeners whose
      // attach `res` already arrived (gate open) receive RIS+snapshot here; an
      // overlapping in-flight attach has its gate closed, ignores this replay,
      // and gets its own fresh snapshot from its own (retried) request. Daemon
      // attach is idempotent per key on a connection (it reuses the existing
      // output/exit subscription and sizing slot).
      try {
        const size = this.lastSize.get(key);
        await this.requestNoRetry<{ snapshot: string }>(
          {
            t: "attach",
            key,
            observer: this.observerForKey(key),
            cols: size?.cols,
            rows: size?.rows,
          },
          (res) => {
            // Prefix a full terminal reset (RIS) so the replayed snapshot REPLACES
            // the client's buffer rather than layering — pushed SYNCHRONOUSLY in
            // route(res) BEFORE any subsequent `output` frames in the same socket
            // chunk are delivered to listeners (an await continuation would push
            // RIS+snapshot after C1/C2 and erase them). Emit RIS even when the
            // snapshot is "" so stale pre-drop screen state is still cleared.
            const snap = res?.snapshot ?? "";
            this.emitOutput(key, `\x1bc${snap}`);
          }
        );
      } catch {
        // Session is gone on the daemon (e.g. daemon itself restarted); the
        // caller (server.ts) will respawn on the next browser attach.
      }
    }
  }

  private requestNoRetry<T>(
    msg: ClientRequest,
    onResolved?: (value: T) => void
  ): Promise<T> {
    const id = this.nextId++;
    const full = { ...msg, id } as ClientMessage;
    return new Promise<T>((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error("not connected"));
        return;
      }
      // Bound every request so a wedged daemon can't hang the caller forever.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("host request timeout"));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          // Must ALWAYS settle this request, even if onResolved (or a listener it
          // calls) throws: throwing out of this wrapper would leave the promise
          // pending forever with its timer cancelled and pending entry removed,
          // wedging the single-flight `connecting` promise and all future callers.
          try {
            // Runs synchronously in `route()` with the response value before
            // subsequent frames in the same socket chunk are dispatched and before
            // await continuations resume.
            onResolved?.(v as T);
          } catch (err) {
            reject(err);
            return;
          }
          (resolve as (x: unknown) => void)(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.socket.write(encode(full));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  private async request<T>(
    msg: ClientRequest,
    onResolved?: (value: T) => void
  ): Promise<T> {
    await this.ensureConnected();
    try {
      return await this.requestNoRetry<T>(msg, onResolved);
    } catch (err) {
      // One transparent retry across a dropped socket / daemon restart.
      if (
        (err as Error).message === "host closed" ||
        (err as Error).message === "not connected"
      ) {
        await this.ensureConnected();
        return this.requestNoRetry<T>(msg, onResolved);
      }
      throw err;
    }
  }

  private fireAndForget(msg: ClientMessage): void {
    // Truly fire-and-forget: a dropped input/resize/detach is non-fatal. Swallow
    // the rejection HERE — ensureConnected() can reject (daemon unreachable, or a
    // socket torn down mid-flight), and an unhandled rejection escaping a `void`
    // caller can crash the whole process under Node's default throw mode.
    void this.ensureConnected()
      .then(() => {
        this.socket?.write(encode(msg));
      })
      .catch(() => {
        // best-effort; the next attach/reconnect re-syncs daemon state
      });
  }

  /** Connect + validate the daemon is reachable. Throws if it can't be reached. */
  async ensureReady(): Promise<void> {
    await this.ensureConnected();
  }

  async spawn(key: string, spec: SpawnSpecMsg): Promise<void> {
    await this.request<void>({ t: "spawn", key, spec });
  }

  async spawnShell(
    key: string,
    cwd: string,
    cols?: number,
    rows?: number
  ): Promise<void> {
    await this.request<void>({ t: "spawnShell", key, cwd, cols, rows });
  }

  async attach(
    key: string,
    onOutput: (data: string) => void,
    onExit: (code: number) => void,
    observer = false,
    cols?: number,
    rows?: number
  ): Promise<AttachResult> {
    let outSet = this.outputListeners.get(key);
    if (!outSet) this.outputListeners.set(key, (outSet = new Set()));
    let exitSet = this.exitListeners.get(key);
    if (!exitSet) this.exitListeners.set(key, (exitSet = new Set()));
    // Gate on this attach's `res` having been received: the daemon serializes the
    // snapshot and writes `res` synchronously, so any `output` routed BEFORE this
    // attach's `res` is already represented in the returned snapshot. Delivering
    // it here would duplicate it once the caller replays post-snapshot output.
    // Post-`res` `output` frames (even in the same socket chunk) pass straight to
    // the caller (AttachSession still buffers them until reset+snapshot is sent).
    let resReceived = false;
    const gatedOnOutput = (data: string) => {
      if (resReceived) onOutput(data);
    };
    outSet.add(gatedOnOutput);
    exitSet.add(onExit);
    if (!observer)
      this.sizingCounts.set(key, (this.sizingCounts.get(key) ?? 0) + 1);

    // Capture the key this attach is bound under. If a rename() happens later,
    // the detach must decrement the sizing count under the CURRENT key, not the
    // original one — otherwise the count leaks on the new key. Declared OUTSIDE
    // the try so the catch can drop it on a failed attach.
    const keyRef = { key };
    this.attachKeyRefs.add(keyRef);
    // Only valid non-observer attach dims may be cached (and only AFTER the
    // attach succeeds). Observers and invalid/partial pairs never touch the
    // sizing replay cache or send sizing dims to the daemon. Capture the resize
    // sequence now so a newer valid resize during the attach always wins.
    const validAttachSize = !observer && isValidTerminalSize(cols, rows);
    const attachCols = validAttachSize ? cols : undefined;
    const attachRows = validAttachSize ? rows : undefined;
    const attemptedSize =
      attachCols !== undefined && attachRows !== undefined
        ? { cols: attachCols, rows: attachRows }
        : undefined;
    const startResizeSeq = this.resizeSeq.get(key) ?? 0;

    // Mark this attach in flight so a (re)connect DURING the request below doesn't
    // resubscribe the same key (the request itself re-establishes it). Cleared in
    // the finally regardless of success/failure.
    this.attachingKeys.set(key, (this.attachingKeys.get(key) ?? 0) + 1);

    try {
      const res = await this.request<{ snapshot: string }>(
        {
          t: "attach",
          key,
          observer,
          cols: attachCols,
          rows: attachRows,
        },
        () => {
          resReceived = true;
          // Commit on success in completion order, unless a valid resize arrived
          // after this attach started (that resize already set lastSize and wins
          // on the daemon too). Runs synchronously in route() on `res`, before
          // rename's continuation microtask could move maps — keyRef.key matches
          // the map location for both lastSize and resizeSeq here.
          const commitKey = keyRef.key;
          if (
            attemptedSize &&
            (this.resizeSeq.get(commitKey) ?? 0) === startResizeSeq
          ) {
            this.lastSize.set(commitKey, attemptedSize);
          }
        }
      );
      const detach = () => {
        this.attachKeyRefs.delete(keyRef);
        const k = keyRef.key;
        outSet.delete(gatedOnOutput);
        exitSet.delete(onExit);
        if (!observer) this.decSizing(k);
        const lastOutput = outSet.size === 0;
        const lastExit = exitSet.size === 0;
        // Clean up under the CURRENT key so a rename before detach doesn't leak
        // an empty listener set in the maps.
        if (lastOutput && this.outputListeners.get(k) === outSet)
          this.outputListeners.delete(k);
        if (lastExit && this.exitListeners.get(k) === exitSet)
          this.exitListeners.delete(k);
        if (lastOutput) {
          this.lastSize.delete(k);
          this.resizeSeq.delete(k);
        }
        // Only tell the daemon to detach when the LAST local listener for this
        // key is gone. All browser sockets share one daemon connection with a
        // single slot per key, so an unconditional detach here would tear down
        // the shared subscription and freeze any OTHER tab still watching the
        // same session (e.g. a worker open full-screen AND observed).
        if (lastOutput) void this.fireAndForget({ t: "detach", key: k });
      };
      return { snapshot: res?.snapshot ?? "", detach };
    } catch (err) {
      // Roll back listener registration if the attach failed (after any retry).
      // Use keyRef.key — rename() may have moved the maps and re-keyed this ref
      // while the request was in flight; cleaning up under the stale closure key
      // would leak attachingKeys/sizing/listeners on the new key.
      const k = keyRef.key;
      this.attachKeyRefs.delete(keyRef);
      outSet.delete(gatedOnOutput);
      exitSet.delete(onExit);
      if (!observer) this.decSizing(k);
      const lastOutput = outSet.size === 0;
      const lastExit = exitSet.size === 0;
      if (lastOutput && this.outputListeners.get(k) === outSet)
        this.outputListeners.delete(k);
      if (lastExit && this.exitListeners.get(k) === exitSet)
        this.exitListeners.delete(k);
      // Failed attach NEVER alters the committed sizing cache — a surviving
      // viewer's committed size (and any newer resize, which the daemon may
      // already have applied to the shared slot) stays intact. Clean sizing
      // bookkeeping only when no local listeners remain.
      if (lastOutput) {
        this.lastSize.delete(k);
        this.resizeSeq.delete(k);
      }
      // If this attach was the last local listener for the key, detach the
      // daemon subscription too: on a timeout the daemon's serializeFlushed()
      // may still finish later and register a sizing client + output sub for a
      // caller that no longer exists. Writing synchronously on the CURRENT open
      // socket (never reconnecting just to detach — a closed socket's subs are
      // already cleaned daemon-side, and reconnecting could race a fresh attach
      // from another viewer) queues detach after attach on the daemon's
      // messageChain so even a late flush completion is cleaned up. Never sent
      // when other local listeners still share the subscription.
      if (lastOutput && this.socket && !this.socket.destroyed) {
        try {
          this.socket.write(encode({ t: "detach", key: k }));
        } catch {
          // Best-effort cleanup; socket failure cleans up daemon-side on close.
        }
      }
      throw err;
    } finally {
      // Clear the in-flight mark (whether the attach succeeded or failed) under
      // the CURRENT key (rename may have moved attachingKeys to newKey).
      const k = keyRef.key;
      const n = (this.attachingKeys.get(k) ?? 1) - 1;
      if (n <= 0) this.attachingKeys.delete(k);
      else this.attachingKeys.set(k, n);
    }
  }

  input(key: string, data: string): void {
    void this.fireAndForget({ t: "input", key, data });
  }

  resize(key: string, cols: number, rows: number): void {
    if (!isValidTerminalSize(cols, rows)) return;
    if (!this.observerForKey(key)) {
      this.resizeSeq.set(key, (this.resizeSeq.get(key) ?? 0) + 1);
      this.lastSize.set(key, { cols, rows });
    }
    void this.fireAndForget({ t: "resize", key, cols, rows });
  }

  async kill(key: string): Promise<void> {
    await this.request<void>({ t: "kill", key });
  }

  async rename(oldKey: string, newKey: string): Promise<void> {
    await this.request<void>({ t: "rename", oldKey, newKey });
    // Re-key local subscription bookkeeping so a post-rename reconnect
    // resubscribes under the NEW key (and keeps the right observer/sizing flag).
    const move = <V>(m: Map<string, V>) => {
      const v = m.get(oldKey);
      if (v !== undefined) {
        m.delete(oldKey);
        m.set(newKey, v);
      }
    };
    move(this.outputListeners);
    move(this.exitListeners);
    move(this.sizingCounts);
    move(this.lastSize);
    move(this.resizeSeq);
    move(this.attachingKeys); // keep the in-flight-attach mark under the new key
    // Update the detach closures of any in-flight attaches so they use the new
    // key for sizing and daemon detach.
    for (const ref of this.attachKeyRefs) {
      if (ref.key === oldKey) ref.key = newKey;
    }
  }

  async capture(key: string, lines?: number): Promise<string> {
    return (await this.request<string>({ t: "capture", key, lines })) ?? "";
  }

  async exists(key: string): Promise<boolean> {
    return (await this.request<boolean>({ t: "exists", key })) ?? false;
  }

  async list(): Promise<string[]> {
    return (await this.request<string[]>({ t: "list" })) ?? [];
  }

  async listActivity(): Promise<
    Array<{ name: string; activity: number | null }>
  > {
    return (await this.request({ t: "listActivity" })) ?? [];
  }

  async panePath(key: string): Promise<string | null> {
    return (await this.request<string | null>({ t: "panePath", key })) ?? null;
  }

  async pid(key: string): Promise<number | null> {
    return (await this.request<number | null>({ t: "pid", key })) ?? null;
  }

  close(): void {
    const current = this.socket;
    this.socket = null;
    this.negotiatedSocket = null;
    current?.destroy();
    // Because the close event is asynchronous, it now sees a superseded socket
    // and intentionally does nothing. Explicit shutdown still owns requests
    // issued through the current socket and must settle them immediately.
    for (const [, pending] of this.pending) {
      pending.reject(new Error("host closed"));
    }
    this.pending.clear();
  }
}

let client: HostClient | null = null;

export function getHostClient(): HostClient {
  if (!client) client = new HostClient();
  return client;
}
