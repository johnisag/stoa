import { expect, type Page } from "@playwright/test";

interface RawWsRecord {
  id: number;
  url: string;
  closed: boolean;
  opened: boolean;
  sent: string[];
  received: string[];
  /**
   * Non-string (ArrayBuffer/Blob) messages received. Counted, not dropped: the
   * terminal protocol is JSON text only, and a silent `typeof === "string"`
   * filter would let a binary frame pass the suite unnoticed.
   */
  binaryReceived: number;
}

export interface TerminalSocketSummary {
  wsId: number;
  url: string;
  closed: boolean;
  attachKeys: string[];
  sentInputs: string[];
  receivedText: string;
}

/**
 * Self-contained browser init script source passed via
 * `context.addInitScript({ content: WEBSOCKET_CAPTURE_INIT_SCRIPT })`.
 * Plain JS source string avoids transpiler `.toString()` helpers (e.g. esbuild
 * `__name`) leaking into serialized function bodies. A Proxy over the native
 * WebSocket constructor keeps statics (`OPEN`, etc.) and `instanceof` intact
 * while recording every socket's sent/received string frames and close state.
 */
export const WEBSOCKET_CAPTURE_INIT_SCRIPT = `
(() => {
  const OriginalWebSocket = window.WebSocket;
  const records = [];
  const byInstance = new WeakMap();
  let nextId = 1;
  window.__stoaE2eWsRecords = records;

  const Wrapped = new Proxy(OriginalWebSocket, {
    construct(target, args) {
      const ws = args.length > 1
        ? new target(args[0], args[1])
        : new target(args[0]);
      const rec = {
        id: nextId++,
        url: String(args[0]),
        closed: false,
        opened: false,
        sent: [],
        received: [],
        binaryReceived: 0
      };
      records.push(rec);
      byInstance.set(ws, rec);
      ws.addEventListener("open", () => { rec.opened = true; });
      ws.addEventListener("close", () => { rec.closed = true; });
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") rec.received.push(ev.data);
        else rec.binaryReceived++;
      });
      const nativeSend = ws.send.bind(ws);
      Object.defineProperty(ws, "send", {
        value: (data) => {
          if (typeof data === "string") {
            rec.sent.push(data);
          } else if (data instanceof ArrayBuffer) {
            rec.sent.push(new TextDecoder().decode(data));
          }
          return nativeSend(data);
        },
        configurable: true,
        writable: true
      });
      return ws;
    }
  });

  window.WebSocket = Wrapped;
})();
`;

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Node-side accessor over the per-page WebSocket capture log. */
export class WsCapture {
  constructor(private readonly page: Page) {}

  async rawRecords(): Promise<RawWsRecord[]> {
    return this.page.evaluate(() => {
      const recs = (window as unknown as Record<string, unknown>)
        .__stoaE2eWsRecords;
      return Array.isArray(recs) ? (recs as RawWsRecord[]) : [];
    });
  }

  /**
   * Parsed INCOMING frames on one socket, in arrival order. Frames that are not
   * JSON objects appear as `{ type: "__unparsed" }` so ordering stays intact.
   */
  async incomingFrames(wsId: number): Promise<Array<Record<string, unknown>>> {
    const all = await this.rawRecords();
    const rec = all.find((r) => r.id === wsId);
    if (!rec) return [];
    return rec.received.map(
      (raw) => parseJsonSafe(raw) ?? { type: "__unparsed" }
    );
  }

  /**
   * Non-text frames received on sockets whose URL contains `urlIncludes`
   * (the Stoa protocol is JSON text only). Scoped deliberately: in development
   * Next.js opens its own HMR websocket, which legitimately carries binary
   * frames and must not be counted against Stoa's contract.
   */
  async binaryFramesReceived(urlIncludes = "/ws/"): Promise<number> {
    const all = await this.rawRecords();
    return all
      .filter((rec) => rec.url.includes(urlIncludes))
      .reduce((sum, rec) => sum + (rec.binaryReceived || 0), 0);
  }

  /** Every socket URL the page opened (used to prove the scope above). */
  async socketUrls(): Promise<string[]> {
    const all = await this.rawRecords();
    return all.map((rec) => rec.url);
  }

  async socketSummaries(): Promise<TerminalSocketSummary[]> {
    const all = await this.rawRecords();
    const out: TerminalSocketSummary[] = [];
    for (const rec of all) {
      if (!rec.url.includes("/ws/terminal")) continue;
      const attachKeys: string[] = [];
      const sentInputs: string[] = [];
      for (const frame of rec.sent) {
        const msg = parseJsonSafe(frame);
        if (!msg) continue;
        if (msg.type === "attach" && typeof msg.key === "string") {
          attachKeys.push(msg.key);
        } else if (msg.type === "input" && typeof msg.data === "string") {
          sentInputs.push(msg.data);
        }
      }
      out.push({
        wsId: rec.id,
        url: rec.url,
        closed: rec.closed,
        attachKeys,
        sentInputs,
        receivedText: rec.received.join(""),
      });
    }
    return out;
  }

  async socketsForKey(key: string): Promise<TerminalSocketSummary[]> {
    const all = await this.socketSummaries();
    return all.filter((s) => s.attachKeys.includes(key));
  }

  async openSocketsForKey(key: string): Promise<TerminalSocketSummary[]> {
    const all = await this.socketsForKey(key);
    return all.filter((s) => !s.closed);
  }

  async openTerminalSocketCount(): Promise<number> {
    const all = await this.socketSummaries();
    return all.filter((s) => !s.closed).length;
  }

  async allInputFramesForKey(key: string): Promise<string[]> {
    const all = await this.socketsForKey(key);
    return all.flatMap((s) => s.sentInputs);
  }

  async inputTextOnSocket(wsId: number): Promise<string> {
    const all = await this.socketSummaries();
    const sock = all.find((s) => s.wsId === wsId);
    return sock ? sock.sentInputs.join("") : "";
  }

  async isSocketClosed(wsId: number): Promise<boolean> {
    const all = await this.socketSummaries();
    const sock = all.find((s) => s.wsId === wsId);
    return sock ? sock.closed : true;
  }

  /** Concatenated input bytes sent on open/current socket(s) for `key`. */
  async inputTextForKey(key: string): Promise<string> {
    const all = await this.socketsForKey(key);
    // Only concatenate one socket's input stream (never interleave sockets).
    const nonEmpty = all.filter((s) => s.sentInputs.length > 0);
    if (nonEmpty.length === 0) return "";
    return nonEmpty[nonEmpty.length - 1].sentInputs.join("");
  }

  async waitForSocketAttach(key: string): Promise<number> {
    let foundId = -1;
    await expect
      .poll(
        async () => {
          const sockets = await this.socketsForKey(key);
          if (sockets.length === 0) return false;
          foundId = sockets[sockets.length - 1].wsId;
          return true;
        },
        { timeout: 30_000, intervals: [100, 250, 500] }
      )
      .toBe(true);
    return foundId;
  }

  async waitForSocketOutput(
    wsId: number,
    predicate: (receivedJoined: string) => boolean
  ): Promise<void> {
    await expect
      .poll(
        async () => {
          const all = await this.socketSummaries();
          const sock = all.find((s) => s.wsId === wsId);
          if (!sock) return false;
          return predicate(sock.receivedText);
        },
        { timeout: 20_000, intervals: [100, 250, 500] }
      )
      .toBe(true);
  }

  /**
   * Wait until exactly one open terminal socket is attached to `key` and that
   * socket has stayed open for a settle window (initial mount / StrictMode
   * double-effect and layout reparent reconnects have finished).
   */
  async waitForSingleStableSocket(key: string): Promise<number> {
    let stableId = -1;
    await expect
      .poll(
        async () => {
          const open = await this.openSocketsForKey(key);
          if (open.length !== 1) return false;
          if (stableId !== open[0].wsId) {
            stableId = open[0].wsId;
            return false;
          }
          return true;
        },
        { timeout: 30_000, intervals: [300, 500, 800] }
      )
      .toBe(true);
    return stableId;
  }

  /** Input text sent on the canonical single open socket for `key`. */
  async inputTextOnSingleSocket(key: string): Promise<string> {
    const open = await this.openSocketsForKey(key);
    if (open.length === 0) {
      // Session may have had its last viewer closed (e.g. pane closed).
      const all = await this.socketsForKey(key);
      return all.map((s) => s.sentInputs.join("")).join("");
    }
    return open.map((s) => s.sentInputs.join("")).join("");
  }
}
