import type { AttachHandle, AttachSpawn, PtyTransport } from "./transport";
import {
  isValidTerminalDimension,
  isValidTerminalSize,
} from "../../terminal-dimensions";

/** Where a client attachment forwards pty events (a WebSocket, in production). */
export interface AttachSink {
  output(data: string): void;
  exit(code: number): void;
  error(message: string): void;
  /** Clear the client's screen+scrollback right before a snapshot replay, so the
   *  snapshot REPLACES rather than layers (prevents duplicated scrollback when a
   *  reconnect re-attaches over existing content). */
  reset(): void;
  /** Fail-safe teardown on an unrecoverable stream desync (e.g. attach backlog
   *  overflow): close the socket so the client reconnects and repaints from a
   *  fresh snapshot instead of continuing on a corrupted VT stream. */
  close?(): void;
}

/** Synchronous because the production fence is a local SQLite lookup. Checking
 * on both sides of attachStream closes a delete-vs-respawn race without adding
 * another async gap around the process creation. */
export type AttachFence = (key: string) => boolean;

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** Upper bound on live output buffered per in-flight attach before snapshot.
 * Beyond this we fail closed + close the socket (fresh snapshot on reconnect)
 * rather than dropping bytes and corrupting the VT byte stream. */
const MAX_PENDING_ATTACH_BYTES = 4 * 1024 * 1024;

function attachErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const message = raw.trim().replace(/^(Error:\s*)+/, "");
  if (/^Working directory does not exist:/i.test(message)) return message;
  // A missing agent CLI is actionable as-is — naming the binary is the point.
  if (message.startsWith('Agent CLI "')) return message;
  if (/no such session/i.test(message)) return "Session is no longer running";
  if (/host closed|socket|ECONN|connection/i.test(message))
    return "Session backend disconnected";
  return "Failed to attach session";
}

/**
 * Per-client attach state machine shared by every pty terminal socket.
 *
 * `attach()` is async (it awaits `transport.attachStream`), and a single client
 * sends MORE THAN ONE attach per (re)connect — the Pane's `onConnected` handler
 * plus the connection hook's own re-attach. When two attaches overlap, the older
 * one's `await` resolves AFTER the newer one has already run, so the naive
 * "detach the previous handle, then overwrite it" approach leaks: at the moment
 * the second attach runs, the first handle is still null (its await hasn't
 * assigned it), so nothing is detached; then both handles end up subscribed and
 * every byte fans out twice — the doubled echo/output, the stranded "Working"
 * line, the 3× warnings.
 *
 * A monotonic sequence number guards each await: an attach only keeps its handle
 * if it is still the newest attach when `attachStream` resolves; otherwise it
 * detaches the just-created handle instead of leaking it. `detach()` bumps the
 * sequence too, so an attach that resolves after the socket closed cleans itself
 * up rather than streaming into a dead sink. This class is the single seam where
 * attach ordering is enforced; `server.ts` is just the WebSocket wiring.
 */
export class AttachSession {
  private currentKey: string | null = null;
  private handle: AttachHandle | null = null;
  private lastSize = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
  private attachSeq = 0;
  // Read-only observer (mini-terminal preview): ignores input + resize so it
  // never writes to or shrinks the session it's watching.
  private observer = false;

  constructor(
    private readonly transport: PtyTransport,
    private readonly sink: AttachSink,
    private readonly isFenced: AttachFence = () => false
  ) {}

  private fenceActive(key: string): boolean {
    try {
      return this.isFenced(key);
    } catch (error) {
      // The DB fence is authoritative. If it cannot be read, fail closed rather
      // than create a process whose ownership may already have been deleted.
      console.error("pty session-deletion fence check failed:", error);
      return true;
    }
  }

  /** The session this client is currently bound to (drives write/command). */
  get key(): string | null {
    return this.currentKey;
  }

  async attach(
    key: string,
    spawn?: AttachSpawn,
    observer = false,
    cols?: number,
    rows?: number
  ): Promise<void> {
    const seq = ++this.attachSeq;
    // Detach any FULLY-established prior handle synchronously; the seq guard
    // below covers a prior attach that is still in flight.
    this.handle?.detach();
    this.handle = null;
    this.currentKey = key;
    this.observer = observer;
    if (isValidTerminalDimension(cols) && isValidTerminalDimension(rows)) {
      this.lastSize = { cols, rows };
    }
    const sizeAtStart = this.lastSize;

    // Live subscriptions (e.g. HostClient) deliver onOutput BEFORE attachStream's
    // promise resolves. Forwarding those straight to the socket puts live bytes
    // on the wire BEFORE `reset` + `snapshot` — and the subsequent `reset` wipes
    // them, replacing newer screen state with an older snapshot. Buffer them for
    // this attach attempt and replay them atomically AFTER the snapshot, in one
    // synchronous block so no live byte can interleave between snapshot and flush.
    type AttachPhase = "attaching" | "live" | "closed";
    let phase: AttachPhase = "attaching";
    const pendingChunks: string[] = [];
    let pendingBytes = 0;
    let overflowed = false;
    let pendingExit: number | null = null;

    try {
      if (this.fenceActive(key)) {
        phase = "closed";
        if (seq === this.attachSeq) {
          this.currentKey = null;
          this.sink.error("Session deletion is in progress");
        }
        return;
      }
      const h = await this.transport.attachStream({
        key,
        spawn,
        observer,
        cols: this.lastSize.cols,
        rows: this.lastSize.rows,
        // Stream only while this attach is the newest one. A superseded handle
        // is detached below, but guard here too in case a byte races detach.
        onOutput: (data) => {
          if (seq !== this.attachSeq || phase === "closed") return;
          if (phase === "live") {
            this.sink.output(data);
            return;
          }
          if (overflowed) return; // failing closed below — stop accumulating
          pendingChunks.push(data);
          pendingBytes += data.length;
          if (pendingBytes > MAX_PENDING_ATTACH_BYTES) {
            // Dropping oldest bytes and later replaying a suffix would leave a
            // mid-sequence head cut off and silently corrupt the VT state. Mark
            // overflowed; once attach settles we fail closed + close the socket
            // so the client reconnects and gets a complete fresh snapshot.
            overflowed = true;
            pendingChunks.length = 0;
            pendingBytes = 0;
          }
        },
        onExit: (code) => {
          if (seq !== this.attachSeq || phase === "closed") return;
          if (phase === "live") this.sink.exit(code);
          else pendingExit = code;
        },
      });
      if (seq !== this.attachSeq) {
        // A newer attach (or a detach) started while we awaited — don't leak
        // this subscription, or its onOutput would double every byte.
        phase = "closed";
        h.detach();
        return;
      }
      // A delete may publish its durable fence after the pre-check, kill the old
      // process, and then race this create-if-missing attach. Tear down the newly
      // attached process before exposing its snapshot. Completed deletions retain
      // the backend-key tombstone, so a stale websocket cannot recreate it later.
      if (this.fenceActive(key)) {
        phase = "closed";
        h.detach();
        this.currentKey = null;
        try {
          await this.transport.kill(key);
          this.sink.error("Session deletion is in progress");
        } catch (error) {
          console.error("pty deletion-race cleanup failed:", error);
          this.sink.error("Session deletion cleanup failed");
        }
        return;
      }
      if (overflowed) {
        phase = "closed";
        h.detach();
        this.currentKey = null;
        // Close ONLY — never sink.error here: browser onError sets sessionEnded /
        // endedRef, which would suppress auto-reconnect. A bare socket close
        // triggers normal WS backoff reconnect and a fresh snapshot repaint.
        this.sink.close?.();
        return;
      }
      this.handle = h;
      // A resize that arrived while this.handle was still null only updated
      // lastSize — apply it now so the pty isn't left at the pre-attach size.
      if (!observer && this.lastSize !== sizeAtStart) {
        this.handle.resize(this.lastSize.cols, this.lastSize.rows);
      }
      phase = "live";
      // Reset THEN replay, atomically from the server's side: the snapshot
      // always replaces the client's buffer, so a reconnect can't layer a
      // second copy of the scrollback on top of stale/raced output. Reset even
      // when snapshot === "" — a blank or just-cleared screen serializes to the
      // empty string and must still wipe stale pre-clear client content.
      this.sink.reset();
      if (h.snapshot) this.sink.output(h.snapshot);
      for (const chunk of pendingChunks) this.sink.output(chunk);
      pendingChunks.length = 0;
      pendingBytes = 0;
      if (pendingExit !== null) {
        this.sink.exit(pendingExit);
        pendingExit = null;
      }
    } catch (err) {
      phase = "closed";
      if (seq === this.attachSeq) {
        console.error("pty attach failed:", err);
        this.sink.error(attachErrorMessage(err));
      }
    }
  }

  /** Forward raw bytes (input) to the bound session (no-op for observers). */
  write(data: string): void {
    if (this.observer) return;
    if (this.currentKey) this.transport.write(this.currentKey, data);
  }

  resize(cols: number, rows: number): void {
    if (this.observer) return; // observers never resize the watched session
    if (!isValidTerminalSize(cols, rows)) return;
    this.lastSize = { cols, rows };
    this.handle?.resize(cols, rows);
  }

  /** Disconnect this client; leaves the session running. Supersedes any
   * in-flight attach so it can't stream into a closed sink. */
  detach(): void {
    this.attachSeq++;
    this.handle?.detach();
    this.handle = null;
  }
}
