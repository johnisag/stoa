/**
 * Provider Registry
 *
 * Centralized configuration for all AI coding agent providers.
 */

export const PROVIDER_IDS = [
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
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Provider Definition
 * Declarative configuration for each agent provider
 */
export interface ProviderDefinition {
  id: ProviderId;
  name: string;
  description: string;

  // CLI configuration
  cli: string; // Command name (e.g., 'claude', 'codex')
  configDir: string; // Config directory path

  // Auto-approve configuration
  autoApproveFlag?: string; // Flag to skip permission prompts

  // Orchestration (conductor): does Stoa have a complete provider-native way to
  // expose its MCP server on first launch? This capability may be backed by a
  // project config (Claude/Kilo/Kimi), per-launch argv (Codex), or a provider's
  // registration mechanism (Hermes). Do not enable it without corresponding
  // session-create and repair-route wiring.
  supportsOrchestration?: boolean;

  // Session management
  supportsResume: boolean;
  supportsFork: boolean;
  resumeFlag?: string; // Flag for resuming sessions

  // Model configuration
  modelFlag?: string; // Flag for specifying model
  // false = the interactive TUI has no launch-prompt flag, so prompt inputs are
  // hidden/gated instead of silently dropping the user's text (FreeHand).
  supportsInitialPrompt?: boolean;

  // True when the CLI restores a resumed session's own model on `--resume`
  // (Claude does). For such a provider we DON'T re-pass `modelFlag` when
  // resuming/forking — forcing it would override the session's real model
  // (notably an older row that stored the previously-inert default).
  restoresModelOnResume?: boolean;

  settingsFlag?: string; // Launch flag for a provider settings file (only Claude Code has one)

  // Native custom slash-commands (#8 "skills"): the directory, relative to the
  // user's home, where this provider reads markdown command files — one
  // `<name>.md` per `/<name>`. Stoa writes/lists/deletes files there so a command
  // authored in the UI becomes a real native command in the provider's own TUI
  // (which already autocompletes them). UNSET = no native command convention
  // wired for this provider yet. Only Claude Code's `~/.claude/commands/` is
  // VERIFIED today; map another provider's convention here once confirmed (do not
  // guess — the dir/format must be the provider's real one). NOTE: lib/skills.ts
  // writes Claude's markdown+YAML-frontmatter FORMAT — wiring a provider with a
  // different command-file format needs a per-provider builder there too, not just
  // this dir descriptor.
  commandsDir?: string; // e.g. ".claude/commands"

  // Native reusable subagents (#35): the directory, relative to the user's home,
  // where this provider reads subagent definitions — each subagent is a scoped
  // persona with a tools allowlist and an optional per-subagent model. Stoa
  // materializes a workflow ROLE into this dir so a role can be dispatched as the
  // provider's own native subagent. UNSET = no native subagent convention wired.
  // Only Claude Code's `~/.claude/agents/` is VERIFIED today (on-disk format:
  // `<agentsDir>/<name>/AGENT.md`, YAML frontmatter `name`/`description`/`tools`
  // (comma-separated allowlist)/optional `model` + a markdown system-prompt body).
  // NOTE: lib/subagents.ts writes THAT format — wiring a provider whose subagent
  // file layout differs needs a per-provider builder there too, not just this dir
  // descriptor (mirrors the commandsDir caveat above).
  agentsDir?: string; // e.g. ".claude/agents"

  // Initial prompt configuration
  // undefined = no support, '' = positional arg, string = flag (e.g., '--prompt')
  initialPromptFlag?: string;

  // Orchestration readiness (consulted by spawnWorker's wait loop): how a
  // freshly spawned worker signals it's ready for its first prompt, and any
  // trust/permission prompt to auto-accept while waiting (workers auto-approve,
  // so trust handling is mostly defensive). An empty/unmatched readyPatterns
  // falls back to sending after the timeout, so an unknown agent still runs.
  readyPatterns: RegExp[];
  trustPromptPatterns: RegExp[];
}

/**
 * Provider Registry
 * All supported agent providers with their configurations
 */
export const PROVIDERS: ProviderDefinition[] = [
  {
    id: "claude",
    name: "Claude Code",
    description: "Anthropic's official CLI",
    cli: "claude",
    configDir: "~/.claude",
    autoApproveFlag: "--dangerously-skip-permissions",
    supportsResume: true,
    supportsFork: true,
    resumeFlag: "--resume",
    // Claude Code DOES take --model (an alias for the latest of a family —
    // 'opus'/'sonnet'/'haiku' — or a full id like 'claude-opus-4-8'), so the
    // model picker actually drives the launch model. Verified via `claude --help`.
    // On `--resume` Claude restores the session's own model, so we omit --model
    // then (see restoresModelOnResume) rather than override it.
    modelFlag: "--model",
    restoresModelOnResume: true,
    // Claude Code takes `--settings <file-or-json>` to load ADDITIONAL settings
    // on top of its own (verified via `claude --help`). Stoa only passes a file.
    settingsFlag: "--settings",
    initialPromptFlag: "", // Positional argument
    supportsOrchestration: true, // reads project .mcp.json on launch
    // Claude Code reads ~/.claude/commands/<name>.md as native `/<name>` slash
    // commands (optional YAML frontmatter + a markdown prompt body). Verified.
    commandsDir: ".claude/commands",
    // Claude Code reads ~/.claude/agents/<name>/AGENT.md as native reusable
    // subagents: YAML frontmatter (name, description, comma-separated tools
    // allowlist, optional model) + a markdown system-prompt body. Verified on
    // disk against .claude/agents/code-reviewer/AGENT.md.
    agentsDir: ".claude/agents",
    // Ready on "? for shortcuts" / "?>"; auto-accept the trust menu.
    readyPatterns: [/\? for shortcuts/i, /\?>/],
    trustPromptPatterns: [
      /ready to code here/i,
      /yes, continue/i,
      /need permission to work/i,
    ],
  },
  {
    id: "codex",
    name: "Codex",
    description: "OpenAI's CLI",
    cli: "codex",
    configDir: "~/.codex",
    autoApproveFlag: "--dangerously-bypass-approvals-and-sandbox",
    supportsResume: false,
    supportsFork: false,
    // modelFlag is "--model" (verified): Codex 0.144.0 accepts ARBITRARY
    // free-text slugs incl. custom providers, and its catalog is dynamic
    // (`codex debug models`), so Stoa offers a FREE-TEXT model field with
    // dynamic suggestions (blank = Codex's own configured default; no flag
    // passed). See lib/model-catalog.ts + lib/codex-models.ts.
    modelFlag: "--model",
    initialPromptFlag: "", // Positional argument
    // Wired via per-launch `-c mcp_servers.stoa.*` flags (buildCodexOrchestrationArgs),
    // replayed from the session's mcp_launch_args — no global config pollution.
    supportsOrchestration: true,
    // Codex auto-bypasses approvals; interactive ready cue not yet confirmed,
    // so the wait loop falls back to sending after the timeout.
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    description: "Nous Research agent harness",
    cli: "hermes",
    configDir: "~/.hermes",
    // Launches the interactive Hermes TUI (self-authenticating, like Claude Code).
    // CLI surface (from `hermes --help`): -z PROMPT, -m MODEL, --resume SESSION,
    // --continue, --yolo, --pass-session-id.
    //  - --yolo wired here (auto-approve).
    //  - resume is ON: Stoa captures Hermes's session id from the startup banner
    //    ("Session: <YYYYMMDD_HHMMSS_hex>") via the status detector's screen
    //    capture and persists it; buildAgentArgs then passes `--resume <id>`.
    //    Best-effort: Hermes only flushes its session JSON on clean exit, so a
    //    hard-killed session may not be resumable (degrades to a fresh session).
    //  - modelFlag is "-m": Hermes models are dynamic/provider-specific
    //    (`hermes model` live-fetches /v1/models), so Stoa offers a FREE-TEXT
    //    model field (no static list) rather than a dropdown. The low-level
    //    builder omits `-m` for an empty token, while every Stoa session/Fleet
    //    entry point resolves missing Hermes input to the explicit `kimi-k3`
    //    default before it reaches this builder.
    //    restoresModelOnResume is deliberately UNSET: Hermes re-asserts `-m` on
    //    resume (the long-standing behavior) — whether its TUI restores its own
    //    model is unverified, so we don't drop the flag.
    //  - -z initial prompt held until interactive-vs-one-shot is confirmed.
    autoApproveFlag: "--yolo",
    resumeFlag: "--resume",
    modelFlag: "-m",
    supportsResume: true,
    supportsFork: false,
    // Wired via a Stoa-owned global `hermes mcp add` entry whose generic env
    // mapping receives the per-process STOA_CONDUCTOR_SESSION_ID. The legacy
    // `.stoa-conductor` marker remains read-only fallback only. See
    // lib/mcp-config.ts.
    supportsOrchestration: true,
    // Ready on the startup "Session: <YYYYMMDD_HHMMSS_hex>" banner; --yolo
    // means no trust prompt to accept.
    readyPatterns: [/Session:\s*\d{8}_\d{6}/],
    trustPromptPatterns: [],
  },
  {
    id: "kilo",
    name: "Kilo Code",
    description: "open-source agentic CLI",
    cli: "kilo",
    configDir: "~/.config/kilo",
    // Launches Kilo's interactive TUI (an OpenCode fork; @kilocode/cli).
    // Self-authenticating: the user signs in once via the TUI (`kilo auth` /
    // /connect), so no env var is required to launch. Verified via
    // `kilo --help` / `kilo run --help` (v7.3.45).
    //  - modelFlag is "--model": models are a free-text "provider/model" string
    //    served DYNAMICALLY via the Kilo gateway (500+), so Stoa offers a
    //    FREE-TEXT model field (no static list). An empty model leaves Kilo on
    //    its own configured default (no --model passed).
    //  - resume/fork are NOT enabled yet: kilo HAS `-s, --session <id>` / `--fork`
    //    and resumeFlag is kept ("--session") so the plumbing is ready, but Stoa
    //    doesn't yet capture kilo's TUI session id, so supportsResume/supportsFork
    //    stay false (fresh-launch-only) until a follow-up wires id-capture.
    //  - NO auto-approve flag for the bare TUI: `--auto` is a `kilo run`
    //    subcommand flag only, so autoApproveFlag stays UNSET here.
    //  - The bare `kilo [project]` positional is a DIRECTORY, not a prompt — Stoa
    //    sets the pty cwd, so no positional is passed (initialPromptFlag unset).
    autoApproveFlag: undefined,
    resumeFlag: "--session",
    modelFlag: "--model",
    supportsResume: false,
    supportsFork: false,
    // Project-local `.kilo/kilo.json`, using Kilo's `mcp` local-server schema.
    supportsOrchestration: true,
    // Ready/trust cues TODO; falls back to sending after the timeout.
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "kimi",
    name: "Kimi Code",
    description: "Moonshot AI's coding agent",
    cli: "kimi",
    configDir: "~/.kimi-code",
    // Kimi Code (Moonshot AI) — a terminal coding agent used exactly like Claude
    // Code. Binary command `kimi` (lives at ~/.kimi-code/bin/kimi.exe). Bare
    // `kimi` launches the interactive TUI. Self-authenticating: `kimi login`
    // (device-code flow) writes credentials under ~/.kimi-code (config.toml,
    // sessions/, credentials/), so no env var is required to launch. Verified via
    // `kimi --help` (v0.14.3).
    //  - modelFlag is "-m": the default model comes from ~/.kimi-code/config.toml
    //    (`default_model = "kimi-code/kimi-for-coding"`, display "K2.7 Code"), so
    //    it's config-defined/free-text (no static catalog) and Stoa offers a
    //    FREE-TEXT model field. An empty model leaves Kimi Code on its own
    //    configured default (no -m passed).
    //  - resume is ON: kimi HAS `-S, --session [id]` (resumeFlag "--session").
    //    Stoa captures the resume id from Kimi Code's startup banner ("Session:
    //    session_<uuid>") via the status detector's screen capture, exactly like
    //    Hermes (getProviderSessionId), and passes `--session <id>` on respawn.
    //    No fork.
    //  - auto-approve: `-y, --yolo` ("auto-approve all actions"). --yolo wired
    //    here. (The -p/--prompt headless path is a one-shot, not a persistent
    //    session — not used.)
    //  - No positional prompt on the bare TUI; Stoa sets the pty cwd.
    //    initialPromptFlag unset (user types in the TUI).
    autoApproveFlag: "--yolo",
    resumeFlag: "--session",
    modelFlag: "-m",
    supportsResume: true,
    supportsFork: false,
    // Project-local `.kimi-code/mcp.json`, using Kimi's `mcpServers` schema.
    supportsOrchestration: true,
    // Ready/trust cues TODO; --yolo means no trust prompt. Timeout fallback.
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "prime",
    name: "Prime Agent",
    description: "PrimeIntellect self-improving RLM agent",
    cli: "prime-agent",
    configDir: "~/.prime/agent",
    // Prime Agent (PrimeIntellect) — a self-improving RLM coding agent built on
    // pi-mono. Binary `prime-agent` (installed by curl install.sh). Self-
    // authenticating: `/login` in the TUI stores OAuth/API-key creds in
    // ~/.prime/agent/auth.json (0600). Verified via `prime-agent --help`
    // (v0.7.1) and packages/coding-agent/docs/usage.md.
    //  - modelFlag is "--model": models are FREE-TEXT "provider/id" patterns
    //    (e.g. "anthropic/claude-sonnet-4-5", "kimi-coding/...", "zai/glm-..."),
    //    so Stoa offers a FREE-TEXT model field (no static catalog). Stoa's
    //    default is Kimi K3.1 Pro (lib/model-catalog.ts).
    //  - Windows: the native installer's `prime-agent.cmd` launcher runs
    //    `"%~dp0..\share\prime-agent\prime-agent.exe" %*`, which the pty
    //    registry unwraps to the exe (resolveNpmCmdShim).
    //  - `--provider` selects the backend (anthropic, openai, google, zai,
    //    kimi-coding, etc). The model pattern's provider/ prefix already
    //    routes to the right backend, so we do NOT pass --provider separately
    //    — the model token carries it. The Z.AI (GLM), Anthropic (Claude),
    //    and Kimi providers are all wired in Prime Agent's env-api-keys map.
    //  - resume is ON: prime-agent HAS `-r, --resume [path|id]` (resumeFlag
    //    "--resume"). Stoa does NOT yet capture Prime Agent's session id from
    //    the TUI banner, so supportsResume stays false (fresh-launch-only)
    //    until a follow-up wires id-capture. The resumeFlag is kept so the
    //    plumbing is ready.
    //  - auto-approve: Prime Agent has NO bare-TUI auto-approve flag. Its
    //    autonomous mode is `--autonomous` with budget gates — a different
    //    surface from a simple yolo flag. autoApproveFlag stays UNSET.
    //  - No positional prompt on the bare TUI; Stoa sets the pty cwd.
    //    initialPromptFlag unset (user types in the TUI).
    autoApproveFlag: undefined,
    resumeFlag: "--resume",
    modelFlag: "--model",
    supportsResume: false,
    supportsFork: false,
    // Ready/trust cues TODO; falls back to sending after the timeout.
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "opencode",
    name: "OpenCode",
    description: "Anomaly open-source coding agent",
    cli: "opencode",
    configDir: "~/.config/opencode",
    // OpenCode v2 launches its main TUI (bare `opencode`, verified against
    // `opencode --help` on v2.5.1): it takes `--auto` and `--prompt <text>`, and
    // its `/models` command switches model inside the session. It has NO model
    // flag, so modelFlag stays UNSET: the session starts on the default model in
    // OpenCode's own config (`model` in ~/.config/opencode/opencode.json). The
    // `opencode mini` TUI was dropped: it takes `-m` but has neither `--auto` nor
    // an in-session model command.
    //  - Fleet stays closed to OpenCode (lib/fleet/provider-eligibility.ts)
    //    despite `--auto`: Stoa can't pin its model at launch.
    //  - resume/fork stay OFF until session-id capture is wired (native fork is
    //    `--fork`, not `--fork-session`, so non-native seeded fork is used).
    autoApproveFlag: "--auto",
    resumeFlag: "--session",
    modelFlag: undefined,
    initialPromptFlag: "--prompt",
    supportsResume: false,
    supportsFork: false,
    supportsOrchestration: false,
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "freehand",
    name: "FreeHand",
    description: "Microsoft's minimal agent harness",
    cli: "freehand",
    configDir: "~/.freehand",
    // FreeHand (microsoft/FreeHand, verified via `freehand --help` on 0.1.6):
    // native Windows build ships as a Preview; runs on all platforms.
    //  - modelFlag is "--model": FREE-TEXT model slug. The default is BLANK —
    //    an empty model delegates to FreeHand's own active connection (its
    //    auth.json), so Stoa passes no connection args and no --model.
    //  - Connection routing lives in the model token, resolved by
    //    resolveFreehandLaunch (lib/providers.ts) in buildAgentArgs:
    //      "kimi:<model>" → --provider anthropic --api-base
    //        https://api.kimi.ai/coding/ --api-key-env KIMI_API_KEY, -m <model>
    //      "glm:<model>"  → --provider anthropic --api-base
    //        https://api.z.ai/api/anthropic --api-key-env GLM_API_KEY, -m <model>
    //      "ali:<model>"  → --provider anthropic --api-base
    //        https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic
    //        --api-key-env ALI_API_KEY, -m <model> ("ali:auto" = gateway picks)
    //      unqualified "glm-*" (legacy sessions) → the exact pre-prefix args
    //        (--provider openai-chat --api-base
    //        https://api.z.ai/api/coding/paas/v4 --api-key-env GLM_API_KEY).
    //      any other unqualified model → no connection args (FreeHand config).
    //    Keys resolve from FreeHand's own auth.json when the env var is absent;
    //    Stoa never reads or stores API keys.
    //  - NO auto-approve flag on the interactive CLI, and NO launch-prompt flag
    //    (`-p/--print` is a headless one-shot, not an interactive session), so
    //    supportsInitialPrompt is false and Fleet/Dispatch exclude it.
    //  - `--resume <id>` and `--fork`/`--fork-session` exist, but stay OFF until
    //    Stoa captures FreeHand's session id.
    autoApproveFlag: undefined,
    resumeFlag: "--resume",
    modelFlag: "--model",
    supportsResume: false,
    supportsFork: false,
    supportsInitialPrompt: false,
    supportsOrchestration: false,
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "qwen",
    name: "Qwen Code",
    description: "Alibaba's coding agent CLI",
    cli: "qwen",
    configDir: "~/.qwen",
    // Qwen Code (@qwen-code/qwen-code, verified via `qwen --help` on 0.31.0):
    // bare `qwen` launches the interactive TUI; npm-installed, config in ~/.qwen.
    //  - modelFlag is "-m": models are arbitrary/dynamic (custom endpoints), so
    //    Stoa offers a FREE-TEXT model field (no static list) with NO Stoa-owned
    //    default — an empty model leaves Qwen on its own config (no -m passed).
    //  - auto-approve: "-y, --yolo" wired here.
    //  - initial prompt: "-i, --prompt-interactive <string>" executes the prompt
    //    then STAYS interactive (unlike a one-shot -p), so it seeds a session.
    //  - `-r, --resume <id>` and `--fork-session` exist, but Stoa has no Qwen
    //    session-id capture yet, so supportsResume/supportsFork stay false
    //    (scrollback fork); resumeFlag is kept so the plumbing is ready.
    autoApproveFlag: "--yolo",
    resumeFlag: "--resume",
    modelFlag: "-m",
    initialPromptFlag: "--prompt-interactive",
    supportsResume: false,
    supportsFork: false,
    supportsOrchestration: false,
    readyPatterns: [],
    trustPromptPatterns: [],
  },
  {
    id: "shell",
    name: "Terminal",
    description: "Plain shell terminal",
    cli: "", // No CLI command - just shell
    configDir: "",
    autoApproveFlag: undefined,
    supportsResume: false,
    supportsFork: false,
    readyPatterns: [],
    trustPromptPatterns: [],
  },
];

/**
 * Provider Map
 * Efficient lookup by provider ID
 */
export const PROVIDER_MAP = new Map<ProviderId, ProviderDefinition>(
  PROVIDERS.map((provider) => [provider.id, provider])
);

/**
 * Get provider definition by ID
 */
export function getProviderDefinition(id: ProviderId): ProviderDefinition {
  const provider = PROVIDER_MAP.get(id);
  if (!provider) {
    throw new Error(`Unknown provider: ${id}`);
  }
  return provider;
}

/**
 * Get all provider definitions
 */
export function getAllProviderDefinitions(): ProviderDefinition[] {
  return PROVIDERS;
}

/**
 * Check if a string is a valid provider ID
 */
export function isValidProviderId(value: string): value is ProviderId {
  return PROVIDER_MAP.has(value as ProviderId);
}

/**
 * Get regex pattern for matching Stoa-managed tmux session names
 * Format: {provider}-{uuid}
 */
export function getManagedSessionPattern(): RegExp {
  const providerPattern = PROVIDER_IDS.join("|");
  return new RegExp(
    `^(${providerPattern})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
    "i"
  );
}

/**
 * Get provider ID from a session name (e.g., "claude-abc123" -> "claude")
 */
export function getProviderIdFromSessionName(
  sessionName: string
): ProviderId | null {
  for (const id of PROVIDER_IDS) {
    if (sessionName.startsWith(`${id}-`)) {
      return id;
    }
  }
  return null;
}

/**
 * Extract the UUID from a session name (e.g., "claude-abc123" -> "abc123")
 */
export function getSessionIdFromName(sessionName: string): string {
  const providerPattern = PROVIDER_IDS.join("|");
  return sessionName.replace(new RegExp(`^(${providerPattern})-`, "i"), "");
}

/**
 * Input to sessionKey(): an agent session (provider + id) or a shell session.
 */
export type SessionKeyInput =
  | { kind: "agent"; provider: ProviderId; id: string }
  | { kind: "shell"; id: string };

/**
 * Build a Stoa-managed session key/name — THE single place the `{provider}-{id}`
 * namespace is constructed (the inverse of getProviderIdFromSessionName /
 * getSessionIdFromName). A shell session uses the "shell" provider prefix.
 * Callers holding a raw agent_type should normalize via getProvider(type).id so
 * the unknown -> "claude" fallback stays single-sourced.
 */
export function sessionKey(input: SessionKeyInput): string {
  const provider = input.kind === "shell" ? "shell" : input.provider;
  return `${provider}-${input.id}`;
}

/**
 * The backend session key for a session row: its stored `tmux_name`, else the
 * canonical `{provider}-{id}`. Single source for "which key addresses this
 * session's pty/tmux" — status detection, orchestration, and delete all need it
 * (and tmux_name can be null for non-tmux sessions).
 */
export function backendKeyForSession(session: {
  id: string;
  tmux_name?: string | null;
  agent_type?: string | null;
}): string {
  if (session.tmux_name) return session.tmux_name;
  // Match getProvider()'s fallback: null/empty/unknown agent_type → claude, so
  // the computed key can never be malformed (e.g. "-<id>") and miss the pty.
  const provider =
    session.agent_type && isValidProviderId(session.agent_type)
      ? session.agent_type
      : "claude";
  return sessionKey({ kind: "agent", provider, id: session.id });
}
