import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { CodexModelInput } from "@/components/CodexModelInput";
import { FreehandModelInput } from "@/components/FreehandModelInput";
import { HermesModelSelector } from "./HermesModelSelector";
import type { AgentType } from "@/lib/providers";
import {
  getModelOptions,
  IN_SESSION_MODEL_NOTE,
  isFreeTextModelAgent,
  picksModelInSession,
} from "@/lib/model-catalog";

interface ModelSelectorProps {
  agentType: AgentType;
  value: string;
  onChange: (value: string) => void;
  /** A custom Claude Code settings file brings its own model (`--model` would outrank it). */
  decidedBySettingsFile?: boolean;
}

export const SETTINGS_FILE_MODEL_NOTE =
  "The settings file decides the model. Switch with /model inside the session.";

/**
 * Per-session model picker. Two dropdowns (provider + model) for Hermes, a
 * dropdown of the agent's known models (Claude), or a free-text field for
 * dynamic-model agents (Codex/Kilo/…), where blank selects Stoa's/provider's
 * default. Codex's free-text field adds dynamic suggestions from the installed
 * CLI. Mirrors the Project dialogs.
 */
export function ModelSelector({
  agentType,
  value,
  onChange,
  decidedBySettingsFile = false,
}: ModelSelectorProps) {
  if (agentType === "hermes" && !decidedBySettingsFile) {
    return <HermesModelSelector value={value} onChange={onChange} />;
  }

  const options = getModelOptions(agentType);
  const selectedLabel =
    options.find((o) => o.value === value)?.label || "Select a model";

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium">Model</label>
      {decidedBySettingsFile ? (
        <p className="text-muted-foreground text-xs">
          {SETTINGS_FILE_MODEL_NOTE}
        </p>
      ) : picksModelInSession(agentType) ? (
        <p className="text-muted-foreground text-xs">{IN_SESSION_MODEL_NOTE}</p>
      ) : isFreeTextModelAgent(agentType) ? (
        // Dynamic-model agents (e.g. Codex, Hermes): free-text. Blank selects
        // the trusted Stoa/provider default; Codex resolves to its own config.
        <>
          {agentType === "codex" ? (
            <CodexModelInput
              value={value}
              onChange={onChange}
              placeholder="Model ID or custom provider/model — blank for Codex's configured default"
            />
          ) : agentType === "freehand" ? (
            <FreehandModelInput value={value} onChange={onChange} />
          ) : (
            <Input
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder="e.g. kimi-k3 or provider/model — blank for the trusted default"
            />
          )}
          {agentType === "freehand" && (
            <p className="text-muted-foreground text-xs">
              Prefix with kimi:, glm: or ali: for those gateways; blank uses
              FreeHand&apos;s active connection. Keys come from FreeHand&apos;s
              credential store.
            </p>
          )}
        </>
      ) : (
        <>
          <Select key={agentType} value={value} onValueChange={onChange}>
            <SelectTrigger>
              <SelectValue>{selectedLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {options.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-muted-foreground text-xs">
            Sets the model for a new session.
            {agentType === "claude" &&
              " Resumed sessions keep the model they started with."}
          </p>
        </>
      )}
    </div>
  );
}
