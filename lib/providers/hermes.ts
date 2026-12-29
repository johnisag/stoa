/**
 * Hermes inference provider + model catalog for New Session, and the
 * `<provider>:<model>` token routing that carries the chosen provider to launch.
 *
 * Hermes's bare interactive CLI accepts BOTH `--provider <slug>` and `-m <model>`
 * (`--provider` is a top-level flag on `hermes`, verified via `hermes --help`).
 * Provider slugs below are canonical ids in Hermes's `PROVIDER_REGISTRY` (or
 * `openrouter`, canonical in `resolve_provider`); model ids come from Hermes's
 * own `_PROVIDER_MODELS` / `OPENROUTER_MODELS` / `DEFAULT_CODEX_MODELS` catalogs
 * and the local z.ai model cache (`glm-5.4`).
 *
 * Why encode provider in the model string (`zai:glm-5.4`)? The session `model`
 * column, `isSafeModel`, `resolveModelForAgent` (free-text pass-through), and
 * `session-launch.ts` then carry it end-to-end without a schema column. Tokens
 * WITHOUT a known provider prefix (e.g. `"kimi-k3"` or `"anthropic/x"`) keep the
 * exact legacy launch (`hermes -m <model>`, no `--provider`).
 */

export interface HermesModelOption {
  value: string;
  label: string;
}

export interface HermesProviderOption {
  /** Canonical Hermes provider slug passed to `--provider`. */
  id: string;
  /** Human label in the Provider dropdown. */
  label: string;
  /** Curated models for this provider; first entry is its default. */
  models: readonly HermesModelOption[];
}

export const HERMES_PROVIDER_OPTIONS: readonly HermesProviderOption[] = [
  {
    id: "zai",
    label: "Z.AI",
    models: [
      { value: "glm-5.4", label: "GLM 5.4" },
      { value: "glm-5.3", label: "GLM 5.3" },
      { value: "glm-5.3-flash", label: "GLM 5.3 Flash" },
      { value: "glm-5.2", label: "GLM 5.2" },
      { value: "glm-5.1", label: "GLM 5.1" },
      { value: "glm-5", label: "GLM 5" },
      { value: "glm-4.7", label: "GLM 4.7" },
    ],
  },
  {
    id: "kimi-coding",
    label: "Kimi / Moonshot",
    models: [
      { value: "kimi-k3", label: "Kimi K3" },
      { value: "kimi-k2.7-code", label: "Kimi K2.7 Code" },
      { value: "kimi-k2.6", label: "Kimi K2.6" },
      { value: "kimi-k2.5", label: "Kimi K2.5" },
      { value: "kimi-for-coding", label: "Kimi For Coding" },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    models: [
      { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { value: "claude-opus-4-8", label: "Claude Opus 4.8" },
      { value: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { value: "claude-opus-4-7", label: "Claude Opus 4.7" },
      { value: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5" },
    ],
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex (ChatGPT)",
    models: [
      { value: "gpt-5.4", label: "GPT-5.4" },
      { value: "gpt-5.4-mini", label: "GPT-5.4 mini" },
      { value: "gpt-5.5", label: "GPT-5.5" },
      { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { value: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    models: [
      {
        value: "anthropic/claude-sonnet-5",
        label: "Anthropic: Claude Sonnet 5",
      },
      {
        value: "anthropic/claude-opus-4.8",
        label: "Anthropic: Claude Opus 4.8",
      },
      { value: "moonshotai/kimi-k3", label: "MoonshotAI: Kimi K3" },
      { value: "openai/gpt-5.4-mini", label: "OpenAI: GPT-5.4 mini" },
      { value: "z-ai/glm-5.2", label: "Z.AI: GLM 5.2" },
      { value: "deepseek/deepseek-v4-pro", label: "DeepSeek: V4 Pro" },
      {
        value: "openrouter/pareto-code",
        label: "OpenRouter: Pareto Code (auto)",
      },
    ],
  },
  {
    id: "nous",
    label: "Nous Portal",
    models: [
      {
        value: "anthropic/claude-sonnet-5",
        label: "Anthropic: Claude Sonnet 5",
      },
      {
        value: "anthropic/claude-opus-4.8",
        label: "Anthropic: Claude Opus 4.8",
      },
      { value: "openai/gpt-5.5", label: "OpenAI: GPT-5.5" },
      { value: "moonshotai/kimi-k3", label: "MoonshotAI: Kimi K3" },
      { value: "deepseek/deepseek-v4-pro", label: "DeepSeek: V4 Pro" },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    models: [
      { value: "deepseek-v4-pro", label: "DeepSeek V4 Pro" },
      { value: "deepseek-v4-flash", label: "DeepSeek V4 Flash" },
    ],
  },
];

export const HERMES_DEFAULT_PROVIDER_ID = HERMES_PROVIDER_OPTIONS[0].id;

const HERMES_PROVIDER_BY_ID = new Map<string, HermesProviderOption>(
  HERMES_PROVIDER_OPTIONS.map((p) => [p.id, p])
);

export function getHermesProviderOption(
  id: string
): HermesProviderOption | undefined {
  return HERMES_PROVIDER_BY_ID.get(id);
}

export function getDefaultHermesModelForProvider(providerId: string): string {
  const provider = getHermesProviderOption(providerId);
  return (
    provider?.models[0]?.value ??
    getHermesProviderOption(HERMES_DEFAULT_PROVIDER_ID)!.models[0].value
  );
}

export function formatHermesModelToken(
  providerId: string,
  model: string
): string {
  return `${providerId}:${model}`;
}

/**
 * Default Hermes model token for a fresh New Session selection (`zai:glm-5.4`):
 * an explicit provider AND model pair so launch never sends the model to a
 * mismatched ambient config provider (e.g. `kimi-k3` against a `zai` config).
 */
export const HERMES_DEFAULT_MODEL_TOKEN = formatHermesModelToken(
  HERMES_DEFAULT_PROVIDER_ID,
  getDefaultHermesModelForProvider(HERMES_DEFAULT_PROVIDER_ID)
);

export interface HermesLaunchRoute {
  /** Canonical provider slug for `--provider`, or null for legacy unqualified. */
  provider: string | null;
  /** Model value for `-m` (provider prefix stripped). */
  model: string;
}

/**
 * Parse `<knownProviderId>:<model>` for launch (`buildAgentArgs`).
 * Only an exact known provider id before the FIRST colon splits — so OpenRouter
 * slugs like `openrouter:poolside/laguna-m.1:free` keep their inner colon, and
 * arbitrary free-text / slash models without a known prefix pass through whole.
 */
export function resolveHermesLaunch(
  model: string | null | undefined
): HermesLaunchRoute {
  const trimmed = typeof model === "string" ? model.trim() : "";
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon);
    const rest = trimmed.slice(colon + 1);
    if (HERMES_PROVIDER_BY_ID.has(prefix) && rest && !rest.startsWith("-")) {
      return { provider: prefix, model: rest };
    }
  }
  return { provider: null, model: trimmed };
}

/**
 * Resolve what the New Session provider + model dropdowns should DISPLAY for a
 * form model value. Known prefixed tokens split directly; legacy bare model ids
 * map to the provider that lists them (e.g. bare `kimi-k3` → Kimi / Moonshot);
 * anything else falls back to the default Z.AI provider's default model.
 */
export function parseHermesModelSelection(value: string | null | undefined): {
  providerId: string;
  model: string;
} {
  const route = resolveHermesLaunch(value);
  if (route.provider) {
    const provider = getHermesProviderOption(route.provider)!;
    const listed = provider.models.some((m) => m.value === route.model);
    return {
      providerId: provider.id,
      model: listed
        ? route.model
        : getDefaultHermesModelForProvider(provider.id),
    };
  }
  if (route.model) {
    for (const provider of HERMES_PROVIDER_OPTIONS) {
      if (provider.models.some((m) => m.value === route.model)) {
        return { providerId: provider.id, model: route.model };
      }
    }
  }
  return {
    providerId: HERMES_DEFAULT_PROVIDER_ID,
    model: getDefaultHermesModelForProvider(HERMES_DEFAULT_PROVIDER_ID),
  };
}
