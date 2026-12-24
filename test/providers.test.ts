import { describe, it, expect, vi } from "vitest";
import {
  getProvider,
  isValidAgentType,
  buildAgentArgs,
  dialogAutoApprove,
  shellQuoteArg,
  spawnToShellCommand,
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

  it("emits --yolo only on auto-approve / skipPermissions", () => {
    expect(getProvider("hermes").cli).toBe("hermes");
    expect(getProvider("hermes").supportsResume).toBe(true);
    expect(buildAgentArgs("hermes", {}).args).toEqual([]);
    expect(buildAgentArgs("hermes", { autoApprove: true }).args).toEqual([
      "--yolo",
    ]);
    expect(buildAgentArgs("hermes", { skipPermissions: true }).args).toEqual([
      "--yolo",
    ]);
  });

  it("resumes from a banner-captured session id, like claude", () => {
    const id = "20260531_133925_98d9fc";
    expect(buildAgentArgs("hermes", { sessionId: id }).args).toEqual([
      "--resume",
      id,
    ]);
    expect(
      buildAgentArgs("hermes", { autoApprove: true, sessionId: id }).args
    ).toEqual(["--yolo", "--resume", id]);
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

  it("emits nothing without a model (no auto-approve)", () => {
    expect(getProvider("kilo").cli).toBe("kilo");
    expect(buildAgentArgs("kilo", {}).args).toEqual([]);
    expect(buildAgentArgs("kilo", { autoApprove: true }).args).toEqual([]);
    expect(buildAgentArgs("kilo", { skipPermissions: true }).args).toEqual([]);
  });

  it("emits the free-text model on a fresh launch", () => {
    const { binary, args } = buildAgentArgs("kilo", {
      model: "anthropic/claude-opus-4.8",
    });
    expect(binary).toBe("kilo");
    expect(args).toEqual(["--model", "anthropic/claude-opus-4.8"]);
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

  it("emits --yolo only on auto-approve / skipPermissions", () => {
    expect(buildAgentArgs("kimi", {}).args).toEqual([]);
    expect(buildAgentArgs("kimi", { autoApprove: true }).args).toEqual([
      "--yolo",
    ]);
    expect(buildAgentArgs("kimi", { skipPermissions: true }).args).toEqual([
      "--yolo",
    ]);
  });

  it("emits --yolo + the free-text model on a fresh launch", () => {
    const { binary, args } = buildAgentArgs("kimi", {
      autoApprove: true,
      model: "kimi-k2",
      initialPrompt: "hi", // still ignored (initialPromptFlag unset)
    });
    expect(binary).toBe("kimi");
    expect(args).toEqual(["--yolo", "-m", "kimi-k2"]);
  });

  it("resumes via --session <id> (id captured from the startup banner)", () => {
    const id = "session_ca9b5a60-f6da-47f8-b2fa-84805e8c8161";
    expect(
      buildAgentArgs("kimi", { model: "kimi-k2", sessionId: id }).args
    ).toEqual(["-m", "kimi-k2", "--session", id]);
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

  it("emits no auto-approve flag and passes the free-text model via --model", () => {
    expect(buildAgentArgs("prime", { autoApprove: true }).args).toEqual([]);
    expect(buildAgentArgs("prime", { skipPermissions: true }).args).toEqual([]);
    const { binary, args } = buildAgentArgs("prime", {
      model: "zai/glm-5.2",
      initialPrompt: "hi", // still ignored (initialPromptFlag unset)
    });
    expect(binary).toBe("prime-agent");
    expect(args).toEqual(["--model", "zai/glm-5.2"]);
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
    expect(def.initialPromptFlag).toBe("--prompt");
    expect(def.supportsOrchestration).toBe(false);
    expect(isFreeTextModelAgent("opencode")).toBe(true);
    expect(getModelOptions("opencode")).toEqual([]);
  });

  it("launches the main TUI with --auto and never a model", () => {
    expect(
      buildAgentArgs("opencode", {
        autoApprove: true,
        model: "kimi/k3.1-pro",
      }).args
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
    expect(def.supportsInitialPrompt).toBe(false);
    expect(def.supportsOrchestration).toBe(false);
    expect(isFreeTextModelAgent("freehand")).toBe(true);
    expect(getModelOptions("freehand")).toEqual([]);
  });

  it("launches bare (no provider/api-base/model args) when the model is blank", () => {
    const { binary, args } = buildAgentArgs("freehand", {});
    expect(binary).toBe("freehand");
    expect(args).toEqual([]);
  });

  it("routes kimi:<model> to the Kimi anthropic endpoint, prefix stripped", () => {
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
    expect(spawnToShellCommand({ binary: "freehand", args })).toBe(
      'freehand --provider anthropic --api-base https://api.kimi.ai/coding/ --api-key-env KIMI_API_KEY --model "k3.1-pro[1m]"'
    );
  });

  it("routes glm:<model> to the Z.AI anthropic endpoint, prefix stripped", () => {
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
  });

  it("routes ali:<model> to the Alibaba anthropic endpoint, prefix stripped", () => {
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
  });

  it("keeps a legacy unqualified glm-* launch BYTE-COMPATIBLE with the pre-prefix launch", () => {
    const { binary, args } = buildAgentArgs("freehand", {
      autoApprove: true,
      model: "glm-5.4",
    });
    expect(binary).toBe("freehand");
    expect(args).toEqual([...LEGACY_GLM_ARGS, "--model", "glm-5.4"]);
  });

  it("passes any other unqualified model with NO forced connection args", () => {
    expect(
      buildAgentArgs("freehand", { model: "my-custom-model" }).args
    ).toEqual(["--model", "my-custom-model"]);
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

  it("emits --yolo only on auto-approve / skipPermissions", () => {
    expect(buildAgentArgs("qwen", {}).args).toEqual([]);
    expect(buildAgentArgs("qwen", { autoApprove: true }).args).toEqual([
      "--yolo",
    ]);
    expect(buildAgentArgs("qwen", { skipPermissions: true }).args).toEqual([
      "--yolo",
    ]);
  });

  it("emits --yolo + the free-text model + --prompt-interactive on a fresh launch", () => {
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
    expect(spawnToShellCommand({ binary, args })).toBe(
      'qwen --yolo -m qwen3-coder-plus --prompt-interactive "fix the tests"'
    );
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

  it("buildAgentArgs uses each provider's cli as the spawn binary", () => {
    for (const id of PROVIDER_IDS) {
      expect(buildAgentArgs(id, {}).binary).toBe(getProviderDefinition(id).cli);
    }
  });
});

// Locks the per-provider readiness contract that spawnWorker's wait loop
// consumes (lib/orchestration.ts) from the registry PROVIDERS entries: each
// provider declares how a freshly-spawned worker signals "ready" and any trust
// prompt to auto-accept. Claude must stay byte-identical to the strings the loop
// used to hardcode.
describe("orchestration readiness contract", () => {
  it("every provider declares readyPatterns + trustPromptPatterns arrays", () => {
    for (const id of PROVIDER_IDS) {
      const p = getProviderDefinition(id);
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
