/**
 * Interactive agent TUIs (Claude Code, Hermes) decide whether to emit ANSI
 * colors from the PTY's environment: inherited NO_COLOR=1 or TERM=dumb strips
 * every SGR color while the PowerShell/shell prompt still colorizes. When Stoa
 * is started from a script/tool shell carrying those variables, they must not
 * leak into PTYs. These tests cover buildEnv directly and spawnSession's wiring
 * to node-pty without spawning real processes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ptyMock = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node-pty", () => ({
  spawn: ptyMock.spawn,
}));

vi.mock("@/lib/session-backend/pty/pty-session", () => ({
  PtySession: class FakePtySession {
    alive = true;
    dying = false;
    constructor(readonly opts: { key: string; pty: unknown }) {}
    onExit(): void {}
    kill(): void {}
  },
}));

import {
  buildEnv,
  spawnSession,
  killSession,
} from "@/lib/session-backend/pty/registry";

function colorEnvKeys(env: Record<string, string>): string[] {
  return Object.keys(env).filter(
    (k) =>
      k.toUpperCase() === "NO_COLOR" ||
      k === "TERM" ||
      k === "COLORTERM" ||
      k === "FORCE_COLOR"
  );
}

describe("PTY buildEnv", () => {
  beforeEach(() => {
    ptyMock.spawn.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("drops inherited NO_COLOR (any casing) without mutating process.env", () => {
    vi.stubEnv("NO_COLOR", "1");
    const env = buildEnv();
    expect(env.NO_COLOR).toBeUndefined();
    expect(Object.keys(env).some((k) => k.toUpperCase() === "NO_COLOR")).toBe(
      false
    );
    expect(process.env.NO_COLOR).toBe("1");
  });

  it("defaults TERM to xterm-256color when unset or TERM=dumb, and COLORTERM to truecolor", () => {
    vi.stubEnv("TERM", undefined);
    vi.stubEnv("COLORTERM", undefined);
    let env = buildEnv();
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");

    vi.stubEnv("TERM", "dumb");
    env = buildEnv();
    expect(env.TERM).toBe("xterm-256color");

    vi.stubEnv("TERM", "DUMB");
    env = buildEnv();
    expect(env.TERM).toBe("xterm-256color");
  });

  it("does not force FORCE_COLOR and preserves a valid inherited TERM", () => {
    vi.stubEnv("TERM", "xterm-256color");
    vi.stubEnv("NO_COLOR", "1");
    const savedForce = process.env.FORCE_COLOR;
    delete process.env.FORCE_COLOR;
    try {
      const env = buildEnv();
      expect("FORCE_COLOR" in env).toBe(false);
      expect(env.TERM).toBe("xterm-256color");
    } finally {
      if (savedForce !== undefined) process.env.FORCE_COLOR = savedForce;
    }
  });

  it("lets an explicit spec.env (extra) override the defaults", () => {
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("TERM", "dumb");
    const env = buildEnv({ NO_COLOR: "1", TERM: "xterm" });
    expect(env.NO_COLOR).toBe("1");
    expect(env.TERM).toBe("xterm");
  });

  it("passes a color-capable environment to node-pty via spawnSession", async () => {
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("TERM", "dumb");
    ptyMock.spawn.mockReturnValue({
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
      write() {},
      resize() {},
      kill() {},
      pid: 999999,
    });

    const key = "test-pty-build-env-spawn";
    spawnSession(key, {
      binary: process.execPath,
      args: ["--version"],
      cwd: process.cwd(),
      cols: 100,
      rows: 30,
    });

    expect(ptyMock.spawn).toHaveBeenCalledTimes(1);
    const [, , opts] = ptyMock.spawn.mock.calls[0] as [
      string,
      string[],
      { env: Record<string, string>; name: string },
    ];
    expect(opts.name).toBe("xterm-256color");
    expect(opts.env.TERM).toBe("xterm-256color");
    expect(opts.env.COLORTERM).toBe("truecolor");
    expect(
      colorEnvKeys(opts.env).filter((k) => k.toUpperCase() === "NO_COLOR")
    ).toEqual([]);

    killSession(key);
  });
});
