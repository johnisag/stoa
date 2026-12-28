import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import crypto from "crypto";
import { execFileSync } from "child_process";
import { once } from "events";

process.env.STOA_BACKEND = "pty";
process.env.STOA_PTY_HOST = "0";
process.env.STOA_PTY_HOST_NAME = "stoa-pty-s-" + process.pid;

import {
  describe,
  it,
  expect,
  afterAll,
  afterEach,
  beforeEach,
  vi,
} from "vitest";
import { tmpdir } from "os";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import type { IPty } from "node-pty";
import type { NextRequest } from "next/server";
import { WebSocketServer, WebSocket } from "ws";
import {
  spawnSession,
  getSession,
  hasSession,
  killSession,
  killSessionAndWait,
  renameSession,
  listSessions,
  _resetRegistryForTests,
  resolveSpawnCommand,
} from "@/lib/session-backend/pty/registry";
import {
  LocalTransport,
  type AttachHandle,
} from "@/lib/session-backend/pty/transport";
import {
  AttachSession,
  type AttachSink,
} from "@/lib/session-backend/pty/attach-session";
import { hostAddress } from "@/lib/session-backend/pty/protocol";
import { getSessionBackend, resetSessionBackend } from "@/lib/session-backend";
import { getDb, queries, type Session } from "@/lib/db";
import { handlePtyTerminalConnection } from "@/lib/server-terminal";
import { DELETE as deleteSessionRoute } from "@/app/api/sessions/[id]/route";
import {
  isSessionDeletionBackendKeyFenced,
  isSessionDeletionFenced,
} from "@/lib/session-deletion";
import { backendKeyForSession } from "@/lib/providers/registry";
import { isWindows, normalizePathForCompare } from "@/lib/platform";

const originalStoaHome = process.env.STOA_HOME;
const isolatedStoaHome = fs.mkdtempSync(
  path.join(os.tmpdir(), "stoa-pty-session-home-")
);
process.env.STOA_HOME = isolatedStoaHome;

const trackedPids = new Set<number>();
const treePids = new Set<number>();
const trackedTempDirs = new Set<string>();
const orphanCleanupSurvivors: number[] = [];

function trackRegistryPids(): void {
  for (const s of listSessions()) trackedPids.add(s.pid);
}

afterEach(async () => {
  trackRegistryPids();
  await _resetRegistryForTests();
});

/** Wait until predicate is true or timeout. */
async function waitFor(fn: () => boolean, ms = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("pty registry Windows shim routing", () => {
  it("unwraps npm .cmd shims to node + the underlying JS entrypoint", () => {
    const shim = [
      "@ECHO off",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join("\r\n");

    const result = resolveSpawnCommand(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
      [
        "-c",
        "mcp_servers.stoa.args=['C:\\tmp\\stoa&clean\\mcp\\orchestration-server.ts']",
        'prompt keeps 100% "quotes" and ^ carets',
      ],
      {
        onWindows: true,
        readFile: () => shim,
        exists: () => false,
        resolveBin: (name) =>
          name === "node" ? "C:\\Program Files\\nodejs\\node.exe" : null,
      }
    );

    expect(result).toEqual({
      file: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
        "-c",
        "mcp_servers.stoa.args=['C:\\tmp\\stoa&clean\\mcp\\orchestration-server.ts']",
        'prompt keeps 100% "quotes" and ^ carets',
      ],
    });
  });

  it("unwraps npm .cmd shims that target a native exe", () => {
    const shim =
      '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*';

    const result = resolveSpawnCommand(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
      ["--model", "opus"],
      {
        onWindows: true,
        readFile: () => shim,
        exists: () => false,
        resolveBin: () => null,
      }
    );

    expect(result).toEqual({
      file: "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      args: ["--model", "opus"],
    });
  });

  it("unwraps a native-installer launcher that runs %~dp0..\\<exe> (Prime Agent)", () => {
    const shim = [
      "@echo off",
      "rem prime-agent - launcher written by install-rust.sh.",
      'if not defined PRIME_AGENT_CODING_AGENT_DIR set "PRIME_AGENT_CODING_AGENT_DIR=%USERPROFILE%\\.prime\\agent"',
      '"%~dp0..\\share\\prime-agent\\prime-agent.exe" %*',
    ].join("\r\n");

    const result = resolveSpawnCommand(
      "C:\\Users\\dev\\.local\\bin\\prime-agent.cmd",
      ["--model", "kimi-coding/k3.1-pro"],
      {
        onWindows: true,
        readFile: () => shim,
        exists: () => false,
        resolveBin: () => null,
      }
    );

    expect(result).toEqual({
      file: "C:\\Users\\dev\\.local\\bin\\..\\share\\prime-agent\\prime-agent.exe",
      args: ["--model", "kimi-coding/k3.1-pro"],
    });
  });

  it("unwraps %~dp0 with no separator before the exe name", () => {
    const result = resolveSpawnCommand("C:\\tools\\tool.cmd", ["-v"], {
      onWindows: true,
      readFile: () => '@echo off\r\n"%~dp0tool.exe" %*',
      exists: () => false,
      resolveBin: () => null,
    });
    expect(result).toEqual({ file: "C:\\tools\\tool.exe", args: ["-v"] });
  });

  it("fails closed for unrecognized .cmd shims instead of shelling through cmd.exe", () => {
    expect(() =>
      resolveSpawnCommand("C:\\bin\\tool.cmd", ["--cwd", "C:\\tmp\\stoa"], {
        onWindows: true,
        readFile: () => "@ECHO off\r\nunknown",
        exists: () => false,
        resolveBin: () => null,
      })
    ).toThrow(
      "Unable to safely launch Windows command shim: C:\\bin\\tool.cmd"
    );
  });
});

describe("pty registry / PtySession", () => {
  it("spawns a process and exposes rendered capture + raw buffer + live stream", async () => {
    const marker = "PTY_RENDER_OK_77";
    const session = spawnSession("test-render", {
      binary: "node",
      args: ["-e", `process.stdout.write('${marker}\\r\\n')`],
      cwd: process.cwd(),
    });

    let streamed = "";
    session.onOutput((d) => {
      streamed += d;
    });

    await waitFor(() => session.capture(50).includes(marker));

    // Rendered grid (what the status detector reads) contains the text...
    expect(session.capture(50)).toContain(marker);
    // ...as does the raw replay buffer (what repaints a reconnecting client)...
    expect(session.getRawBuffer()).toContain(marker);
    // ...and the live stream that was fanned out to subscribers.
    expect(streamed).toContain(marker);
    // serialize() repaints the current screen (used for reconnect/switch).
    expect(session.serialize()).toContain(marker);
  });

  it("keeps the raw fallback buffer bounded under heavy output", async () => {
    // Emit ~1 MB across many chunks. The raw buffer is a capped fallback (64 KiB,
    // trimmed at a 128 KiB high-water mark), so it must never grow unbounded —
    // this locks the amortized-trim fix against a regression to per-chunk slicing
    // or an uncapped buffer.
    const session = spawnSession("test-bounded", {
      binary: "node",
      args: [
        "-e",
        "for(let i=0;i<8000;i++)process.stdout.write('x'.repeat(128));setTimeout(()=>{},10000)",
      ],
      cwd: process.cwd(),
    });
    // Wait until enough output has streamed that trimming must have kicked in...
    await waitFor(() => session.getRawBuffer().length >= 64 * 1024);
    // ...then give it more time to flush the full ~1 MB and assert the cap held.
    await new Promise((r) => setTimeout(r, 500));
    const len = session.getRawBuffer().length;
    expect(len).toBeGreaterThan(0);
    expect(len).toBeLessThanOrEqual(128 * 1024);
    killSession("test-bounded");
  });

  it("serialize() falls back to the raw buffer when the serializer throws", async () => {
    // serialize() is the primary repaint path; the raw buffer exists ONLY for the
    // rare case the addon throws. Since #1 shrank that buffer, exercise the catch
    // branch explicitly: force the serializer to throw and assert we return the
    // raw buffer (still holding recent output) rather than crashing.
    const marker = "FALLBACK_MARK_42";
    const session = spawnSession("test-fallback", {
      binary: "node",
      args: [
        "-e",
        `process.stdout.write('${marker}\\r\\n'); setTimeout(()=>{},10000)`,
      ],
      cwd: process.cwd(),
    });
    await waitFor(() => session.getRawBuffer().includes(marker));
    const spy = vi
      .spyOn(SerializeAddon.prototype, "serialize")
      .mockImplementation(() => {
        throw new Error("serialize boom");
      });
    try {
      const out = session.serialize();
      expect(out).toBe(session.getRawBuffer());
      expect(out).toContain(marker);
    } finally {
      spy.mockRestore();
    }
    killSession("test-fallback");
  });

  it("dedupes a no-op resize so it never SIGWINCHes the pty (Android typing-lag guard)", () => {
    // Each pty.resize() raises SIGWINCH, making a TUI repaint its whole screen.
    // Android's soft keyboard fires visualViewport `resize` repeatedly while
    // typing, re-sending an identical size every time; without this guard each
    // one floods the terminal with redraw and buries the keystroke ("typing lag").
    const session = spawnSession("test-resize", {
      binary: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: process.cwd(),
    });
    // Reach into the live pty to count the resizes that actually reach the OS.
    const pty = (
      session as unknown as { pty: { resize: (c: number, r: number) => void } }
    ).pty;
    const spy = vi.spyOn(pty, "resize");

    session.resize(123, 45); // real change — goes through
    session.resize(123, 45); // identical — must be swallowed (no SIGWINCH storm)
    session.resize(123, 45);
    expect(spy).toHaveBeenCalledTimes(1);

    session.resize(124, 46); // genuine new size — passes through again
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(124, 46);

    spy.mockRestore();
    killSession("test-resize");
  });

  it("reaps a session from the registry when its process exits", async () => {
    spawnSession("test-reap", {
      binary: "node",
      args: ["-e", "process.exit(0)"],
      cwd: process.cwd(),
    });
    const gone = await waitFor(() => !hasSession("test-reap"));
    expect(gone).toBe(true);
  });

  it("is idempotent: spawning an existing live key returns the same session", () => {
    const a = spawnSession("test-idem", {
      binary: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: process.cwd(),
    });
    const b = spawnSession("test-idem", {
      binary: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: process.cwd(),
    });
    expect(b).toBe(a);
    killSession("test-idem");
  });

  it("fails fast with a clear error when the working directory is missing", () => {
    const missingCwd = path.join(
      tmpdir(),
      `stoa-missing-cwd-${process.pid}-${Date.now()}`
    );

    expect(() =>
      spawnSession("test-missing-cwd", {
        binary: "node",
        args: ["-e", "process.exit(0)"],
        cwd: missingCwd,
      })
    ).toThrow(`Working directory does not exist: ${missingCwd}`);
    expect(hasSession("test-missing-cwd")).toBe(false);
  });

  it("renames a registry key, preserving the session object", () => {
    const s = spawnSession("test-old", {
      binary: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: process.cwd(),
    });
    renameSession("test-old", "test-new");
    expect(hasSession("test-old")).toBe(false);
    expect(getSession("test-new")).toBe(s);
    // The session's own key label is kept in sync (list/listWithActivity use it).
    expect(s.key).toBe("test-new");
    killSession("test-new");
  });

  it("kill removes the session and stops it", () => {
    spawnSession("test-kill", {
      binary: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: process.cwd(),
    });
    expect(hasSession("test-kill")).toBe(true);
    killSession("test-kill");
    expect(hasSession("test-kill")).toBe(false);
  });

  it("killSessionAndWait waits for the child process to exit", async () => {
    const session = spawnSession("test-kill-wait", {
      binary: "node",
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
    });
    const pid = session.pid;

    await killSessionAndWait("test-kill-wait");

    expect(hasSession("test-kill-wait")).toBe(false);
    expect(session.alive).toBe(false);
    expect(processExists(pid)).toBe(false);
  });

  it("isolates a throwing output subscriber: others still receive + the pty callback never throws (Tier-2 keep-alive)", async () => {
    // The Tier-2 pty-host daemon runs the output fan-out inside node-pty's
    // onData callback, which is OUTSIDE the IPC decoder's try/catch. If one
    // subscriber threw and that escaped, it would crash the daemon and kill
    // EVERY live session. Lock that a throwing listener can't abort the fan-out
    // to the others (and, by construction, can't escape the pty callback).
    const marker = "FANOUT_ISOLATE_88";
    const session = spawnSession("test-fanout", {
      binary: "node",
      args: [
        "-e",
        `setInterval(()=>process.stdout.write('${marker}\\r\\n'),20)`,
      ],
      cwd: process.cwd(),
    });

    let good = "";
    session.onOutput(() => {
      throw new Error("subscriber boom"); // hostile/buggy subscriber, first in set
    });
    session.onOutput((d) => {
      good += d; // must still receive despite the thrower above
    });

    const got = await waitFor(() => good.includes(marker));
    expect(got).toBe(true);
    expect(good).toContain(marker);
    killSession("test-fanout");
  });
});

// ── Helpers for real-PTY acceptance coverage (lines 94–98 / 170) ─────────────

async function waitUntil(
  fn: () => boolean | Promise<boolean>,
  ms = 12000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return fn();
}

function countSubstr(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function rangeInts(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}

async function renderToLines(
  cols: number,
  rows: number,
  chunks: string[]
): Promise<string[]> {
  const term = new Terminal({
    cols,
    rows,
    scrollback: 2000,
    allowProposedApi: true,
  });
  try {
    for (const chunk of chunks) {
      if (chunk) term.write(chunk);
    }
    await new Promise<void>((resolve) => term.write("", () => resolve()));
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buf.length; y++) {
      const line = buf.getLine(y);
      if (line) lines.push(line.translateToString(true));
    }
    return lines;
  } finally {
    term.dispose();
  }
}

function markerNumbersFromLines(lines: string[]): number[] {
  const out: number[] = [];
  for (const l of lines) {
    const m = /^M(\d+)$/.exec(l.trim());
    if (m) out.push(Number(m[1]));
  }
  return out;
}

function makeSinkRecorder() {
  const outputs: string[] = [];
  const exitCodes: number[] = [];
  const errors: string[] = [];
  const events: Array<{ type: string; data?: string; code?: number }> = [];
  let resetCount = 0;
  const sink: AttachSink = {
    output: (data) => {
      outputs.push(data);
      events.push({ type: "output", data });
    },
    exit: (code) => {
      exitCodes.push(code);
      events.push({ type: "exit", code });
    },
    error: (message) => {
      errors.push(message);
      events.push({ type: "error", data: message });
    },
    reset: () => {
      resetCount += 1;
      events.push({ type: "reset" });
    },
  };
  return {
    sink,
    outputs,
    exitCodes,
    errors,
    events,
    getResets: () => resetCount,
    clear: () => {
      outputs.length = 0;
      exitCodes.length = 0;
      errors.length = 0;
      events.length = 0;
    },
  };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen >= 0 && /^\s*[ZX]/.test(stat.slice(rparen + 1))) return false;
    } catch {
      // Fall through to signal-0.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killPidTreeBestEffort(pid: number): void {
  try {
    if (isWindows) {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // Already exited.
  }
}

function persistentChildPids(ppid: number): Promise<number[]> {
  if (isWindows) {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${ppid}" | ForEach-Object { $_.ProcessId }`;
    const sample = () => {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 8000,
          maxBuffer: 1024 * 1024,
        }
      );
      return new Set(
        out
          .split(/\r?\n/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid)
      );
    };
    return (async () => {
      const a = sample();
      await new Promise((r) => setTimeout(r, 150));
      const b = sample();
      return [...a].filter((p) => b.has(p));
    })();
  }
  const sample = () => {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const set = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const parent = Number(m[2]);
      if (parent === ppid && pid > 1 && pid !== process.pid) set.add(pid);
    }
    return set;
  };
  return (async () => {
    const a = sample();
    await new Promise((r) => setTimeout(r, 120));
    const b = sample();
    return [...a].filter((p) => b.has(p));
  })();
}

function canConnect(address: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(address);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.once("close", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function removeTempDirBestEffort(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  } catch {
    // Swept again in afterAll.
  }
}

function makeTrackedTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackedTempDirs.add(dir);
  return dir;
}

function childDimsScript(dimsFile: string): string {
  const nl = "String.fromCharCode(13, 10)";
  return [
    "const fs = require('fs');",
    "const NL = " + nl + ";",
    "let seq = 0;",
    "function reportDims() {",
    "  try {",
    "    let cols = process.stdout.columns;",
    "    let rows = process.stdout.rows;",
    "    if (process.platform === 'win32') {",
    "      const out = require('child_process').execFileSync('mode.com', ['con'], { encoding: 'utf8', timeout: 3000 });",
    "      const nums = [...out.matchAll(/:\\s+(\\d+)\\b/g)].map((m) => Number(m[1]));",
    "      if (nums.length >= 2) { rows = nums[0]; cols = nums[1]; }",
    "    } else {",
    "      const ws = process.stdout.getWindowSize();",
    "      cols = ws[0]; rows = ws[1];",
    "    }",
    "    seq += 1;",
    `    fs.writeFileSync(${JSON.stringify(dimsFile)}, JSON.stringify({ cols, rows, seq }));`,
    "  } catch (_e) {}",
    "}",
    "reportDims();",
    "setInterval(reportDims, 120);",
    "process.stdout.write('DIMS_CHILD_READY' + NL);",
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

// ── Line 94: M0..M200 snapshot+stream, viewers, detach survival, fresh snapshot ─

describe("Real PTY M0..M200 snapshot boundary, two viewers, and detach survival", () => {
  it("M0..M200 render once in order on fresh VTs across snapshot boundaries; two viewers each get live markers once; detach survival + fresh viewer 3 snapshot/live", async () => {
    const transport = new LocalTransport();
    const dir = makeTrackedTempDir("stoa-mseq-");
    const cwd = fs.realpathSync(dir);
    const key = `mseq-${process.pid}-${Date.now()}`;
    const expectedMarkers = rangeInts(0, 200);

    const script = [
      "const NL = String.fromCharCode(13, 10);",
      "const writeRange = (a, b) => { let s = ''; for (let i = a; i <= b; i++) s += 'M' + i + NL; process.stdout.write(s); };",
      "writeRange(0, 19);",
      "let next = 20;",
      "const timer = setInterval(() => {",
      "  if (next > 200) {",
      "    clearInterval(timer);",
      "    process.stdout.write('MARKERS_DONE' + NL);",
      "    let h = 0;",
      "    setInterval(() => { process.stdout.write('H' + (h++) + NL); }, 40);",
      "    return;",
      "  }",
      "  const end = Math.min(200, next + 4);",
      "  writeRange(next, end);",
      "  next = end + 1;",
      "}, 45);",
    ].join("\n");

    let handle1: AttachHandle | null = null;
    let handle2: AttachHandle | null = null;
    let handle3: AttachHandle | null = null;
    const live1: string[] = [];
    const live2: string[] = [];
    const live3: string[] = [];
    const exits1: number[] = [];
    const exits2: number[] = [];

    try {
      await transport.spawn(key, {
        binary: process.execPath,
        args: ["-e", script],
        cwd,
        cols: 80,
        rows: 24,
      });
      trackRegistryPids();
      const session = getSession(key)!;
      expect(session).toBeDefined();
      trackedPids.add(session.pid);

      // Viewer 1 attaches mid-stream after M0..M19 already written.
      expect(
        await waitUntil(() => /M19\r*\n/.test(session.getRawBuffer()), 15000)
      ).toBe(true);
      handle1 = await transport.attachStream({
        key,
        cols: 80,
        rows: 24,
        onOutput: (d) => live1.push(d),
        onExit: (c) => exits1.push(c),
      });
      expect(typeof handle1.snapshot).toBe("string");
      const snap1Lines = await renderToLines(80, 24, [handle1.snapshot]);
      // Snapshot boundary is mid-stream: M200 not yet rendered at attach.
      expect(markerNumbersFromLines(snap1Lines)).not.toContain(200);

      // Viewer 2 attaches later, also mid-stream while viewer 1 is live.
      expect(
        await waitUntil(() => /M30\r*\n/.test(live1.join("")), 10000)
      ).toBe(true);
      handle2 = await transport.attachStream({
        key,
        cols: 80,
        rows: 24,
        onOutput: (d) => live2.push(d),
        onExit: (c) => exits2.push(c),
      });
      expect(typeof handle2.snapshot).toBe("string");
      const snap2Lines = await renderToLines(80, 24, [handle2.snapshot]);
      expect(markerNumbersFromLines(snap2Lines)).not.toContain(200);

      expect(
        await waitUntil(
          () =>
            live1.join("").includes("MARKERS_DONE") &&
            live2.join("").includes("MARKERS_DONE"),
          20000
        )
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 120));

      const stream1 = live1.slice();
      const stream2 = live2.slice();

      // Full VT reconstruction from snapshot + ordered live chunks: every
      // marker M0..M200 exactly once, strictly in order, zero missing/dup.
      const lines1 = await renderToLines(80, 24, [
        handle1.snapshot,
        ...stream1,
      ]);
      const lines2 = await renderToLines(80, 24, [
        handle2.snapshot,
        ...stream2,
      ]);
      expect(markerNumbersFromLines(lines1)).toEqual(expectedMarkers);
      expect(markerNumbersFromLines(lines2)).toEqual(expectedMarkers);

      // Both viewers received every subsequent live marker once, with no gaps
      // after viewer 2's live stream begins and identical overlap with viewer 1.
      const rawLive1 = stream1.join("");
      const rawLive2 = stream2.join("");
      const live2Nums = rangeInts(0, 200).filter(
        (n) => countSubstr(rawLive2, `M${n}\r`) > 0
      );
      expect(live2Nums.length).toBeGreaterThan(20);
      const minLive2 = Math.min(...live2Nums);
      const mismatchCounts = live2Nums.filter(
        (n) =>
          countSubstr(rawLive1, `M${n}\r`) !== 1 ||
          countSubstr(rawLive2, `M${n}\r`) !== 1
      );
      expect(mismatchCounts).toEqual([]);

      const ordered1After2 = [...rawLive1.matchAll(/M(\d+)\r/g)]
        .map((m) => Number(m[1]))
        .filter((n) => n > minLive2);
      const ordered2AfterStart = [...rawLive2.matchAll(/M(\d+)\r/g)]
        .map((m) => Number(m[1]))
        .filter((n) => n > minLive2);
      expect(ordered2AfterStart).toEqual(rangeInts(minLive2 + 1, 200));
      expect(ordered1After2).toEqual(rangeInts(minLive2 + 1, 200));
      expect(exits1).toEqual([]);
      expect(exits2).toEqual([]);
      expect(await transport.exists(key)).toBe(true);

      // Detach viewer 1 -> viewer 2 keeps receiving, exists(key) true, viewer 1 silent.
      handle1.detach();
      handle1 = null;
      const v1LenAtDetach = live1.length;
      const v2LenBeforeAfterV1 = live2.length;
      expect(await transport.exists(key)).toBe(true);
      const v2KeepsReceiving = await waitUntil(
        () => /H\d+\r*\n/.test(live2.slice(v2LenBeforeAfterV1).join("")),
        10000
      );
      expect(v2KeepsReceiving).toBe(true);
      await new Promise((r) => setTimeout(r, 250));
      expect(live1.length).toBe(v1LenAtDetach);
      expect(await transport.exists(key)).toBe(true);

      // Detach viewer 2 -> session still alive and producing output with no viewers.
      handle2.detach();
      handle2 = null;
      const v2LenAtDetach = live2.length;
      expect(await transport.exists(key)).toBe(true);
      expect(session.alive).toBe(true);
      const rawLenWithNoViewers = session.getRawBuffer().length;
      expect(
        await waitUntil(
          () => session.getRawBuffer().length > rawLenWithNoViewers + 10,
          10000
        )
      ).toBe(true);
      expect(live2.length).toBe(v2LenAtDetach);

      // Fresh viewer 3 attach -> fresh snapshot of latest rendered markers + live stream.
      handle3 = await transport.attachStream({
        key,
        cols: 80,
        rows: 24,
        onOutput: (d) => live3.push(d),
        onExit: () => {},
      });
      expect(handle3.snapshot.length).toBeGreaterThan(0);
      const snap3Lines = await renderToLines(80, 24, [handle3.snapshot]);
      const snap3Trimmed = snap3Lines.map((l) => l.trim());
      expect(snap3Trimmed).toContain("M200");
      expect(snap3Trimmed).toContain("MARKERS_DONE");
      expect(snap3Trimmed.some((l) => /^H\d+$/.test(l))).toBe(true);

      // Continues live stream with strictly increasing, non-duplicated H markers.
      expect(
        await waitUntil(() => /H\d+\r*\n/.test(live3.join("")), 10000)
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 250));
      const h3Nums = [...live3.join("").matchAll(/H(\d+)\r/g)].map((m) =>
        Number(m[1])
      );
      expect(h3Nums.length).toBeGreaterThanOrEqual(3);
      for (let i = 1; i < h3Nums.length; i++) {
        expect(h3Nums[i]).toBeGreaterThan(h3Nums[i - 1]);
      }
      expect(await transport.exists(key)).toBe(true);

      handle3.detach();
      handle3 = null;
    } finally {
      try {
        handle1?.detach();
      } catch {
        // ignore
      }
      try {
        handle2?.detach();
      } catch {
        // ignore
      }
      try {
        handle3?.detach();
      } catch {
        // ignore
      }
      await transport.kill(key).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 60_000);
});

// ── Line 95: Real PTY resize dedupe, invalid frames, child dims, last-size ─────

describe("Real PTY resize dedupe and child-queried rendered dimensions", () => {
  it("80x24 initial child dims, one resize to 110x35 across duplicates, invalid frames rejected, last-size unpoisoned across reconnect", async () => {
    const transport = new LocalTransport();
    const dir = makeTrackedTempDir("stoa-resize-");
    const cwd = fs.realpathSync(dir);
    const key = `resize-real-${process.pid}-${Date.now()}`;
    const dimsFile = path.join(dir, "dims.json");

    const readDims = (): { cols: number; rows: number; seq: number } | null => {
      try {
        return JSON.parse(fs.readFileSync(dimsFile, "utf8"));
      } catch {
        return null;
      }
    };

    const rec = makeSinkRecorder();
    const viewer = new AttachSession(transport, rec.sink);

    try {
      await transport.spawn(key, {
        binary: process.execPath,
        args: ["-e", childDimsScript(dimsFile)],
        cwd,
        cols: 80,
        rows: 24,
      });
      const session = getSession(key)!;
      expect(session).toBeDefined();
      trackRegistryPids();
      trackedPids.add(session.pid);

      const ptyObj = (session as unknown as { pty: IPty }).pty;
      const ptyResizeSpy = vi.spyOn(ptyObj, "resize");

      await viewer.attach(key, undefined, false, 80, 24);
      expect(rec.errors).toEqual([]);
      expect(rec.events[0]?.type).toBe("reset");

      // Initial attach addClient(80x24) deduped against spawn 80x24.
      expect(ptyResizeSpy).not.toHaveBeenCalled();

      const gotInitial = await waitUntil(() => {
        const d = readDims();
        return !!d && d.cols === 80 && d.rows === 24;
      });
      expect(gotInitial).toBe(true);
      expect(session.cols).toBe(80);
      expect(session.rows).toBe(24);

      const handle = (viewer as unknown as { handle: AttachHandle | null })
        .handle;
      expect(handle).not.toBeNull();

      // resize(110, 35) + duplicates via handle and AttachSession + invalid frames.
      viewer.resize(110, 35);
      handle!.resize(110, 35);
      viewer.resize(110, 35);
      handle!.resize(110, 35);
      handle!.resize(0, 35);
      viewer.resize(0, 35);
      viewer.resize(110, 0);
      viewer.resize(-1, 35);
      viewer.resize(110, -1);
      viewer.resize(110.5, 35);
      viewer.resize(Number.NaN, 35);
      viewer.resize(Number.POSITIVE_INFINITY, 35);
      viewer.resize("80" as unknown as number, 35);
      viewer.resize(1001, 35);
      handle!.resize(0, 35);

      expect(ptyResizeSpy.mock.calls).toEqual([[110, 35]]);
      expect(session.cols).toBe(110);
      expect(session.rows).toBe(35);

      // Child-queried OS console dimensions equal 110x35.
      const got110x35 = await waitUntil(() => {
        const d = readDims();
        return !!d && d.cols === 110 && d.rows === 35;
      });
      expect(got110x35).toBe(true);
      const dimsAt110 = readDims()!;
      expect(dimsAt110.cols).toBe(110);
      expect(dimsAt110.rows).toBe(35);

      // Invalid frames before and during reconnect never poison _size or lastSize.
      const viewerLastSize = () =>
        (viewer as unknown as { lastSize: { cols: number; rows: number } })
          .lastSize;
      handle!.resize(0, 35);
      viewer.resize(0, 35);
      expect((session as unknown as { _size: unknown })._size).toEqual({
        cols: 110,
        rows: 35,
      });
      expect(viewerLastSize()).toEqual({ cols: 110, rows: 35 });

      viewer.detach();
      viewer.resize(0, 35);
      expect(viewerLastSize()).toEqual({ cols: 110, rows: 35 });
      await viewer.attach(key);
      expect(rec.errors).toEqual([]);
      expect(viewerLastSize()).toEqual({ cols: 110, rows: 35 });
      expect(ptyResizeSpy.mock.calls).toEqual([[110, 35]]);
      expect(session.cols).toBe(110);
      expect(session.rows).toBe(35);
      expect((session as unknown as { _size: unknown })._size).toEqual({
        cols: 110,
        rows: 35,
      });

      const seqAfterReconnect = dimsAt110.seq;
      const freshDimsStill110 = await waitUntil(() => {
        const d = readDims();
        return (
          !!d && d.seq > seqAfterReconnect && d.cols === 110 && d.rows === 35
        );
      });
      expect(freshDimsStill110).toBe(true);

      viewer.detach();
      expect(await transport.exists(key)).toBe(true);
    } finally {
      viewer.detach();
      await transport.kill(key).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 45_000);
});

// ── Line 96: Real PTY exit once, input block, SECOND_BOOT relaunch, WS close ───

describe("Real PTY exit once, input block until spawn relaunch, and WS close", () => {
  it("exit(42) delivered once after reset+sentinel, post-exit write blocked, SECOND_BOOT attach with spawn yields single exit(0)", async () => {
    const transport = new LocalTransport();
    const dir = makeTrackedTempDir("stoa-exit-");
    const cwd = fs.realpathSync(dir);
    const key = `exit-real-${process.pid}-${Date.now()}`;
    const rec = makeSinkRecorder();
    const viewer = new AttachSession(transport, rec.sink);

    const firstScript = [
      "const NL = String.fromCharCode(13, 10);",
      "process.stdout.write('FIRST_BOOT_SENTINEL' + NL, () => setTimeout(() => process.exit(42), 700));",
      "setInterval(() => {}, 1000);",
    ].join("\n");

    const secondScript = [
      "const NL = String.fromCharCode(13, 10);",
      "process.stdout.write('SECOND_BOOT' + NL, () => setTimeout(() => process.exit(0), 500));",
      "setInterval(() => {}, 1000);",
    ].join("\n");

    try {
      await viewer.attach(
        key,
        {
          binary: process.execPath,
          args: ["-e", firstScript],
          cwd,
        },
        false,
        80,
        24
      );
      const session1 = getSession(key)!;
      expect(session1).toBeDefined();
      expect(session1.alive).toBe(true);
      trackRegistryPids();
      trackedPids.add(session1.pid);

      const ptyWriteSpy = vi.spyOn(
        (session1 as unknown as { pty: IPty }).pty,
        "write"
      );

      expect(await waitUntil(() => rec.exitCodes.length >= 1, 15000)).toBe(
        true
      );
      expect(rec.exitCodes).toEqual([42]);
      expect(session1.alive).toBe(false);
      expect(await waitUntil(async () => !(await transport.exists(key)))).toBe(
        true
      );
      expect(await transport.exists(key)).toBe(false);
      expect(hasSession(key)).toBe(false);

      expect(rec.events[0]?.type).toBe("reset");
      expect(rec.errors).toEqual([]);
      const exitFrameIdx = rec.events.findIndex((e) => e.type === "exit");
      expect(exitFrameIdx).toBeGreaterThan(0);
      expect(rec.events.filter((e) => e.type === "exit")).toHaveLength(1);
      const outputsBeforeExit = rec.events
        .slice(0, exitFrameIdx)
        .filter((e) => e.type === "output")
        .map((e) => e.data ?? "")
        .join("");
      expect(outputsBeforeExit).toContain("FIRST_BOOT_SENTINEL");

      // write() after exit neither throws, touches node-pty.write, nor emits frames.
      expect(() => {
        viewer.write("AFTER_EXIT_INPUT_1\r");
        transport.write(key, "AFTER_EXIT_INPUT_2\r");
        session1.write("AFTER_EXIT_INPUT_3\r");
      }).not.toThrow();
      await new Promise((r) => setTimeout(r, 400));
      expect(ptyWriteSpy).not.toHaveBeenCalled();
      expect(rec.events.slice(exitFrameIdx + 1)).toEqual([]);

      // No-spawn observer reconnect repaints the last screen without reviving
      // the process or replaying a duplicate exit event.
      rec.clear();
      await viewer.attach(key, undefined, true, 80, 24);
      expect(rec.errors).toEqual([]);
      expect(rec.events[0]?.type).toBe("reset");
      expect(rec.events.some((e) => e.type === "exit")).toBe(false);
      const exitedReplay = rec.events
        .filter((e) => e.type === "output")
        .map((e) => e.data ?? "")
        .join("");
      expect(exitedReplay).toContain("FIRST_BOOT_SENTINEL");
      expect(await transport.exists(key)).toBe(false);

      // Fresh attach with spawn -> SECOND_BOOT output + single exit(0), no stale exit(42).
      rec.clear();
      await viewer.attach(
        key,
        {
          binary: process.execPath,
          args: ["-e", secondScript],
          cwd,
        },
        false,
        80,
        24
      );
      const session2 = getSession(key);
      expect(session2).toBeDefined();
      if (session2) {
        expect(session2).not.toBe(session1);
        trackedPids.add(session2.pid);
      }

      expect(await waitUntil(() => rec.exitCodes.length >= 1, 15000)).toBe(
        true
      );
      expect(rec.exitCodes).toEqual([0]);
      expect(rec.errors).toEqual([]);
      expect(rec.events.filter((e) => e.type === "exit")).toEqual([
        { type: "exit", code: 0 },
      ]);
      expect(rec.events[0]?.type).toBe("reset");
      const secondExitIdx = rec.events.findIndex((e) => e.type === "exit");
      const outputsBeforeSecondExit = rec.events
        .slice(0, secondExitIdx)
        .filter((e) => e.type === "output")
        .map((e) => e.data ?? "")
        .join("");
      expect(outputsBeforeSecondExit).toContain("SECOND_BOOT");
      expect(outputsBeforeSecondExit).not.toContain("FIRST_BOOT_SENTINEL");
      expect(await waitUntil(async () => !(await transport.exists(key)))).toBe(
        true
      );
      viewer.detach();
    } finally {
      viewer.detach();
      await transport.kill(key).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 45_000);

  it("real server.ts handlePtyTerminalConnection close detaches AttachSession without killing underlying PTY (shared transport exists stays true)", async () => {
    const transport = new LocalTransport();
    const dir = makeTrackedTempDir("stoa-wsclose-");
    const cwd = fs.realpathSync(dir);
    const key = `wsclose-${process.pid}-${Date.now()}`;

    // Real temp DB_PATH backs both deps below, exactly as server.ts wires them.
    const db = getDb();
    expect(path.resolve(db.name)).toBe(path.resolve(process.env.DB_PATH!));
    expect(
      path.relative(os.tmpdir(), path.resolve(db.name)).startsWith("..")
    ).toBe(false);

    const childScript = [
      "const NL = String.fromCharCode(13, 10);",
      "process.stdout.write('WS_CHILD_READY' + NL);",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (d) => { const m = d.match(/(CMD_[A-Z0-9_]+)/); if (m) process.stdout.write('ACK_' + m[1] + NL); });",
      "let i = 0;",
      "setInterval(() => process.stdout.write('WS_HB_' + (i++) + NL), 40);",
      "setInterval(() => {}, 1000);",
    ].join("\n");

    // Spy on real AttachSession.detach to prove the real close handler calls it.
    const detachSpy = vi.spyOn(AttachSession.prototype, "detach");
    let serverClosed = false;

    let wss: WebSocketServer | null = null;
    let client: WebSocket | null = null;
    let client2: WebSocket | null = null;
    try {
      wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(wss, "listening");
      const addr = wss.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      expect(port).toBeGreaterThan(0);

      // Exact real handler + deps used by server.ts for /ws/terminal in pty mode
      // (handlePtyTerminalConnection called with getPtyTransport(), real DB
      // listSessions + tombstone fence). Listener order guarantees the real
      // handler's close listener runs before our flag observer below.
      wss.on("connection", (ws) => {
        handlePtyTerminalConnection(ws, transport, {
          listSessions: () =>
            queries.getAllSessions(getDb()).all() as Session[],
          isFenced: (k) => isSessionDeletionBackendKeyFenced(getDb(), k),
        });
        ws.on("close", () => {
          serverClosed = true;
        });
      });

      const collectFrames = (c: WebSocket) => {
        const frames: Array<{ type: string; data?: string; code?: number }> =
          [];
        const badFrames: string[] = [];
        c.on("message", (data, isBinary) => {
          if (isBinary) {
            badFrames.push("binary");
            return;
          }
          try {
            const parsed = JSON.parse(data.toString());
            if (
              !parsed ||
              typeof parsed !== "object" ||
              !["reset", "output", "exit", "error"].includes(parsed.type)
            ) {
              badFrames.push(String(parsed && parsed.type));
              return;
            }
            frames.push(parsed);
          } catch {
            badFrames.push("unparseable");
          }
        });
        return { frames, badFrames };
      };

      client = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal`);
      const first = collectFrames(client);
      await once(client, "open");
      client.send(
        JSON.stringify({
          type: "attach",
          key,
          spawn: {
            binary: process.execPath,
            args: ["-e", childScript],
            cwd,
          },
          cols: 80,
          rows: 24,
        })
      );
      trackRegistryPids();

      expect(
        await waitUntil(
          () =>
            first.frames.some(
              (f) => f.type === "output" && f.data?.includes("WS_CHILD_READY")
            ) &&
            first.frames.some(
              (f) => f.type === "output" && f.data?.includes("WS_HB_")
            ),
          15000
        )
      ).toBe(true);
      expect(first.badFrames).toEqual([]);
      expect(first.frames[0]?.type).toBe("reset");
      expect(first.frames.some((f) => f.type === "exit")).toBe(false);

      // Input through real server.ts handler reaches child before close.
      client.send(JSON.stringify({ type: "input", data: "CMD_PING_ONE\r" }));
      expect(
        await waitUntil(
          () =>
            first.frames
              .filter((f) => f.type === "output")
              .map((f) => f.data)
              .join("")
              .includes("ACK_CMD_PING_ONE"),
          10000
        )
      ).toBe(true);

      // Close ONLY the viewer WebSocket.
      const callsBeforeClose = detachSpy.mock.calls.length;
      const clientCloseP = once(client, "close");
      client.close();
      await clientCloseP;
      expect(await waitUntil(() => serverClosed, 5000)).toBe(true);
      expect(
        await waitUntil(
          () => detachSpy.mock.calls.length > callsBeforeClose,
          5000
        )
      ).toBe(true);

      // Shared transport still reports session exists / alive.
      expect(await transport.exists(key)).toBe(true);
      const session = getSession(key)!;
      expect(session.alive).toBe(true);

      // Detached viewer's PTY handle unsubscribed: PTY keeps producing heartbeats
      // while zero new frames are emitted to the closed socket.
      await new Promise((r) => setTimeout(r, 150));
      const framesAtClose = first.frames.length;
      const rawLenAtClose = session.getRawBuffer().length;
      await new Promise((r) => setTimeout(r, 400));
      expect(session.getRawBuffer().length).toBeGreaterThan(rawLenAtClose);
      expect(first.frames.length).toBe(framesAtClose);

      // Underlying PTY still accepts input and produces new child output.
      transport.write(key, "CMD_AFTER_CLOSE\r");
      expect(
        await waitUntil(
          () => session.getRawBuffer().includes("ACK_CMD_AFTER_CLOSE"),
          10000
        )
      ).toBe(true);

      // A fresh viewer over the same real server handler can still attach to the
      // surviving session, get a snapshot, and send input that echoes back.
      client2 = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal`);
      const second = collectFrames(client2);
      await once(client2, "open");
      client2.send(JSON.stringify({ type: "attach", key, cols: 80, rows: 24 }));
      expect(
        await waitUntil(
          () =>
            second.frames.some(
              (f) => f.type === "output" && f.data?.includes("WS_CHILD_READY")
            ),
          10000
        )
      ).toBe(true);
      expect(second.badFrames).toEqual([]);
      expect(second.frames[0]?.type).toBe("reset");
      client2.send(
        JSON.stringify({ type: "input", data: "CMD_SECOND_VIEW\r" })
      );
      expect(
        await waitUntil(
          () =>
            second.frames
              .filter((f) => f.type === "output")
              .map((f) => f.data)
              .join("")
              .includes("ACK_CMD_SECOND_VIEW"),
          10000
        )
      ).toBe(true);

      await transport.kill(key);
      expect(await transport.exists(key)).toBe(false);
    } finally {
      detachSpy.mockRestore();
      for (const c of [client, client2]) {
        if (c) {
          try {
            c.terminate();
          } catch {
            // ignore
          }
        }
      }
      const srv = wss;
      if (srv) {
        for (const ws of srv.clients) ws.terminate();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      await transport.kill(key).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 45_000);
});

// ── Line 97: Real detached grandchild tree kill + tombstone fence + 503 retry ──

function treeChildScript(pidsFile: string): string {
  const gcScript = "setInterval(() => {}, 1000);";
  return [
    "const { spawn } = require('child_process');",
    "const fs = require('fs');",
    `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}], { detached: true, stdio: 'ignore', windowsHide: true });`,
    "gc.unref();",
    `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ rootPid: process.pid, grandchildPid: gc.pid }));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

function replacementScript(outPidFile: string): string {
  return [
    "const fs = require('fs');",
    `fs.writeFileSync(${JSON.stringify(outPidFile)}, String(process.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

function addDbSessionRow(
  db: ReturnType<typeof getDb>,
  id: string,
  tmuxName: string,
  workDir: string
): void {
  queries
    .createSession(db)
    .run(
      id,
      id,
      tmuxName,
      workDir,
      "shell",
      null,
      0,
      "prompt",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null
    );
}

async function callDeleteSession(id: string) {
  return deleteSessionRoute(
    new Request(`http://localhost/api/sessions/${id}`, {
      method: "DELETE",
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id }) }
  );
}

describe("Real PTY kill tree and session deletion fence in real processes", () => {
  beforeEach(() => {
    process.env.STOA_BACKEND = "pty";
    process.env.STOA_PTY_HOST = "0";
    resetSessionBackend();
    const db = getDb();
    db.prepare(
      "DELETE FROM session_deletion_tombstones WHERE session_id LIKE 'delpty-%'"
    ).run();
    db.prepare("DELETE FROM sessions WHERE id LIKE 'delpty-%'").run();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    trackRegistryPids();
    await _resetRegistryForTests();

    // Never leave a failed test's detached grandchild on the machine — but record
    // any survivor first so the orphan assertion suite fails on it honestly.
    await waitUntil(() => [...treePids].every((pid) => !pidAlive(pid)), 2000);
    for (const pid of treePids) {
      if (pidAlive(pid)) {
        orphanCleanupSurvivors.push(pid);
        killPidTreeBestEffort(pid);
      }
    }
    resetSessionBackend();

    const db = getDb();
    db.prepare(
      "DELETE FROM session_deletion_tombstones WHERE session_id LIKE 'delpty-%'"
    ).run();
    db.prepare("DELETE FROM sessions WHERE id LIKE 'delpty-%'").run();
  });

  async function spawnRealTree(
    transport: LocalTransport,
    backend: ReturnType<typeof getSessionBackend>,
    key: string,
    workDir: string
  ): Promise<{ rootPid: number; grandchildPid: number; pidsFile: string }> {
    const pidsFile = path.join(workDir, "tree-pids.json");
    await backend.create({
      name: key,
      cwd: workDir,
      command: "",
      binary: process.execPath,
      args: ["-e", treeChildScript(pidsFile)],
    });
    trackRegistryPids();

    let pids: { rootPid: number; grandchildPid: number } | null = null;
    expect(
      await waitUntil(() => {
        try {
          pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
          return !!pids && pids.grandchildPid > 1;
        } catch {
          return false;
        }
      }, 15000)
    ).toBe(true);
    const parsed = pids!;
    treePids.add(parsed.rootPid);
    treePids.add(parsed.grandchildPid);
    trackedPids.add(parsed.rootPid);
    trackedPids.add(parsed.grandchildPid);

    expect(
      await waitUntil(
        () => pidAlive(parsed.rootPid) && pidAlive(parsed.grandchildPid),
        5000
      )
    ).toBe(true);
    expect(await transport.pid(key)).toBe(parsed.rootPid);
    return { ...parsed, pidsFile };
  }

  async function expectFencedAttachSpawnsNothing(
    transport: LocalTransport,
    db: ReturnType<typeof getDb>,
    targetKey: string,
    workDir: string,
    canaryPidFile: string
  ): Promise<void> {
    const rec = makeSinkRecorder();
    const fencedSession = new AttachSession(transport, rec.sink, (k) =>
      isSessionDeletionBackendKeyFenced(db, k)
    );
    await fencedSession.attach(
      targetKey,
      {
        binary: process.execPath,
        args: ["-e", replacementScript(canaryPidFile)],
        cwd: workDir,
      },
      false,
      80,
      24
    );
    expect(rec.errors).toEqual(["Session deletion is in progress"]);
    expect(rec.events).toEqual([
      { type: "error", data: "Session deletion is in progress" },
    ]);
    expect(rec.getResets()).toBe(0);
    expect(rec.outputs).toEqual([]);
    expect(fencedSession.key).toBeNull();
    expect(fencedSession.key).not.toBe(targetKey);
    fencedSession.detach();

    // Give any accidental spawn time to write its PID file, then prove zero spawn.
    await new Promise((r) => setTimeout(r, 400));
    expect(fs.existsSync(canaryPidFile)).toBe(false);
  }

  it("session delete kills real root + detached node grandchild PIDs, removes row, keeps tombstones, fences attach/create with zero respawn", async () => {
    const transport = new LocalTransport();
    const backend = getSessionBackend();
    const db = getDb();
    expect(path.resolve(db.name)).toBe(path.resolve(process.env.DB_PATH!));

    const dir = makeTrackedTempDir("stoa-del-tree-");
    const workDir = fs.realpathSync(dir);
    const id = `delpty-${crypto.randomUUID()}`;
    const primaryKey = `custom-tree-${crypto.randomUUID()}`;
    const canonicalKey = backendKeyForSession({
      id,
      tmux_name: null,
      agent_type: "shell",
    });
    addDbSessionRow(db, id, primaryKey, workDir);

    let pids: { rootPid: number; grandchildPid: number } | null = null;
    try {
      pids = await spawnRealTree(transport, backend, primaryKey, workDir);
      expect(await transport.exists(primaryKey)).toBe(true);
      expect(isSessionDeletionFenced(db, id)).toBe(false);
      expect(isSessionDeletionBackendKeyFenced(db, primaryKey)).toBe(false);
      expect(isSessionDeletionBackendKeyFenced(db, canonicalKey)).toBe(false);

      const res = await callDeleteSession(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });

      // Row removed, tombstones retained for both session id and backend keys.
      expect(queries.getSession(db).get(id)).toBeUndefined();
      expect(isSessionDeletionFenced(db, id)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, primaryKey)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, canonicalKey)).toBe(true);
      const tombRows = db
        .prepare(
          "SELECT backend_key FROM session_deletion_tombstones WHERE session_id = ? ORDER BY backend_key"
        )
        .all(id) as Array<{ backend_key: string }>;
      expect(tombRows.map((r) => r.backend_key).sort()).toEqual(
        [primaryKey, canonicalKey].sort()
      );

      // Neither root nor detached grandchild PID remains alive within bounded timeout.
      expect(
        await waitUntil(
          () => !pidAlive(pids!.rootPid) && !pidAlive(pids!.grandchildPid),
          10000
        )
      ).toBe(true);
      expect(pidAlive(pids!.rootPid)).toBe(false);
      expect(pidAlive(pids!.grandchildPid)).toBe(false);
      expect(await transport.exists(primaryKey)).toBe(false);
      expect(hasSession(primaryKey)).toBe(false);

      // AttachSession.attach with spawn refused by tombstone fence; zero replacement process.
      const replacementPidFile = path.join(workDir, "replacement.pid");
      await expectFencedAttachSpawnsNothing(
        transport,
        db,
        primaryKey,
        workDir,
        replacementPidFile
      );
      expect(hasSession(primaryKey)).toBe(false);
      expect(getSession(primaryKey)).toBeUndefined();
      expect(await transport.exists(primaryKey)).toBe(false);

      // Tombstoned canonical key (never running) also refused with zero spawn.
      const canonicalPidFile = path.join(workDir, "canonical-spawn.pid");
      await expectFencedAttachSpawnsNothing(
        transport,
        db,
        canonicalKey,
        workDir,
        canonicalPidFile
      );
      expect(hasSession(canonicalKey)).toBe(false);

      // Create for tombstoned session id or backend key refused by DB trigger.
      expect(() => addDbSessionRow(db, id, primaryKey, workDir)).toThrow(
        /session deletion is in progress/i
      );
      const cloneId = `${id}-clone`;
      expect(() => addDbSessionRow(db, cloneId, primaryKey, workDir)).toThrow(
        /session deletion is in progress/i
      );
      expect(queries.getSession(db).get(id)).toBeUndefined();
      expect(queries.getSession(db).get(cloneId)).toBeUndefined();
    } finally {
      await transport.kill(primaryKey).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 60_000);

  it("forced backend.kill rejection returns 503 with tombstone fence blocking concurrent attach/create; retry DELETE resumes to 200 and kills tree", async () => {
    const transport = new LocalTransport();
    const backend = getSessionBackend();
    const db = getDb();

    const dir = makeTrackedTempDir("stoa-del-retry-");
    const workDir = fs.realpathSync(dir);
    const id = `delpty-${crypto.randomUUID()}`;
    const primaryKey = `custom-retry-${crypto.randomUUID()}`;
    const canonicalKey = backendKeyForSession({
      id,
      tmux_name: null,
      agent_type: "shell",
    });
    addDbSessionRow(db, id, primaryKey, workDir);

    let pids: { rootPid: number; grandchildPid: number } | null = null;
    try {
      pids = await spawnRealTree(transport, backend, primaryKey, workDir);

      const killSpy = vi
        .spyOn(backend, "kill")
        .mockRejectedValueOnce(
          new Error("injected first backend.kill failure")
        );

      const consoleErrSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      let failed: Awaited<ReturnType<typeof callDeleteSession>>;
      try {
        failed = await callDeleteSession(id);
      } finally {
        consoleErrSpy.mockRestore();
      }

      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({
        error:
          "Failed to stop the session backend. The deletion is safely claimed; retry to continue.",
      });
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(primaryKey);

      // Tombstone fence still present, session row NOT deleted, original tree alive.
      expect(isSessionDeletionFenced(db, id)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, primaryKey)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, canonicalKey)).toBe(true);
      expect(queries.getSession(db).get(id)).toBeDefined();
      expect(pidAlive(pids.rootPid)).toBe(true);
      expect(pidAlive(pids.grandchildPid)).toBe(true);
      expect(await transport.exists(primaryKey)).toBe(true);

      // Concurrent attach/create on tombstoned canonical key (no live process!)
      // is refused purely by fence and spawns ZERO replacement process.
      const canonicalSpawnFile = path.join(workDir, "canon-replacement.pid");
      await expectFencedAttachSpawnsNothing(
        transport,
        db,
        canonicalKey,
        workDir,
        canonicalSpawnFile
      );
      expect(hasSession(canonicalKey)).toBe(false);

      // Concurrent attach with spawn on tombstoned primary key also refused and
      // does not replace or disturb the running session.
      const primarySpawnFile = path.join(workDir, "primary-replacement.pid");
      const recB = makeSinkRecorder();
      const concurrentB = new AttachSession(transport, recB.sink, (k) =>
        isSessionDeletionBackendKeyFenced(db, k)
      );
      await concurrentB.attach(
        primaryKey,
        {
          binary: process.execPath,
          args: ["-e", replacementScript(primarySpawnFile)],
          cwd: workDir,
        },
        false,
        80,
        24
      );
      expect(recB.errors).toEqual(["Session deletion is in progress"]);
      expect(recB.events).toEqual([
        { type: "error", data: "Session deletion is in progress" },
      ]);
      expect(concurrentB.key).toBeNull();
      concurrentB.detach();

      // Concurrent create (SQL INSERT) for tombstoned id/key is refused.
      expect(() => addDbSessionRow(db, id, primaryKey, workDir)).toThrow(
        /session deletion is in progress/i
      );
      const concurrentId = `${id}-concurrent`;
      expect(() =>
        addDbSessionRow(db, concurrentId, primaryKey, workDir)
      ).toThrow(/session deletion is in progress/i);
      expect(queries.getSession(db).get(concurrentId)).toBeUndefined();

      await new Promise((r) => setTimeout(r, 300));
      expect(fs.existsSync(canonicalSpawnFile)).toBe(false);
      expect(fs.existsSync(primarySpawnFile)).toBe(false);
      expect(pidAlive(pids.rootPid)).toBe(true);
      expect(pidAlive(pids.grandchildPid)).toBe(true);

      // Retry DELETE with real backend.kill resumes cleanly to 200 { success: true }.
      const retried = await callDeleteSession(id);
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ success: true });
      expect(killSpy).toHaveBeenCalledTimes(2);
      expect(killSpy.mock.calls).toEqual([[primaryKey], [primaryKey]]);

      expect(queries.getSession(db).get(id)).toBeUndefined();
      expect(isSessionDeletionFenced(db, id)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, primaryKey)).toBe(true);
      expect(isSessionDeletionBackendKeyFenced(db, canonicalKey)).toBe(true);
      const tombRows = db
        .prepare(
          "SELECT backend_key FROM session_deletion_tombstones WHERE session_id = ? ORDER BY backend_key"
        )
        .all(id) as Array<{ backend_key: string }>;
      expect(tombRows.map((r) => r.backend_key).sort()).toEqual(
        [primaryKey, canonicalKey].sort()
      );

      // Real process tree now reaped: neither root nor grandchild alive.
      expect(
        await waitUntil(
          () => !pidAlive(pids!.rootPid) && !pidAlive(pids!.grandchildPid),
          10000
        )
      ).toBe(true);
      expect(pidAlive(pids.rootPid)).toBe(false);
      expect(pidAlive(pids.grandchildPid)).toBe(false);
      expect(await transport.exists(primaryKey)).toBe(false);
      expect(hasSession(primaryKey)).toBe(false);

      // Post-completion attach with spawn still fenced -> zero respawn.
      const postRetryPidFile = path.join(workDir, "post-retry.pid");
      await expectFencedAttachSpawnsNothing(
        transport,
        db,
        primaryKey,
        workDir,
        postRetryPidFile
      );
      expect(fs.existsSync(primarySpawnFile)).toBe(false);
      expect(fs.existsSync(canonicalSpawnFile)).toBe(false);
    } finally {
      await transport.kill(primaryKey).catch(() => {});
      removeTempDirBestEffort(dir);
    }
  }, 60_000);
});

afterAll(() => {
  for (const dir of trackedTempDirs) removeTempDirBestEffort(dir);
  trackedTempDirs.clear();
  if (originalStoaHome === undefined) delete process.env.STOA_HOME;
  else process.env.STOA_HOME = originalStoaHome;
  removeTempDirBestEffort(isolatedStoaHome);
});

describe("Real PTY session suite orphan teardown assertions (line 98)", () => {
  it("no surviving tracked/tree PIDs, no unforced survivors from cleanup, zero registry sessions, isolated temp DB/STOA_HOME", async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
    expect(listSessions()).toHaveLength(0);
    expect(listSessions().some((s) => s.alive)).toBe(false);
    expect(orphanCleanupSurvivors).toEqual([]);

    const allPids = new Set<number>([...trackedPids, ...treePids]);
    await waitUntil(() => [...allPids].every((p) => !pidAlive(p)), 5000);
    const alive = [...allPids].filter((p) => pidAlive(p));
    for (const pid of alive) killPidTreeBestEffort(pid);
    expect(alive).toEqual([]);

    await new Promise((r) => setTimeout(r, 300));
    expect(await persistentChildPids(process.pid)).toEqual([]);
    expect(await canConnect(hostAddress())).toBe(false);

    // Isolation checks: unique per-process IPC name, temp DB_PATH + STOA_HOME.
    expect(process.env.STOA_PTY_HOST_NAME).toBe("stoa-pty-s-" + process.pid);
    expect(process.env.STOA_HOME).toBe(isolatedStoaHome);
    expect(
      path
        .relative(os.tmpdir(), path.resolve(isolatedStoaHome))
        .startsWith("..")
    ).toBe(false);
    const dbPath = path.resolve(process.env.DB_PATH!);
    expect(path.relative(os.tmpdir(), dbPath).startsWith("..")).toBe(false);
    expect(process.env.DB_PATH).toBe(
      (globalThis as { __stoaTestDbPath?: string }).__stoaTestDbPath
    );
    expect(dbPath.startsWith(path.resolve(process.cwd()) + path.sep)).toBe(
      false
    );
    expect(normalizePathForCompare(dbPath)).not.toBe(
      normalizePathForCompare(path.join(process.cwd(), "stoa.db"))
    );
  }, 45_000);
});
