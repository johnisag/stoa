/**
 * Read-only observer attach (the mini-terminal preview primitive): it must
 * stream output + a snapshot but NEVER register as a sizing client, so watching
 * a worker can't shrink its pty for the real viewer. Two layers:
 *  - AttachSession (unit, mock transport): observer ignores input + resize.
 *  - LocalTransport + a real PtySession (integration): an observer doesn't move
 *    the pty size, while a normal client still does (min-size policy).
 */
process.env.STOA_BACKEND = "pty";
process.env.STOA_PTY_HOST = "0";
process.env.STOA_PTY_HOST_NAME = "stoa-pty-o-" + process.pid;

import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import { execFileSync } from "child_process";
import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import type {
  PtyTransport,
  AttachRequest,
} from "@/lib/session-backend/pty/transport";
import { LocalTransport } from "@/lib/session-backend/pty/transport";
import {
  getSession,
  listSessions,
  _resetRegistryForTests,
} from "@/lib/session-backend/pty/registry";
import { hostAddress } from "@/lib/session-backend/pty/protocol";
import { isWindows } from "@/lib/platform";

const originalStoaHome = process.env.STOA_HOME;
const isolatedStoaHome = fs.mkdtempSync(
  path.join(os.tmpdir(), "stoa-pty-obs-home-")
);
process.env.STOA_HOME = isolatedStoaHome;

const ALIVE = ["-e", "setInterval(() => {}, 1000)"];

describe("AttachSession — observer mode is read-only", () => {
  function harness() {
    const calls = {
      attaches: [] as AttachRequest[],
      writes: [] as string[],
      resizes: [] as Array<{ cols: number; rows: number }>,
    };
    const transport = {
      write: (_key: string, data: string) => calls.writes.push(data),
      attachStream: vi.fn(async (req: AttachRequest) => {
        calls.attaches.push(req);
        return {
          snapshot: "",
          resize: (cols: number, rows: number) =>
            calls.resizes.push({ cols, rows }),
          detach: () => {},
        };
      }),
    } as unknown as PtyTransport;
    const session = new AttachSession(transport, {
      output: () => {},
      exit: () => {},
      error: () => {},
      reset: () => {},
    });
    return { calls, session };
  }

  it("passes observer:true to attachStream and swallows input + resize", async () => {
    const { calls, session } = harness();
    await session.attach("k", undefined, true);
    expect(calls.attaches[0].observer).toBe(true);

    session.write("hello");
    session.resize(20, 10);
    expect(calls.writes).toHaveLength(0); // input dropped
    expect(calls.resizes).toHaveLength(0); // never resizes the watched session
  });

  it("a normal (non-observer) attach still forwards input + resize", async () => {
    const { calls, session } = harness();
    await session.attach("k");
    expect(calls.attaches[0].observer).toBeFalsy();

    session.write("hello");
    session.resize(20, 10);
    expect(calls.writes).toEqual(["hello"]);
    expect(calls.resizes).toEqual([{ cols: 20, rows: 10 }]);
  });
});

describe("LocalTransport observer — no sizing contribution", () => {
  afterEach(async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
  });

  it("an observer never shrinks the pty, but a real client does", async () => {
    const t = new LocalTransport();

    // Real viewer spawns the session at 100x40.
    const viewer = await t.attachStream({
      key: "obs-1",
      spawn: { binary: "node", args: ALIVE, cwd: process.cwd() },
      cols: 100,
      rows: 40,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(getSession("obs-1")!.cols).toBe(100);
    expect(getSession("obs-1")!.rows).toBe(40);

    // A tiny OBSERVER attaches — gets a snapshot, but must NOT shrink the pty.
    const obs = await t.attachStream({
      key: "obs-1",
      cols: 20,
      rows: 10,
      observer: true,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(typeof obs.snapshot).toBe("string");
    expect(getSession("obs-1")!.cols).toBe(100); // unchanged
    expect(getSession("obs-1")!.rows).toBe(40);

    // Observer resize is a no-op too.
    obs.resize(5, 5);
    expect(getSession("obs-1")!.cols).toBe(100);

    // Contrast: a NORMAL second client at 20x10 does shrink (min-size policy).
    const small = await t.attachStream({
      key: "obs-1",
      cols: 20,
      rows: 10,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(getSession("obs-1")!.cols).toBe(20);

    // Detaching the observer doesn't touch sizing (it owns no client slot).
    obs.detach();
    expect(getSession("obs-1")!.cols).toBe(20);

    viewer.detach();
    small.detach();
  });
});

const trackedPids = new Set<number>();
const tempDirs = new Set<string>();
let obsKeyCounter = 0;

function trackRegistryPids(): void {
  for (const s of listSessions()) trackedPids.add(s.pid);
}

async function waitFor(
  fn: () => boolean | Promise<boolean>,
  ms = 10000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return fn();
}

function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  } catch {
    // Best-effort; afterAll sweeps again.
  }
}

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen >= 0 && /^\s*[ZX]/.test(stat.slice(rparen + 1))) return false;
    } catch {
      // Fall through.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killPidBestEffort(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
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

function observerChildScript(canaryFile: string, dimsFile: string): string {
  return `
const fs = require('fs');
let seq = 0;
function reportDims() {
  try {
    let cols = process.stdout.columns;
    let rows = process.stdout.rows;
    if (process.platform === 'win32') {
      const out = require('child_process').execFileSync('mode.com', ['con'], { encoding: 'utf8', timeout: 3000 });
      const nums = [...out.matchAll(/:\\s+(\\d+)\\b/g)].map((m) => Number(m[1]));
      if (nums.length >= 2) { rows = nums[0]; cols = nums[1]; }
    } else {
      const ws = process.stdout.getWindowSize();
      cols = ws[0]; rows = ws[1];
    }
    seq += 1;
    fs.writeFileSync(${JSON.stringify(dimsFile)}, JSON.stringify({ cols, rows, seq }));
  } catch (_e) {}
}
reportDims();
setInterval(reportDims, 150);
setInterval(() => { process.stdout.write('OBS_TICK\\r\\n'); }, 120);
process.stdout.write('OBS_READY\\r\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.includes('MAKE_CANARY_FILE')) {
    fs.writeFileSync(${JSON.stringify(canaryFile)}, 'CANARY_WRITTEN');
    process.stdout.write('CANARY_WROTE\\r\\n');
  } else {
    process.stdout.write('OTHER_INPUT_RECEIVED\\r\\n');
  }
});
`;
}

function makeRecordingSink() {
  const outputs: string[] = [];
  const exitCodes: number[] = [];
  const errors: string[] = [];
  const events: Array<{ type: string; data?: string; code?: number }> = [];
  let resets = 0;
  return {
    outputs,
    exitCodes,
    errors,
    events,
    resets: () => resets,
    sink: {
      output: (data: string) => {
        outputs.push(data);
        events.push({ type: "output", data });
      },
      exit: (code: number) => {
        exitCodes.push(code);
        events.push({ type: "exit", code });
      },
      error: (message: string) => {
        errors.push(message);
        events.push({ type: "error", data: message });
      },
      reset: () => {
        resets += 1;
        events.push({ type: "reset" });
      },
    },
  };
}

describe("Real PTY observer output without resize or input delivery", () => {
  afterEach(async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
    vi.restoreAllMocks();
  });

  it("observer handle + AttachSession receive output, ignore resize/write (child dims + canary file), non-observer control works", async () => {
    const transport = new LocalTransport();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-obs-pty-"));
    tempDirs.add(dir);
    const canonicalCwd = fs.realpathSync(dir);
    const canaryFile = path.join(dir, "observer-wrote-canary.txt");
    const dimsFile = path.join(dir, "child-dims.json");
    const key = `obs-real-${process.pid}-${++obsKeyCounter}`;

    const readDims = (): { cols: number; rows: number; seq: number } | null => {
      try {
        return JSON.parse(fs.readFileSync(dimsFile, "utf8"));
      } catch {
        return null;
      }
    };

    const viewerRec = makeRecordingSink();
    const realViewer = new AttachSession(transport, viewerRec.sink);
    let obsHandle: {
      resize: (c: number, r: number) => void;
      detach: () => void;
    } | null = null;
    let obsSession: AttachSession | null = null;

    try {
      await realViewer.attach(
        key,
        {
          binary: process.execPath,
          args: ["-e", observerChildScript(canaryFile, dimsFile)],
          cwd: canonicalCwd,
        },
        false,
        120,
        40
      );
      trackRegistryPids();
      expect(viewerRec.errors).toEqual([]);
      expect(await transport.exists(key)).toBe(true);

      const session = getSession(key)!;
      expect(session).toBeDefined();
      expect(session.cols).toBe(120);
      expect(session.rows).toBe(40);

      const gotInitialDims = await waitFor(() => {
        const d = readDims();
        return !!d && d.cols === 120 && d.rows === 40;
      });
      expect(gotInitialDims).toBe(true);

      const ptyObj = (
        session as unknown as {
          pty: { resize: (c: number, r: number) => void };
        }
      ).pty;
      const ptyResizeSpy = vi.spyOn(ptyObj, "resize");

      // 1. Raw AttachHandle from attachStream with observer:true.
      const obsLive: string[] = [];
      obsHandle = await transport.attachStream({
        key,
        observer: true,
        cols: 20,
        rows: 10,
        onOutput: (d) => obsLive.push(d),
        onExit: () => {},
      });
      expect(
        typeof (obsHandle as unknown as { snapshot: string }).snapshot
      ).toBe("string");
      const obsLiveGotStream = await waitFor(() =>
        obsLive.join("").includes("OBS_TICK")
      );
      expect(obsLiveGotStream).toBe(true);

      // 2. Observer AttachSession (what server.ts builds for observer sockets).
      const obsRec = makeRecordingSink();
      obsSession = new AttachSession(transport, obsRec.sink);
      await obsSession.attach(key, undefined, true, 25, 12);
      expect(obsRec.events[0]?.type).toBe("reset");
      expect(obsRec.errors).toEqual([]);
      expect(obsRec.outputs.length).toBeGreaterThan(0);
      const outputsAtAttach = obsRec.outputs.length;
      const gotLiveOnAttachSession = await waitFor(
        () => obsRec.outputs.length > outputsAtAttach
      );
      expect(gotLiveOnAttachSession).toBe(true);

      // Fire hostile resize/write frames via observer handle AND observer session.
      const dimsBefore = readDims()!;
      expect(dimsBefore).not.toBeNull();
      const seenDimStrings = new Set<string>();

      obsHandle!.resize(15, 8);
      obsHandle!.resize(5, 5);
      obsSession.resize(20, 10);
      obsSession.resize(5, 5);
      obsSession.resize(0, 0);
      obsSession.write("MAKE_CANARY_FILE\r");
      obsSession.write("MAKE_CANARY_FILE\r");

      const sawSamples = await waitFor(() => {
        const d = readDims();
        if (d) seenDimStrings.add(`${d.cols}x${d.rows}`);
        return !!d && d.seq >= dimsBefore.seq + 4;
      }, 10000);
      expect(sawSamples).toBe(true);
      const settledDims = readDims();
      if (settledDims)
        seenDimStrings.add(`${settledDims.cols}x${settledDims.rows}`);

      // Child never received the observer's stdin payload -> marker file absent.
      expect(fs.existsSync(canaryFile)).toBe(false);
      expect(obsLive.join("")).not.toContain("CANARY_WROTE");
      expect(obsLive.join("")).not.toContain("OTHER_INPUT_RECEIVED");
      expect(obsRec.outputs.join("")).not.toContain("CANARY_WROTE");
      expect(obsRec.outputs.join("")).not.toContain("OTHER_INPUT_RECEIVED");

      // Child-reported dimensions never moved from 120x40 on any sample.
      expect([...seenDimStrings]).toEqual(["120x40"]);
      expect(session.cols).toBe(120);
      expect(session.rows).toBe(40);
      // Underlying real node-pty.resize was never invoked.
      expect(ptyResizeSpy).not.toHaveBeenCalled();

      // Positive control 1: non-observer viewer.write DOES reach child stdin.
      realViewer.write("MAKE_CANARY_FILE\r");
      const controlWroteFile = await waitFor(() => fs.existsSync(canaryFile));
      expect(controlWroteFile).toBe(true);
      expect(fs.readFileSync(canaryFile, "utf8")).toBe("CANARY_WRITTEN");

      // Positive control 2: non-observer resize reaches pty once; observer owns
      // no min-size slot so child dimensions actually reach 130x45 (not clamped
      // to observer's 20x10 / 25x12).
      ptyResizeSpy.mockClear();
      realViewer.resize(130, 45);
      realViewer.resize(130, 45);
      expect(ptyResizeSpy).toHaveBeenCalledTimes(1);
      expect(ptyResizeSpy).toHaveBeenCalledWith(130, 45);
      const childReachedNewDims = await waitFor(() => {
        const d = readDims();
        return !!d && d.cols === 130 && d.rows === 45;
      });
      expect(childReachedNewDims).toBe(true);

      // Detaching observers and viewer leaves session alive.
      obsHandle.detach();
      obsHandle = null;
      obsSession.detach();
      obsSession = null;
      realViewer.detach();
      expect(await transport.exists(key)).toBe(true);
    } finally {
      try {
        obsHandle?.detach();
      } catch {
        // Best effort.
      }
      try {
        obsSession?.detach();
      } catch {
        // Best effort.
      }
      await transport.kill(key).catch(() => {});
    }
  }, 45_000);
});

afterAll(() => {
  if (originalStoaHome === undefined) delete process.env.STOA_HOME;
  else process.env.STOA_HOME = originalStoaHome;
  removeTempDir(isolatedStoaHome);
  for (const dir of tempDirs) removeTempDir(dir);
  tempDirs.clear();
});

describe("Observer PTY suite orphan teardown assertions (line 98)", () => {
  it("no surviving tracked PIDs, no persistent worker child processes, no registry sessions or daemon socket", async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
    expect(listSessions()).toHaveLength(0);

    await waitFor(() => [...trackedPids].every((p) => !processExists(p)), 5000);
    const alive = [...trackedPids].filter((p) => processExists(p));
    for (const pid of alive) killPidBestEffort(pid);
    expect(alive).toEqual([]);

    await new Promise((r) => setTimeout(r, 300));
    expect(await persistentChildPids(process.pid)).toEqual([]);
    expect(await canConnect(hostAddress())).toBe(false);

    const dbPath = path.resolve(process.env.DB_PATH!);
    expect(path.relative(os.tmpdir(), dbPath).startsWith("..")).toBe(false);
    expect(
      path
        .relative(os.tmpdir(), path.resolve(isolatedStoaHome))
        .startsWith("..")
    ).toBe(false);
  }, 45_000);
});
