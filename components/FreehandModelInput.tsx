"use client";

import { useId } from "react";
import { Input } from "@/components/ui/input";
import {
  FREEHAND_MODEL_PLACEHOLDER,
  FREEHAND_MODEL_SUGGESTIONS,
} from "@/lib/model-catalog";

interface FreehandModelInputProps {
  value: string;
  onChange: (value: string) => void;
}

/**
 * FreeHand's free-text model field with static datalist suggestions — the
 * routing-prefix tokens from the catalog (kimi:/glm:/ali:). Any typed value
 * stands (blank = FreeHand's own active connection); the datalist is a
 * convenience, never a constraint. Mirrors CodexModelInput, but the list is
 * static — there is no FreeHand API to fetch it from.
 */
export function FreehandModelInput({
  value,
  onChange,
}: FreehandModelInputProps) {
  const listId = useId();
  return (
    <>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={FREEHAND_MODEL_PLACEHOLDER}
        list={listId}
      />
      <datalist id={listId}>
        {FREEHAND_MODEL_SUGGESTIONS.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </datalist>
    </>
  );
}
