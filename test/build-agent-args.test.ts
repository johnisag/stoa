import { describe, it, expect } from "vitest";
import {
  buildAgentArgs,
  shellQuoteArg,
  escapeForDoubleQuotes,
  spawnToShellCommand,
  getAllProviderDefinitions,
} from "@/lib/providers";

describe("buildAgentArgs", () => {
  it("claude: plain launch has no args", () => {
    const { binary, args } = buildAgentArgs("claude", {});
    expect(binary).toBe("claude");
    expect(args).toEqual([]);
  });

  it("claude: auto-approve adds the skip-permissions flag", () => {
    const { args } = buildAgentArgs("claude", { autoApprove: true });
    expect(args).toEqual(["--dangerously-skip-permissions"]);
  });

  it("claude: resume splits into discrete argv tokens (no combined string)", () => {
    const { args } = buildAgentArgs("claude", { sessionId: "abc-123" });
    expect(args).toEqual(["--resume", "abc-123"]);
  });

  it("claude: fork from parent adds --fork-session", () => {
    const { args } = buildAgentArgs("claude", { parentSessionId: "parent-9" });
    expect(args).toEqual(["--resume", "parent-9", "--fork-session"]);
  });

  it("claude: initial prompt is a single raw positional arg (no quoting)", () => {
    const prompt = `hello "world" with $pace and 'quotes'`;
    const { args } = buildAgentArgs("claude", { initialPrompt: prompt });
    expect(args).toEqual([prompt]);
    // The prompt must be exactly one argv entry — no shell escaping injected.
    expect(args).toHaveLength(1);
  });

  it("codex: auto-approve flag, model flag, positional prompt", () => {
    const { binary, args } = buildAgentArgs("codex", {
      autoApprove: true,
      model: "o3",
      initialPrompt: "go",
    });
    expect(binary).toBe("codex");
    expect(args).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
      "--model",
      "o3",
      "go",
    ]);
  });

  it("hermes: --yolo + free-text model via -m; prompt still not wired", () => {
    expect(buildAgentArgs("hermes", {}).args).toEqual([]);
    const { binary, args } = buildAgentArgs("hermes", {
      autoApprove: true,
      model: "anthropic/claude-sonnet-4.6", // dynamic/free-text → passed via -m
      initialPrompt: "ignored until -z semantics confirmed",
    });
    expect(binary).toBe("hermes");
    expect(args).toEqual(["--yolo", "-m", "anthropic/claude-sonnet-4.6"]);
    // The low-level builder omits an empty token. Stoa's session/Fleet model
    // resolver supplies the explicit `zai:glm-5.4` default before this boundary.
    expect(
      buildAgentArgs("hermes", { autoApprove: true, model: "" }).args
    ).toEqual(["--yolo"]);
  });

  it("hermes: resume passes --resume <id> as discrete tokens (banner-captured id)", () => {
    const sid = "20260531_133925_98d9fc";
    expect(buildAgentArgs("hermes", { sessionId: sid }).args).toEqual([
      "--resume",
      sid,
    ]);
    // flag ordering with auto-approve
    expect(
      buildAgentArgs("hermes", { autoApprove: true, sessionId: sid }).args
    ).toEqual(["--yolo", "--resume", sid]);
    // best-effort: a falsy/empty id must not append --resume (mustn't break spawn)
    expect(buildAgentArgs("hermes", { sessionId: "" }).args).toEqual([]);
    expect(buildAgentArgs("hermes", { sessionId: null }).args).toEqual([]);
    // Hermes has no native fork: a parentSessionId is IGNORED here (the fork
    // branch is gated on supportsFork). Forking a non-fork provider is a fresh
    // launch seeded with the parent's scrollback (#11) — never a --resume of the
    // PARENT's id, which would hijack the parent's live session instead of branch.
    expect(buildAgentArgs("hermes", { parentSessionId: sid }).args).toEqual([]);
  });

  it("kilo: fresh launch emits --model <free-text>", () => {
    const { binary, args } = buildAgentArgs("kilo", {
      model: "anthropic/claude-opus-4.8",
    });
    expect(binary).toBe("kilo");
    expect(args).toEqual(["--model", "anthropic/claude-opus-4.8"]);
    // empty model must not append --model (Kilo falls back to its own default)
    expect(buildAgentArgs("kilo", { model: "" }).args).toEqual([]);
  });

  it("kimi: fresh launch emits --yolo -m <free-text>", () => {
    const { binary, args } = buildAgentArgs("kimi", {
      autoApprove: true,
      model: "kimi-k2",
    });
    expect(binary).toBe("kimi");
    expect(args).toEqual(["--yolo", "-m", "kimi-k2"]);
    // empty model must not append -m (Kimi falls back to its own default)
    expect(
      buildAgentArgs("kimi", { autoApprove: true, model: "" }).args
    ).toEqual(["--yolo"]);
  });

  it("kimi: resume emits --session <id> as discrete tokens", () => {
    const id = "session_ca9b5a60-f6da-47f8-b2fa-84805e8c8161";
    expect(buildAgentArgs("kimi", { sessionId: id }).args).toEqual([
      "--session",
      id,
    ]);
    expect(
      buildAgentArgs("kimi", { autoApprove: true, sessionId: id }).args
    ).toEqual(["--yolo", "--session", id]);
    expect(buildAgentArgs("kimi", { sessionId: "" }).args).toEqual([]);
    expect(buildAgentArgs("kimi", { sessionId: null }).args).toEqual([]);
  });

  it("qwen: fresh launch emits --yolo -m <free-text> --prompt-interactive <prompt>", () => {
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
    // empty model must not append -m (Qwen falls back to its own config)
    expect(
      buildAgentArgs("qwen", { autoApprove: true, model: "" }).args
    ).toEqual(["--yolo"]);
    // resume/fork ids suppressed while unsupported (no id-capture yet)
    expect(buildAgentArgs("qwen", { sessionId: "sid" }).args).toEqual([]);
    expect(buildAgentArgs("qwen", { parentSessionId: "sid" }).args).toEqual([]);
  });

  it("shell: empty binary (server spawns a plain shell)", () => {
    const { binary, args } = buildAgentArgs("shell", {});
    expect(binary).toBe("");
    expect(args).toEqual([]);
  });
});

describe("buildAgentArgs — per-session settings file (claude --settings, pty path)", () => {
  const PATH = "/home/johnis/.claude/settings-kimi.json";
  // A literal backslash, built without an escape sequence.
  const BS = String.fromCharCode(92);

  it("claude: passes the settings file as two clean argv tokens", () => {
    const { binary, args } = buildAgentArgs("claude", { settingsFile: PATH });
    expect(binary).toBe("claude");
    expect(args).toEqual(["--settings", PATH]);
  });

  it("sits after the bypass flag and before --model on a fresh launch", () => {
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
  });

  it("is re-passed on resume and fork (the session's backend lives in the file)", () => {
    expect(
      buildAgentArgs("claude", {
        settingsFile: PATH,
        autoApprove: true,
        model: "opus",
        sessionId: "sid-1",
      }).args
    ).toEqual([
      "--dangerously-skip-permissions",
      "--settings",
      PATH,
      "--resume",
      "sid-1",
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

  it("passes the path as ONE raw token (no quoting — it spawns argv directly)", () => {
    for (const p of [
      "/home/Jane Doe/.claude/settings-glm.json",
      ["C:", "Users", "Jane Doe", ".claude", "settings-glm.json"].join(BS),
    ]) {
      expect(buildAgentArgs("claude", { settingsFile: p }).args).toEqual([
        "--settings",
        p,
      ]);
    }
  });

  it("no other provider emits --settings, even when a settings file is set", () => {
    for (const def of getAllProviderDefinitions()) {
      if (def.id === "claude") continue;
      expect(buildAgentArgs(def.id, { settingsFile: PATH }).args).not.toContain(
        "--settings"
      );
    }
  });
});

describe("buildAgentArgs — FreeHand connection routing (kimi:/glm:/ali: prefixes + legacy glm-*)", () => {
  const LEGACY = [
    "--provider",
    "openai-chat",
    "--api-base",
    "https://api.z.ai/api/coding/paas/v4",
    "--api-key-env",
    "GLM_API_KEY",
  ];

  it("blank model: no provider/api-base/key-env and no --model (FreeHand's own config)", () => {
    expect(buildAgentArgs("freehand", {}).args).toEqual([]);
    expect(buildAgentArgs("freehand", { model: "" }).args).toEqual([]);
    expect(buildAgentArgs("freehand", { model: "   " }).args).toEqual([]);
  });

  it("kimi:<model> routes to the Kimi anthropic endpoint, prefix stripped from -m", () => {
    const { binary, args } = buildAgentArgs("freehand", {
      model: "kimi:k3.1-pro[1m]",
    });
    expect(binary).toBe("freehand");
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
  });

  it("glm:<model> routes to the Z.AI anthropic endpoint, prefix stripped from -m", () => {
    expect(
      buildAgentArgs("freehand", { model: "glm:glm-5.4[1m]" }).args
    ).toEqual([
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

  it("ali:<model> routes to the Alibaba token-plan endpoint, prefix stripped from -m", () => {
    expect(buildAgentArgs("freehand", { model: "ali:auto" }).args).toEqual([
      "--provider",
      "anthropic",
      "--api-base",
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
      "--api-key-env",
      "ALI_API_KEY",
      "--model",
      "auto",
    ]);
  });

  it("legacy unqualified glm-* keeps the EXACT pre-prefix connection args", () => {
    expect(buildAgentArgs("freehand", { model: "glm-5.4" }).args).toEqual([
      ...LEGACY,
      "--model",
      "glm-5.4",
    ]);
    expect(buildAgentArgs("freehand", { model: "glm-4.7" }).args).toEqual([
      ...LEGACY,
      "--model",
      "glm-4.7",
    ]);
  });

  it("any other unqualified model gets NO forced connection args", () => {
    expect(buildAgentArgs("freehand", { model: "my-model" }).args).toEqual([
      "--model",
      "my-model",
    ]);
  });

  it("passes a metacharacter-bearing model as ONE raw argv token on the pty path", () => {
    // pty argv is shell-less: the token rides verbatim (the tmux path quotes
    // it — locked in providers.test.ts). Mirrors the kilo/kimi raw-token lock.
    const evil = "evil; touch /tmp/pwned";
    expect(buildAgentArgs("freehand", { model: evil }).args).toEqual([
      "--model",
      evil,
    ]);
  });
});

describe("buildAgentArgs — newline/metachar prompts & models stay ONE argv element (acceptance §27)", () => {
  const COMPLEX_PROMPT =
    "  first line; $(touch PWN) \"dq\" 'sq' `tick` | & * ?\nsecond line with spaces  ";
  const TRIMMED = COMPLEX_PROMPT.trim();

  it.each([
    [
      "claude",
      "opus",
      ["--dangerously-skip-permissions", "--model", "opus", TRIMMED],
    ],
    [
      "codex",
      "o3",
      ["--dangerously-bypass-approvals-and-sandbox", "--model", "o3", TRIMMED],
    ],
    ["opencode", undefined, ["--auto", "--prompt", TRIMMED]],
    [
      "qwen",
      "qwen3-coder-plus",
      ["--yolo", "-m", "qwen3-coder-plus", "--prompt-interactive", TRIMMED],
    ],
  ] as const)(
    "%s: multiline/metachar initialPrompt rides as ONE verbatim argv element with zero extra tokens",
    (id, model, expectedArgs) => {
      const spawn = buildAgentArgs(
        id as "claude" | "codex" | "opencode" | "qwen",
        {
          model,
          autoApprove: true,
          initialPrompt: COMPLEX_PROMPT,
        }
      );
      expect(spawn).toEqual({
        binary: id,
        args: [...expectedArgs],
      });
      // Exact occurrence count: the whole multiline prompt appears once as a
      // single element — never split on \n, quotes, ; or $(...).
      expect(spawn.args.filter((a) => a === TRIMMED)).toHaveLength(1);
      expect(
        spawn.args.some((a) => a.includes("$(touch PWN)") && a !== TRIMMED)
      ).toBe(false);
    }
  );

  it("providers without initialPromptFlag omit the prompt from argv entirely (queue delivery owns it)", () => {
    for (const id of ["hermes", "kilo", "kimi", "prime", "freehand"] as const) {
      const { args } = buildAgentArgs(id, {
        model: "provider/model-x",
        initialPrompt: COMPLEX_PROMPT,
      });
      expect(args).not.toContain(TRIMMED);
      expect(args.some((a) => a.includes("first line"))).toBe(false);
    }
  });

  it("model containing spaces, quotes, `;`, `$(...)`, and newlines stays ONE raw model token", () => {
    const model = "prov/raw model $(x) 'q' \"d\"\nline-two; rm -rf /tmp/nope";
    for (const [id, flag] of [
      ["claude", "--model"],
      ["codex", "--model"],
      ["hermes", "-m"],
      ["kilo", "--model"],
      ["kimi", "-m"],
      ["prime", "--model"],
      ["qwen", "-m"],
    ] as const) {
      const { binary, args } = buildAgentArgs(id, { model });
      expect(binary).not.toBe("");
      expect(args).toEqual([flag, model]);
      expect(args).toHaveLength(2);
      expect(args[1]).toBe(model);
    }
    // FreeHand strips only its routing prefix and keeps the rest ONE token.
    expect(
      buildAgentArgs("freehand", { model: `kimi:${model}` }).args.at(-1)
    ).toBe(model);
  });
});

describe("buildAgentArgs — OpenCode emits NO --model (model picked in-session via /models)", () => {
  it("ignores model on fresh launch, auto-approve, prompt, resume, and fork options", () => {
    expect(
      buildAgentArgs("opencode", { model: "anthropic/claude-opus-4.8" })
    ).toEqual({ binary: "opencode", args: [] });
    const spawn = buildAgentArgs("opencode", {
      model: "opus",
      autoApprove: true,
      initialPrompt: "refactor this",
      sessionId: "sess-1",
      parentSessionId: "parent-1",
    });
    expect(spawn).toEqual({
      binary: "opencode",
      args: ["--auto", "--prompt", "refactor this"],
    });
    expect(spawn.args).not.toContain("--model");
    expect(spawn.args).not.toContain("opus");
  });
});

describe("buildAgentArgs — FreeHand passes env var NAMES, never secret values in argv", () => {
  const ENV_KEYS = [
    "KIMI_API_KEY",
    "GLM_API_KEY",
    "ALI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
  ] as const;

  it("never emits API key values even when key env vars are set in the environment", () => {
    const saved = new Map<string, string | undefined>();
    const canaryFor = (k: string) => `sk-secret-CANARY-VALUE-${k}-9f8e7d6c5b`;
    const secrets = ENV_KEYS.map(canaryFor);
    for (const k of ENV_KEYS) {
      saved.set(k, process.env[k]);
      process.env[k] = canaryFor(k);
    }
    try {
      const cases: Array<[string, string[], string]> = [
        [
          "kimi:k3.1-pro[1m]",
          [
            "--provider",
            "anthropic",
            "--api-base",
            "https://api.kimi.ai/coding/",
            "--api-key-env",
            "KIMI_API_KEY",
            "--model",
            "k3.1-pro[1m]",
          ],
          "KIMI_API_KEY",
        ],
        [
          "glm:glm-5.4[1m]",
          [
            "--provider",
            "anthropic",
            "--api-base",
            "https://api.z.ai/api/anthropic",
            "--api-key-env",
            "GLM_API_KEY",
            "--model",
            "glm-5.4[1m]",
          ],
          "GLM_API_KEY",
        ],
        [
          "ali:auto",
          [
            "--provider",
            "anthropic",
            "--api-base",
            "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
            "--api-key-env",
            "ALI_API_KEY",
            "--model",
            "auto",
          ],
          "ALI_API_KEY",
        ],
        [
          "glm-5.4",
          [
            "--provider",
            "openai-chat",
            "--api-base",
            "https://api.z.ai/api/coding/paas/v4",
            "--api-key-env",
            "GLM_API_KEY",
            "--model",
            "glm-5.4",
          ],
          "GLM_API_KEY",
        ],
      ];
      for (const [model, expectedArgs, envName] of cases) {
        const spawn = buildAgentArgs("freehand", {
          model,
          initialPrompt: secrets[0],
        });
        expect(spawn).toEqual({ binary: "freehand", args: expectedArgs });
        expect(spawn.args).not.toContain("KIMI_API_KEY=");
        for (const arg of spawn.args) {
          expect(arg).not.toContain("--api-key=");
          for (const secret of secrets) {
            expect(arg).not.toContain(secret);
          }
          expect(arg.includes("=")).toBe(false); // env NAME only, never NAME=value
        }
        const flagIdx = spawn.args.indexOf("--api-key-env");
        expect(flagIdx).toBeGreaterThanOrEqual(0);
        expect(spawn.args[flagIdx + 1]).toBe(envName);
        expect(spawnToShellCommand(spawn)).not.toContain(canaryFor(envName));
      }

      // Stoa does not read key values at all: clearing the env vars yields
      // byte-identical argv (names stay, values never enter the builder).
      for (const k of ENV_KEYS) delete process.env[k];
      for (const [model, expectedArgs] of cases) {
        expect(buildAgentArgs("freehand", { model }).args).toEqual(
          expectedArgs
        );
      }
    } finally {
      for (const k of ENV_KEYS) {
        const v = saved.get(k);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("shellQuoteArg — tmux exec quoting for conductor tokens", () => {
  it("passes word-safe tokens through unquoted", () => {
    expect(shellQuoteArg("-c")).toBe("-c");
    expect(shellQuoteArg("--model")).toBe("--model");
  });

  it("double-quotes tokens with TOML literals / brackets / commas", () => {
    const token = "mcp_servers.stoa.args=['tsx','/p/x.ts']";
    expect(shellQuoteArg(token)).toBe(`"${token}"`);
    // Single quotes survive literally inside the double quotes.
    expect(shellQuoteArg("mcp_servers.stoa.command='npx'")).toBe(
      `"mcp_servers.stoa.command='npx'"`
    );
  });

  it("escapes shell-significant chars when quoting", () => {
    expect(shellQuoteArg('a"b')).toBe('"a\\"b"');
    expect(shellQuoteArg("a$b")).toBe('"a\\$b"');
  });
});

describe("escapeForDoubleQuotes — containment inside an outer double-quoted shell string", () => {
  // The single source for double-quote escaping (shellQuoteArg's inner escape AND
  // the tmux init-script fallback in app/page.tsx). Locks the exact char-class so a
  // future tweak can't silently re-open the tmux command-injection.
  it('escapes ONLY the chars active inside double quotes (\\ " $ `)', () => {
    expect(escapeForDoubleQuotes('a"b')).toBe('a\\"b');
    expect(escapeForDoubleQuotes("a$b")).toBe("a\\$b");
    expect(escapeForDoubleQuotes("a\\b")).toBe("a\\\\b");
    expect(escapeForDoubleQuotes("a`b")).toBe("a\\`b");
    // A command-substitution payload: $ is escaped so the outer shell can't run it.
    expect(escapeForDoubleQuotes("$(touch /tmp/x)")).toBe("\\$(touch /tmp/x)");
  });

  it("leaves chars that are INERT inside double quotes untouched", () => {
    // ; ~ | & * spaces ' are all literal inside double quotes — no escaping needed.
    expect(escapeForDoubleQuotes("evil; rm -rf ~ | x & *")).toBe(
      "evil; rm -rf ~ | x & *"
    );
    expect(escapeForDoubleQuotes("hermes -m opus 'fix the bug'")).toBe(
      "hermes -m opus 'fix the bug'"
    );
    // `!` is deliberately NOT escaped: in double quotes `\!` keeps the backslash,
    // so escaping it would corrupt benign prompts (non-interactive shells don't
    // history-expand). Lock that invariant.
    expect(escapeForDoubleQuotes("done!")).toBe("done!");
  });
});

describe("spawnToShellCommand — clean argv to POSIX shell command string", () => {
  it("joins binary and shell-quoted args into one command string", () => {
    expect(
      spawnToShellCommand({
        binary: "codex",
        args: [
          "--dangerously-bypass-approvals-and-sandbox",
          "-c",
          "mcp_servers.stoa.command='npx'",
          "do the thing",
        ],
      })
    ).toBe(
      `codex --dangerously-bypass-approvals-and-sandbox -c "mcp_servers.stoa.command='npx'" "do the thing"`
    );
  });

  it("quotes $, backticks, and double quotes inside args so they cannot expand", () => {
    const spawn = buildAgentArgs("claude", {
      initialPrompt: 'run $(id) `whoami` $HOME "x"',
    });
    const command = spawnToShellCommand(spawn);
    expect(command).toBe('claude "run \\$(id) \\`whoami\\` \\$HOME \\"x\\""');
    expect(command).toBe(spawnToShellCommand(spawn));
  });
});
