"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  HERMES_PROVIDER_OPTIONS,
  formatHermesModelToken,
  getDefaultHermesModelForProvider,
  getHermesProviderOption,
  parseHermesModelSelection,
} from "@/lib/providers/hermes";

interface HermesModelSelectorProps {
  /** Form model value — a `<provider>:<model>` token. */
  value: string;
  onChange: (value: string) => void;
}

/**
 * Hermes takes TWO launch flags on its interactive CLI: `--provider <slug>` and
 * `-m <model>`. Both are dropdowns here; the pair is encoded as
 * `<provider>:<model>` in the single model value so it rides the existing
 * session `model` column and launch plumbing to `buildAgentArgs`.
 */
export function HermesModelSelector({
  value,
  onChange,
}: HermesModelSelectorProps) {
  const { providerId, model } = parseHermesModelSelection(value);
  const provider =
    getHermesProviderOption(providerId) ?? HERMES_PROVIDER_OPTIONS[0];
  const modelOptions = provider.models.some((m) => m.value === model)
    ? provider.models
    : [{ value: model, label: model }, ...provider.models];

  const selectedProviderLabel = provider.label;
  const selectedModelLabel =
    modelOptions.find((m) => m.value === model)?.label || model;

  const handleProviderChange = (nextProviderId: string) => {
    // Guard blank emissions inside a <form> (never a user menu choice).
    if (!nextProviderId || !getHermesProviderOption(nextProviderId)) return;
    onChange(
      formatHermesModelToken(
        nextProviderId,
        getDefaultHermesModelForProvider(nextProviderId)
      )
    );
  };

  const handleModelChange = (nextModel: string) => {
    if (!nextModel) return;
    onChange(formatHermesModelToken(provider.id, nextModel));
  };

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <label htmlFor="hermes-provider" className="text-sm font-medium">
            Provider
          </label>
          <Select value={provider.id} onValueChange={handleProviderChange}>
            <SelectTrigger id="hermes-provider">
              <SelectValue>{selectedProviderLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {HERMES_PROVIDER_OPTIONS.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="min-w-0 space-y-2">
          <label htmlFor="hermes-model" className="text-sm font-medium">
            Model
          </label>
          <Select value={model} onValueChange={handleModelChange}>
            <SelectTrigger id="hermes-model">
              <SelectValue>{selectedModelLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {modelOptions.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p className="text-muted-foreground text-xs">
        Launches{" "}
        <code className="text-foreground">
          hermes --provider {provider.id} -m {model}
        </code>
        . API keys and endpoints come from Hermes&apos;s own config.
      </p>
    </div>
  );
}
