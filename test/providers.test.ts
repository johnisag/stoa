import { describe, it, expect } from "vitest";
import {
  getProvider,
  isValidAgentType,
  buildAgentArgs,
  dialogAutoApprove,
  shellQuoteArg,
  spawnToShellCommand,
} from "@/lib/providers";
import {
  PROVIDER_IDS,
  getAllProviderDefinitions,
  getProviderDefinition,
  getManagedSessionPattern,
  getProviderIdFromSessionName,
  getSessionIdFromName,
  isValidProviderId,
  sessionKey,
  backendKeyForSession,
} from "@/lib/providers/registry";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import { isFreeTextModelAgent, getModelOptions } from "@/lib/model-catalog";
describe("Claude provider wiring", () => {
  it("takes --model (alias or full id) so the picker drives the launch model", () => {
    expect(getProviderDefinition("claude").modelFlag).toBe("--model");
    const { args } = buildAgentArgs("claude", { model: "opus" });
    expect(args).toEqual(["--model", "opus"]);
  });

  it("buildAgentArgs emits the model on a fresh launch and derives the tmux command", () => {
    const spawn = buildAgentArgs("claude", { model: "opus" });
    expect(spawn).toEqual({ binary: "claude", args: ["--model", "opus"] });
    expect(spawnToShellCommand(spawn)).toBe("claude --model opus");
  });

  it("does NOT re-pass --model when resuming — Claude restores the session's own model", () => {
    // Re-asserting would override the running session's model (notably an older
    // row that stored the previously-inert default).
    expect(
      buildAgentArgs("claude", {
        model: "opus",
        sessionId: "abc-123",
        autoApprove: true,
      }).args
    ).toEqual(["--dangerously-skip-permissions", "--resume", "abc-123"]);
  });

  it("does NOT re-pass --model when forking either (the fork inherits its model)", () => {
    expect(
      buildAgentArgs("claude", { model: "opus", parentSessionId: "p1" }).args
    ).toEqual(["--resume", "p1", "--fork-session"]);
  });

  // restoresModelOnResume is Claude-only. Hermes (which also resumes) must STILL
  // re-assert -m on resume — locking the one non-Claude combination that now
  // routes through shouldPassModel, so a wrong gate can't silently drop it.
  it("Hermes still passes -m alongside --resume (restoresModelOnResume unset)", () => {
    const id = "20260531_133925_98d9fc";
    expect(
      buildAgentArgs("hermes", { model: "anthropic/x", sessionId: id }).args
    ).toEqual(["-m", "anthropic/x", "--resume", id]);
  });
});

describe("Codex provider wiring", () => {
  it("has the expected registry definition (free-text model via --model)", () => {
    const def = getProviderDefinition("codex");
    expect(def.cli).toBe("codex");
    expect(def.autoApproveFlag).toBe(
      "--dangerously-bypass-approvals-and-sandbox"
    );
    expect(def.supportsResume).toBe(false);
    expect(def.supportsFork).toBe(false);
    expect(def.modelFlag).toBe("--model"); // free-text slugs via --model
    expect(def.initialPromptFlag).toBe("");
    // Codex models are dynamic (0.144.0: --model accepts arbitrary slugs), so
    // it is a free-text agent with NO static catalog and a blank default.
    expect(isFreeTextModelAgent("codex")).toBe(true);
    expect(getModelOptions("codex")).toEqual([]);
  });

  it("emits a free-text model on a fresh launch as discrete argv tokens", () => {
    const { binary, args } = buildAgentArgs("codex", {
      model: "my-provider/custom-model",
    });
    expect(binary).toBe("codex");
    expect(args).toEqual(["--model", "my-provider/custom-model"]);
    expect(spawnToShellCommand({ binary, args })).toBe(
      "codex --model my-provider/custom-model"
    );
  });

  it("omits --model for a blank model (Codex falls back to its own config)", () => {
    expect(buildAgentArgs("codex", {}).args).toEqual([]);
    expect(buildAgentArgs("codex", { model: "" }).args).toEqual([]);
    expect(
      buildAgentArgs("codex", { autoApprove: true, model: "" }).args
    ).toEqual(["--dangerously-bypass-approvals-and-sandbox"]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("codex")).toBe(true);
    expect(isValidAgentType("codex")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "codex")).toBe(true);
  });
});

// The settings file must work on BOTH backends: buildAgentArgs emits clean argv
// tokens for pty, and spawnToShellCommand shell-quotes those tokens for a POSIX
// command string (while wrapWithBanner shell-escapes them for the init script).
describe("Claude settings file (--settings) — registry + launch argv", () => {
  const PATH = "/home/johnis/.claude/settings-kimi.json";
  // A literal backslash, built without an escape sequence.
  const BS = String.fromCharCode(92);
  const EVIL_PATH = '/home/Jane Doe/.claude/x"; touch /tmp/pwned | $(id).json';

  it("is wired in the registry for Claude only", () => {
    for (const def of getAllProviderDefinitions()) {
      expect(def.settingsFlag).toBe(
        def.id === "claude" ? "--settings" : undefined
      );
    }
  });

  it("buildAgentArgs emits --settings and <path> as two clean tokens", () => {
    expect(buildAgentArgs("claude", { settingsFile: PATH })).toEqual({
      binary: "claude",
      args: ["--settings", PATH],
    });
    expect(
      spawnToShellCommand(buildAgentArgs("claude", { settingsFile: PATH }))
    ).toBe(`claude --settings ${PATH}`);
  });

  it("sits after the bypass flag and before the model, on resume and fork too", () => {
    expect(
      buildAgentArgs("claude", {
        settingsFile: PATH,
        autoApprove: true,
        model: "opus",
      }).args
    ).toEqual([
      "--dangerously-skip-permissions",
      "--settings",
      PATH,
      "--model",
      "opus",
    ]);
    expect(
      buildAgentArgs("claude", {
        settingsFile: PATH,
        autoApprove: true,
        sessionId: "abc-123",
      }).args
    ).toEqual([
      "--dangerously-skip-permissions",
      "--settings",
      PATH,
      "--resume",
      "abc-123",
    ]);
    expect(
      buildAgentArgs("claude", { settingsFile: PATH, parentSessionId: "p1" })
        .args
    ).toEqual(["--settings", PATH, "--resume", "p1", "--fork-session"]);
  });

  it("emits no flag when settingsFile is undefined, null or empty", () => {
    expect(buildAgentArgs("claude", {}).args).toEqual([]);
    expect(buildAgentArgs("claude", { settingsFile: null }).args).toEqual([]);
    expect(buildAgentArgs("claude", { settingsFile: "" }).args).toEqual([]);
  });

  it("keeps a metacharacter path as ONE raw argv token and shell-quotes it in the command string", () => {
    const spawn = buildAgentArgs("claude", { settingsFile: EVIL_PATH });
    expect(spawn.args).toEqual(["--settings", EVIL_PATH]);
    const command = spawnToShellCommand(spawn);
    expect(command).toBe(
      `claude --settings "/home/Jane Doe/.claude/x${BS}"; touch /tmp/pwned | ${BS}$(id).json"`
    );
    // And the derived tmux init-script exec line single-quotes the same path.
    expect(command).toContain(shellQuoteArg(EVIL_PATH));
  });

  it("no other provider emits --settings", () => {
    for (const def of getAllProviderDefinitions()) {
      if (def.id === "claude") continue;
      expect(buildAgentArgs(def.id, { settingsFile: PATH }).args).not.toContain(
        "--settings"
      );
    }
  });
});
describe("dialogAutoApprove — what the New Session box shows and submits", () => {
  it("follows the toggle for an agent with a bypass flag", () => {
    expect(dialogAutoApprove("claude", true)).toBe(true);
    expect(dialogAutoApprove("claude", false)).toBe(false);
  });

  it("is never on for an agent without a bypass flag (a stale toggle can't leak in)", () => {
    expect(dialogAutoApprove("prime", true)).toBe(false);
    expect(dialogAutoApprove("shell", true)).toBe(false);
  });
});

// Guards against half-wiring a provider (registry id missing from definitions
// or from the picker, etc.) and locks getProvider's unknown → claude fallback.
describe("provider registry integrity", () => {
  it("every provider id has a matching registry definition returned by getProvider", () => {
    for (const id of PROVIDER_IDS) {
      expect(getProvider(id)).toBe(getProviderDefinition(id));
      expect(getProvider(id).id).toBe(id);
      expect(getProviderDefinition(id).id).toBe(id);
      expect(PROVIDER_IDS.filter((p) => p === id)).toHaveLength(1);
    }
    expect(getAllProviderDefinitions()).toHaveLength(PROVIDER_IDS.length);
  });

  it("getProvider falls back to claude for null/undefined/empty/unknown agent types", () => {
    const claude = getProviderDefinition("claude");
    expect(getProvider(null)).toBe(claude);
    expect(getProvider(undefined)).toBe(claude);
    expect(getProvider("")).toBe(claude);
    expect(getProvider("cline")).toBe(claude);
  });

  it("every agent-picker option maps to a real provider id", () => {
    for (const opt of AGENT_OPTIONS) {
      expect(isValidProviderId(opt.value)).toBe(true);
    }
  });

  it("contains EXACTLY the nine harness ids plus shell in registry and New Session picker", () => {
    const expected = [
      "claude",
      "codex",
      "hermes",
      "kilo",
      "kimi",
      "prime",
      "opencode",
      "freehand",
      "qwen",
      "shell",
    ];
    expect(PROVIDER_IDS).toHaveLength(10);
    expect(new Set(PROVIDER_IDS).size).toBe(10);
    expect([...PROVIDER_IDS].sort()).toEqual([...expected].sort());

    const pickerIds = AGENT_OPTIONS.map((o) => o.value);
    expect(pickerIds).toHaveLength(10);
    expect(new Set(pickerIds).size).toBe(10);
    expect([...pickerIds].sort()).toEqual([...expected].sort());

    expect(
      getAllProviderDefinitions()
        .map((d) => d.id)
        .sort()
    ).toEqual([...expected].sort());
    for (const id of expected) {
      expect(isValidAgentType(id)).toBe(true);
      expect(AGENT_OPTIONS.find((o) => o.value === id)?.label).toBeTruthy();
    }
  });

  it("locks resume/fork/restoresModelOnResume capabilities and sessionId argv gating", () => {
    const byCap = (
      pred: (def: ReturnType<typeof getProviderDefinition>) => boolean
    ) => PROVIDER_IDS.filter((id) => pred(getProviderDefinition(id)));
    expect(byCap((d) => d.supportsResume).sort()).toEqual(
      ["claude", "hermes", "kimi"].sort()
    );
    expect(byCap((d) => d.supportsFork)).toEqual(["claude"]);
    expect(byCap((d) => Boolean(d.restoresModelOnResume))).toEqual(["claude"]);

    for (const id of PROVIDER_IDS) {
      const def = getProviderDefinition(id);
      const { args } = buildAgentArgs(id, { sessionId: "conv-123" });
      if (id === "shell") {
        expect(
          buildAgentArgs("shell", {
            sessionId: "conv-123",
            model: "opus",
            autoApprove: true,
            initialPrompt: "x",
          })
        ).toEqual({
          binary: "",
          args: [],
        });
        continue;
      }
      if (def.supportsResume && def.resumeFlag) {
        expect(args).toContain("conv-123");
        const i = args.indexOf("conv-123");
        expect(i).toBeGreaterThan(0);
        expect(args[i - 1]).toBe(def.resumeFlag);
      } else {
        expect(args).not.toContain("conv-123");
        if (def.resumeFlag) expect(args).not.toContain(def.resumeFlag);
      }
    }
    // Kimi re-asserts its free-text model alongside --session (unlike Claude).
    expect(
      buildAgentArgs("kimi", { model: "k2", sessionId: "s-1" }).args
    ).toEqual(["-m", "k2", "--session", "s-1"]);
  });

  it("buildAgentArgs uses each provider's cli as the spawn binary", () => {
    for (const id of PROVIDER_IDS) {
      expect(buildAgentArgs(id, {}).binary).toBe(getProviderDefinition(id).cli);
    }
  });
}); // sessionKey() is the single constructor for the `{provider}-{id}` namespace;
// these lock its format and that it stays the exact inverse of the parsers so
// the migration from 13 hand-built sites is byte-identical.
describe("sessionKey() — centralized session-name construction", () => {
  const UUID = "12345678-1234-1234-1234-123456789abc";

  it("builds the canonical {provider}-{id} for each provider (format lock)", () => {
    expect(sessionKey({ kind: "agent", provider: "claude", id: "abc" })).toBe(
      "claude-abc"
    );
    expect(sessionKey({ kind: "agent", provider: "codex", id: "abc" })).toBe(
      "codex-abc"
    );
    expect(sessionKey({ kind: "agent", provider: "hermes", id: "abc" })).toBe(
      "hermes-abc"
    );
    expect(sessionKey({ kind: "agent", provider: "shell", id: "abc" })).toBe(
      "shell-abc"
    );
  });

  it("shell sugar equals the explicit shell-provider form", () => {
    expect(sessionKey({ kind: "shell", id: UUID })).toBe(
      sessionKey({ kind: "agent", provider: "shell", id: UUID })
    );
    expect(sessionKey({ kind: "shell", id: UUID })).toBe(`shell-${UUID}`);
  });

  it("round-trips through the parsers + managed pattern for every provider", () => {
    for (const id of PROVIDER_IDS) {
      const key = sessionKey({ kind: "agent", provider: id, id: UUID });
      expect(getProviderIdFromSessionName(key)).toBe(id);
      expect(getSessionIdFromName(key)).toBe(UUID);
      expect(getManagedSessionPattern().test(key)).toBe(true);
    }
  });

  it("no provider id prefixes another (keeps getProviderIdFromSessionName unambiguous)", () => {
    for (const a of PROVIDER_IDS) {
      for (const b of PROVIDER_IDS) {
        if (a !== b) expect(`${a}-`.startsWith(`${b}-`)).toBe(false);
      }
    }
  });

  // backendKeyForSession resolves the pty/tmux key DELETE (and status/orchestration)
  // use to address a session's process — tmux_name, else the computed key.
  it("backendKeyForSession prefers tmux_name, falls back to {provider}-{id}", () => {
    expect(backendKeyForSession({ id: "x", tmux_name: "my-renamed" })).toBe(
      "my-renamed"
    );
    expect(
      backendKeyForSession({ id: "x", tmux_name: null, agent_type: "codex" })
    ).toBe("codex-x");
    expect(backendKeyForSession({ id: "x", tmux_name: "" })).toBe("claude-x");
    expect(backendKeyForSession({ id: "x" })).toBe("claude-x");
    // null/empty/unknown agent_type → claude (never a malformed "-<id>" key).
    expect(backendKeyForSession({ id: "x", agent_type: "" })).toBe("claude-x");
    expect(backendKeyForSession({ id: "x", agent_type: "bogus" })).toBe(
      "claude-x"
    );
  });
});

describe("buildAgentArgs stays clean argv; spawnToShellCommand shell-quotes value tokens (injection guard)", () => {
  // Free-text models / session ids can come from an operator-set project
  // default_model or DB row: buildAgentArgs passes them as ONE raw argv token
  // (shell-less pty spawn), and any shell-command derivation must route them
  // through shellQuoteArg so a metacharacter can't break out.
  const EVIL = "evil; touch /tmp/pwned";

  it("passes metacharacter-bearing free-text models as ONE raw argv token, quoted in the shell string", () => {
    for (const [agent, flag] of [
      ["hermes", "-m"],
      ["kilo", "--model"],
      ["kimi", "-m"],
      ["qwen", "-m"],
    ] as const) {
      const spawn = buildAgentArgs(agent, { model: EVIL });
      expect(spawn.args).toEqual([flag, EVIL]);
      const command = spawnToShellCommand(spawn);
      expect(command).toBe(`${spawn.binary} ${flag} "${EVIL}"`);
    }
  });

  it("quotes a metacharacter-bearing model for claude + codex on the shell string only", () => {
    expect(spawnToShellCommand(buildAgentArgs("claude", { model: EVIL }))).toBe(
      `claude --model "${EVIL}"`
    );
    expect(spawnToShellCommand(buildAgentArgs("codex", { model: EVIL }))).toBe(
      `codex --model "${EVIL}"`
    );
    expect(buildAgentArgs("claude", { model: EVIL }).args).toEqual([
      "--model",
      EVIL,
    ]);
  });

  it("shell-quotes session ids on resume and fork command strings", () => {
    expect(
      spawnToShellCommand(buildAgentArgs("hermes", { sessionId: EVIL }))
    ).toBe(`hermes --resume "${EVIL}"`);
    expect(
      spawnToShellCommand(buildAgentArgs("claude", { sessionId: EVIL }))
    ).toBe(`claude --resume "${EVIL}"`);
    expect(
      spawnToShellCommand(buildAgentArgs("claude", { parentSessionId: EVIL }))
    ).toBe(`claude --resume "${EVIL}" --fork-session`);
  });

  it("leaves a normal model / session id byte-identical (safe tokens pass through)", () => {
    expect(
      spawnToShellCommand(buildAgentArgs("claude", { model: "opus" }))
    ).toBe("claude --model opus");
    expect(
      spawnToShellCommand(
        buildAgentArgs("hermes", { sessionId: "20260531_133925_98d9fc" })
      )
    ).toBe("hermes --resume 20260531_133925_98d9fc");
  });
});
