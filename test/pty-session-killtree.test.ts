/**
 * Regression: on Windows, PtySession.killAndWait must reap the WHOLE process tree
 * via `taskkill /PID <pid> /T /F` BEFORE terminating root via pty.kill() — and must
 * NEVER skip taskkill merely because root already exited (skipping taskkill or
 * running it after root death orphans detached `.cmd` shim / node descendants).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const harness = vi.hoisted(() => ({
  events: [] as string[],
  execFileMock: vi.fn(),
  processKillMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  execFile: (
    bin: string,
    args: string[],
    opts: unknown,
    cb?: (e: Error | null) => void
  ) => harness.execFileMock(bin, args, opts, cb),
}));

// Force the Windows branch while keeping killTreeArgs real.
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return { ...actual, isWindows: true };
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
      if (autoExitOnKill) exits.forEach((cb) => cb({ exitCode: 1 }));
    }),
    write: vi.fn(),
    resize: vi.fn(),
    fireExit: (code = 0) => exits.forEach((cb) => cb({ exitCode: code })),
  };
}

function makeSession(pid: number, autoExitOnKill = true) {
  const pty = fakePty(pid, autoExitOnKill);
  const session = new PtySession({
    key: "codex-1",
    cwd: ".",
    pty: pty as never,
    cols: 80,
    rows: 24,
  });
  return { session, pty };
}

beforeEach(() => {
  harness.events.length = 0;
  harness.execFileMock.mockReset();
  harness.execFileMock.mockImplementation(
    (
      _bin: string,
      _args: string[],
      _opts: unknown,
      cb?: (e: Error | null) => void
    ) => {
      harness.events.push("taskkill");
      cb?.(null);
      return undefined;
    }
  );
  harness.processKillMock.mockReset();
  vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
    harness.events.push(`process.kill:${pid}`);
    return harness.processKillMock(pid);
  }) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PtySession.killAndWait — Windows tree teardown", () => {
  it("runs taskkill /PID <pid> /T /F BEFORE pty.kill() with bounded options", async () => {
    const { session, pty } = makeSession(424242);
    const exited = await session.killAndWait(500);

    expect(exited).toBe(true);
    expect(harness.execFileMock).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = harness.execFileMock.mock.calls[0];
    expect(bin).toBe("taskkill");
    expect(args).toEqual(["/PID", "424242", "/T", "/F"]);
    expect(opts).toMatchObject({ windowsHide: true });
    expect(opts.timeout).toBeGreaterThan(0);
    expect(opts.maxBuffer).toBeGreaterThan(0);

    expect(pty.kill).toHaveBeenCalledTimes(1);
    const taskkillIdx = harness.events.indexOf("taskkill");
    const ptyKillIdx = harness.events.indexOf("pty.kill");
    expect(taskkillIdx).toBeGreaterThanOrEqual(0);
    expect(ptyKillIdx).toBeGreaterThan(taskkillIdx);
  });

  it("still runs taskkill /T /F when the root already exited (never skips on root death)", async () => {
    const { session, pty } = makeSession(424243, false);
    // Root already exited before killAndWait begins.
    pty.fireExit(0);

    const exited = await session.killAndWait(50);

    expect(exited).toBe(true);
    expect(harness.execFileMock).toHaveBeenCalledTimes(1);
    expect(harness.execFileMock.mock.calls[0][0]).toBe("taskkill");
    expect(harness.execFileMock.mock.calls[0][1]).toEqual([
      "/PID",
      "424243",
      "/T",
      "/F",
    ]);
  });

  it("still runs taskkill when root survives taskkill without exiting (timeout bounded)", async () => {
    const { session, pty } = makeSession(424244, false);
    // pty.kill fires exit on a later turn (simulating slow teardown after taskkill).
    pty.kill.mockImplementation(() => {
      harness.events.push("pty.kill");
      setTimeout(() => pty.fireExit(0), 10);
    });

    const exited = await session.killAndWait(1000);

    expect(exited).toBe(true);
    expect(harness.execFileMock).toHaveBeenCalledTimes(1);
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(harness.events.indexOf("pty.kill")).toBeGreaterThan(
      harness.events.indexOf("taskkill")
    );
  });

  it("degrades to root kill when taskkill fails, and never throws", async () => {
    harness.execFileMock.mockImplementation(
      (
        _bin: string,
        _args: string[],
        _opts: unknown,
        cb?: (e: Error | null) => void
      ) => {
        harness.events.push("taskkill");
        cb?.(new Error("taskkill failed"));
        return undefined;
      }
    );
    const { session, pty } = makeSession(424245);

    const exited = await session.killAndWait(500);

    expect(exited).toBe(true);
    expect(harness.processKillMock).toHaveBeenCalledWith(424245);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("never taskkills or signals an unsafe PID (self, 0, 1, negative)", async () => {
    for (const unsafePid of [process.pid, process.ppid, 0, 1, -5]) {
      harness.execFileMock.mockClear();
      harness.events.length = 0;
      const { session, pty } = makeSession(unsafePid);

      await session.killAndWait(50);

      expect(harness.execFileMock).not.toHaveBeenCalled();
      expect(pty.kill).toHaveBeenCalledTimes(1); // fake pty.kill only, no OS signal
      expect(harness.processKillMock).not.toHaveBeenCalled();
    }
  });
});
