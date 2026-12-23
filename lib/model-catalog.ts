import type { AgentType } from "./providers";
import { getProviderDefinition, isValidProviderId } from "./providers/registry";

export interface ModelOption {
  value: string;
  label: string;
}

// Default first (Sonnet). Values include both unversioned family aliases
// ('opus' resolves to the latest Opus) and versioned aliases so callers can pick
// a specific Claude 4.x family. The versioned aliases reflect the active model
// families as of mid-2026; verify with `claude --help` on the target deployment.
const CLAUDE_MODEL_OPTIONS: ModelOption[] = [
  { value: "sonnet", label: "Sonnet" },
  { value: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { value: "opus", label: "Opus" },
  { value: "claude-opus-4-7", label: "Opus 4.7" },
  { value: "haiku", label: "Haiku" },
  { value: "claude-haiku-4-5", label: "Haiku 4.5" },
];

// LEGACY codex catalog — kept for FOREIGN-STATIC-MODEL DETECTION ONLY, not as a
// picker list. Codex models are dynamic/free-text (the CLI accepts arbitrary
// slugs incl. custom providers), so `codex` sits in FREE_TEXT_MODEL_AGENTS and
// getModelOptions("codex") returns [] via the free-text early return. These
// entries survive SOLELY so isForeignStaticModel still recognizes a legacy
// stored codex slug ("gpt-5.4" …) as belonging to ANOTHER agent's catalog and
// drops it from a free-text agent's field (e.g. a project's codex default must
// not leak into Hermes as `hermes -m gpt-5.4`). For codex ITSELF these values
// are NOT foreign (own-catalog entries are skipped there), so a stored legacy
// codex model still launches `--model gpt-5.4` unchanged. For CURRENT codex
// suggestions the UI fetches `codex debug models` via /api/codex-models — never
// this stale table. Frozen as of mid-2026; do not "refresh" it.
const CODEX_MODEL_OPTIONS: ModelOption[] = [
  { value: "gpt-5.5", label: "GPT-5.5" },
  { value: "gpt-5.4", label: "GPT-5.4" },
  { value: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  { value: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
  { value: "gpt-5.4-mini", label: "GPT-5.4 mini" },
  { value: "gpt-5.4-nano", label: "GPT-5.4 nano" },
];

// Static picker catalogs, keyed by agent. `codex` stays in this map ONLY for
// isForeignStaticModel (see the CODEX_MODEL_OPTIONS note) — getModelOptions
// never serves it because codex is a free-text agent.
const MODEL_OPTIONS_BY_AGENT: Partial<Record<AgentType, ModelOption[]>> = {
  claude: CLAUDE_MODEL_OPTIONS,
  codex: CODEX_MODEL_OPTIONS,
};

// Hermes is free-text (no dropdown), but Stoa gives it an explicit default so a
// fresh session launches `hermes -m <model>` rather than relying on whatever
// Hermes happens to be configured for. Keep it aligned with the team's current
// Hermes backend default: Moonshot AI / Kimi K3.
export const HERMES_DEFAULT_MODEL = "kimi-k3";

const DEFAULT_MODEL_BY_AGENT: Partial<Record<AgentType, string>> = {
  claude: "sonnet",
  // Codex's default is BLANK (no entry): an empty model delegates to Codex's
  // own configured default (no --model flag). Codex accepts arbitrary
  // free-text slugs (incl. custom providers), so Stoa imposes no default.
  hermes: HERMES_DEFAULT_MODEL,
  // Prime Agent models are free-text "provider/id" patterns. The default is
  // Kimi K3.1 Pro (1M context) via Prime's kimi-coding login. Users can type any
  // provider/model pattern: anthropic/claude-sonnet-4-5, zai/glm-5.4, etc.
  prime: "kimi-coding/k3.1-pro",
  // FreeHand's default is BLANK (no entry): an empty model delegates to
  // FreeHand's own active connection — connection routing rides on the model
  // token (kimi:/glm:/ali: prefixes, legacy unqualified glm-*); see
  // resolveFreehandLaunch in lib/providers.ts.
};

/**
 * The model-field hint for FreeHand: its routing prefixes, shared by every
 * dialog that offers a FreeHand model so the examples can't drift.
 */
export const FREEHAND_MODEL_PLACEHOLDER =
  "kimi:k3.1-pro[1m], glm:glm-5.4[1m] or ali:auto — blank for active connection";

// Agents whose models are dynamic/provider-specific (no fixed catalog). For
// these the UI offers a FREE-TEXT model field instead of a dropdown, and any
// non-empty safe value is accepted verbatim. Empty selects the Stoa default
// above when one exists; otherwise no model flag is passed and the agent owns
// its default. Hermes live-fetches models via `hermes model`.
// Kilo (free-text "provider/model" via the Kilo gateway, 500+) and Kimi
// (config-defined aliases) are likewise dynamic — no static catalog, so the UI
// shows a free-text field and any foreign static model is dropped to the default.
// Codex (0.144.0): `--model` takes free strings/custom providers, so it joins
// the free-text set with a BLANK default (its own config decides). The model
// field is a free-text input with dynamic suggestions fetched once from
// /api/codex-models (`codex debug models`). The stale CODEX_MODEL_OPTIONS table
// above is legacy-only: it lets isForeignStaticModel catch a codex slug stored
// on ANOTHER agent, never a picker list.
// OpenCode stays listed although it picks its model in-session (see
// picksModelInSession): it keeps getModelOptions() from falling back to Claude's.
// Qwen Code joins with NO Stoa-owned default: its models are arbitrary/custom
// (custom endpoints in ~/.qwen), so an empty model delegates to Qwen's own
// config and no -m flag is passed.
const FREE_TEXT_MODEL_AGENTS = new Set<AgentType>([
  "codex",
  "hermes",
  "kilo",
  "kimi",
  "prime",
  "opencode",
  "freehand",
  "qwen",
]);

export function isFreeTextModelAgent(agentType: AgentType): boolean {
  return FREE_TEXT_MODEL_AGENTS.has(agentType);
}

/**
 * Whether the agent picks its model INSIDE the session, not at launch: its CLI
 * has no model flag (OpenCode's main TUI switches with `/models`). Stoa shows
 * no model field for it and records no model, since none would reach the launch.
 */
export function picksModelInSession(agentType: AgentType): boolean {
  return (
    isValidProviderId(agentType) &&
    agentType !== "shell" &&
    !getProviderDefinition(agentType).modelFlag
  );
}

/** Shown in place of the model field for an agent that picks it in-session. */
export const IN_SESSION_MODEL_NOTE =
  "Picked inside the session: it starts on the default model in its own config. In OpenCode, type /models to switch.";

/**
 * True if `model` is a static catalog value belonging to a DIFFERENT (static
 * or legacy-cataloged) agent — e.g. "opus"/"sonnet" (Claude) or a legacy
 * "gpt-5.4" (Codex's frozen detector list). Used to stop a project's
 * Claude/Codex `default_model` (the column defaults to "sonnet") from leaking
 * into a free-text agent like Hermes, which would then forward the bogus name
 * to its backend (`hermes -m opus` → Anthropic 404 model: opus). Codex's
 * entries in MODEL_OPTIONS_BY_AGENT are exactly such a LEGACY detector list
 * (codex itself is free-text): they mark a stored codex slug as foreign for
 * OTHER agents, while for codex they are skipped (a stored legacy codex model
 * still launches verbatim).
 */
export function isForeignStaticModel(
  agentType: AgentType,
  model: string
): boolean {
  return Object.entries(MODEL_OPTIONS_BY_AGENT).some(
    ([id, options]) =>
      id !== agentType &&
      (options ?? []).some((option) => option.value === model)
  );
}

export function getModelOptions(agentType: AgentType): ModelOption[] {
  // Free-text agents have no fixed list (empty array signals a text input).
  if (isFreeTextModelAgent(agentType)) return [];
  return MODEL_OPTIONS_BY_AGENT[agentType] ?? CLAUDE_MODEL_OPTIONS;
}

export function getDefaultModelForAgent(agentType: AgentType): string {
  const configured = DEFAULT_MODEL_BY_AGENT[agentType];
  if (configured) return configured;
  // A free-text agent with no configured default → empty (agent picks its own).
  if (isFreeTextModelAgent(agentType)) return "";
  return getModelOptions(agentType)[0]?.value ?? "sonnet";
}

/**
 * A model id is "shell-safe": only letters, digits, and `. _ - / : [ ]`, with
 * no trailing colon (enough for a provider-qualified name like `anthropic/claude-opus-4.8` and a gateway
 * suffixed id like `glm-5.4[1m]`). The single source of truth for "could this
 * model string break out of the POSIX tmux `-m <model>` launch?" — a FREE-TEXT
 * agent (Hermes, FreeHand) forwards its model verbatim, so anything outside
 * this set (`;`, `|`, `$`, backticks, quotes, spaces…) is rejected at the
 * write boundary as defense-in-depth, on top of the downstream shell-quoting.
 * Brackets stay OUTSIDE shellQuoteArg's bare-word class, so a bracketed id is
 * double-quoted on the tmux path.
 */
export function isSafeModel(model: string): boolean {
  return !model.endsWith(":") && /^[A-Za-z0-9._/:[\]-]+$/.test(model);
}

export function isSupportedModelForAgent(
  agentType: AgentType,
  model: string | null | undefined
): boolean {
  if (!model) {
    return false;
  }

  // Free-text agents accept any non-empty model verbatim.
  if (isFreeTextModelAgent(agentType)) return true;

  return getModelOptions(agentType).some((option) => option.value === model);
}

export type ExactModelResolution =
  { ok: true; model: string | null } | { ok: false; error: string };

/**
 * Resolve the exact model contract for a provider without silently changing an
 * explicit value. Static providers accept only their catalog; dynamic
 * providers accept shell-safe non-empty ids except values owned by another
 * provider's static catalog. Missing input selects the provider-owned default
 * (or `null` when that provider intentionally delegates to its own
 * configuration).
 *
 * This is deliberately stricter than `resolveModelForAgent`, whose forgiving
 * fallback remains useful for legacy interactive forms. Durable/executable
 * contracts should use this function so their persisted value is the value
 * that will actually be launched.
 */
export function resolveExactModelForAgent(
  agentType: AgentType,
  model: string | null | undefined
): ExactModelResolution {
  if (agentType === "shell") {
    return { ok: false, error: "shell sessions do not have an agent model" };
  }

  const normalized =
    typeof model === "string" && model.trim() ? model.trim() : null;
  if (!normalized) {
    return { ok: true, model: getDefaultModelForAgent(agentType) || null };
  }
  if (!isSafeModel(normalized)) {
    return {
      ok: false,
      error: `model is not a safe ${agentType} model id`,
    };
  }
  if (
    isFreeTextModelAgent(agentType) &&
    isForeignStaticModel(agentType, normalized)
  ) {
    return {
      ok: false,
      error: `model belongs to a different provider catalog, not ${agentType}`,
    };
  }
  if (
    !isFreeTextModelAgent(agentType) &&
    !isSupportedModelForAgent(agentType, normalized)
  ) {
    return {
      ok: false,
      error: `model is not supported by ${agentType}`,
    };
  }
  return { ok: true, model: normalized };
}

export function resolveModelForAgent(
  agentType: AgentType,
  model: string | null | undefined
): string {
  // No launch model at all (the agent picks it in-session): record none.
  if (picksModelInSession(agentType)) return "";

  const normalizedModel =
    typeof model === "string" && model.trim() ? model.trim() : null;

  // Free-text agents: pass a genuine typed model through as-is. But fall back to
  // the provider's Stoa/configured default for (a) empty input and (b) a static model
  // that belongs to ANOTHER agent's catalog (e.g. a project's "opus"/"sonnet"
  // default_model) — forwarding that would 404 (`hermes -m opus`). A genuine
  // free-text model (provider-qualified, e.g. "anthropic/claude-opus-4.8")
  // matches no static catalog and passes through.
  if (isFreeTextModelAgent(agentType)) {
    if (normalizedModel && !isForeignStaticModel(agentType, normalizedModel)) {
      return normalizedModel;
    }
    return getDefaultModelForAgent(agentType);
  }

  if (normalizedModel && isSupportedModelForAgent(agentType, normalizedModel)) {
    return normalizedModel;
  }

  return getDefaultModelForAgent(agentType);
}

/**
 * The default-model value to use when a form's selected agent changes to
 * `nextAgent`, carrying the previously-selected `currentModel` only when it
 * makes sense.
 *
 * Switching TO a free-text agent always resets to its Stoa default (empty for
 * providers without one, `kimi-k3` for Hermes) — a static model name (e.g.
 * "sonnet") accepted verbatim by a free-text agent would otherwise leak into
 * its field and be passed as a bogus `-m`. Switching to a static agent keeps
 * the current model if it's valid there, else the agent's default.
 */
export function nextModelOnAgentChange(
  nextAgent: AgentType,
  currentModel: string | null | undefined
): string {
  if (isFreeTextModelAgent(nextAgent)) {
    return getDefaultModelForAgent(nextAgent);
  }
  if (currentModel && isSupportedModelForAgent(nextAgent, currentModel)) {
    return currentModel;
  }
  return getDefaultModelForAgent(nextAgent);
}
