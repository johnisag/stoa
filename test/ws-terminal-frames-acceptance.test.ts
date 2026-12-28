/**
 * Bounded backpressure + JSON-only terminal WebSocket frames acceptance
 * (docs/acceptance.md line 42 server-side gaps):
 *  - server.ts `makeBoundedSender` (extracted to lib/server-ws.ts and wired):
 *    exactly 4 MiB vs 4 MiB+1, close with NO final frame, never `ws.send` after
 *    close decision, returns false when socket is not OPEN.
 *  - Terminal handlers (`handlePtyTerminalConnection` with REAL `AttachSession`
 *    over a fake `PtyTransport`, and `handleTmuxTerminalConnection` with fake
 *    spawn): malformed JSON / wrong field types never crash, never reach
 *    write/resize with bad types, terminal dimension gates preserved exactly,
 *    server payloads are strings whose parsed `type` is only
 *    reset|output|exit|error, and `ws.close` detaches without killing session.
 *
 * Uses both direct EventEmitter fakes and a real WebSocketServer + `ws` client on
 * an ephemeral loopback port. Never touches a live DB, PTY, or daemon.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { WebSocketServer, WebSocket } from "ws";
import type * as pty from "node-pty";

import type {
  AttachHandle,
  AttachRequest,
  PtyTransport,
} from "@/lib/session-backend/pty/transport";
import {
  WS_MAX_BUFFERED_BYTES,
  closeViewerSocket,
  makeBoundedSender,
} from "@/lib/server-ws";
import {
  handlePtyTerminalConnection,
  handleTmuxTerminalConnection,
} from "@/lib/server-terminal";
import { handleWsUpgrade } from "@/lib/server-http";
import { MAX_TERMINAL_DIMENSION } from "@/lib/terminal-dimensions";

const LOOPBACK = "127.0.0.1";
const ALLOWED_SERVER_TYPES = new Set(["reset", "output", "exit", "error"]);

class FakeWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sendArgs: unknown[] = [];
  closeCalls = 0;
  terminateCalls = 0;
  throwOnSend = false;
  throwOnClose = false;
  emitCloseOnClose = true;

  send = vi.fn((data: unknown) => {
    if (this.throwOnSend) throw new Error("ws.send exploded");
    this.sendArgs.push(data);
  });

  close = vi.fn(() => {
    this.closeCalls++;
    if (this.throwOnClose) throw new Error("ws.close exploded");
    this.readyState = WebSocket.CLOSED;
    if (this.emitCloseOnClose) this.emit("close");
  });

  terminate = vi.fn(() => {
    this.terminateCalls++;
    this.readyState = WebSocket.CLOSED;
  });
}

function asWebSocket(ws: FakeWs): WebSocket {
  return ws as unknown as WebSocket;
}

function parsedTypes(ws: FakeWs): string[] {
  return ws.sendArgs.map((raw) => {
    expect(typeof raw).toBe("string");
    const parsed = JSON.parse(raw as string) as { type: unknown };
    expect(ALLOWED_SERVER_TYPES.has(parsed.type as string)).toBe(true);
    return parsed.type as string;
  });
}

class FakePtyTransport implements PtyTransport {
  alive = true;
  writes: Array<{ key: string; data: string }> = [];
  killCalls = 0;
  attachCalls: AttachRequest[] = [];
  lastHandle: {
    snapshot: string;
    resize: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  } | null = null;
  lastReq: AttachRequest | null = null;
  emitOutputOnAttach: string | null = null;

  async spawn(): Promise<void> {}
  async kill(): Promise<void> {
    this.killCalls++;
    this.alive = false;
  }
  async rename(): Promise<void> {}
  async exists(): Promise<boolean> {
    return this.alive;
  }
  async list(): Promise<string[]> {
    return this.alive ? ["shell-key"] : [];
  }
  async listActivity(): Promise<never[]> {
    return [];
  }
  async panePath(): Promise<string | null> {
    return "/tmp";
  }
  async pid(): Promise<number | null> {
    return 1234;
  }
  async capture(): Promise<string> {
    return "SCREEN";
  }
  write(key: string, data: string): void {
    this.writes.push({ key, data });
  }
  async attachStream(req: AttachRequest): Promise<AttachHandle> {
    this.attachCalls.push(req);
    this.lastReq = req;
    if (this.emitOutputOnAttach !== null) {
      req.onOutput(this.emitOutputOnAttach);
    }
    const handle = {
      snapshot: "SNAPSHOT_SCREEN",
      resize: vi.fn(),
      detach: vi.fn(),
    };
    this.lastHandle = handle;
    return handle;
  }
  emitLive(data: string): void {
    this.lastReq?.onOutput(data);
  }
  emitExit(code: number): void {
    this.lastReq?.onExit(code);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe("makeBoundedSender (4 MiB backpressure boundary)", () => {
  it("exactly 4 MiB bufferedAmount is sent (string payload); 4 MiB + 1 closes with NO final frame and returns false", () => {
    const ws = new FakeWs();
    const onBackpressureClose = vi.fn();
    const send = makeBoundedSender(asWebSocket(ws), onBackpressureClose);

    ws.bufferedAmount = WS_MAX_BUFFERED_BYTES - 1;
    expect(send({ type: "output", data: "before" })).toBe(true);
    ws.bufferedAmount = WS_MAX_BUFFERED_BYTES; // exactly 4 MiB — NOT over cap
    expect(send({ type: "output", data: "at-cap" })).toBe(true);
    expect(ws.sendArgs).toEqual([
      JSON.stringify({ type: "output", data: "before" }),
      JSON.stringify({ type: "output", data: "at-cap" }),
    ]);
    expect(ws.close).not.toHaveBeenCalled();
    expect(onBackpressureClose).not.toHaveBeenCalled();

    // Cross the cap by one byte.
    ws.bufferedAmount = WS_MAX_BUFFERED_BYTES + 1;
    const sentBeforeOverflow = ws.send.mock.calls.length;
    expect(send({ type: "output", data: "OVERFLOW-FRAME" })).toBe(false);
    // ws.send never called after the close decision — not even the trigger frame.
    expect(ws.send.mock.calls.length).toBe(sentBeforeOverflow);
    expect(ws.sendArgs.some((s) => String(s).includes("OVERFLOW-FRAME"))).toBe(
      false
    );
    expect(onBackpressureClose).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.terminate).not.toHaveBeenCalled();

    // Order: onBackpressureClose runs BEFORE ws.close().
    expect(onBackpressureClose.mock.invocationCallOrder[0]).toBeLessThan(
      ws.close.mock.invocationCallOrder[0]
    );

    // Subsequent sends (readyState now CLOSED) never send and return false.
    expect(send({ type: "exit", code: 1 })).toBe(false);
    expect(send({ type: "error", message: "nope" })).toBe(false);
    expect(ws.send.mock.calls.length).toBe(sentBeforeOverflow);
  });

  it("returns false without sending or closing when readyState is not OPEN", () => {
    for (const state of [
      WebSocket.CONNECTING,
      WebSocket.CLOSING,
      WebSocket.CLOSED,
    ]) {
      const ws = new FakeWs();
      ws.readyState = state;
      ws.bufferedAmount = 0;
      const onBackpressureClose = vi.fn();
      const send = makeBoundedSender(asWebSocket(ws), onBackpressureClose);
      expect(send({ type: "output", data: "hello" })).toBe(false);
      expect(ws.send).not.toHaveBeenCalled();
      expect(ws.close).not.toHaveBeenCalled();
      expect(onBackpressureClose).not.toHaveBeenCalled();

      // Even over cap while CLOSING/CONNECTING: non-OPEN guard runs first.
      ws.bufferedAmount = WS_MAX_BUFFERED_BYTES + 100;
      expect(send({ type: "output", data: "over" })).toBe(false);
      expect(ws.send).not.toHaveBeenCalled();
    }
  });

  it("closes socket and returns false when ws.send throws", () => {
    const ws = new FakeWs();
    ws.throwOnSend = true;
    const onBackpressureClose = vi.fn();
    const send = makeBoundedSender(asWebSocket(ws), onBackpressureClose);
    expect(send({ type: "output", data: "x" })).toBe(false);
    expect(onBackpressureClose).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it("closeViewerSocket is resilient: beforeClose throw still closes; close throw falls back to terminate", () => {
    const ws1 = new FakeWs();
    closeViewerSocket(asWebSocket(ws1), () => {
      throw new Error("detach failed");
    });
    expect(ws1.close).toHaveBeenCalledTimes(1);

    const ws2 = new FakeWs();
    ws2.throwOnClose = true;
    closeViewerSocket(asWebSocket(ws2));
    expect(ws2.close).toHaveBeenCalledTimes(1);
    expect(ws2.terminate).toHaveBeenCalledTimes(1);
  });
});

const MALFORMED_AND_WRONG_TYPE_FRAMES: Array<string | Buffer> = [
  "",
  "{not valid json",
  "undefined",
  "null",
  "true",
  "42",
  '"plain string"',
  "[]",
  '[{"type":"input","data":"sneaky"}]',
  '{"type":123}',
  '{"type":null}',
  '{"type":["input"]}',
  '{"type":{"toString":"input"}}',
  '{"type":"attach","key":123}',
  '{"type":"attach","key":null}',
  '{"type":"attach","key":{"length":3}}',
  '{"type":"attach","key":["shell-key"]}',
  '{"type":"input","data":123}',
  '{"type":"input","data":null}',
  '{"type":"input","data":true}',
  '{"type":"input","data":{"toString":"x"}}',
  '{"type":"input"}',
  '{"type":"command","data":42}',
  '{"type":"command","data":null}',
  '{"type":"command"}',
  '{"type":"resize","cols":"80","rows":24}',
  '{"type":"resize","cols":80,"rows":"24"}',
  '{"type":"resize","cols":0,"rows":24}',
  '{"type":"resize","cols":-1,"rows":24}',
  '{"type":"resize","cols":1.5,"rows":24}',
  '{"type":"resize","cols":1e999,"rows":24}',
  '{"type":"resize","cols":80,"rows":1e999}',
  `{"type":"resize","cols":${MAX_TERMINAL_DIMENSION + 1},"rows":24}`,
  `{"type":"resize","cols":80,"rows":${MAX_TERMINAL_DIMENSION + 1}}`,
  '{"type":"resize","cols":80}',
  '{"type":"resize"}',
  '{"type":"unknown_op","data":"x"}',
  '{"type":null,"cols":80,"rows":24}',
  '{"__proto__":{"type":"input","data":"proto-pollution"}}',
  Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0xc3, 0x28]),
];

describe("handlePtyTerminalConnection frames, types, and lifecycle (fake WS + real AttachSession)", () => {
  it("ignores or answers malformed/wrong-typed frames without crashing, sends JSON-only allowed types, preserves dimension gates", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = new FakeWs();
    const transport = new FakePtyTransport();
    handlePtyTerminalConnection(asWebSocket(ws), transport, {
      listSessions: () => [],
      isFenced: () => false,
    });

    // Attach a real session through real AttachSession first so handle exists.
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "shell-key" }))
    );
    await vi.waitFor(() => expect(transport.lastHandle).not.toBeNull());
    await vi.waitFor(() =>
      expect(ws.sendArgs.length).toBeGreaterThanOrEqual(2)
    );

    transport.emitLive("LIVE-1");
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "input", data: "typed" }))
    );
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "command", data: "run" }))
    );
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "resize", cols: 120, rows: 40 }))
    );

    // Valid baseline calls so far.
    expect(transport.writes).toEqual([
      { key: "shell-key", data: "typed" },
      { key: "shell-key", data: "run\r" },
    ]);
    expect(transport.lastHandle!.resize).toHaveBeenCalledTimes(1);
    expect(transport.lastHandle!.resize).toHaveBeenLastCalledWith(120, 40);

    const attachCountBefore = transport.attachCalls.length;
    const writesBefore = transport.writes.length;
    const resizesBefore = transport.lastHandle!.resize.mock.calls.length;
    const resizeArgsBefore = JSON.stringify(
      transport.lastHandle!.resize.mock.calls
    );

    for (const frame of MALFORMED_AND_WRONG_TYPE_FRAMES) {
      const raw = typeof frame === "string" ? Buffer.from(frame) : frame;
      expect(() => ws.emit("message", raw)).not.toThrow();
    }

    // Wrong-typed attach keys produced 'error' frames but NO new attachStream.
    expect(transport.attachCalls.length).toBe(attachCountBefore);
    expect(transport.writes.length).toBe(writesBefore);
    expect(transport.lastHandle!.resize.mock.calls.length).toBe(resizesBefore);
    expect(JSON.stringify(transport.lastHandle!.resize.mock.calls)).toBe(
      resizeArgsBefore
    );
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "type")).toBe(
      false
    );

    // Handler still alive and dimension gates exact: MAX_DIMENSION passes,
    // MAX+1 rejected (already in barrage), same valid resize still forwarded.
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "resize",
          cols: MAX_TERMINAL_DIMENSION,
          rows: MAX_TERMINAL_DIMENSION,
        })
      )
    );
    expect(transport.lastHandle!.resize).toHaveBeenLastCalledWith(
      MAX_TERMINAL_DIMENSION,
      MAX_TERMINAL_DIMENSION
    );
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "input", data: "STILL-ALIVE" }))
    );
    expect(transport.writes.at(-1)).toEqual({
      key: "shell-key",
      data: "STILL-ALIVE",
    });

    // All 4 allowed types observed; every payload string with allowed type only.
    transport.emitExit(3);
    const types = parsedTypes(ws);
    expect(types).toContain("reset");
    expect(types).toContain("output");
    expect(types).toContain("exit");
    expect(types).toContain("error");
    for (const frame of ws.sendArgs) {
      expect(typeof frame).toBe("string");
    }
    // Handler never sent anything outside allowed types (even on overflow).
    expect(transport.killCalls).toBe(0);
  });

  it("AttachSession close-backpressure overflow closes socket with no error/exit frame, detaches once, leaves session alive, and fresh attach recovers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = new FakeWs();
    const transport = new FakePtyTransport();
    transport.emitOutputOnAttach = null;
    handlePtyTerminalConnection(asWebSocket(ws), transport, {
      listSessions: () => [],
      isFenced: () => false,
    });

    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "shell-key" }))
    );
    await vi.waitFor(() =>
      expect(ws.sendArgs.map(String)).toEqual([
        JSON.stringify({ type: "reset" }),
        JSON.stringify({ type: "output", data: "SNAPSHOT_SCREEN" }),
      ])
    );

    // Simulate ws.bufferedAmount > 4 MiB when live output arrives.
    ws.bufferedAmount = WS_MAX_BUFFERED_BYTES + 1;
    transport.emitLive("DROPPED-LIVE-BYTES");
    // More PTY output after close decision: socket is closed, still nothing sent.
    transport.emitLive("AFTER-CLOSE");

    expect(ws.sendArgs).toHaveLength(2); // ONLY initial reset + snapshot
    expect(parsedTypes(ws)).toEqual(["reset", "output"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(transport.lastHandle!.detach).toHaveBeenCalledTimes(1);
    // Durable PTY session was NOT killed.
    expect(transport.killCalls).toBe(0);
    expect(transport.alive).toBe(true);

    // Fresh viewer attach afterwards gets clean reset + snapshot + live output.
    const ws2 = new FakeWs();
    handlePtyTerminalConnection(asWebSocket(ws2), transport, {
      listSessions: () => [],
      isFenced: () => false,
    });
    ws2.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "shell-key" }))
    );
    await vi.waitFor(() =>
      expect(ws2.sendArgs.length).toBeGreaterThanOrEqual(2)
    );
    transport.emitLive("RECOVERED");
    expect(ws2.sendArgs.map(String)).toEqual([
      JSON.stringify({ type: "reset" }),
      JSON.stringify({ type: "output", data: "SNAPSHOT_SCREEN" }),
      JSON.stringify({ type: "output", data: "RECOVERED" }),
    ]);
    expect(transport.alive).toBe(true);
  });

  it("ws.close detaches AttachSession and leaves underlying session alive; fence emits allowed error frame", async () => {
    const ws = new FakeWs();
    const transport = new FakePtyTransport();
    handlePtyTerminalConnection(asWebSocket(ws), transport, {
      listSessions: () => [],
      isFenced: () => false,
    });

    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "shell-key" }))
    );
    await vi.waitFor(() => expect(transport.lastHandle).not.toBeNull());
    await vi.waitFor(() => expect(ws.sendArgs.length).toBe(2));

    ws.readyState = WebSocket.CLOSED;
    ws.emit("close");

    expect(transport.lastHandle!.detach).toHaveBeenCalledTimes(1);
    expect(transport.killCalls).toBe(0);
    expect(transport.alive).toBe(true);

    const countAfterClose = ws.sendArgs.length;
    transport.emitLive("LATE-AFTER-DETACH");
    transport.emitExit(0);
    expect(ws.sendArgs.length).toBe(countAfterClose);

    // Fenced attach answers with an allowed `error` frame (JSON string).
    const wsFenced = new FakeWs();
    handlePtyTerminalConnection(asWebSocket(wsFenced), transport, {
      listSessions: () => [],
      isFenced: () => true,
    });
    wsFenced.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "shell-key" }))
    );
    await vi.waitFor(() => expect(wsFenced.sendArgs.length).toBeGreaterThan(0));
    expect(parsedTypes(wsFenced)).toEqual(["error"]);
  });

  it("ambiguous duplicate backend key is refused with error frame before attachStream", async () => {
    const transport = new FakePtyTransport();
    const ws2 = new FakeWs();
    handlePtyTerminalConnection(asWebSocket(ws2), transport, {
      listSessions: () =>
        [
          { id: "1", tmux_name: "dup-key", agent_type: "claude", name: "c1" },
          { id: "2", tmux_name: "dup-key", agent_type: "claude", name: "c2" },
        ] as never,
      isFenced: () => false,
    });
    ws2.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "attach", key: "dup-key" }))
    );
    await vi.waitFor(() => expect(ws2.sendArgs.length).toBe(1));
    expect(JSON.parse(String(ws2.sendArgs[0])).type).toBe("error");
    expect(transport.attachCalls).toHaveLength(0);
  });
});

function makeFakeTmuxPty() {
  let dataCb: ((d: string) => void) | null = null;
  let exitCb: ((e: { exitCode: number }) => void) | null = null;
  const fakePty = {
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: (cb: (d: string) => void) => {
      dataCb = cb;
    },
    onExit: (cb: (e: { exitCode: number }) => void) => {
      exitCb = cb;
    },
  };
  return {
    fakePty: fakePty as unknown as pty.IPty,
    emitData: (d: string) => dataCb?.(d),
    emitExit: (code: number) => exitCb?.({ exitCode: code }),
  };
}

describe("handleTmuxTerminalConnection frames and dimension gates (fake spawn)", () => {
  it("malformed/wrong-typed frames never crash or write/resize wrongly; JSON-only allowed frames; exit closes socket", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = new FakeWs();
    const t = makeFakeTmuxPty();
    const spawnPty = vi.fn(() => t.fakePty) as unknown as typeof pty.spawn;

    handleTmuxTerminalConnection(asWebSocket(ws), { spawnPty });
    expect(spawnPty).toHaveBeenCalledTimes(1);

    for (const frame of MALFORMED_AND_WRONG_TYPE_FRAMES) {
      expect(() => ws.emit("message", frame)).not.toThrow();
    }
    expect(t.fakePty.write).not.toHaveBeenCalled();
    expect(t.fakePty.resize).not.toHaveBeenCalled();

    // Dimension gates: initial 80x24 duplicate is skipped, invalid skipped,
    // valid new size applied, exact MAX_DIMENSION applied, duplicate skipped.
    const resizeFrame = (cols: unknown, rows: unknown) =>
      Buffer.from(JSON.stringify({ type: "resize", cols, rows }));
    ws.emit("message", resizeFrame(80, 24));
    ws.emit("message", resizeFrame("100", 24));
    ws.emit("message", resizeFrame(0, 24));
    ws.emit("message", resizeFrame(100, MAX_TERMINAL_DIMENSION + 1));
    expect(t.fakePty.resize).not.toHaveBeenCalled();

    ws.emit("message", resizeFrame(120, 30));
    ws.emit("message", resizeFrame(120, 30));
    ws.emit(
      "message",
      resizeFrame(MAX_TERMINAL_DIMENSION, MAX_TERMINAL_DIMENSION)
    );
    expect(t.fakePty.resize).toHaveBeenCalledTimes(2);
    expect(t.fakePty.resize).toHaveBeenNthCalledWith(1, 120, 30);
    expect(t.fakePty.resize).toHaveBeenNthCalledWith(
      2,
      MAX_TERMINAL_DIMENSION,
      MAX_TERMINAL_DIMENSION
    );

    t.emitData("tmux output");
    t.emitExit(0);
    expect(parsedTypes(ws)).toEqual(["output", "exit"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it("pty spawn failure answers JSON error frame and closes socket", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = new FakeWs();
    const spawnPty = vi.fn(() => {
      throw new Error("spawn boom");
    }) as unknown as typeof pty.spawn;
    handleTmuxTerminalConnection(asWebSocket(ws), { spawnPty });
    expect(parsedTypes(ws)).toEqual(["error"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });
});

describe("real WS server on ephemeral loopback: /ws/terminal wire frames and close", () => {
  function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (cond()) return resolve();
        if (Date.now() - start > timeoutMs)
          return reject(new Error("waitFor timed out"));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  it("real client sends hostile frames → receives only text frames with reset|output|exit|error types; client close detaches and leaves session alive", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const terminalWss = new WebSocketServer({ noServer: true });
    const eventsWss = new WebSocketServer({ noServer: true });
    const transport = new FakePtyTransport();
    const handleDetaches: Array<ReturnType<typeof vi.fn>> = [];

    const origAttach = transport.attachStream.bind(transport);
    transport.attachStream = async (req: AttachRequest) => {
      const h = await origAttach(req);
      handleDetaches.push(h.detach as ReturnType<typeof vi.fn>);
      return h;
    };

    terminalWss.on("connection", (ws) => {
      handlePtyTerminalConnection(ws, transport, {
        listSessions: () => [],
        isFenced: () => false,
      });
    });

    const server: Server = createServer();
    server.on("upgrade", (request, socket, head) => {
      handleWsUpgrade(request, socket, head, {
        terminalWss,
        eventsWss,
        auth: {
          serverToken: "tok-wire",
          allowedOrigins: [],
          trustLoopback: false,
          trustTailscale: false,
        },
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, LOOPBACK, () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    cleanups.push(async () => {
      for (const ws of terminalWss.clients) ws.terminate();
      terminalWss.close();
      eventsWss.close();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
    });

    const client = new WebSocket(
      `ws://${LOOPBACK}:${port}/ws/terminal?token=tok-wire`
    );
    const frames: Array<{ text: string; isBinary: boolean; rawType: string }> =
      [];
    client.on("message", (data, isBinary) => {
      const buf = data as Buffer;
      frames.push({
        text: buf.toString("utf8"),
        isBinary,
        rawType: typeof data,
      });
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });

    // Hostile frames over real wire.
    for (const f of MALFORMED_AND_WRONG_TYPE_FRAMES) {
      client.send(f);
    }

    // Positive controls over real wire: attach, input, invalid+valid resize.
    client.send(JSON.stringify({ type: "attach", key: "shell-key" }));
    client.send(JSON.stringify({ type: "input", data: 42 }));
    client.send(JSON.stringify({ type: "input", data: "real-input" }));
    client.send(JSON.stringify({ type: "resize", cols: "80", rows: 24 }));
    client.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    await waitFor(() => transport.writes.length === 1 && frames.length >= 6);

    transport.emitLive("REAL-LIVE");
    transport.emitExit(0);
    await waitFor(() => frames.some((f) => f.text.includes('"type":"exit"')));

    // Trigger an error frame too via invalid session key.
    client.send(JSON.stringify({ type: "attach", key: 99 }));
    await waitFor(() =>
      frames.some((f) => f.text.includes("Invalid session key"))
    );

    expect(frames.length).toBeGreaterThan(4);
    for (const f of frames) {
      expect(f.isBinary).toBe(false); // WebSocket text frame, never binary
      expect(typeof f.text).toBe("string");
      const parsed = JSON.parse(f.text) as { type: string };
      expect(ALLOWED_SERVER_TYPES.has(parsed.type)).toBe(true);
    }
    const seenTypes = new Set(frames.map((f) => JSON.parse(f.text).type));
    expect(seenTypes).toEqual(new Set(["reset", "output", "exit", "error"]));

    // Underlying session still alive; closing viewer socket only detaches.
    expect(transport.alive).toBe(true);
    expect(transport.killCalls).toBe(0);
    client.close();
    await new Promise<void>((resolve) => client.once("close", () => resolve()));
    await waitFor(() => handleDetaches.some((fn) => fn.mock.calls.length > 0));
    expect(transport.killCalls).toBe(0);
    expect(transport.alive).toBe(true);
  });
});
