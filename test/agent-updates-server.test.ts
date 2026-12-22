import { readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// No real agent: the backend, the database and every runner are fakes. The only
// real processes (the runCommand tests) are process.execPath.
const mocks = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<string[]> => []),
  rows: [] as unknown[],
}));
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ list: mocks.list }),
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: { getAllSessions: () => ({ all: () => mocks.rows }) },
}));

import { PROVIDER_IDS, getProviderDefinition } from "@/lib/providers/registry";
import {
  listAgents,
  liveSessionsByAgent,
  runCommand,
  updateAgent,
  type AgentUpdateDeps,
  type RunFn,
  type RunResult,
} from "@/lib/agent-updates-server";

beforeEach(() => {
  mocks.list.mockReset();
  mocks.list.mockResolvedValue([]);
  mocks.rows = [];
});

const ESC = String.fromCharCode(27);
const NL = String.fromCharCode(10);

type Call = { file: string; args: string[]; timeoutMs: number };
function fakeRun(answer: (call: Call) => RunResult | Promise<RunResult>) {
  const calls: Call[] = [];
  const run: RunFn = async (file, args, timeoutMs) => {
    const call = { file, args, timeoutMs };
    calls.push(call);
    return answer(call);
  };
  return { run, calls };
}
const ok = (stdout: string): RunResult => ({
  code: 0,
  stdout,
  stderr: "",
  failure: null,
});
const fail = (
  code: number | null,
  failure: string,
  stdout = "",
  stderr = ""
): RunResult => ({ code, stdout, stderr, failure });
// Version probes answer from `versions` in order; any other call is the updater.
function scripted(
  versions: RunResult[],
  updater: RunResult | (() => Promise<RunResult>)
) {
  const queue = [...versions];
  return fakeRun((call) =>
    call.args.includes("--version")
      ? (queue.shift() ?? ok(""))
      : typeof updater === "function"
        ? updater()
        : updater
  );
}
const deps = (
  over: Partial<AgentUpdateDeps> = {}
): Partial<AgentUpdateDeps> => ({
  run: fakeRun(() => ok("")).run,
  resolve: () => null,
  onWindows: false,
  liveSessions: async () => ({}),
  ...over,
});
// Windows paths are written with forward slashes: resolveStartupSpawn only
// looks at the extension.
const WIN = {
  claude: "C:/Users/me/AppData/Roaming/npm/claude.cmd",
  kimi: "C:/Users/me/.kimi-code/bin/kimi.exe",
  hermes: "C:/Users/me/AppData/Local/hermes/bin/hermes.exe",
};
// A UUID in the managed {provider}-{uuid} shape.
const U = (n: number) => `${n}0000000-0000-4000-8000-00000000000${n}`;
// cmd.exe is process.env.ComSpec on Windows and "cmd.exe" elsewhere.
const CMD_EXE = /cmd[.]exe$/;
const AGENT_IDS = PROVIDER_IDS.filter((id) => id !== "shell");
const at = (dir: string, names: string[]) => (cli: string) =>
  names.includes(cli) ? `${dir}/${cli}` : null;
/** A promise the test opens by hand; opening it twice is harmless. */
function gate() {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  return { wait, open };
}

describe("listAgents", () => {
  it("lists every agent except shell, in registry order, and runs nothing when none is installed", async () => {
    const { run, calls } = fakeRun(() => ok("1.0.0"));
    const payload = await listAgents(deps({ run }));
    expect(payload.running).toBeNull();
    expect(payload.agents.map((agent) => agent.id)).toEqual(AGENT_IDS);
    for (const agent of payload.agents) {
      const def = getProviderDefinition(agent.id);
      expect(agent).toEqual({
        id: agent.id,
        name: def.name,
        cli: def.cli,
        installed: false,
        version: null,
        starts: null,
        versionError: null,
        canUpdate: true,
        liveSessions: [],
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("looks Prime up as prime-agent", async () => {
    const asked: string[] = [];
    const resolve = (cli: string) => {
      asked.push(cli);
      return cli === "prime-agent" ? "/home/me/.local/bin/prime-agent" : null;
    };
    const { run, calls } = fakeRun(() => ok("0.10.8"));
    const payload = await listAgents(deps({ run, resolve }));
    expect(asked).toContain("prime-agent");
    expect(asked).not.toContain("prime");
    expect(calls).toEqual([
      {
        file: "/home/me/.local/bin/prime-agent",
        args: ["--version"],
        timeoutMs: 15000,
      },
    ]);
    expect(payload.agents.find((agent) => agent.id === "prime")).toMatchObject({
      cli: "prime-agent",
      installed: true,
      version: "0.10.8",
      starts: true,
    });
  });

  it("routes Windows .cmd shims through cmd.exe and runs .exe and POSIX binaries directly", async () => {
    const onWin = fakeRun(() => ok("1.0.0"));
    const winPaths: Record<string, string> = {
      claude: WIN.claude,
      kimi: WIN.kimi,
    };
    await listAgents(
      deps({
        run: onWin.run,
        resolve: (cli) => winPaths[cli] ?? null,
        onWindows: true,
      })
    );
    expect(onWin.calls).toHaveLength(2);
    const claudeCall = onWin.calls.find((call) =>
      call.args.includes(WIN.claude)
    );
    expect(claudeCall?.file.toLowerCase()).toMatch(CMD_EXE);
    expect(claudeCall?.args).toEqual(["/c", WIN.claude, "--version"]);
    const kimiCall = onWin.calls.find((call) => call.file === WIN.kimi);
    expect(kimiCall).toMatchObject({ file: WIN.kimi, args: ["--version"] });
    for (const call of onWin.calls) expect(call.timeoutMs).toBe(15000);

    const onPosix = fakeRun(() => ok("1.0.0"));
    await listAgents(
      deps({
        run: onPosix.run,
        resolve: at("/usr/local/bin", ["claude"]),
        onWindows: false,
      })
    );
    expect(onPosix.calls).toEqual([
      { file: "/usr/local/bin/claude", args: ["--version"], timeoutMs: 15000 },
    ]);
  });

  it("reports the version, a crash as does-not-start, and unreadable output as starts", async () => {
    const answers: Record<string, RunResult> = {
      "/usr/local/bin/claude": ok("2.1.337 (Claude Code)"),
      "/usr/local/bin/kimi": fail(3221225477, "exit 0xC0000005"),
      "/usr/local/bin/codex": ok("codex-cli (unknown build)"),
    };
    const { run } = fakeRun((call) => answers[call.file]);
    const payload = await listAgents(
      deps({ run, resolve: at("/usr/local/bin", ["claude", "kimi", "codex"]) })
    );
    const byId = (id: string) =>
      payload.agents.find((agent) => agent.id === id);
    expect(byId("claude")).toMatchObject({
      installed: true,
      version: "2.1.337",
      starts: true,
      versionError: null,
    });
    expect(byId("kimi")).toMatchObject({
      installed: true,
      version: null,
      starts: false,
      versionError: "exit 0xC0000005",
    });
    expect(byId("codex")).toMatchObject({
      installed: true,
      version: null,
      starts: true,
      versionError: null,
    });
  });

  it("shows live sessions, and a failing lookup still lists every agent", async () => {
    const shown = await listAgents(
      deps({ liveSessions: async () => ({ codex: ["api-fix"] }) })
    );
    for (const agent of shown.agents) {
      expect(agent.liveSessions).toEqual(
        agent.id === "codex" ? ["api-fix"] : []
      );
    }

    const hidden = await listAgents(
      deps({
        liveSessions: async () => {
          throw new Error("pty host unreachable");
        },
      })
    );
    expect(hidden.agents.map((agent) => agent.id)).toEqual(AGENT_IDS);
    for (const agent of hidden.agents) expect(agent.liveSessions).toEqual([]);
  });

  it("concurrent calls share one round", async () => {
    const { run, calls } = fakeRun(() => ok("1.0.0"));
    const d = deps({ run, resolve: at("/usr/local/bin", ["claude", "codex"]) });
    const first = listAgents(d);
    const second = listAgents(d);
    expect(second).toBe(first);
    await first;
    expect(calls).toHaveLength(2);
    await listAgents(d);
    expect(calls).toHaveLength(4);
  });
});

describe("updateAgent", () => {
  it("runs FreeHand's updater, now that the CLI has one", async () => {
    const { run, calls } = scripted(
      [ok("0.1.6"), ok("0.1.6")],
      ok("Already up to date")
    );
    const outcome = await updateAgent(
      "freehand",
      deps({ run, resolve: () => "/usr/local/bin/freehand" })
    );
    expect(calls.map((call) => [call.args, call.timeoutMs])).toEqual([
      [["--version"], 15000],
      [["update"], 600000],
      [["--version"], 15000],
    ]);
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "freehand",
        status: "unchanged",
        before: "0.1.6",
        after: "0.1.6",
        exitCode: 0,
        output: "Already up to date",
      },
    });
  });

  it("runs Qwen Code's updater", async () => {
    const { run, calls } = scripted(
      [ok("0.30.0"), ok("0.31.0")],
      ok("installed 0.31.0")
    );
    const outcome = await updateAgent(
      "qwen",
      deps({ run, resolve: () => "/usr/local/bin/qwen" })
    );
    expect(calls.map((call) => [call.args, call.timeoutMs])).toEqual([
      [["--version"], 15000],
      [["update"], 600000],
      [["--version"], 15000],
    ]);
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "qwen",
        status: "updated",
        before: "0.30.0",
        after: "0.31.0",
        exitCode: 0,
        output: "installed 0.31.0",
      },
    });
  });

  it("refuses an agent that is not installed", async () => {
    const { run, calls } = fakeRun(() => ok(""));
    await expect(updateAgent("prime", deps({ run }))).resolves.toEqual({
      kind: "refused",
      status: 400,
      error: "Prime Agent is not installed: prime-agent is not on Stoa's PATH",
    });
    expect(calls).toHaveLength(0);
  });

  it("skips an agent with live sessions and runs nothing", async () => {
    const { run, calls } = fakeRun(() => ok("0.14.3"));
    const outcome = await updateAgent(
      "kimi",
      deps({
        run,
        resolve: () => "/usr/local/bin/kimi",
        liveSessions: async () => ({ kimi: ["api-fix", "docs"] }),
      })
    );
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "kimi",
        status: "skipped",
        before: null,
        after: null,
        liveSessions: ["api-fix", "docs"],
        exitCode: null,
        output: "",
      },
    });
    expect(calls).toHaveLength(0);
  });

  it("fails closed when live sessions cannot be listed", async () => {
    const { run, calls } = fakeRun(() => ok("0.14.3"));
    const outcome = await updateAgent(
      "kimi",
      deps({
        run,
        resolve: () => "/usr/local/bin/kimi",
        liveSessions: async () => {
          throw new Error("pty host unreachable");
        },
      })
    );
    expect(outcome).toMatchObject({
      kind: "done",
      result: {
        agent: "kimi",
        status: "failed",
        before: null,
        after: null,
        exitCode: null,
        error:
          "could not check for live sessions, so nothing was run (pty host unreachable)",
        output: "",
      },
    });
    expect(calls).toHaveLength(0);
  });

  it("runs version, updater, version, with the right timeouts", async () => {
    const { run, calls } = scripted(
      [ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")],
      ok("installed 0.145.0")
    );
    const outcome = await updateAgent(
      "codex",
      deps({ run, resolve: () => "/usr/local/bin/codex" })
    );
    expect(calls.map((call) => [call.args, call.timeoutMs])).toEqual([
      [["--version"], 15000],
      [["update"], 600000],
      [["--version"], 15000],
    ]);
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "codex",
        status: "updated",
        before: "0.144.0",
        after: "0.145.0",
        exitCode: 0,
        output: "installed 0.145.0",
      },
    });
    // toEqual ignores an undefined property; the key must be absent.
    expect(outcome).not.toHaveProperty("result.error");
  });

  it("routes the updater like the probe", async () => {
    const claude = scripted([ok("2.1.337"), ok("2.1.338")], ok("done"));
    await updateAgent(
      "claude",
      deps({ run: claude.run, resolve: () => WIN.claude, onWindows: true })
    );
    expect(claude.calls[1].file.toLowerCase()).toMatch(CMD_EXE);
    expect(claude.calls[1].args).toEqual(["/c", WIN.claude, "update"]);

    const hermes = scripted([ok("0.23.1"), ok("0.23.2")], ok("done"));
    await updateAgent(
      "hermes",
      deps({ run: hermes.run, resolve: () => WIN.hermes, onWindows: true })
    );
    expect(hermes.calls[1]).toEqual({
      file: WIN.hermes,
      args: ["update", "--yes"],
      timeoutMs: 600000,
    });
  });

  it("unchanged when the version stays", async () => {
    const { run } = scripted(
      [ok("7.3.45"), ok("7.3.45")],
      ok("Already up to date")
    );
    const outcome = await updateAgent(
      "kilo",
      deps({ run, resolve: () => "/usr/local/bin/kilo" })
    );
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "kilo",
        status: "unchanged",
        before: "7.3.45",
        after: "7.3.45",
        exitCode: 0,
        output: "Already up to date",
      },
    });
  });

  it("failed with the exit code and the updater's last line", async () => {
    const { run } = scripted(
      [ok("0.14.3"), ok("0.14.3")],
      fail(
        1,
        "exit 1",
        "Downloading 0.15.0",
        "Error: EBUSY: resource busy or locked"
      )
    );
    const outcome = await updateAgent(
      "kimi",
      deps({ run, resolve: () => "/usr/local/bin/kimi" })
    );
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "kimi",
        status: "failed",
        before: "0.14.3",
        after: "0.14.3",
        exitCode: 1,
        error: "exit 1 (Error: EBUSY: resource busy or locked)",
        output: [
          "Downloading 0.15.0",
          "Error: EBUSY: resource busy or locked",
        ].join(NL),
      },
    });
  });

  it("broken when the new version does not start; nothing more runs", async () => {
    const { run, calls } = scripted(
      [ok("0.10.8"), fail(3221225477, "exit 0xC0000005")],
      ok("installed")
    );
    const outcome = await updateAgent(
      "prime",
      deps({ run, resolve: () => "/home/me/.local/bin/prime-agent" })
    );
    expect(outcome).toEqual({
      kind: "done",
      result: {
        agent: "prime",
        status: "broken",
        before: "0.10.8",
        after: null,
        exitCode: 0,
        error: "exit 0xC0000005",
        output: "installed",
      },
    });
    // No rollback and no retry.
    expect(calls).toHaveLength(3);
  });

  it("broken when the binary is gone after the update", async () => {
    let lookups = 0;
    const resolve = () => (lookups++ === 0 ? "/usr/local/bin/opencode" : null);
    const { run, calls } = scripted([ok("opencode v2.5.1")], ok(""));
    const outcome = await updateAgent("opencode", deps({ run, resolve }));
    expect(outcome).toMatchObject({
      kind: "done",
      result: {
        status: "broken",
        before: "2.5.1",
        after: null,
        error: "not found on PATH",
      },
    });
    expect(calls).toHaveLength(2);
  });

  it("looks the binary up again before the second probe", async () => {
    let lookups = 0;
    const resolve = () =>
      lookups++ === 0 ? "/old/bin/codex" : "/new/bin/codex";
    const { run, calls } = scripted(
      [ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")],
      ok("")
    );
    await updateAgent("codex", deps({ run, resolve }));
    expect(calls[0].file).toBe("/old/bin/codex");
    expect(calls[2].file).toBe("/new/bin/codex");
  });

  it("cleans the updater's output", async () => {
    const { run } = scripted(
      [ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")],
      ok(`${ESC}[32mdone${ESC}[0m`)
    );
    const outcome = await updateAgent(
      "codex",
      deps({ run, resolve: () => "/usr/local/bin/codex" })
    );
    expect(outcome).toMatchObject({ kind: "done", result: { output: "done" } });
  });

  it("one update at a time, and the list leaves the running one alone", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const { run } = scripted(
      [ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")],
      async () => {
        await gate;
        return ok("installed 0.145.0");
      }
    );
    const first = updateAgent(
      "codex",
      deps({ run, resolve: () => "/usr/local/bin/codex" })
    );
    try {
      const busy = await updateAgent(
        "kimi",
        deps({ resolve: () => "/usr/local/bin/kimi" })
      );
      expect(busy).toMatchObject({
        kind: "refused",
        status: 409,
        running: "codex",
        error: expect.stringContaining("already updating"),
      });

      const listing = fakeRun(() => ok("1.0.0"));
      const payload = await listAgents(
        deps({ run: listing.run, resolve: (cli) => `/usr/local/bin/${cli}` })
      );
      expect(payload.running).toBe("codex");
      expect(
        payload.agents.find((agent) => agent.id === "codex")
      ).toMatchObject({
        installed: true,
        version: null,
        starts: null,
        versionError: null,
      });
      expect(
        listing.calls.some((call) => call.file === "/usr/local/bin/codex")
      ).toBe(false);
    } finally {
      release();
    }
    await expect(first).resolves.toMatchObject({ kind: "done" });
    await expect(
      updateAgent("kimi", deps({ resolve: () => "/usr/local/bin/kimi" }))
    ).resolves.toMatchObject({ kind: "done" });
  });

  it("a list round that saw an update is not reused once the update ends", async () => {
    const updater = gate();
    const probing = gate();
    const oldProbes = gate();
    const newProbes = gate();
    const { run } = scripted(
      [ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")],
      async () => {
        await updater.wait;
        return ok("installed 0.145.0");
      }
    );
    const updating = updateAgent(
      "codex",
      deps({ run, resolve: () => "/usr/local/bin/codex" })
    );
    const claudeOnly = at("/usr/local/bin", ["claude"]);
    const slow = fakeRun(async () => {
      probing.open();
      await oldProbes.wait;
      return ok("1.0.0");
    });
    const during = listAgents(deps({ run: slow.run, resolve: claudeOnly }));
    try {
      // The round has read `running` and is probing when the update ends.
      await probing.wait;
      updater.open();
      await updating;
      const held = fakeRun(async () => {
        await newProbes.wait;
        return ok("1.0.0");
      });
      const next = listAgents(deps({ run: held.run, resolve: claudeOnly }));
      expect(next).not.toBe(during);
      oldProbes.open();
      await expect(during).resolves.toMatchObject({ running: "codex" });
      // The old round's end leaves the newer round in place.
      expect(listAgents(deps())).toBe(next);
      newProbes.open();
      await expect(next).resolves.toMatchObject({ running: null });
    } finally {
      updater.open();
      oldProbes.open();
      newProbes.open();
    }
  });

  it("a runner that throws still releases the lock", async () => {
    const { run } = scripted([ok("codex-cli 0.144.0")], () =>
      Promise.reject(new Error("boom"))
    );
    await expect(
      updateAgent("codex", deps({ run, resolve: () => "/usr/local/bin/codex" }))
    ).rejects.toThrow("boom");
    await expect(
      updateAgent("kimi", deps({ resolve: () => "/usr/local/bin/kimi" }))
    ).resolves.toMatchObject({ kind: "done" });
  });
});

describe("liveSessionsByAgent", () => {
  it("joins live keys to session rows", async () => {
    mocks.rows = [
      {
        id: U(1),
        name: "api-fix",
        tmux_name: `claude-${U(1)}`,
        agent_type: "claude",
        session_role: null,
      },
      // Renamed: the key is the sanitized name, which no pattern recognises.
      {
        id: U(2),
        name: "Docs Pass",
        tmux_name: "docs-pass",
        agent_type: "codex",
        session_role: null,
      },
      // A Fleet supervisor runs an agent CLI too; its key is computed.
      {
        id: U(3),
        name: "supervisor",
        tmux_name: null,
        agent_type: "kimi",
        session_role: "fleet_supervisor",
      },
      // Not live.
      {
        id: U(4),
        name: "stopped one",
        tmux_name: `hermes-${U(4)}`,
        agent_type: "hermes",
        session_role: null,
      },
      {
        id: U(5),
        name: "a terminal",
        tmux_name: `shell-${U(5)}`,
        agent_type: "shell",
        session_role: null,
      },
      // An agent_type that is no longer a provider launches Claude Code.
      {
        id: U(6),
        name: "old provider",
        tmux_name: `retired-${U(6)}`,
        agent_type: "retired-agent",
        session_role: null,
      },
    ];
    mocks.list.mockResolvedValue([
      `claude-${U(1)}`,
      "docs-pass",
      `kimi-${U(3)}`,
      `shell-${U(5)}`,
      `retired-${U(6)}`,
      `opencode-${U(7)}`,
      "my-own-tmux",
      `shell-${U(8)}`,
    ]);
    await expect(liveSessionsByAgent()).resolves.toEqual({
      claude: ["api-fix", "old provider"],
      codex: ["Docs Pass"],
      kimi: ["supervisor"],
      opencode: [`opencode-${U(7)}`],
    });
  });

  it("rejects when the backend cannot list", async () => {
    mocks.list.mockRejectedValue(new Error("pty host unreachable"));
    await expect(liveSessionsByAgent()).rejects.toThrow("pty host unreachable");
  });
});

describe("runCommand", () => {
  // Real processes, but only process.execPath, never an agent.
  it("ends stdin, so a waiting program reads end of input", async () => {
    const script =
      "process.stdin.on('end', () => process.stdout.write('eof')); process.stdin.resume()";
    await expect(
      runCommand(process.execPath, ["-e", script], 10000)
    ).resolves.toMatchObject({ code: 0, stdout: "eof", failure: null });
  });

  it("reports a non-zero exit", async () => {
    await expect(
      runCommand(process.execPath, ["-e", "process.exit(3)"], 10000)
    ).resolves.toMatchObject({ code: 3, failure: "exit 3" });
  });

  it("reports a timeout", async () => {
    const result = await runCommand(
      process.execPath,
      ["-e", "setTimeout(() => {}, 20000)"],
      300
    );
    expect(result.code).toBeNull();
    expect(result.failure).toBe("timed out after 0.3 s");
  });

  it.skipIf(process.platform === "win32")(
    "a timeout also stops a program that ignores SIGTERM",
    async () => {
      // execFile sends its kill signal once and settles only when the child
      // exits, so a SIGTERM the child ignores would leave the run hanging.
      const script =
        "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)";
      await expect(
        runCommand(process.execPath, ["-e", script], 1000)
      ).resolves.toMatchObject({ code: null, failure: "timed out after 1 s" });
    }
  );

  it("reports a missing program", async () => {
    await expect(
      runCommand(join(tmpdir(), "stoa-no-such-program"), [], 10000)
    ).resolves.toMatchObject({ code: null, failure: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("reports a signal", async () => {
    await expect(
      runCommand(
        process.execPath,
        ["-e", "process.kill(process.pid, 'SIGKILL')"],
        10000
      )
    ).resolves.toMatchObject({ code: null, failure: "killed by SIGKILL" });
  });
});

describe("lib/agent-updates-server.ts source", () => {
  it("spawns with an argv array only", () => {
    const text = readFileSync(
      join(process.cwd(), "lib", "agent-updates-server.ts"),
      "utf8"
    );
    expect(text).toContain("windowsHide: true");
    expect(text).not.toContain("shell:");
    expect(text).not.toContain("execSync");
    expect(text.split("execFile(").length).toBe(2);
  });
});
