/**
 * Agent launch helpers driven by the centralized provider registry
 * (lib/providers/registry.ts).
 *
 * buildAgentArgs is the SINGLE builder for agent launch flags/argv: pty spawns
 * pass its clean argv directly and tmux launches shell-escape the same tokens
 * into the banner init script (or a POSIX command string).
 */

import {
  type ProviderId,
  type ProviderDefinition,
  getProviderDefinition,
  getAllProviderDefinitions,
  isValidProviderId,
} from "./providers/registry";
// Type-only — the sandbox wrap/detect surface pulls in server-only platform
// helpers, but the ApprovalMode TYPE is erased at build so this stays safe to
// pull into the client-shared launch path.
import type { ApprovalMode } from "./sandbox/types";

export type AgentType = ProviderId;

export interface BuildFlagsOptions {
  sessionId?: string | null; // For resume
  parentSessionId?: string | null; // For fork
  skipPermissions?: boolean;
  autoApprove?: boolean; // Use auto-approve flag from registry
  // #27 tri-state launch tier. When set it SUPERSEDES the autoApprove/
  // skipPermissions booleans for the bypass-flag decision. Undefined → derived
  // from those booleans (legacy callers behave EXACTLY as before).
  approvalMode?: ApprovalMode;
  // #27 whether a real OS sandbox WILL confine this launch. Gates the bypass flag
  // in "sandboxed-auto": the flag is pushed only when a sandbox is active, so an
  // unhonorable "sandboxed-auto" fails CLOSED (no flag → the agent prompts, and
  // Codex keeps its own sandbox) rather than becoming an unconfined bypass.
  sandboxActive?: boolean;
  model?: string;
  // ABSOLUTE path of a provider settings file (`claude --settings <file>`),
  // passed at EVERY launch — fresh, resume, fork — so a session that started on
  // one backend resumes on that same one. Unset/null/"" = the provider's own
  // default settings: no flag, so argv is byte-identical to a session without one.
  settingsFile?: string | null;
  initialPrompt?: string; // Initial prompt to send to agent
  // Extra launch tokens appended before the positional prompt — used to wire a
  // conductor's MCP server (e.g. Codex's `-c mcp_servers.stoa.*`). Clean argv
  // tokens; buildAgentArgs passes them through raw and shell-quoting happens
  // only at the shell-command/script boundary.
  extraArgs?: string[];
}

/**
 * #27 — whether to push a provider's auto-approve/bypass flag for this launch.
 * The SINGLE source of truth shared by every buildAgentArgs launch.
 *
 *   - "full-bypass"    → push (today's yolo).
 *   - "sandboxed-auto" → push ONLY when a sandbox is active (fail-closed:
 *                        no sandbox → no flag → the agent prompts / Codex keeps
 *                        its own sandbox, never unattended-and-unconfined).
 *   - "prompt"         → never push.
 *
 * The mode is DERIVED from the legacy autoApprove/skipPermissions booleans when
 * `approvalMode` is unset, so pre-#27 callers are byte-identical.
 */
export function shouldBypassPrompts(options: BuildFlagsOptions): boolean {
  const mode: ApprovalMode =
    options.approvalMode ??
    (options.autoApprove || options.skipPermissions ? "full-bypass" : "prompt");
  if (mode === "full-bypass") return true;
  if (mode === "sandboxed-auto") return options.sandboxActive === true;
  return false;
}

/**
 * Whether a session created from the New Session dialog launches with
 * auto-approve on: the user's toggle, but only for an agent that has a bypass
 * flag, so a stale toggle never marks a session as auto-approving. The box the
 * dialog SHOWS and the value it SUBMITS both come from here.
 */
export function dialogAutoApprove(
  agentType: AgentType,
  toggled: boolean
): boolean {
  return toggled && Boolean(getProviderDefinition(agentType).autoApproveFlag);
}

/**
 * Get a provider's registry definition. Unknown/empty/null ids fall back to
 * Claude (so a session/project naming a removed agent still resolves).
 */
export function getProvider(
  agentType: string | null | undefined
): ProviderDefinition {
  return getProviderDefinition(
    agentType && isValidProviderId(agentType) ? agentType : "claude"
  );
}

/**
 * Whether to pass `modelFlag <model>` for this spawn. The model drives a FRESH
 * launch, but on resume/fork we skip it for providers that restore the session's
 * own model (Claude) — re-asserting would override it, e.g. an older session row
 * that stored the previously-inert default.
 */
function shouldPassModel(
  def: ProviderDefinition,
  options: BuildFlagsOptions
): boolean {
  if (!options.model || !def.modelFlag) return false;
  const resuming = Boolean(options.sessionId || options.parentSessionId);
  return !(resuming && def.restoresModelOnResume);
}

/**
 * FreeHand connection routing — the ONE place the model token selects the
 * launch connection (used by buildAgentArgs).
 *
 *   "kimi:<model>" → anthropic endpoint at api.kimi.ai, key env KIMI_API_KEY
 *   "glm:<model>"  → anthropic endpoint at api.z.ai, key env GLM_API_KEY
 *   "ali:<model>"  → anthropic endpoint at the Alibaba token-plan gateway,
 *     key env ALI_API_KEY ("ali:auto" lets the gateway pick the model)
 *   unqualified "glm-*" (legacy sessions) → the exact pre-prefix openai-chat
 *     Z.AI coding endpoint (GLM_API_KEY)
 *   blank / any other unqualified model → NO connection args: FreeHand launches
 *     against its own active connection (auth.json).
 *
 * In every case the prefix is STRIPPED from the model token passed to
 * FreeHand (`kimi:k3.1-pro[1m]` launches `--model k3.1-pro[1m]`). Keys resolve
 * from FreeHand's own auth.json when the env var is absent; Stoa never reads or
 * stores API keys.
 */
const FREEHAND_PREFIX_ARGS: Record<string, readonly string[]> = {
  "kimi:": [
    "--provider",
    "anthropic",
    "--api-base",
    "https://api.kimi.ai/coding/",
    "--api-key-env",
    "KIMI_API_KEY",
  ],
  "glm:": [
    "--provider",
    "anthropic",
    "--api-base",
    "https://api.z.ai/api/anthropic",
    "--api-key-env",
    "GLM_API_KEY",
  ],
  "ali:": [
    "--provider",
    "anthropic",
    "--api-base",
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
    "--api-key-env",
    "ALI_API_KEY",
  ],
};

/** The exact connection args pre-prefix legacy `glm-*` sessions launched with. */
const FREEHAND_LEGACY_GLM_ARGS: readonly string[] = [
  "--provider",
  "openai-chat",
  "--api-base",
  "https://api.z.ai/api/coding/paas/v4",
  "--api-key-env",
  "GLM_API_KEY",
];

interface FreehandLaunch {
  /** Connection args before any model flag; [] = FreeHand's own config. */
  connectionArgs: readonly string[];
  /** The model token with any routing prefix stripped ("" when none). */
  model: string;
}

function resolveFreehandLaunch(
  model: string | null | undefined
): FreehandLaunch {
  const m = typeof model === "string" ? model.trim() : "";
  for (const [prefix, args] of Object.entries(FREEHAND_PREFIX_ARGS)) {
    if (m.startsWith(prefix)) {
      return { connectionArgs: args, model: m.slice(prefix.length) };
    }
  }
  // Legacy unqualified glm-* models keep their exact pre-prefix launch.
  if (m.startsWith("glm-")) {
    return { connectionArgs: FREEHAND_LEGACY_GLM_ARGS, model: m };
  }
  return { connectionArgs: [], model: m };
}

export interface AgentSpawn {
  /** Executable name (e.g. "claude"); resolved on PATH by the pty registry. */
  binary: string;
  /** Clean argv — no shell quoting, no combined tokens. */
  args: string[];
}

/**
 * Build clean argv for spawning an agent CLI — the single launch-flag builder
 * for both the direct (shell-less) pty spawn and the tmux launch (whose banner
 * script or command string shell-quotes these clean tokens at the boundary).
 */
export function buildAgentArgs(
  agentType: AgentType,
  options: BuildFlagsOptions
): AgentSpawn {
  const def = getProviderDefinition(agentType);
  const args: string[] = [];

  // FreeHand routes its connection (provider/base/key-env) from the model
  // token via resolveFreehandLaunch and strips the prefix from the --model
  // value. No Stoa default connection.
  const freehand =
    agentType === "freehand" ? resolveFreehandLaunch(options.model) : null;
  if (freehand) {
    args.push(...freehand.connectionArgs);
  }

  const model = freehand ? freehand.model : options.model;

  if (shouldBypassPrompts(options) && def.autoApproveFlag) {
    args.push(def.autoApproveFlag);
  }
  if (options.settingsFile && def.settingsFlag) {
    args.push(def.settingsFlag, options.settingsFile);
  }
  if (freehand) {
    // Prefix already stripped by resolveFreehandLaunch; blank omits --model.
    if (model && def.modelFlag) {
      args.push(def.modelFlag, model);
    }
  } else if (shouldPassModel(def, options)) {
    args.push(def.modelFlag!, options.model!);
  }
  if (options.sessionId && def.resumeFlag && def.supportsResume) {
    args.push(def.resumeFlag, options.sessionId);
  } else if (options.parentSessionId && def.resumeFlag && def.supportsFork) {
    // Native-fork-only: a non-fork provider never resumes the parent's session
    // or emits --fork-session — it forks fresh + scrollback-seeded.
    args.push(def.resumeFlag, options.parentSessionId, "--fork-session");
  }
  // Conductor MCP wiring (clean tokens), before the positional prompt.
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  if (options.initialPrompt?.trim() && def.initialPromptFlag !== undefined) {
    const prompt = options.initialPrompt.trim();
    if (def.initialPromptFlag === "") {
      args.push(prompt); // positional, raw
    } else {
      args.push(def.initialPromptFlag, prompt);
    }
  }

  return { binary: def.cli, args };
}

/**
 * Parse a session's persisted `mcp_launch_args` (a JSON string-array, e.g. Codex's
 * conductor `-c mcp_servers.stoa.*` wiring) into clean argv tokens for `extraArgs`.
 * Defensive: a null/absent/malformed/non-array value yields [] so a spawn proceeds
 * WITHOUT the conductor flags rather than failing. The SINGLE parser — every spawn
 * site (the server path in app/page.tsx AND buildSpawnForSession's pty re-attach)
 * must go through this so they can't drift (the bug that lost a Codex conductor's
 * MCP wiring on re-attach was exactly that drift).
 */
export function parseMcpLaunchArgs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    // Malformed — degrade to a spawn without the conductor flags rather than
    // failing the whole launch. Warn so a Codex conductor that silently comes up
    // without its stoa MCP server is at least diagnosable from the logs.
    console.warn(
      "[parseMcpLaunchArgs] ignoring malformed mcp_launch_args:",
      raw
    );
    return [];
  }
}

/**
 * Backslash-escape the chars that stay active inside a double-quoted POSIX shell
 * string (`\ " $ \``). The SINGLE source for double-quote escaping — used by
 * shellQuoteArg below to contain tokens inside its double-quoted output.
 * (Bash history `!` is intentionally NOT escaped: in double quotes `\!` keeps
 * the backslash, so escaping it would corrupt benign prompts; non-interactive
 * shells don't history-expand.)
 */
export function escapeForDoubleQuotes(token: string): string {
  return token.replace(/(["\\$`])/g, "\\$1");
}

/**
 * Shell-quote a single clean argv token for a POSIX command string (the pty
 * backend spawns argv directly and needs no quoting). Bare word-safe tokens
 * pass through; anything else is wrapped in double quotes with `\ " $ \``
 * escaped — enough for the conductor `-c mcp_servers.stoa.*` tokens (which
 * contain TOML single-quotes, brackets, commas, and `=`).
 */
export function shellQuoteArg(token: string): string {
  if (/^[A-Za-z0-9_./=:-]+$/.test(token)) return token;
  return `"${escapeForDoubleQuotes(token)}"`;
}

/** Convert a clean spawn tuple into a POSIX shell command string (tmux/summarize). */
export function spawnToShellCommand(spawn: AgentSpawn): string {
  return [spawn.binary, ...spawn.args].map(shellQuoteArg).join(" ");
}

// Type guard (use registry)
export function isValidAgentType(value: string): value is AgentType {
  return isValidProviderId(value);
}

// Export registry functions for convenience
export {
  getProviderDefinition,
  getAllProviderDefinitions,
} from "./providers/registry";
