/**
 * POSIX tree teardown unit tests (fake IPty + mocked child_process.execFile — NO
 * real node-pty and NO real process signals, so this belongs in `unit`).
 *
 * Contract: snapshot descendants via structured `ps` argv BEFORE killing root
 * (so children can't be reparented away first and `detached: true` grandchildren
 * in their own process groups are still found by their pre-kill PPID chain), then
 * signal descendants by PID + root process group with ESRCH tolerance, never
 * touching self/ppid/0/1 or unrelated PIDs, with bounded execFile timeout/buffer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const harness = vi.hoisted(() => ({
  events: [] as string[],
  execFileMock: vi.fn(),
  processKillImpl: vi.fn((_pid: number, _sig?: string | number) => true),
}));

vi.mock("child_process", () => ({
  execFile: (
    bin: string,
    args: string[],
    opts: unknown,
    cb?: (e: Error | null, stdout?: string, stderr?: string) => void
  ) => harness.execFileMock(bin, args, opts, cb),
}));

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return { ...actual, isWindows: false };
});

import { PtySession } from "@/lib/session-backend/pty/pty-session";

type ExitCb = (e: { exitCode: number }) => void;
function fakePty(pid: number, autoExitOnKill = true) {
  const exits: ExitCb[] = [];
  return {
    pid,
    onData: () => ({ dispose() {} }),
    onExit: (cb: ExitCb) => {
      exits.push(cb);
      return { dispose() {} };
    },
    kill: vi.fn(() => {
      harness.events.push("pty.kill");
      if (autoExitOnKill) exits.forEach((cb) => cb({ exitCode: 0 }));
    }),
    write: vi.fn(),
    resize: vi.fn(),
  };
}

function makeSession(pid: number, autoExitOnKill = true) {
  const pty = fakePty(pid, autoExitOnKill);
  const session = new PtySession({
    key: "posix-tree-1",
    cwd: ".",
    pty: pty as never,
    cols: 80,
    rows: 24,
  });
  return { session, pty };
}

function mockPsResult(err: Error | null, stdout: string): void {
  harness.execFileMock.mockImplementation(
    (
      _bin: string,
      _args: string[],
      _opts: unknown,
      cb?: (e: Error | null, stdout?: string, stderr?: string) => void
    ) => {
      harness.events.push("ps");
      cb?.(err, stdout, "");
      return undefined;
    }
  );
}

function signalCalls(): Array<[number, unknown]> {
  return harness.processKillImpl.mock.calls.map(([pid, sig]) => [pid, sig]);
}

beforeEach(() => {
  harness.events.length = 0;
  harness.execFileMock.mockReset();
  harness.processKillImpl.mockReset();
  harness.processKillImpl.mockImplementation(
    (pid: number, sig?: string | number) => {
      harness.events.push(`kill:${pid}`);
      void sig;
      return true;
    }
  );
  mockPsResult(null, "");
  vi.spyOn(process, "kill").mockImplementation(((
    pid: number,
    sig?: string | number
  ) => harness.processKillImpl(pid, sig)) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PtySession.killAndWait — POSIX group + descendant teardown", () => {
  it("snapshots descendants via structured ps BEFORE killing, kills tree PIDs + root group, never unrelated/self", async () => {
    const rootPid = 42420;
    mockPsResult(
      null,
      [
        "1 0",
        `${rootPid} 1`,
        "50001 42420", // child 1
        "50002 42420", // child 2
        "60001 50001", // grandchild
        "70001 60001", // great-grandchild (deepest)
        "70001 60001", // duplicate row tolerance
        "88888 99999", // unrelated subtree — must NEVER be signaled
        "99999 1",
        "malformed row",
        "0 1", // pid 0 never safe to kill
      ].join("\n") + "\n"
    );
    const { session, pty } = makeSession(rootPid);

    const exited = await session.killAndWait(1000);

    expect(exited).toBe(true);
    expect(harness.execFileMock).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = harness.execFileMock.mock.calls[0];
    expect(bin).toBe("ps");
    expect(args).toEqual(["-A", "-o", "pid=,ppid="]);
    expect(opts).toMatchObject({ windowsHide: true, encoding: "utf8" });
    expect(opts.timeout).toBeGreaterThan(0);
    expect(opts.maxBuffer).toBeGreaterThan(0);

    const calls = signalCalls();
    // Root process group signaled with SIGKILL, plus root PID directly.
    expect(calls).toContainEqual([-rootPid, "SIGKILL"]);
    expect(calls).toContainEqual([rootPid, "SIGKILL"]);
    // Every descendant found by the pre-kill PPID walk is signaled by PID
    // (covers `detached: true` grandchildren living in a different pgid).
    for (const childPid of [50001, 50002, 60001, 70001]) {
      expect(calls).toContainEqual([childPid, "SIGKILL"]);
    }
    // Unrelated PIDs and dangerous broadcast/self PIDs are never signaled.
    const forbidden = new Set([
      0,
      1,
      -1,
      88888,
      99999,
      process.pid,
      -process.pid,
      process.ppid,
      -process.ppid,
    ]);
    for (const [pid] of calls) {
      expect(forbidden.has(pid)).toBe(false);
    }

    // Snapshot strictly precedes every signal, and root pty.kill() also ran.
    const psIdx = harness.events.indexOf("ps");
    const firstKillIdx = harness.events.findIndex((e) => e.startsWith("kill:"));
    expect(psIdx).toBeGreaterThanOrEqual(0);
    expect(firstKillIdx).toBeGreaterThan(psIdx);
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(harness.events.indexOf("pty.kill")).toBeGreaterThan(firstKillIdx);
  });

  it("still kills the root process group when ps fails (never rejects)", async () => {
    mockPsResult(new Error("ps failed"), "");
    const { session, pty } = makeSession(42421);

    const exited = await session.killAndWait(500);

    expect(exited).toBe(true);
    expect(signalCalls()).toContainEqual([-42421, "SIGKILL"]);
    expect(signalCalls()).toContainEqual([42421, "SIGKILL"]);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("parses partial ps stdout even when ps exits non-zero (process vanished mid-scan)", async () => {
    mockPsResult(new Error("ps exited 1"), "42422 1\n50011 42422\n");
    const { session } = makeSession(42422);

    await session.killAndWait(500);

    expect(signalCalls()).toContainEqual([50011, "SIGKILL"]);
    expect(signalCalls()).toContainEqual([-42422, "SIGKILL"]);
  });

  it("tolerates ESRCH/EPERM from process.kill and continues to remaining targets", async () => {
    mockPsResult(null, "42423 1\n50012 42423\n50013 42423\n");
    harness.processKillImpl.mockImplementation((pid: number) => {
      harness.events.push(`kill:${pid}`);
      if (pid === 50012 || pid === -42423) {
        const err = new Error("gone/not permitted") as NodeJS.ErrnoException;
        err.code = pid === 50012 ? "ESRCH" : "EPERM";
        throw err;
      }
      return true;
    });
    const { session, pty } = makeSession(42423);

    const exited = await session.killAndWait(500);

    expect(exited).toBe(true);
    expect(signalCalls()).toContainEqual([50013, "SIGKILL"]);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("never runs ps or group kill for unsafe root PIDs (self, 0, 1, negative)", async () => {
    for (const unsafePid of [process.pid, process.ppid, 0, 1, -9]) {
      harness.execFileMock.mockClear();
      harness.events.length = 0;
      harness.processKillImpl.mockClear();
      const { session } = makeSession(unsafePid);

      await session.killAndWait(50);

      expect(harness.execFileMock).not.toHaveBeenCalled();
      expect(signalCalls()).toEqual([]);
    }
  });

  it("respects bounded waitForExit timeout when the child never emits exit", async () => {
    mockPsResult(null, "42424 1\n");
    const { session } = makeSession(42424, false);

    const start = Date.now();
    const exited = await session.killAndWait(40);
    const elapsed = Date.now() - start;

    expect(exited).toBe(false);
    expect(elapsed).toBeLessThan(2000);
    expect(signalCalls()).toContainEqual([-42424, "SIGKILL"]);
  });
});
