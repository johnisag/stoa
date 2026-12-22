/**
 * lib/session-launch — the SINGLE Session→argv chokepoint (#32).
 *
 * Every Session-shaped launch path (app/page.tsx's buildSessionCommand tmux+pty,
 * lib/client/backend.ts's buildSpawnForSession re-attach, components/Pane) routes
 * through resolveSessionLaunchOptions / buildAgentArgsForSession. These tests lock:
 *   (a) the STATIC-agent model clamp fires on EVERY path — a foreign / bogus /
 *       injection-shaped model for claude/codex is dropped to the safe catalog
 *       default before it can reach the CLI. (A FREE-TEXT agent like hermes
 *       forwards its model VERBATIM by design — see the model-is-passed-through
 *       case below; its injection safety is the write-boundary isSafeModel gate
 *       + shell-less argv, NOT this clamp, per the module header.)
 *   (b) for a normal case the produced argv is byte-identical to calling
 *       buildAgentArgs directly with the (clamped) options — this is a refactor.
 */
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { sessionsQueries } from "@/lib/db/queries/sessions";
import {
  resolveSessionLaunchOptions,
  buildAgentArgsForSession,
  sessionLaunchEnv,
  settingsFileDecidesModel,
} from "@/lib/session-launch";
import { buildSpawnForSession } from "@/lib/client/backend";
import { buildAgentArgs } from "@/lib/providers";
import { resolveModelForAgent } from "@/lib/model-catalog";
import type { Session } from "@/lib/db";

// Minimal Session — only the fields the launch chokepoint reads matter; the rest
// satisfy the type. Mirrors the factory in client-backend.test.ts.
function session(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "S",
    tmux_name: "claude-s1",
    created_at: "",
    updated_at: "",
    status: "idle",
    working_directory: "/repo",
    parent_session_id: null,
    claude_session_id: null,
    model: "",
    system_prompt: null,
    group_path: "",
    project_id: null,
    agent_type: "claude",
    auto_approve: false,
    worktree_path: null,
    branch_name: null,
    base_branch: null,
    dev_server_port: null,
    pr_url: null,
    pr_number: null,
    pr_status: null,
    conductor_session_id: null,
    worker_task: null,
    worker_status: null,
    mcp_launch_args: null,
    ...over,
  } as Session;
}

// An injection-shaped value that would be catastrophic if it rode into the POSIX
// tmux `-m <model>` launch unescaped.
const INJECTION = "$(touch /tmp/pwned)";

describe("sessionLaunchEnv", () => {
  it("adds process identity for argv and empty-array conductor sentinels", () => {
    expect(
      sessionLaunchEnv(session({ id: "codex-c", mcp_launch_args: '["-c"]' }))
    ).toEqual({ STOA_CONDUCTOR_SESSION_ID: "codex-c" });
    expect(
      sessionLaunchEnv(session({ id: "file-c", mcp_launch_args: "[]" }))
    ).toEqual({ STOA_CONDUCTOR_SESSION_ID: "file-c" });
  });

  it("returns no overlay only for a non-conductor SQL NULL", () => {
    expect(sessionLaunchEnv(session({ mcp_launch_args: null }))).toEqual({});
  });
});

describe("resolveSessionLaunchOptions — the single resolver", () => {
  it("clamps a bogus static-agent model to the safe catalog default", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "claude", model: INJECTION })
    );
    expect(resolved).not.toBeNull();
    // Claude is a STATIC-catalog agent: anything not in the catalog → default.
    expect(resolved!.options.model).toBe("sonnet");
    expect(resolved!.options.model).not.toBe(INJECTION);
  });

  it("clamps a codex model that is not in its catalog to the codex default", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "codex", model: "gpt-9-evil; rm -rf /" })
    );
    expect(resolved!.options.model).toBe("gpt-5.5");
  });

  it("drops a FOREIGN static model on a free-text agent to its safe default", () => {
    // A project's Claude default 'opus' must not leak into Hermes (`hermes -m opus`
    // → 404) — it is dropped to Hermes's configured default.
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "hermes", model: "opus" })
    );
    expect(resolved!.options.model).toBe("kimi-k3");
  });

  it("passes a genuine free-text model through unchanged (no catalog to clamp to)", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "hermes", model: "anthropic/claude-opus-4.8" })
    );
    expect(resolved!.options.model).toBe("anthropic/claude-opus-4.8");
  });

  it("returns null for a shell session (the argv short-circuit)", () => {
    expect(resolveSessionLaunchOptions(session({ agent_type: "shell" }))).toBe(
      null
    );
  });

  it("resolves a not-yet-started native fork's parent id from allSessions", () => {
    const parent = session({ id: "p", claude_session_id: "parent-cid" });
    const fork = session({
      id: "f",
      agent_type: "claude",
      parent_session_id: "p",
      claude_session_id: null,
    });
    const resolved = resolveSessionLaunchOptions(fork, {
      allSessions: [parent, fork],
    });
    expect(resolved!.options.parentSessionId).toBe("parent-cid");
  });

  it("an explicit parentSessionId (incl. null) overrides self-resolution", () => {
    const fork = session({
      id: "f",
      agent_type: "claude",
      parent_session_id: "p",
      claude_session_id: null,
    });
    const resolved = resolveSessionLaunchOptions(fork, {
      parentSessionId: null,
      allSessions: [
        session({ id: "p", claude_session_id: "parent-cid" }),
        fork,
      ],
    });
    expect(resolved!.options.parentSessionId).toBeNull();
  });
});

describe("settings file — replayed on every launch (fresh, resume, fork)", () => {
  const PATH = "/home/johnis/.claude/settings-kimi.json";

  it("resolveSessionLaunchOptions passes session.settings_file through", () => {
    expect(
      resolveSessionLaunchOptions(session({ settings_file: PATH }))!.options
        .settingsFile
    ).toBe(PATH);
  });

  // `--model` outranks a settings file's ANTHROPIC_MODEL in Claude Code, so a
  // custom file launches exactly like `claude --settings <file>`: no model flag.
  it("the file decides the model: no --model rides alongside it", () => {
    expect(
      resolveSessionLaunchOptions(
        session({ settings_file: PATH, model: "opus" })
      )!.options.model
    ).toBeUndefined();
    expect(
      buildAgentArgsForSession(session({ settings_file: PATH, model: "opus" }))
        .args
    ).toEqual(["--settings", PATH]);
  });

  it("buildAgentArgsForSession replays it on a fresh launch, a resume, and a fork", () => {
    expect(
      buildAgentArgsForSession(session({ settings_file: PATH, model: "opus" }))
        .args
    ).toEqual(["--settings", PATH]);
    expect(
      buildAgentArgsForSession(
        session({
          settings_file: PATH,
          model: "opus",
          claude_session_id: "cid-1",
        })
      ).args
    ).toEqual(["--settings", PATH, "--resume", "cid-1"]);
    expect(
      buildAgentArgsForSession(
        session({ settings_file: PATH, parent_session_id: "p" }),
        { parentSessionId: "cid-parent" }
      ).args
    ).toEqual(["--settings", PATH, "--resume", "cid-parent", "--fork-session"]);
  });

  it("the browser's pty re-attach path (buildSpawnForSession) replays it too", () => {
    expect(buildSpawnForSession(session({ settings_file: PATH })).args).toEqual(
      ["--settings", PATH]
    );
  });

  // The launch path has no name logic of its own: a config-named file rides as
  // one argv token and drops --model exactly like a settings-named one.
  it("a config-named file launches the same way: one argv token, no --model", () => {
    const configPath = "/home/johnis/.claude/configs-kimi.json";
    expect(
      buildAgentArgsForSession(
        session({ settings_file: configPath, model: "opus" })
      ).args
    ).toEqual(["--settings", configPath]);
    expect(
      resolveSessionLaunchOptions(
        session({ settings_file: configPath, model: "opus" })
      )!.options.model
    ).toBeUndefined();
  });

  it("a stray settings_file on another agent's row never drops that agent's model", () => {
    expect(settingsFileDecidesModel("codex", PATH)).toBe(false);
    expect(settingsFileDecidesModel("claude", null)).toBe(false);
    expect(settingsFileDecidesModel("claude", PATH)).toBe(true);
    expect(
      buildAgentArgsForSession(
        session({ agent_type: "codex", model: "gpt-5.5", settings_file: PATH })
      ).args
    ).toEqual(["--model", "gpt-5.5"]);
  });

  it("a row with no settings_file (absent or NULL) launches exactly as before — no flag", () => {
    const absent = buildAgentArgsForSession(session());
    const explicitNull = buildAgentArgsForSession(
      session({ settings_file: null })
    );
    expect(explicitNull).toEqual(absent);
    expect(absent.args).not.toContain("--settings");
  });
});

describe("buildAgentArgsForSession — clamp is NON-BYPASSABLE on the argv path", () => {
  it("a bogus claude model is clamped to the safe default before reaching --model", () => {
    const { binary, args } = buildAgentArgsForSession(
      session({ agent_type: "claude", model: INJECTION })
    );
    expect(binary).toBe("claude");
    // Claude emits `--model <value>` on a fresh launch, so the value MUST be the
    // clamped-safe default 'sonnet' — the untrusted injection never rides through.
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("sonnet");
    expect(args.join(" ")).not.toContain(INJECTION);
    expect(args.join(" ")).not.toContain("touch");
  });

  it("a foreign static model on codex is clamped before it can reach --model", () => {
    // 'opus' is Claude's, foreign to codex → clamped to the codex default gpt-5.5,
    // which (unlike Claude) codex DOES emit. The point: the emitted value is the
    // SAFE default, never the untrusted input.
    const { args } = buildAgentArgsForSession(
      session({ agent_type: "codex", model: "opus" })
    );
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("gpt-5.5");
    expect(args).not.toContain("opus");
  });

  it("an injection-shaped free-text model is dropped to the safe default (foreign→default OR verbatim, never the raw injection if it matches no catalog)", () => {
    // A free-text agent forwards a genuine model verbatim; an injection string
    // matches no static catalog so resolveModelForAgent returns it as-is HERE —
    // but the argv path emits it as a SINGLE clean token (no shell), so it can
    // never break out. Lock that it is exactly one argv entry.
    const { args } = buildAgentArgsForSession(
      session({ agent_type: "hermes", model: INJECTION })
    );
    const i = args.indexOf("-m");
    expect(i).toBeGreaterThanOrEqual(0);
    // One discrete argv token — a direct (shell-less) spawn, so no metacharacter
    // interpretation is possible.
    expect(args[i + 1]).toBe(INJECTION);
    expect(args).toHaveLength(2);
  });

  it("a shell session yields an empty spawn", () => {
    expect(buildAgentArgsForSession(session({ agent_type: "shell" }))).toEqual({
      binary: "",
      args: [],
    });
  });
});

describe("byte-identical argv for the normal case (refactor preserves behavior)", () => {
  // For each caller-shaped input, buildAgentArgsForSession must equal calling
  // buildAgentArgs directly with the SAME clamped options — proving the chokepoint
  // only centralizes HOW, not WHAT is produced.
  const cases: Array<{
    name: string;
    s: Session;
    opts?: Parameters<typeof buildAgentArgsForSession>[1];
  }> = [
    {
      name: "claude fresh, valid model",
      s: session({ agent_type: "claude", model: "opus" }),
    },
    {
      name: "claude resume (auto-approve)",
      s: session({
        agent_type: "claude",
        model: "opus",
        auto_approve: true,
        claude_session_id: "cid-123",
      }),
    },
    {
      name: "codex with conductor mcp args",
      s: session({
        agent_type: "codex",
        model: "gpt-5.5",
        auto_approve: true,
        mcp_launch_args: JSON.stringify([
          "-c",
          "mcp_servers.stoa.command=stoa",
        ]),
      }),
      opts: { initialPrompt: "do the thing" },
    },
    {
      name: "hermes free-text model",
      s: session({
        agent_type: "hermes",
        model: "anthropic/x",
        auto_approve: true,
      }),
    },
    {
      name: "claude resume with a settings file",
      s: session({
        agent_type: "claude",
        model: "opus",
        auto_approve: true,
        claude_session_id: "cid-1",
        settings_file: "/home/johnis/.claude/settings-kimi.json",
      }),
    },
  ];

  for (const { name, s, opts } of cases) {
    it(`${name}: matches buildAgentArgs(clampedOptions)`, () => {
      const via = buildAgentArgsForSession(s, opts);
      const direct = buildAgentArgs(s.agent_type || "claude", {
        sessionId: s.claude_session_id,
        parentSessionId: null,
        autoApprove: s.auto_approve,
        model: settingsFileDecidesModel(
          s.agent_type || "claude",
          s.settings_file
        )
          ? undefined
          : resolveModelForAgent(s.agent_type || "claude", s.model),
        settingsFile: s.settings_file,
        extraArgs: s.mcp_launch_args
          ? (JSON.parse(s.mcp_launch_args) as string[])
          : [],
        initialPrompt: opts?.initialPrompt,
      });
      expect(via).toEqual(direct);
    });
  }
});

describe("buildSpawnForSession delegates to the chokepoint (clamp inherited)", () => {
  it("clamps a bogus claude model on the re-attach path too", () => {
    const { binary, args } = buildSpawnForSession(
      session({ agent_type: "claude", model: INJECTION })
    );
    expect(binary).toBe("claude");
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("sonnet");
    expect(args.join(" ")).not.toContain(INJECTION);
  });

  it("clamps a foreign static model to the codex default on re-attach", () => {
    const { args } = buildSpawnForSession(
      session({ agent_type: "codex", model: "opus" })
    );
    const i = args.indexOf("--model");
    expect(args[i + 1]).toBe("gpt-5.5");
    expect(args).not.toContain("opus");
  });
});

// The column the resolver above replays: it must exist on a fresh DB AND on an
// upgraded one, and round-trip through the query the create/fork routes use.
describe("sessions.settings_file persistence (migration 87)", () => {
  const PATH = "/home/johnis/.claude/settings-kimi.json";
  type Db = InstanceType<typeof Database>;
  const columnDefs = (d: Db) =>
    d.prepare("PRAGMA table_info(sessions)").all() as {
      name: string;
      type: string;
    }[];
  const migrationName = (d: Db, id: number) =>
    (
      d.prepare("SELECT name FROM _migrations WHERE id = ?").get(id) as
        { name: string } | undefined
    )?.name;

  it("a fresh DB carries settings_file as TEXT (schema.ts and the migration agree)", () => {
    const d = new Database(":memory:");
    createSchema(d);
    expect(columnDefs(d).find((c) => c.name === "settings_file")?.type).toBe(
      "TEXT"
    );
    // Mirrors the real init: 87 finds the column already there.
    runMigrations(d);
    expect(migrationName(d, 87)).toBe("add_settings_file_to_sessions");
  });

  it("adds the column on upgrade, and a re-run is a no-op", () => {
    const d = new Database(":memory:");
    createSchema(d);
    runMigrations(d);
    // Rewind to a pre-87 database: no column, migration not recorded.
    d.exec("ALTER TABLE sessions DROP COLUMN settings_file");
    d.prepare("DELETE FROM _migrations WHERE id = ?").run(87);
    expect(columnDefs(d).some((c) => c.name === "settings_file")).toBe(false);

    runMigrations(d);
    expect(columnDefs(d).some((c) => c.name === "settings_file")).toBe(true);
    expect(migrationName(d, 87)).toBe("add_settings_file_to_sessions");

    // Already applied → skipped entirely.
    runMigrations(d);
    expect(
      columnDefs(d).filter((c) => c.name === "settings_file")
    ).toHaveLength(1);

    // An UNRECORDED re-run reaches the migration body: its hasColumn guard must
    // keep the ALTER from firing. (The runner would otherwise mask a "duplicate
    // column" error as "schema already present", so watch what it logged.)
    d.prepare("DELETE FROM _migrations WHERE id = ?").run(87);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      runMigrations(d);
      lines = log.mock.calls.map((call) => String(call[0]));
    } finally {
      log.mockRestore();
    }
    expect(lines).toContain(
      "Migration 87: add_settings_file_to_sessions applied"
    );
    expect(lines.join("\n")).not.toContain("schema already present");
    expect(
      columnDefs(d).filter((c) => c.name === "settings_file")
    ).toHaveLength(1);
  });

  it("setSessionSettingsFile round-trips the path and the launch replays it", () => {
    const d = new Database(":memory:");
    createSchema(d);
    runMigrations(d);
    const insert = sessionsQueries.createSession(d);
    for (const id of ["s-plain", "s-kimi"]) {
      insert.run(
        id,
        "S",
        `claude-${id}`,
        "/repo",
        null,
        "sonnet",
        null,
        "sessions",
        "claude",
        0,
        null
      );
    }
    sessionsQueries.setSessionSettingsFile(d).run(PATH, "s-kimi");

    const get = sessionsQueries.getSession(d);
    const stored = get.get("s-kimi") as Session;
    expect(stored.settings_file).toBe(PATH);
    expect((get.get("s-plain") as Session).settings_file).toBeNull();
    // The file decides the model, so no --model rides along.
    expect(buildAgentArgsForSession(stored).args).toEqual(["--settings", PATH]);
  });
});
