/**
 * PtySession — one long-lived agent process under Stoa's own supervision.
 *
 * Replaces what a single tmux session provided:
 *  - a persistent process (survives browser disconnect; killed only explicitly)
 *  - rendered scrollback for status/preview (via a headless xterm VT emulator)
 *  - multi-client attach (a Set of subscribers; output fans out to all)
 *  - input injection (pty.write)
 *
 * The headless Terminal renders the byte stream into a grid so capture() returns
 * the SAME shape of text tmux's `capture-pane -p` did — critical because the
 * status detector matches a spinner line that overwrites itself in place, not an
 * append-only byte log. A (re)connecting client repaints from serialize() (the
 * rendered VT state); a small bounded raw byte buffer is kept only as a fallback
 * for the rare case serialize() throws.
 *
 */

import type { IPty } from "node-pty";
import { execFile } from "child_process";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { isWindows, killTreeArgs } from "../../platform";

/**
 * Max raw bytes retained for client replay. This is only a FALLBACK for when
 * serialize() throws (the addon is the real repaint path) — so keep it small.
 * 64 KiB is plenty for a degraded repaint of recent output without holding a
 * quarter-megabyte of ANSI per session.
 */
const RAW_BUFFER_LIMIT = 64 * 1024;
/**
 * Slack before trimming the raw buffer. We let it grow to 2× the limit and then
 * trim back to 1×, so the trim allocation amortizes to O(1) per byte instead of
 * reallocating ~RAW_BUFFER_LIMIT on EVERY chunk once full (the old hot-path cost).
 */
const RAW_BUFFER_HIGH_WATER = RAW_BUFFER_LIMIT * 2;
/**
 * Scrollback rows the headless emulator keeps for rendered capture(). Status and
 * preview read only the visible screen; the deepest consumer (summarize) reads
 * 500 lines — so 1000 is comfortably enough and ~5× less per-session memory than
 * the old 5000. It also shrinks every serialize() snapshot (repaint payload).
 */
const HEADLESS_SCROLLBACK = 1000;

export type OutputListener = (data: string) => void;
export type ExitListener = (info: { exitCode: number }) => void;

export interface PtySessionInit {
  key: string;
  pty: IPty;
  cwd: string;
  cols: number;
  rows: number;
}

export class PtySession {
  // Mutable so a registry rename keeps it in sync (used by list/listWithActivity).
  key: string;
  readonly cwd: string;
  private readonly pty: IPty;
  private readonly term: Terminal;
  private readonly serializer: SerializeAddon;
  private rawBuffer = "";
  private outputListeners = new Set<OutputListener>();
  private exitListeners = new Set<ExitListener>();
  private _alive = true;
  private _dying = false;
  private _lastActivity: number;
  // Last size actually pushed to the pty. A pty.resize() raises SIGWINCH, which
  // makes a TUI (Claude Code, …) repaint its whole screen — so a resize to the
  // SAME dimensions is pure churn that floods output and buries fresh keystrokes.
  // Android's soft keyboard fires visualViewport `resize` repeatedly while typing
  // (suggestion strip / layout height flutter), each re-sending an identical
  // size; deduping here kills that redraw storm (the "typing lag" on mobile).
  private _size: { cols: number; rows: number };

  constructor(init: PtySessionInit) {
    this.key = init.key;
    this.cwd = init.cwd;
    this.pty = init.pty;
    this._lastActivity = Date.now();
    this._size = { cols: init.cols, rows: init.rows };
    this.term = new Terminal({
      cols: init.cols,
      rows: init.rows,
      scrollback: HEADLESS_SCROLLBACK,
      allowProposedApi: true,
    });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);

    this.pty.onData((data: string) => {
      try {
        this._lastActivity = Date.now();
        // Feed the headless emulator (rendered grid for capture()).
        this.term.write(data);
        // Retain raw bytes for the serialize() fallback, capped. Trim only when we
        // cross the high-water mark (2× limit), back down to the limit — so the
        // O(limit) slice happens at most once per `limit` bytes, not every chunk.
        this.rawBuffer += data;
        if (this.rawBuffer.length > RAW_BUFFER_HIGH_WATER) {
          this.rawBuffer = this.rawBuffer.slice(
            this.rawBuffer.length - RAW_BUFFER_LIMIT
          );
          // The slice cuts at a UTF-16 code-unit boundary; if it landed inside a
          // surrogate pair, drop the orphaned low surrogate so the fallback
          // repaint doesn't begin with a stray U+FFFD.
          const c = this.rawBuffer.charCodeAt(0);
          if (c >= 0xdc00 && c <= 0xdfff)
            this.rawBuffer = this.rawBuffer.slice(1);
        }
        PtySession.fanOut(this.outputListeners, data);
      } catch (err) {
        // A throw from term.write, the buffer trim, or a subscriber must NOT
        // escape the node-pty callback — that would crash the Tier-2 daemon and
        // kill every live session. Log and continue.
        console.error("[pty-session] onData error:", err);
      }
    });

    this.pty.onExit(({ exitCode }) => {
      // node-pty is contracted to fire this once, but a duplicate callback must
      // not fan a second `exit` frame to every viewer: clients toast and offer
      // relaunch on it, so a double exit reads as two process deaths.
      if (!this._alive) return;
      this._alive = false;
      PtySession.fanOut(this.exitListeners, { exitCode });
    });
  }

  /**
   * Fan a value out to a set of subscribers, isolating each call.
   *
   * A throwing subscriber must NOT abort the fan-out to the others, and —
   * critically — must NOT escape the node-pty onData/onExit callback it runs
   * inside. That callback is an async context the Tier-2 pty-host daemon does
   * NOT wrap (only the IPC frame decoder has a try/catch), so an exception
   * thrown here would surface as an uncaughtException and crash the daemon —
   * killing EVERY live agent session at once. Swallow + log per listener so one
   * bad subscriber can't take down the process or starve the other viewers.
   */
  private static fanOut<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of listeners) {
      try {
        listener(value);
      } catch (err) {
        console.error("[pty-session] output/exit listener threw:", err);
      }
    }
  }

  get alive(): boolean {
    return this._alive;
  }

  /** True while the session is being torn down; new attaches should be rejected. */
  get dying(): boolean {
    return this._dying;
  }

  /** Mark the session as dying before the actual kill/exit completes. */
  markDying(): void {
    this._dying = true;
  }

  get lastActivity(): number {
    return this._lastActivity;
  }

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
  }

  get pid(): number {
    return this.pty.pid;
  }

  /** Raw byte history (legacy / fallback). Prefer serialize() for repaint. */
  getRawBuffer(): string {
    return this.rawBuffer;
  }

  /**
   * A clean repaint of the CURRENT screen + scrollback, as escape sequences,
   * produced from the rendered VT state (like tmux redrawing on attach). This
   * reconstructs the exact current screen for a (re)connecting client without
   * replaying the entire raw byte history — avoiding mid-sequence truncation
   * and stale/duplicated frames from a long-running TUI.
   */
  serialize(): string {
    try {
      return this.serializer.serialize();
    } catch {
      // Fall back to raw history if serialization ever fails.
      return this.rawBuffer;
    }
  }

  /**
   * Flush queued headless `term.write` chunks and serialize AT THE EXACT SENTINEL
   * BOUNDARY.
   *
   * `term.write` parses asynchronously on the WriteBuffer queue, while raw
   * `pty.onData` fanOut runs synchronously at arrival. A plain `serialize()` can
   * therefore miss bytes that were already fanned out to live listeners. Passing
   * a callback via `term.write("", cb)` drains everything queued before it, and
   * WriteBuffer invokes `cb()` synchronously BEFORE parsing any chunk queued
   * after it — so serializing inside `cb()` captures exactly the grid state of
   * all `term.write` calls made before this method's `term.write("", cb)` call.
   */
  serializeFlushed(): Promise<string> {
    return new Promise<string>((resolve) => {
      this.term.write("", () => {
        resolve(this.serialize());
      });
    });
  }

  /**
   * Subscribe to live output/exit AND capture a snapshot at the exact raw-fanOut
   * boundary — for callers that create their OWN per-client listener (Tier 1).
   *
   * Subscribes a local buffering listener FIRST (so raw fanOut from this moment
   * onward is captured into `early`), then flushes via `serializeFlushed()`.
   * Every chunk fanned out before this call is in `snapshot` and NOT in `early`;
   * every chunk fanned out during/after the flush went into `early` AND had its
   * `term.write` queued AFTER the sentinel, so it is NOT in `snapshot`. Flushing
   * `early` in FIFO after snapshot therefore delivers every byte exactly once.
   */
  async subscribeWithSnapshot(
    onOutput: OutputListener,
    onExit: (exitCode: number) => void
  ): Promise<{ snapshot: string; unsubscribe: () => void }> {
    let ready = false;
    let active = true;
    const early: Array<
      { kind: "out"; data: string } | { kind: "exit"; code: number }
    > = [];
    const bufferedOnOutput = (data: string) => {
      if (!active) return;
      if (ready) onOutput(data);
      else early.push({ kind: "out", data });
    };
    const bufferedOnExit = ({ exitCode }: { exitCode: number }) => {
      if (!active) return;
      if (ready) onExit(exitCode);
      else early.push({ kind: "exit", code: exitCode });
    };
    const offOutput = this.onOutput(bufferedOnOutput);
    const offExit = this.onExit(bufferedOnExit);

    let snapshot: string;
    try {
      snapshot = await this.serializeFlushed();
    } catch (err) {
      // Flush failed (e.g. headless write watermark exceeded / disposed): remove
      // both listeners and stop buffering so an unreachable closure cannot
      // accumulate `early` chunks forever or leak listeners per failed attach.
      active = false;
      offOutput();
      offExit();
      early.length = 0;
      throw err;
    }

    // Microtask continuation runs before the next pty.onData macrotask; `early`
    // only grows from fanOut, so it cannot grow while we flush it here.
    ready = true;
    for (const e of early) {
      if (e.kind === "out") onOutput(e.data);
      else onExit(e.code);
    }
    early.length = 0;

    return {
      snapshot,
      unsubscribe: () => {
        offOutput();
        offExit();
      },
    };
  }

  /** Write input to the process. */
  write(data: string): void {
    if (this._alive) this.pty.write(data);
  }

  /** Resize the pty (and the headless emulator). */
  resize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    // Skip a no-op resize: re-applying the same size still raises SIGWINCH and
    // triggers a full TUI repaint (see _size). This is the guard that stops the
    // Android typing-lag redraw storm.
    if (cols === this._size.cols && rows === this._size.rows) return;
    try {
      this.term.resize(cols, rows);
      if (this._alive) this.pty.resize(cols, rows);
      this._size = { cols, rows };
    } catch {
      // resize can race with exit; ignore
    }
  }

  // ── Multi-client sizing ────────────────────────────────────────────────
  // With several clients viewing one session, resize the pty to the SMALLEST
  // client (tmux's default window-size policy) so no client sees clipped output.
  private clientSizes = new Map<number, { cols: number; rows: number }>();
  private nextClientId = 1;

  /** Register a viewing client; returns an id to update/remove it. */
  addClient(cols: number, rows: number): number {
    const id = this.nextClientId++;
    this.clientSizes.set(id, { cols, rows });
    this.applyMinSize();
    return id;
  }

  resizeClient(id: number, cols: number, rows: number): void {
    if (!this.clientSizes.has(id)) return;
    this.clientSizes.set(id, { cols, rows });
    this.applyMinSize();
  }

  removeClient(id: number): void {
    if (this.clientSizes.delete(id)) this.applyMinSize();
  }

  private applyMinSize(): void {
    if (this.clientSizes.size === 0) return;
    let cols = Infinity;
    let rows = Infinity;
    for (const s of this.clientSizes.values()) {
      cols = Math.min(cols, s.cols);
      rows = Math.min(rows, s.rows);
    }
    if (Number.isFinite(cols) && Number.isFinite(rows)) this.resize(cols, rows);
  }

  /**
   * Rendered terminal text, matching `tmux capture-pane -p [-S -N]`.
   * @param lines  last N rows of (scrollback+visible); omit for the visible screen only.
   */
  capture(lines?: number): string {
    const buf = this.term.buffer.active;
    const total = buf.length; // scrollback + screen rows
    let start: number;
    let end: number;
    if (lines != null) {
      end = total;
      start = Math.max(0, total - lines);
    } else {
      // Visible screen only.
      start = buf.baseY;
      end = buf.baseY + this.term.rows;
    }
    const out: string[] = [];
    for (let y = start; y < end; y++) {
      const line = buf.getLine(y);
      out.push(line ? line.translateToString(true) : "");
    }
    return out.join("\n");
  }

  /** Subscribe to live output. Returns an unsubscribe function. */
  onOutput(listener: OutputListener): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  /** Subscribe to process exit. Returns an unsubscribe function. */
  onExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Terminate the process. */
  kill(): void {
    this._dying = true;
    if (this._alive) {
      try {
        this.pty.kill();
      } catch {
        // already gone
      }
    }
  }

  waitForExit(timeoutMs = 5000): Promise<boolean> {
    if (!this._alive) return Promise.resolve(true);
    return new Promise((resolve) => {
      let offExit: (() => void) | null = null;
      const timer = setTimeout(() => {
        offExit?.();
        resolve(!this._alive);
      }, timeoutMs);
      timer.unref?.();
      offExit = this.onExit(() => {
        clearTimeout(timer);
        offExit?.();
        resolve(true);
      });
    });
  }

  async killAndWait(timeoutMs = 5000): Promise<boolean> {
    const pid = this.pty.pid;
    this.kill();
    const exited = await this.waitForExit(timeoutMs);
    if (isWindows && pid > 0 && this.processExists(pid)) {
      // node-pty's kill stops only the conpty wrapper (cmd.exe — agent CLIs are
      // `.cmd` shims), orphaning the shim → node → agent child tree. A plain
      // process.kill(pid) on the wrapper has the same gap. Reap the whole tree
      // with `taskkill /T /F`, falling back to a single-process kill if taskkill
      // is missing.
      await this.forceKillTree(pid);
      return this.waitForExit(1000);
    }
    return exited;
  }

  /** Windows-only: tear down the whole pty process tree via `taskkill /T /F`. */
  private forceKillTree(pid: number): Promise<void> {
    return new Promise((resolve) => {
      const argv = killTreeArgs(pid, true);
      const fallback = () => {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      };
      if (!argv) {
        // Defensive: killTreeArgs' null-argv path. Unreachable here (we always
        // pass onWindows=true) but kept for symmetry/safety.
        fallback();
        resolve();
        return;
      }
      execFile(argv[0], argv.slice(1), { windowsHide: true }, (err) => {
        // taskkill not on PATH / failed → degrade to a single-process kill.
        if (err) fallback();
        resolve();
      });
    });
  }

  private processExists(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // ESRCH = no such process (gone). EPERM = the process EXISTS but is owned by
      // another user (common on Windows for a foreign/recycled pid) — treat that as
      // "still exists" rather than misreading it as dead.
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
}
