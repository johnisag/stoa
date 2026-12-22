import {
  getDefaultModelForAgent,
  getModelOptions,
  type ModelOption,
} from "./model-catalog";

export type AskProvider = "claude" | "codex" | "hermes" | "prime";

export const ASK_PROVIDERS: readonly AskProvider[] = [
  "claude",
  "codex",
  "hermes",
  "prime",
] as const;

const ASK_DEFAULT_MODEL: Record<AskProvider, string> = {
  claude: "opus",
  codex: "gpt-5.6-sol",
  hermes: getDefaultModelForAgent("hermes"),
  prime: getDefaultModelForAgent("prime"),
};

export function defaultAskModel(provider: AskProvider): string {
  return ASK_DEFAULT_MODEL[provider];
}

/** Models trusted for the one-shot Ask argv boundary. Codex, Hermes and Prime remain dynamic
 * in normal sessions, but the one-shot Ask path exposes only a Stoa-owned default. */
export function getAskModelOptions(provider: AskProvider): ModelOption[] {
  if (provider === "codex") {
    const model = defaultAskModel(provider);
    return [{ value: model, label: "GPT-5.6 Sol" }];
  }
  if (provider === "hermes") {
    const model = defaultAskModel(provider);
    return [{ value: model, label: "Kimi K3" }];
  }
  if (provider === "prime") {
    const model = defaultAskModel(provider);
    return [{ value: model, label: "Kimi K3.1 Pro" }];
  }
  return getModelOptions(provider);
}

export function isAskModel(
  provider: AskProvider,
  model: unknown
): model is string {
  return (
    typeof model === "string" &&
    getAskModelOptions(provider).some((option) => option.value === model)
  );
}
