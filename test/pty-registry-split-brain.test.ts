/**
 * Regression: the custom server holds TWO copies of the pty registry module.
 *
 * `server.ts` is run through tsx while Next compiles `app/api/**` into its own
 * module graph, so each side loads its own copy of
 * `lib/session-backend/pty/registry.ts`. With a module-level Map that was really
 * two Maps: the terminal WebSocket attach (server.ts) spawned a PTY that
 * `POST /api/sessions/[id]/read` (route bundle) could not find, so the read route
 * answered "Session is not running" for a session that was very much alive.
 *
 * The duplication is reproduced below with `vi.resetModules()` + a fresh dynamic
 * import, which yields a second module instance in the same process — the shape
 * the deployed server has. node-pty is faked, so no child process is started.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

interface FakePty {
  pid: number;
  written: string[];
  onData(cb: (d: string) => void): { dispose: () => void };
  onExit(cb: (e: { exitCode: number }) => void): { dispose: () => void };
  emitExit(exitCode: number): void;
  write(d: string): void;
  resize(): void;
  kill(): void;
}

const harness = vi.hoisted(() => ({
  nextPid: 40000,
  fakes: [] as Array<{
    pid: number;
    written: string[];
    emitExit: (code: number) => void;
  }>,
}));

function makeFakePty(): FakePty {
  const pid = harness.nextPid++;
  const written: string[] = [];
  const dataCbs = new Set<(d: string) => void>();
  const exitCbs = new Set<(e: { exitCode: number }) => void>();
  const emitExit = (exitCode: number) => {
    for (const cb of [...exitCbs]) cb({ exitCode });
  };
  harness.fakes.push({ pid, written, emitExit });
  return {
    pid,
    written,
    onData(cb) {
      dataCbs.add(cb);
      return { dispose: () => dataCbs.delete(cb) };
    },
    onExit(cb) {
      exitCbs.add(cb);
      return { dispose: () => exitCbs.delete(cb) };
    },
    emitExit,
    write(d) {
      written.push(d);
    },
    resize() {},
    kill() {
      setTimeout(() => emitExit(0), 0);
    },
  };
}

vi.mock("node-pty", () => ({
  spawn: () => makeFakePty(),
}));

vi.mock("@/lib/session-backend/pty/pty-session", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/session-backend/pty/pty-session")
    >();
  // Fake IPty PIDs (40000+) are synthetic: never run real taskkill / process.kill
  // on them during registry reset teardown (also after vi.resetModules()).
  actual.PtySession.prototype.killAndWait = async function (this: unknown) {
    (this as import("@/lib/session-backend/pty/pty-session").PtySession).kill();
    return true;
  };
  return actual;
});

import {
  spawnSession,
  hasSession,
  getSession,
  listSessions,
  _resetRegistryForTests,
} from "@/lib/session-backend/pty/registry";

const KEY = "stoa-split-brain";
// Spawn validation requires a real executable even though node-pty itself is faked.
const spec = {
  binary: process.execPath,
  args: [] as string[],
  cwd: process.cwd(),
};

/** Load a SECOND, independent instance of the registry module in this process. */
async function otherInstance() {
  vi.resetModules();
  return import("@/lib/session-backend/pty/registry");
}

afterEach(async () => {
  await _resetRegistryForTests();
  harness.fakes.length = 0;
  vi.resetModules();
});

describe("pty registry survives duplicate module instances", () => {
  it("shows a session spawned by server.ts to the route bundle", async () => {
    const session = spawnSession(KEY, spec);
    const other = await otherInstance();

    // backend.exists() in the read route resolves through this copy.
    expect(other.hasSession(KEY)).toBe(true);
    // Same PtySession object, not a look-alike copy: identity is carried across.
    expect(other.getSession(KEY)).toBe(session);
    expect(other.getSession(KEY)?.alive).toBe(true);
    expect(other.listSessions().map((s) => s.key)).toEqual([KEY]);
  });

  it("shows a session the route bundle spawned to server.ts", async () => {
    const other = await otherInstance();
    const session = other.spawnSession(KEY, spec);

    expect(hasSession(KEY)).toBe(true);
    expect(getSession(KEY)).toBe(session);
  });

  it("routes input written by the other copy to the same pty", async () => {
    spawnSession(KEY, spec);
    const other = await otherInstance();
    const fake = harness.fakes[0];

    other.getSession(KEY)?.write("prompt text\r");

    expect(fake.written).toEqual(["prompt text\r"]);
  });

  it("reaps the entry in every copy once the process exits", async () => {
    const session = spawnSession(KEY, spec);
    const other = await otherInstance();

    // Exit handlers were registered by the spawning copy; deleteByIdentity must
    // clear the shared entry the other copy reads.
    harness.fakes[0].emitExit(0);

    expect(session.alive).toBe(false);
    expect(hasSession(KEY)).toBe(false);
    expect(other.hasSession(KEY)).toBe(false);
  });

  it("kills across copies: an explicit kill from the other copy is visible here", async () => {
    const session = spawnSession(KEY, spec);
    const other = await otherInstance();

    other.killSession(KEY);

    expect(hasSession(KEY)).toBe(false);
    expect(session.dying || !session.alive).toBe(true);
  });

  it("waits for a cross-copy kill through the shared session", async () => {
    spawnSession(KEY, spec);
    const other = await otherInstance();

    await other.killSessionAndWait(KEY, 1000);

    expect(hasSession(KEY)).toBe(false);
    expect(other.hasSession(KEY)).toBe(false);
    expect(listSessions()).toEqual([]);
  });
});
