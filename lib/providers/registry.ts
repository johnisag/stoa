/**
 * Provider Registry
 *
 * Centralized configuration for all supported AI coding agent CLIs and the
 * plain terminal (`shell`).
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
 * Declarative configuration for an interactive agent provider (or plain shell).
 * Only flags verified on the CLI's interactive command belong here — never
 * one-shot/print subcommand flags.
 */
export interface ProviderDefinition {
  id: ProviderId;
  name: string;

  // CLI configuration
  cli: string; // Command name (e.g., 'claude', 'codex'); "" for plain shell
  configDir: string; // Provider config directory path ("" for plain shell)

  // Auto-approve configuration: full permission-bypass flag for the bare
  // interactive TUI. Unset = the UI disables Auto-approve and no flag is passed.
  autoApproveFlag?: string;

  // Session management
  supportsResume: boolean;
  supportsFork: boolean;
  resumeFlag?: string;

  // Model configuration
  modelFlag?: string; // Unset = CLI has no launch model flag (e.g. OpenCode)
  providerFlag?: string; // Inference provider slug flag (Hermes only: --provider)
  // True when the CLI restores a resumed session's own model on `--resume`
  // (Claude does). We omit modelFlag on resume/fork so Stoa does not override
  // the model stored by the resumed conversation.
  restoresModelOnResume?: boolean;

  settingsFlag?: string; // Launch flag for a provider settings file (Claude only)

  // Initial prompt configuration on the interactive TUI:
  // undefined = no launch-prompt flag (deliver via the prompt queue instead),
  // '' = positional prompt argument, string = flag (e.g., '--prompt').
  initialPromptFlag?: string;
}

export const PROVIDERS: ProviderDefinition[] = [
  {
    id: "claude",
    name: "Claude Code",
    cli: "claude",
    configDir: "~/.claude",
    autoApproveFlag: "--dangerously-skip-permissions",
    supportsResume: true,
    supportsFork: true,
    resumeFlag: "--resume",
    modelFlag: "--model",
    restoresModelOnResume: true,
    settingsFlag: "--settings",
    initialPromptFlag: "", // Positional argument
  },
  {
    id: "codex",
    name: "Codex",
    cli: "codex",
    configDir: "~/.codex",
    autoApproveFlag: "--dangerously-bypass-approvals-and-sandbox",
    supportsResume: false,
    supportsFork: false,
    modelFlag: "--model",
    initialPromptFlag: "", // Positional argument
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    cli: "hermes",
    configDir: "~/.hermes",
    // Interactive CLI/TUI: `--yolo`, `--provider PROVIDER`, `-m MODEL`,
    // `--resume SESSION` (session id captured from the startup
    // "Session: <YYYYMMDD_HHMMSS_hex>" banner). `--provider` is emitted when the
    // model token is `<knownProviderId>:<model>` (see lib/providers/hermes.ts).
    // No positional prompt on the bare TUI — initialPromptFlag stays unset.
    autoApproveFlag: "--yolo",
    resumeFlag: "--resume",
    modelFlag: "-m",
    providerFlag: "--provider",
    supportsResume: true,
    supportsFork: false,
  },
  {
    id: "kilo",
    name: "Kilo Code",
    cli: "kilo",
    configDir: "~/.config/kilo",
    // Bare interactive TUI (`kilo`): `--model` is a free-text provider/model
    // slug. `--auto` belongs only to `kilo run`, so autoApproveFlag stays unset.
    // The bare `kilo [project]` positional is a DIRECTORY, never a prompt.
    // Resume/fork stay off until kilo session-id capture is wired.
    resumeFlag: "--session",
    modelFlag: "--model",
    supportsResume: false,
    supportsFork: false,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    cli: "kimi",
    configDir: "~/.kimi-code",
    // Bare interactive TUI (`kimi`): `-m MODEL`, `--yolo`, `-S, --session <id>`
    // (session id captured from the "Session: session_<uuid>" banner).
    // No positional prompt on the bare TUI — initialPromptFlag stays unset.
    autoApproveFlag: "--yolo",
    resumeFlag: "--session",
    modelFlag: "-m",
    supportsResume: true,
    supportsFork: false,
  },
  {
    id: "prime",
    name: "Prime Agent",
    cli: "prime-agent",
    configDir: "~/.prime/agent",
    // Binary is `prime-agent`. `--model` takes free-text `provider/id` patterns
    // whose prefix already routes the provider (no separate --provider flag).
    // No bare-TUI auto-approve flag (`--autonomous` is a different budgeted
    // mode) and no positional prompt on the bare TUI. Resume stays off until
    // session-id capture is wired.
    resumeFlag: "--resume",
    modelFlag: "--model",
    supportsResume: false,
    supportsFork: false,
  },
  {
    id: "opencode",
    name: "OpenCode",
    cli: "opencode",
    configDir: "~/.config/opencode",
    // OpenCode v2 main TUI takes `--auto` and `--prompt <text>` and switches
    // model in-session with `/models`; it has NO launch model flag, so
    // modelFlag stays unset. Resume/fork stay off until id capture is wired.
    autoApproveFlag: "--auto",
    resumeFlag: "--session",
    initialPromptFlag: "--prompt",
    supportsResume: false,
    supportsFork: false,
  },
  {
    id: "freehand",
    name: "FreeHand",
    cli: "freehand",
    configDir: "~/.freehand",
    // Interactive TUI `--model` token also carries connection routing via
    // kimi:/glm:/ali: prefixes (resolveFreehandLaunch in lib/providers.ts).
    // No interactive auto-approve flag and no launch-prompt flag (`-p/--print`
    // is a headless one-shot). Resume/fork stay off until id capture is wired.
    modelFlag: "--model",
    resumeFlag: "--resume",
    supportsResume: false,
    supportsFork: false,
  },
  {
    id: "qwen",
    name: "Qwen Code",
    cli: "qwen",
    configDir: "~/.qwen",
    // Bare interactive TUI (`qwen`): `-m MODEL`, `-y/--yolo`, and
    // `-i, --prompt-interactive <string>` which runs the prompt then STAYS
    // interactive. Resume/fork stay off until session-id capture is wired.
    autoApproveFlag: "--yolo",
    resumeFlag: "--resume",
    modelFlag: "-m",
    initialPromptFlag: "--prompt-interactive",
    supportsResume: false,
    supportsFork: false,
  },
  {
    id: "shell",
    name: "Terminal",
    cli: "", // Plain shell — no agent CLI command
    configDir: "",
    supportsResume: false,
    supportsFork: false,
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
 * session's pty/tmux" — status detection, launch, and delete all need it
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
