/**
 * lib/session-launch — the single Session→argv chokepoint on the clean schema.
 *
 * Locks: static-agent model clamp, free-text model passthrough, shell
 * short-circuit, native-fork parent id resolution, settings-file model rule,
 * approval_mode prompt/sandboxed-auto bypass suppression, clean `createSchema`
 * persistence of `settings_file`, and clean schema-only behavior (no migrations).
 */
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { sessionsQueries } from "@/lib/db/queries/sessions";
import {
  resolveSessionLaunchOptions,
  buildAgentArgsForSession,
  settingsFileDecidesModel,
} from "@/lib/session-launch";
import { buildSpawnForSession } from "@/lib/client/backend";
import { buildAgentArgs } from "@/lib/providers";
import {
  resolveModelForAgent,
  HERMES_DEFAULT_MODEL,
} from "@/lib/model-catalog";
import type { Session } from "@/lib/db";

function session(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "S",
    tmux_name: "claude-s1",
    created_at: "",
    updated_at: "",
    status: "idle",
    working_directory: "/repo",
    current_directory: null,
    parent_session_id: null,
    claude_session_id: null,
    model: "sonnet",
    project_id: null,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    agent_type: "claude",
    auto_approve: false,
    approval_mode: "prompt",
    settings_file: null,
    launch_options_json: null,
    task_occurrence_id: null,
    ...over,
  };
}

const INJECTION = "$(touch /tmp/pwned)";

describe("resolveSessionLaunchOptions — the single resolver", () => {
  it("clamps a bogus static-agent model to the safe catalog default", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "claude", model: INJECTION })
    );
    expect(resolved).not.toBeNull();
    expect(resolved!.options.model).toBe("sonnet");
    expect(resolved!.options.model).not.toBe(INJECTION);
  });

  it("keeps a custom free-text codex model verbatim", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "codex", model: "custom/gpt-next" })
    );
    expect(resolved!.options.model).toBe("custom/gpt-next");
  });

  it("drops a FOREIGN static model on a free-text agent to its safe default", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "hermes", model: "opus" })
    );
    expect(resolved!.options.model).toBe(HERMES_DEFAULT_MODEL);
  });

  it("passes a genuine free-text model through unchanged (no catalog to clamp to)", () => {
    const resolved = resolveSessionLaunchOptions(
      session({ agent_type: "hermes", model: "anthropic/claude-opus-4.8" })
    );
    expect(resolved!.options.model).toBe("anthropic/claude-opus-4.8");
  });

  it("returns null for a shell session (the argv short-circuit)", () => {
    expect(
      resolveSessionLaunchOptions(session({ agent_type: "shell", model: null }))
    ).toBeNull();
  });

  it("suppresses bypass when auto_approve is off or approval_mode is prompt/sandboxed-auto", () => {
    expect(
      resolveSessionLaunchOptions(
        session({ auto_approve: true, approval_mode: "full-bypass" })
      )!.options.autoApprove
    ).toBe(true);
    expect(
      resolveSessionLaunchOptions(
        session({ auto_approve: true, approval_mode: "prompt" })
      )!.options.autoApprove
    ).toBe(false);
    expect(
      resolveSessionLaunchOptions(
        session({ auto_approve: true, approval_mode: "sandboxed-auto" })
      )!.options.autoApprove
    ).toBe(false);
    expect(
      resolveSessionLaunchOptions(
        session({ auto_approve: false, approval_mode: "full-bypass" })
      )!.options.autoApprove
    ).toBe(false);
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

  it("a row with no settings_file (absent or NULL) launches without --settings", () => {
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
    const i = args.indexOf("--model");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("sonnet");
    expect(args.join(" ")).not.toContain(INJECTION);
    expect(args.join(" ")).not.toContain("touch");
  });

  it("drops a foreign static model on codex to its configured default", () => {
    const { args } = buildAgentArgsForSession(
      session({ agent_type: "codex", model: "opus" })
    );
    expect(args).not.toContain("--model");
    expect(args).not.toContain("opus");
  });

  it("an injection-shaped free-text model stays one discrete argv token", () => {
    const { args } = buildAgentArgsForSession(
      session({ agent_type: "hermes", model: INJECTION })
    );
    const i = args.indexOf("-m");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe(INJECTION);
    expect(args).toHaveLength(2);
  });

  it("a shell session yields an empty spawn", () => {
    expect(
      buildAgentArgsForSession(session({ agent_type: "shell", model: null }))
    ).toEqual({
      binary: "",
      args: [],
    });
  });
});

describe("byte-identical argv for the normal case (matches buildAgentArgs)", () => {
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
        approval_mode: "full-bypass",
        claude_session_id: "cid-123",
      }),
    },
    {
      name: "codex with initial prompt",
      s: session({
        agent_type: "codex",
        model: "gpt-5.5",
        auto_approve: true,
        approval_mode: "full-bypass",
      }),
      opts: { initialPrompt: "do the thing" },
    },
    {
      name: "hermes free-text model with prompt mode",
      s: session({
        agent_type: "hermes",
        model: "anthropic/x",
        auto_approve: true,
        approval_mode: "prompt",
      }),
    },
    {
      name: "claude resume with a settings file",
      s: session({
        agent_type: "claude",
        model: "opus",
        auto_approve: true,
        approval_mode: "full-bypass",
        claude_session_id: "cid-1",
        settings_file: "/home/johnis/.claude/settings-kimi.json",
      }),
    },
  ];

  for (const { name, s, opts } of cases) {
    it(`${name}: matches buildAgentArgs(expectedOptions)`, () => {
      const via = buildAgentArgsForSession(s, opts);
      const direct = buildAgentArgs(s.agent_type || "claude", {
        sessionId: s.claude_session_id,
        parentSessionId: null,
        autoApprove:
          s.approval_mode === "prompt" || s.approval_mode === "sandboxed-auto"
            ? false
            : Boolean(s.auto_approve),
        model: settingsFileDecidesModel(
          s.agent_type || "claude",
          s.settings_file
        )
          ? undefined
          : resolveModelForAgent(s.agent_type || "claude", s.model),
        settingsFile: s.settings_file ?? null,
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

  it("drops a foreign static model to Codex's configured default on re-attach", () => {
    const { args } = buildSpawnForSession(
      session({ agent_type: "codex", model: "opus" })
    );
    expect(args).not.toContain("--model");
    expect(args).not.toContain("opus");
  });
});

describe("sessions.settings_file persistence (clean createSchema, no migrations)", () => {
  const PATH = "/home/johnis/.claude/settings-kimi.json";

  it("a fresh createSchema DB carries settings_file TEXT and no _migrations table", () => {
    const d = new Database(":memory:");
    createSchema(d);
    const cols = d.prepare("PRAGMA table_info(sessions)").all() as Array<{
      name: string;
      type: string;
    }>;
    expect(cols.find((c) => c.name === "settings_file")?.type).toBe("TEXT");
    expect(
      d
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_migrations'"
        )
        .get()
    ).toBeUndefined();
    d.close();
  });

  it("17-param createSession and setSessionSettingsFile round-trip the path and launch replays it", () => {
    const d = new Database(":memory:");
    createSchema(d);
    const insert = sessionsQueries.createSession(d);
    for (const [id, settingsFile] of [
      ["s-plain", null],
      ["s-kimi", PATH],
    ] as const) {
      insert.run(
        id,
        "S",
        `claude-${id}`,
        "/repo",
        "claude",
        "sonnet",
        0,
        "prompt",
        null,
        null,
        null,
        null,
        null,
        null,
        settingsFile,
        null,
        null
      );
    }
    // Round-trip through setSessionSettingsFile as well (NULL -> PATH update).
    sessionsQueries.setSessionSettingsFile(d).run(null, "s-plain");

    const get = sessionsQueries.getSession(d);
    const stored = get.get("s-kimi") as Session;
    expect(stored.settings_file).toBe(PATH);
    expect((get.get("s-plain") as Session).settings_file).toBeNull();
    expect(buildAgentArgsForSession(stored).args).toEqual(["--settings", PATH]);
    d.close();
  });
});
