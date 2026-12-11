import { useEffect } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AgentType } from "@/lib/providers";
import { useFreehandAvailability } from "@/hooks/useFreehandAvailability";
import {
  freehandAvailabilityHint,
  shouldResetFreehandSelection,
} from "@/lib/provider-availability";
import { AGENT_OPTIONS } from "./NewSessionDialog.types";

interface AgentSelectorProps {
  value: AgentType;
  onChange: (value: AgentType) => void;
}

export function AgentSelector({ value, onChange }: AgentSelectorProps) {
  const freehandAvailability = useFreehandAvailability();

  useEffect(() => {
    if (shouldResetFreehandSelection(value, freehandAvailability)) {
      onChange("claude");
    }
  }, [freehandAvailability, value, onChange]);

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium">Agent</label>
      <Select value={value} onValueChange={(v) => onChange(v as AgentType)}>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-[40vh] overflow-y-auto">
          {AGENT_OPTIONS.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={
                option.value === "freehand" &&
                freehandAvailability !== "available"
              }
            >
              <span className="font-medium">{option.label}</span>
              <span className="text-muted-foreground ml-2 text-xs">
                {option.description}
                {option.value === "freehand"
                  ? freehandAvailabilityHint(freehandAvailability)
                  : ""}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
