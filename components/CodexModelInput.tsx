"use client";

import { useEffect, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import type { ModelOption } from "@/lib/model-catalog";

interface CodexModelInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

/**
 * Codex's free-text model field. Fetches the installed CLI's current model
 * catalog once on mount and offers it as native datalist suggestions; on any
 * failure (offline, non-admin, older codex) it is still a plain working
 * input. Blank selects Codex's own configured default (no --model flag);
 * `--model` accepts free strings/custom providers, so any typed value stands.
 */
export function CodexModelInput({
  value,
  onChange,
  placeholder,
}: CodexModelInputProps) {
  const listId = useId();
  const [suggestions, setSuggestions] = useState<ModelOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/codex-models")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (
          cancelled ||
          !data ||
          !Array.isArray((data as { models?: unknown }).models)
        ) {
          return;
        }
        const models = (data as { models: unknown[] }).models.filter(
          (m): m is ModelOption =>
            !!m &&
            typeof (m as ModelOption).value === "string" &&
            typeof (m as ModelOption).label === "string"
        );
        setSuggestions(models);
      })
      .catch(() => {
        // Plain input — suggestions are a convenience, never a requirement.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        list={suggestions.length > 0 ? listId : undefined}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}
