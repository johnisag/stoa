"use client";

import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  profileHidesModel,
  profileModelOptions,
  type ProfileRole,
} from "@/lib/pipeline/generation-profiles";
import type { ProviderId } from "@/lib/providers/registry";
import { getProviderDefinition } from "@/lib/providers/registry";
import { IN_SESSION_MODEL_NOTE } from "@/lib/model-catalog";

export function agentLabel(id: string): string {
  return getProviderDefinition(id as ProviderId).name;
}

/**
 * One execution-profile editor (harness + model), shared by the generate form
 * and the designer's Settings. Harness lists and model options come ONLY from
 * lib/pipeline/generation-profiles.ts (WF-011…014): a harness without a launch
 * model flag shows the in-session note instead of a model field; a dynamic
 * harness gets a free-text model; blank always means "the harness default".
 */
export function WorkflowProfileFields({
  role,
  agents,
  agent,
  model,
  onAgent,
  onModel,
}: {
  role: ProfileRole;
  agents: readonly string[];
  agent: string;
  /** "" = the harness's own default model. */
  model: string;
  onAgent: (agent: string) => void;
  onModel: (model: string) => void;
}) {
  const options = profileModelOptions(agent, role);
  const hidesModel = profileHidesModel(agent, role);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted-foreground text-xs">Harness</span>
        <Select
          value={agent}
          onValueChange={(v) => {
            onAgent(v);
            onModel(""); // the model catalog is per-harness; reset to default
          }}
        >
          <SelectTrigger aria-label="Harness">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {agents.map((id) => (
              <SelectItem key={id} value={id}>
                {agentLabel(id)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {!hidesModel && (
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground text-xs">Model</span>
          {options.length === 0 ? (
            <Input
              value={model}
              onChange={(e) => onModel(e.target.value)}
              placeholder="Blank = the harness default"
              aria-label="Model"
              spellCheck={false}
            />
          ) : (
            <Select
              value={model || "default"}
              onValueChange={(v) => onModel(v === "default" ? "" : v)}
            >
              <SelectTrigger aria-label="Model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">
                  <span className="text-muted-foreground">Default model</span>
                </SelectItem>
                {options.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </label>
      )}
      {hidesModel && (
        <p className="text-muted-foreground self-end text-xs">
          {IN_SESSION_MODEL_NOTE}
        </p>
      )}
    </div>
  );
}
