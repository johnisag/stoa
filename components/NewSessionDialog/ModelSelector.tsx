import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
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
 * Per-session model picker. A dropdown of the agent's known models
 * (Claude/Codex), or a free-text field for dynamic-model agents (Hermes), where
 * blank selects Stoa's/provider's default. Mirrors the Project dialogs.
 */
export function ModelSelector({
  agentType,
  value,
  onChange,
  decidedBySettingsFile = false,
}: ModelSelectorProps) {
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
        // Dynamic-model agents (e.g. Hermes): free-text. Blank selects the
        // trusted Stoa/provider default; Hermes resolves to kimi-k3.
        <>
          <Input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={
              agentType === "freehand"
                ? "kimi:k3.1-pro[1m] or glm:glm-5.4[1m] — blank for active connection"
                : "e.g. kimi-k3 or provider/model — blank for the trusted default"
            }
          />
          {agentType === "freehand" && (
            <p className="text-muted-foreground text-xs">
              Prefix with kimi: or glm: for those gateways; blank uses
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
