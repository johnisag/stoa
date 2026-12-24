import { describe, it, expect, vi } from "vitest";
import {
  getProvider,
  getAllProviders,
  isValidAgentType,
  buildAgentArgs,
  dialogAutoApprove,
  shellQuoteArg,
  parseMcpLaunchArgs,
} from "@/lib/providers";
import {
  PROVIDER_IDS,
  type ProviderId,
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

describe("parseMcpLaunchArgs — the single mcp_launch_args parser", () => {
  it("parses a JSON string-array into clean tokens", () => {
    const raw = JSON.stringify(["-c", "mcp_servers.stoa.command=stoa"]);
    expect(parseMcpLaunchArgs(raw)).toEqual([
      "-c",
      "mcp_servers.stoa.command=stoa",
    ]);
  });

  it("coerces non-string array entries to strings", () => {
    expect(parseMcpLaunchArgs(JSON.stringify(["-c", 42]))).toEqual([
      "-c",
      "42",
    ]);
  });

  it("returns [] for null/empty/malformed/non-array (spawn proceeds, no flags)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(parseMcpLaunchArgs(null)).toEqual([]);
      expect(parseMcpLaunchArgs(undefined)).toEqual([]);
      expect(parseMcpLaunchArgs("")).toEqual([]);
      expect(parseMcpLaunchArgs("{not json")).toEqual([]);
      expect(parseMcpLaunchArgs(JSON.stringify({ not: "an array" }))).toEqual(
        []
      );
      // Only the malformed (unparseable) input warns — a diagnosable trail for a
      // conductor that silently comes up without its MCP server.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("feeds buildAgentArgs as extraArgs (before the positional prompt)", () => {
    const extraArgs = parseMcpLaunchArgs(
      JSON.stringify(["-c", "mcp_servers.stoa.x=y"])
    );
    const { args } = buildAgentArgs("codex", {
      extraArgs,
      initialPrompt: "do it",
    });
    const ci = args.indexOf("-c");
    expect(ci).toBeGreaterThanOrEqual(0);
    expect(args[ci + 1]).toBe("mcp_servers.stoa.x=y");
    // Conductor wiring lands before the positional prompt.
    expect(ci).toBeLessThan(args.indexOf("do it"));
  });
});

describe("Hermes provider wiring", () => {
  it("has the expected registry definition", () => {
    const def = getProviderDefinition("hermes");
    expect(def.cli).toBe("hermes");
    expect(def.autoApproveFlag).toBe("--yolo");
    expect(def.resumeFlag).toBe("--resume");
    expect(def.supportsResume).toBe(true); // resume on via banner session-id capture
    expect(def.supportsFork).toBe(false); // Hermes has no --fork-session
    expect(def.modelFlag).toBe("-m"); // dynamic models passed as free-text via -m
  });

  it("has a provider object whose buildFlags emits --yolo only on auto-approve", () => {
    const p = getProvider("hermes");
    expect(p.command).toBe("hermes");
    expect(p.supportsResume).toBe(true); // lockstep with the registry definition
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ autoApprove: true })).toEqual(["--yolo"]);
    expect(p.buildFlags({ skipPermissions: true })).toEqual(["--yolo"]);
  });

  it("buildFlags (tmux path) resumes from a banner-captured session id, like claude", () => {
    const p = getProvider("hermes");
    const id = "20260531_133925_98d9fc";
    expect(p.buildFlags({ sessionId: id })).toEqual([`--resume ${id}`]);
    expect(p.buildFlags({ autoApprove: true, sessionId: id })).toEqual([
      "--yolo",
      `--resume ${id}`,
    ]);
  });

  it("builds argv with --yolo + free-text model via -m; prompt still not wired", () => {
    const { binary, args } = buildAgentArgs("hermes", {
      autoApprove: true,
      model: "anthropic/claude-opus-4.8",
      initialPrompt: "hi", // still ignored (initialPromptFlag unset)
    });
    expect(binary).toBe("hermes");
    expect(args).toEqual(["--yolo", "-m", "anthropic/claude-opus-4.8"]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("hermes")).toBe(true);
    expect(isValidAgentType("hermes")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "hermes")).toBe(true);
  });

  it("is matched by the managed-session name pattern", () => {
    const re = getManagedSessionPattern();
    expect(re.test("hermes-12345678-1234-1234-1234-123456789abc")).toBe(true);
  });
});

describe("Claude provider wiring", () => {
  it("takes --model (alias or full id) so the picker drives the launch model", () => {
    expect(getProviderDefinition("claude").modelFlag).toBe("--model");
    const { args } = buildAgentArgs("claude", { model: "opus" });
    expect(args).toEqual(["--model", "opus"]);
  });

  // The picker must work on BOTH backends. The pty path (buildAgentArgs) and the
  // tmux path (provider.buildFlags) have to emit the model identically, or the
  // feature silently becomes Windows-only (tmux is the default on macOS/Linux).
  it("buildFlags (tmux path) emits the model on a fresh launch, like the pty path", () => {
    expect(getProvider("claude").buildFlags({ model: "opus" })).toEqual([
      "--model opus",
    ]);
  });

  it("does NOT re-pass --model when resuming — Claude restores the session's own model", () => {
    // Re-asserting would override the running session's model (notably an older
    // row that stored the previously-inert default). Both spawn paths must agree.
    expect(
      buildAgentArgs("claude", {
        model: "opus",
        sessionId: "abc-123",
        autoApprove: true,
      }).args
    ).toEqual(["--dangerously-skip-permissions", "--resume", "abc-123"]);
    expect(
      getProvider("claude").buildFlags({ model: "opus", sessionId: "abc-123" })
    ).toEqual(["--resume abc-123"]);
  });

  it("does NOT re-pass --model when forking either (the fork inherits its model)", () => {
    expect(
      buildAgentArgs("claude", { model: "opus", parentSessionId: "p1" }).args
    ).toEqual(["--resume", "p1", "--fork-session"]);
    // tmux path agrees
    expect(
      getProvider("claude").buildFlags({ model: "opus", parentSessionId: "p1" })
    ).toEqual(["--resume p1", "--fork-session"]);
  });

  // restoresModelOnResume is Claude-only. Hermes (which also resumes) must STILL
  // re-assert -m on resume — locking the one non-Claude combination that now
  // routes through shouldPassModel, so a wrong gate can't silently drop it.
  it("Hermes still passes -m alongside --resume (restoresModelOnResume unset)", () => {
    const id = "20260531_133925_98d9fc";
    expect(
      buildAgentArgs("hermes", { model: "anthropic/x", sessionId: id }).args
    ).toEqual(["-m", "anthropic/x", "--resume", id]);
    expect(
      getProvider("hermes").buildFlags({ model: "anthropic/x", sessionId: id })
    ).toEqual([`--resume ${id}`, "-m anthropic/x"]);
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

  it("emits a free-text model on a fresh launch on BOTH the pty and tmux paths", () => {
    const { binary, args } = buildAgentArgs("codex", {
      model: "my-provider/custom-model",
    });
    expect(binary).toBe("codex");
    expect(args).toEqual(["--model", "my-provider/custom-model"]);
    expect(
      getProvider("codex").buildFlags({ model: "my-provider/custom-model" })
    ).toEqual(["--model my-provider/custom-model"]);
  });

  it("omits --model for a blank model (Codex falls back to its own config)", () => {
    expect(buildAgentArgs("codex", {}).args).toEqual([]);
    expect(buildAgentArgs("codex", { model: "" }).args).toEqual([]);
    expect(getProvider("codex").buildFlags({})).toEqual([]);
    expect(
      getProvider("codex").buildFlags({ autoApprove: true, model: "" })
    ).toEqual(["--dangerously-bypass-approvals-and-sandbox"]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("codex")).toBe(true);
    expect(isValidAgentType("codex")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "codex")).toBe(true);
  });
});

// The settings file must work on BOTH backends, like the model picker above:
// the tmux path (buildFlags) emits the flag into a string the backend execs in
// a shell, so its value HAS to go through shellQuoteArg; the pty path
// (buildAgentArgs) passes the same path as a raw argv token.
describe("Claude settings file (--settings) — registry + tmux path", () => {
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

  it("buildFlags (tmux path) emits --settings <path>, a plain path left unquoted", () => {
    expect(getProvider("claude").buildFlags({ settingsFile: PATH })).toEqual([
      `--settings ${PATH}`,
    ]);
  });

  it("sits after the bypass flag and before the model, on resume and fork too", () => {
    const p = getProvider("claude");
    expect(
      p.buildFlags({ settingsFile: PATH, autoApprove: true, model: "opus" })
    ).toEqual([
      "--dangerously-skip-permissions",
      `--settings ${PATH}`,
      "--model opus",
    ]);
    expect(
      p.buildFlags({
        settingsFile: PATH,
        autoApprove: true,
        sessionId: "abc-123",
      })
    ).toEqual([
      "--dangerously-skip-permissions",
      `--settings ${PATH}`,
      "--resume abc-123",
    ]);
    expect(p.buildFlags({ settingsFile: PATH, parentSessionId: "p1" })).toEqual(
      [`--settings ${PATH}`, "--resume p1", "--fork-session"]
    );
  });

  it("emits no flag when settingsFile is undefined, null or empty", () => {
    const p = getProvider("claude");
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ settingsFile: null })).toEqual([]);
    expect(p.buildFlags({ settingsFile: "" })).toEqual([]);
  });

  it("shell-quotes a metacharacter-bearing path (a corrupted DB value can't break out)", () => {
    const flags = getProvider("claude").buildFlags({ settingsFile: EVIL_PATH });
    expect(flags).toEqual([`--settings ${shellQuoteArg(EVIL_PATH)}`]);
    // Exact form: double-quoted, with the embedded quote and every `$` escaped.
    expect(flags).toEqual([
      `--settings "/home/Jane Doe/.claude/x${BS}"; touch /tmp/pwned | ${BS}$(id).json"`,
    ]);
  });

  it("no other provider emits --settings on the tmux path either", () => {
    for (const def of getAllProviderDefinitions()) {
      if (def.id === "claude") continue;
      expect(
        getProvider(def.id).buildFlags({ settingsFile: PATH }).join(" ")
      ).not.toContain("--settings");
    }
  });

  it("pty and tmux paths emit the same tokens for the same options", () => {
    for (const opts of [
      { settingsFile: PATH },
      { settingsFile: PATH, autoApprove: true, model: "opus" },
      { settingsFile: PATH, autoApprove: true, sessionId: "abc-123" },
      { settingsFile: PATH, parentSessionId: "p1" },
    ]) {
      expect(getProvider("claude").buildFlags(opts).join(" ")).toBe(
        buildAgentArgs("claude", opts).args.join(" ")
      );
    }
  });
});

describe("Kilo provider wiring", () => {
  it("has the expected registry definition (free-text model, no auto-approve on the TUI)", () => {
    const def = getProviderDefinition("kilo");
    expect(def.cli).toBe("kilo");
    // The bare TUI has no auto-approve flag (`--auto` is a `kilo run` flag).
    expect(def.autoApproveFlag).toBeUndefined();
    expect(def.resumeFlag).toBe("--session");
    expect(def.supportsResume).toBe(false); // fresh-launch-only (id-capture is a follow-up)
    expect(def.supportsFork).toBe(false);
    expect(def.modelFlag).toBe("--model"); // free-text provider/model via --model
    // Free-text agent → no static model catalog leaks in (drops foreign models).
    expect(isFreeTextModelAgent("kilo")).toBe(true);
    expect(getModelOptions("kilo")).toEqual([]);
  });

  it("has a provider object whose buildFlags emits nothing without options (no auto-approve)", () => {
    const p = getProvider("kilo");
    expect(p.command).toBe("kilo");
    expect(p.supportsResume).toBe(false); // lockstep with the registry definition
    // No autoApproveFlag, so even skipPermissions/autoApprove emit nothing.
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ autoApprove: true })).toEqual([]);
    expect(p.buildFlags({ skipPermissions: true })).toEqual([]);
  });

  // The picker must work on BOTH backends — the pty path (buildAgentArgs) and the
  // tmux path (buildFlags) have to emit the free-text model identically.
  it("emits the free-text model on a fresh launch on BOTH the pty and tmux paths", () => {
    const { binary, args } = buildAgentArgs("kilo", {
      model: "anthropic/claude-opus-4.8",
    });
    expect(binary).toBe("kilo");
    expect(args).toEqual(["--model", "anthropic/claude-opus-4.8"]);
    expect(
      getProvider("kilo").buildFlags({ model: "anthropic/claude-opus-4.8" })
    ).toEqual(["--model anthropic/claude-opus-4.8"]);
  });

  it("is fresh-launch-only for now (resume/fork off until session-id capture is wired)", () => {
    expect(getProviderDefinition("kilo").supportsResume).toBe(false);
    expect(getProviderDefinition("kilo").supportsFork).toBe(false);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("kilo")).toBe(true);
    expect(isValidAgentType("kilo")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "kilo")).toBe(true);
  });
});

describe("Kimi provider wiring", () => {
  it("has the expected registry definition (free-text model, --yolo auto-approve)", () => {
    const def = getProviderDefinition("kimi");
    expect(def.cli).toBe("kimi");
    expect(def.autoApproveFlag).toBe("--yolo");
    expect(def.resumeFlag).toBe("--session");
    expect(def.supportsResume).toBe(true); // resume via on-disk session_index.jsonl
    expect(def.supportsFork).toBe(false); // no fork on the bare TUI
    expect(def.modelFlag).toBe("-m"); // free-text model alias via -m
    expect(isFreeTextModelAgent("kimi")).toBe(true);
    expect(getModelOptions("kimi")).toEqual([]);
  });

  it("has a provider object whose buildFlags emits --yolo only on auto-approve", () => {
    const p = getProvider("kimi");
    expect(p.command).toBe("kimi");
    expect(p.supportsResume).toBe(true); // lockstep with the registry definition
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ autoApprove: true })).toEqual(["--yolo"]);
    expect(p.buildFlags({ skipPermissions: true })).toEqual(["--yolo"]);
  });

  it("emits --yolo + the free-text model on a fresh launch on BOTH the pty and tmux paths", () => {
    const { binary, args } = buildAgentArgs("kimi", {
      autoApprove: true,
      model: "kimi-k2",
      initialPrompt: "hi", // still ignored (initialPromptFlag unset)
    });
    expect(binary).toBe("kimi");
    expect(args).toEqual(["--yolo", "-m", "kimi-k2"]);
    expect(
      getProvider("kimi").buildFlags({ autoApprove: true, model: "kimi-k2" })
    ).toEqual(["--yolo", "-m kimi-k2"]);
  });

  it("resumes via --session <id> on both paths (id captured from the startup banner)", () => {
    const id = "session_ca9b5a60-f6da-47f8-b2fa-84805e8c8161";
    expect(
      buildAgentArgs("kimi", { model: "kimi-k2", sessionId: id }).args
    ).toEqual(["-m", "kimi-k2", "--session", id]);
    expect(
      getProvider("kimi").buildFlags({ model: "kimi-k2", sessionId: id })
    ).toEqual([`--session ${id}`, "-m kimi-k2"]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("kimi")).toBe(true);
    expect(isValidAgentType("kimi")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "kimi")).toBe(true);
  });
});

describe("Prime Agent provider wiring", () => {
  it("has the expected registry definition (free-text model, no auto-approve)", () => {
    const def = getProviderDefinition("prime");
    expect(def.cli).toBe("prime-agent");
    expect(def.autoApproveFlag).toBeUndefined(); // no bare-TUI auto-approve
    expect(def.resumeFlag).toBe("--resume");
    expect(def.supportsResume).toBe(false); // fresh-launch-only until id-capture
    expect(def.supportsFork).toBe(false);
    expect(def.modelFlag).toBe("--model"); // free-text "provider/id" patterns
    expect(isFreeTextModelAgent("prime")).toBe(true);
    expect(getModelOptions("prime")).toEqual([]);
  });

  it("has a provider object whose buildFlags emits no auto-approve flag", () => {
    const p = getProvider("prime");
    expect(p.command).toBe("prime-agent");
    expect(p.supportsResume).toBe(false); // lockstep with the registry definition
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ autoApprove: true })).toEqual([]); // no flag to push
    expect(p.buildFlags({ skipPermissions: true })).toEqual([]);
  });

  it("emits the free-text model on a fresh launch on BOTH the pty and tmux paths", () => {
    const { binary, args } = buildAgentArgs("prime", {
      model: "zai/glm-5.2",
      initialPrompt: "hi", // still ignored (initialPromptFlag unset)
    });
    expect(binary).toBe("prime-agent");
    expect(args).toEqual(["--model", "zai/glm-5.2"]);
    expect(getProvider("prime").buildFlags({ model: "zai/glm-5.2" })).toEqual([
      "--model zai/glm-5.2",
    ]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("prime")).toBe(true);
    expect(isValidAgentType("prime")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "prime")).toBe(true);
  });
});

describe("OpenCode provider wiring", () => {
  it("has the expected registry definition (main TUI, --auto, no model flag, fresh-launch only)", () => {
    const def = getProviderDefinition("opencode");
    expect(def.cli).toBe("opencode");
    // Verified on opencode v2.5.1: the main TUI takes --auto and --prompt but no
    // model flag (`/models` switches in-session). `opencode mini` is not used.
    expect(def.autoApproveFlag).toBe("--auto");
    expect(def.resumeFlag).toBe("--session");
    expect(def.supportsResume).toBe(false); // fresh-launch-only until id-capture
    expect(def.supportsFork).toBe(false); // native fork uses --fork, not --fork-session
    expect(def.modelFlag).toBeUndefined();
    expect(def.defaultArgs).toBeUndefined();
    expect(def.initialPromptFlag).toBe("--prompt");
    expect(def.supportsOrchestration).toBe(false);
    expect(isFreeTextModelAgent("opencode")).toBe(true);
    expect(getModelOptions("opencode")).toEqual([]);
  });

  it("launches the main TUI with --auto and never a model on both spawn paths", () => {
    const { binary, args } = buildAgentArgs("opencode", {
      autoApprove: true,
      model: "kimi/k3.1-pro",
    });
    expect(binary).toBe("opencode");
    expect(args).toEqual(["--auto"]);
    expect(
      getProvider("opencode").buildFlags({
        autoApprove: true,
        model: "kimi/k3.1-pro",
      })
    ).toEqual(["--auto"]);
    expect(buildAgentArgs("opencode", { model: "kimi/k3.1-pro" }).args).toEqual(
      []
    );
  });

  it("supports an interactive initial prompt through the main TUI", () => {
    const { args } = buildAgentArgs("opencode", {
      autoApprove: true,
      initialPrompt: "fix the tests",
    });
    expect(args).toEqual(["--auto", "--prompt", "fix the tests"]);
  });

  it("does not resume when supportsResume is false", () => {
    const id = "session_must_not_resume";
    expect(buildAgentArgs("opencode", { sessionId: id }).args).toEqual([]);
    // A blank FreeHand model carries no connection args either — the launch is
    // a bare `freehand` (its own active connection), never a --resume.
    expect(buildAgentArgs("freehand", { sessionId: id }).args).toEqual([]);
  });

  it("is fresh-launch-only until session-id capture is wired", () => {
    expect(getProviderDefinition("opencode").supportsResume).toBe(false);
    expect(getProviderDefinition("opencode").supportsFork).toBe(false);
    expect(getProvider("opencode").supportsResume).toBe(false);
    expect(AGENT_OPTIONS.some((o) => o.value === "opencode")).toBe(true);
  });
});

describe("FreeHand provider wiring", () => {
  const LEGACY_GLM_ARGS = [
    "--provider",
    "openai-chat",
    "--api-base",
    "https://api.z.ai/api/coding/paas/v4",
    "--api-key-env",
    "GLM_API_KEY",
  ];

  it("has the expected registry definition (blank default, connection routing on the model)", () => {
    const def = getProviderDefinition("freehand");
    expect(def.cli).toBe("freehand");
    expect(def.autoApproveFlag).toBeUndefined();
    expect(def.resumeFlag).toBe("--resume");
    expect(def.supportsResume).toBe(false); // fresh-launch-only until id-capture
    expect(def.supportsFork).toBe(false); // native --fork/--fork-session stay off until id-capture
    expect(def.modelFlag).toBe("--model");
    // The legacy connection args moved OUT of the registry into
    // resolveFreehandLaunch (lib/providers.ts) — routing is model-driven now.
    expect(def.defaultArgs).toBeUndefined();
    expect(def.supportsInitialPrompt).toBe(false);
    expect(def.supportsOrchestration).toBe(false);
    expect(isFreeTextModelAgent("freehand")).toBe(true);
    expect(getModelOptions("freehand")).toEqual([]);
  });

  it("launches bare (no provider/api-base/model args) when the model is blank", () => {
    const { binary, args } = buildAgentArgs("freehand", {});
    expect(binary).toBe("freehand");
    expect(args).toEqual([]);
    expect(getProvider("freehand").buildFlags({})).toEqual([]);
  });

  it("routes kimi:<model> to the Kimi anthropic endpoint, prefix stripped, on BOTH paths", () => {
    const { args } = buildAgentArgs("freehand", { model: "kimi:k3.1-pro[1m]" });
    expect(args).toEqual([
      "--provider",
      "anthropic",
      "--api-base",
      "https://api.kimi.ai/coding/",
      "--api-key-env",
      "KIMI_API_KEY",
      "--model",
      "k3.1-pro[1m]",
    ]);
    expect(
      getProvider("freehand").buildFlags({ model: "kimi:k3.1-pro[1m]" })
    ).toEqual([
      "--provider",
      "anthropic",
      "--api-base",
      "https://api.kimi.ai/coding/",
      "--api-key-env",
      "KIMI_API_KEY",
      // tmux path double-quotes the bracketed id (brackets are outside
      // shellQuoteArg's bare-word class) — quoted form locked below.
      '--model "k3.1-pro[1m]"',
    ]);
  });

  it("routes glm:<model> to the Z.AI anthropic endpoint, prefix stripped, on BOTH paths", () => {
    const { args } = buildAgentArgs("freehand", { model: "glm:glm-5.4[1m]" });
    expect(args).toEqual([
      "--provider",
      "anthropic",
      "--api-base",
      "https://api.z.ai/api/anthropic",
      "--api-key-env",
      "GLM_API_KEY",
      "--model",
      "glm-5.4[1m]",
    ]);
    expect(
      getProvider("freehand").buildFlags({ model: "glm:glm-5.4[1m]" })
    ).toEqual([
      "--provider",
      "anthropic",
      "--api-base",
      "https://api.z.ai/api/anthropic",
      "--api-key-env",
      "GLM_API_KEY",
      '--model "glm-5.4[1m]"',
    ]);
  });

  it("routes ali:<model> to the Alibaba anthropic endpoint, prefix stripped, on BOTH paths", () => {
    const connection = [
      "--provider",
      "anthropic",
      "--api-base",
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
      "--api-key-env",
      "ALI_API_KEY",
    ];
    expect(buildAgentArgs("freehand", { model: "ali:auto" }).args).toEqual([
      ...connection,
      "--model",
      "auto",
    ]);
    expect(getProvider("freehand").buildFlags({ model: "ali:auto" })).toEqual([
      ...connection,
      // The tmux path joins flag+value into ONE shell token, and "auto" is in
      // shellQuoteArg's bare-word class, so it needs no quoting (unlike the
      // bracketed kimi/glm slugs above).
      "--model auto",
    ]);
  });

  it("keeps a legacy unqualified glm-* launch BYTE-COMPATIBLE with the old defaultArgs", () => {
    const { binary, args } = buildAgentArgs("freehand", {
      autoApprove: true,
      model: "glm-5.4",
    });
    expect(binary).toBe("freehand");
    expect(args).toEqual([...LEGACY_GLM_ARGS, "--model", "glm-5.4"]);
    expect(
      getProvider("freehand").buildFlags({
        autoApprove: true,
        model: "glm-5.4",
      })
    ).toEqual([...LEGACY_GLM_ARGS, "--model glm-5.4"]);
  });

  it("passes any other unqualified model with NO forced connection args", () => {
    const { args } = buildAgentArgs("freehand", { model: "my-custom-model" });
    expect(args).toEqual(["--model", "my-custom-model"]);
    expect(
      getProvider("freehand").buildFlags({ model: "my-custom-model" })
    ).toEqual(["--model my-custom-model"]);
  });

  it("double-quotes a bracketed model on the tmux path (brackets are outside the bare-word class)", () => {
    const flags = getProvider("freehand").buildFlags({
      model: "glm:glm-5.4[1m]",
    });
    expect(flags[flags.length - 1]).toBe('--model "glm-5.4[1m]"');
  });

  it("is fresh-launch-only until session-id capture is wired", () => {
    expect(getProviderDefinition("freehand").supportsResume).toBe(false);
    expect(getProviderDefinition("freehand").supportsFork).toBe(false);
    expect(getProvider("freehand").supportsResume).toBe(false);
    expect(getProvider("freehand").supportsFork).toBe(false);
    expect(AGENT_OPTIONS.some((o) => o.value === "freehand")).toBe(true);
  });
});

describe("Qwen provider wiring", () => {
  it("has the expected registry definition (free-text model, --yolo, interactive prompt)", () => {
    const def = getProviderDefinition("qwen");
    expect(def.cli).toBe("qwen");
    expect(def.autoApproveFlag).toBe("--yolo");
    expect(def.resumeFlag).toBe("--resume"); // kept for future id-capture
    expect(def.supportsResume).toBe(false); // fresh-launch-only until id-capture
    expect(def.supportsFork).toBe(false); // scrollback fork
    expect(def.modelFlag).toBe("-m"); // free-text model via -m
    expect(def.initialPromptFlag).toBe("--prompt-interactive");
    expect(def.supportsOrchestration).toBe(false);
    expect(isFreeTextModelAgent("qwen")).toBe(true);
    expect(getModelOptions("qwen")).toEqual([]);
  });

  it("has a provider object whose buildFlags emits --yolo only on auto-approve", () => {
    const p = getProvider("qwen");
    expect(p.command).toBe("qwen");
    expect(p.supportsResume).toBe(false); // lockstep with the registry definition
    expect(p.buildFlags({})).toEqual([]);
    expect(p.buildFlags({ autoApprove: true })).toEqual(["--yolo"]);
    expect(p.buildFlags({ skipPermissions: true })).toEqual(["--yolo"]);
  });

  // The picker must work on BOTH backends — the pty path (buildAgentArgs) and the
  // tmux path (buildFlags) have to emit the free-text model and the interactive
  // prompt identically.
  it("emits --yolo + the free-text model + --prompt-interactive on a fresh launch on BOTH paths", () => {
    const { binary, args } = buildAgentArgs("qwen", {
      autoApprove: true,
      model: "qwen3-coder-plus",
      initialPrompt: "fix the tests",
    });
    expect(binary).toBe("qwen");
    expect(args).toEqual([
      "--yolo",
      "-m",
      "qwen3-coder-plus",
      "--prompt-interactive",
      "fix the tests",
    ]);
    expect(
      getProvider("qwen").buildFlags({
        autoApprove: true,
        model: "qwen3-coder-plus",
        initialPrompt: "fix the tests",
      })
    ).toEqual([
      "--yolo",
      "-m qwen3-coder-plus",
      "--prompt-interactive 'fix the tests'",
    ]);
  });

  it("omits -m for an empty model (Qwen falls back to its own config)", () => {
    expect(buildAgentArgs("qwen", { model: "" }).args).toEqual([]);
    expect(
      buildAgentArgs("qwen", { autoApprove: true, model: "" }).args
    ).toEqual(["--yolo"]);
  });

  it("suppresses resume/fork ids while unsupported (no --resume, no --fork-session)", () => {
    const id = "session_abc123";
    expect(buildAgentArgs("qwen", { sessionId: id }).args).toEqual([]);
    expect(buildAgentArgs("qwen", { parentSessionId: id }).args).toEqual([]);
    expect(
      buildAgentArgs("qwen", { model: "qwen3-coder-plus", sessionId: id }).args
    ).toEqual(["-m", "qwen3-coder-plus"]);
    expect(getProvider("qwen").buildFlags({ sessionId: id })).toEqual([]);
    expect(getProvider("qwen").buildFlags({ parentSessionId: id })).toEqual([]);
  });

  it("is a valid agent type and appears in the New Session picker", () => {
    expect(isValidProviderId("qwen")).toBe(true);
    expect(isValidAgentType("qwen")).toBe(true);
    expect(AGENT_OPTIONS.some((o) => o.value === "qwen")).toBe(true);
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

// Guards against half-wiring a provider (registry entry without a provider
// object, a picker option for a non-existent id, etc.).
describe("provider registry integrity", () => {
  it("every registry id has a matching provider object and definition", () => {
    for (const id of PROVIDER_IDS) {
      expect(getProvider(id).id).toBe(id);
      expect(getProviderDefinition(id).id).toBe(id);
    }
    expect(getAllProviders()).toHaveLength(PROVIDER_IDS.length);
    expect(getAllProviderDefinitions()).toHaveLength(PROVIDER_IDS.length);
  });

  it("every agent-picker option maps to a real provider id", () => {
    for (const opt of AGENT_OPTIONS) {
      expect(isValidProviderId(opt.value)).toBe(true);
    }
  });

  it("buildAgentArgs uses each provider's cli as the spawn binary", () => {
    for (const id of PROVIDER_IDS) {
      expect(buildAgentArgs(id, {}).binary).toBe(getProviderDefinition(id).cli);
    }
  });
});

// Locks the per-provider readiness contract that spawnWorker's wait loop
// consumes (lib/orchestration.ts): each provider declares how a freshly-spawned
// worker signals "ready" and any trust prompt to auto-accept. Claude must stay
// byte-identical to the strings the loop used to hardcode.
describe("orchestration readiness contract", () => {
  it("every provider declares readyPatterns + trustPromptPatterns arrays", () => {
    for (const id of PROVIDER_IDS) {
      const p = getProvider(id);
      expect(Array.isArray(p.readyPatterns)).toBe(true);
      expect(Array.isArray(p.trustPromptPatterns)).toBe(true);
    }
  });

  it("Claude's cues match the old hardcoded strings (byte-identical)", () => {
    const p = getProvider("claude");
    expect(p.readyPatterns.some((r) => r.test("  │ ? for shortcuts"))).toBe(
      true
    );
    expect(p.readyPatterns.some((r) => r.test("?>"))).toBe(true);
    expect(
      p.trustPromptPatterns.some((r) => r.test("Ready to code here?"))
    ).toBe(true);
    expect(p.trustPromptPatterns.some((r) => r.test("❯ Yes, continue"))).toBe(
      true
    );
    expect(
      p.trustPromptPatterns.some((r) => r.test("I need permission to work"))
    ).toBe(true);
  });

  it("Hermes is ready on its 'Session:' banner; --yolo means no trust prompt", () => {
    const p = getProvider("hermes");
    expect(
      p.readyPatterns.some((r) => r.test("   Session: 20260531_133925_98d9fc"))
    ).toBe(true);
    // a still-initializing screen must NOT read as ready
    expect(
      p.readyPatterns.some((r) => r.test("Initializing agent…\nLoading tools"))
    ).toBe(false);
    expect(p.trustPromptPatterns).toEqual([]);
  });

  it("Kilo and Kimi have empty ready/trust patterns (fallback to timeout)", () => {
    expect(getProvider("kilo").readyPatterns).toEqual([]);
    expect(getProvider("kilo").trustPromptPatterns).toEqual([]);
    expect(getProvider("kimi").readyPatterns).toEqual([]);
    expect(getProvider("kimi").trustPromptPatterns).toEqual([]);
  });

  // "Enable orchestration" wires the stoa MCP server per provider convention:
  // Claude/Kilo/Kimi read their native project configs; Codex gets per-launch
  // `-c mcp_servers.stoa.*` flags; Hermes gets a global `mcp add` + cwd marker.
  // The New Session box and create/repair routes gate on this flag.
  // Providers whose orchestration wiring is not yet verified (Prime Agent's
  // MCP config convention) are exempt until a follow-up lands their wiring.
  const ORCHESTRATION_PENDING = new Set<ProviderId>([
    "prime",
    "opencode",
    "freehand",
    "qwen",
  ]);
  it("every agent provider advertises supportsOrchestration; shell does not", () => {
    for (const id of PROVIDER_IDS) {
      if (ORCHESTRATION_PENDING.has(id)) {
        expect(Boolean(getProviderDefinition(id).supportsOrchestration)).toBe(
          false
        );
        continue;
      }
      const expected = id !== "shell";
      expect(Boolean(getProviderDefinition(id).supportsOrchestration)).toBe(
        expected
      );
    }
  });
});

// sessionKey() is the single constructor for the `{provider}-{id}` namespace;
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

describe("buildFlags shell-quotes value tokens (tmux command-injection guard)", () => {
  // The tmux backend execs buildFlags' output in a shell, so an unquoted model or
  // session id is command injection — most acutely a FREE-TEXT hermes model from
  // an operator-set project default_model. buildFlags must route those value
  // tokens through shellQuoteArg; the pty/argv path (buildAgentArgs) must NOT
  // quote (it spawns argv directly, no shell). shellQuoteArg's own escaping is
  // locked in build-agent-args.test.ts; here we lock that buildFlags USES it.
  const EVIL = "evil; touch /tmp/pwned";

  it("quotes a metacharacter-bearing free-text (hermes) model", () => {
    expect(getProvider("hermes").buildFlags({ model: EVIL })).toEqual([
      `-m ${shellQuoteArg(EVIL)}`,
    ]);
    // The dangerous form is contained in double quotes, not left bare.
    expect(getProvider("hermes").buildFlags({ model: EVIL })[0]).toBe(
      '-m "evil; touch /tmp/pwned"'
    );
  });

  it("quotes the model for claude + codex too", () => {
    expect(getProvider("claude").buildFlags({ model: EVIL })).toEqual([
      `--model ${shellQuoteArg(EVIL)}`,
    ]);
    expect(getProvider("codex").buildFlags({ model: EVIL })).toEqual([
      `--model ${shellQuoteArg(EVIL)}`,
    ]);
  });

  it("quotes a metacharacter-bearing free-text (kilo + kimi) model", () => {
    // Both take a FREE-TEXT model from an operator-set default — the most acute
    // injection vector. Each must route the value through shellQuoteArg.
    expect(getProvider("kilo").buildFlags({ model: EVIL })).toEqual([
      `--model ${shellQuoteArg(EVIL)}`,
    ]);
    expect(getProvider("kilo").buildFlags({ model: EVIL })[0]).toBe(
      '--model "evil; touch /tmp/pwned"'
    );
    expect(getProvider("kimi").buildFlags({ model: EVIL })).toEqual([
      `-m ${shellQuoteArg(EVIL)}`,
    ]);
    expect(getProvider("kimi").buildFlags({ model: EVIL })[0]).toBe(
      '-m "evil; touch /tmp/pwned"'
    );
    expect(getProvider("qwen").buildFlags({ model: EVIL })).toEqual([
      `-m ${shellQuoteArg(EVIL)}`,
    ]);
    expect(getProvider("qwen").buildFlags({ model: EVIL })[0]).toBe(
      '-m "evil; touch /tmp/pwned"'
    );
  });

  it("does NOT quote kilo/kimi/qwen on the pty/argv path — buildAgentArgs passes raw tokens", () => {
    expect(buildAgentArgs("kilo", { model: EVIL }).args).toEqual([
      "--model",
      EVIL,
    ]);
    expect(buildAgentArgs("kimi", { model: EVIL }).args).toEqual(["-m", EVIL]);
    expect(buildAgentArgs("qwen", { model: EVIL }).args).toEqual(["-m", EVIL]);
  });

  it("quotes a metacharacter-bearing session id on the tmux resume path", () => {
    expect(getProvider("hermes").buildFlags({ sessionId: EVIL })).toEqual([
      `--resume ${shellQuoteArg(EVIL)}`,
    ]);
  });

  it("quotes the session id on claude's resume AND fork (parentSessionId) branches", () => {
    // claude_session_id / parent_session_id are writable DB columns, so both
    // resume branches must quote — each is a distinct code path.
    expect(getProvider("claude").buildFlags({ sessionId: EVIL })).toEqual([
      `--resume ${shellQuoteArg(EVIL)}`,
    ]);
    expect(getProvider("claude").buildFlags({ parentSessionId: EVIL })).toEqual(
      [`--resume ${shellQuoteArg(EVIL)}`, "--fork-session"]
    );
  });

  it("leaves a normal model / session id byte-identical (safe tokens pass through)", () => {
    expect(getProvider("claude").buildFlags({ model: "opus" })).toEqual([
      "--model opus",
    ]);
    expect(
      getProvider("hermes").buildFlags({ sessionId: "20260531_133925_98d9fc" })
    ).toEqual(["--resume 20260531_133925_98d9fc"]);
  });

  it("does NOT quote on the pty/argv path — buildAgentArgs passes raw tokens", () => {
    expect(buildAgentArgs("hermes", { model: EVIL }).args).toEqual([
      "-m",
      EVIL,
    ]);
  });
});
