"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  DEFAULT_SETTINGS_FILE,
  isDefaultSettingsFile,
} from "@/lib/settings-file";

interface SettingsFileSelectorProps {
  value: string;
  onChange: (value: string) => void;
}

/** One open file preview. `content` is null until the masked file loads. */
interface FilePreview {
  name: string;
  content: string | null;
  error: boolean;
}

/**
 * Claude Code's `--settings <file>` for this session (Claude only). The box
 * names a file in ~/.claude; `settings.json` is the default and adds no flag.
 * The listed files are clickable. Picking one only sets the box — the file's
 * contents stay collapsed behind an explicit "View file" button until asked for,
 * and that preview is the file as the server returns it, every API key already
 * replaced by "XXX".
 */
export function SettingsFileSelector({
  value,
  onChange,
}: SettingsFileSelectorProps) {
  // null until the list has loaded, so a typed name is not called "not found"
  // before the server answered.
  const [files, setFiles] = useState<string[] | null>(null);
  const [preview, setPreview] = useState<FilePreview | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/claude-settings")
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as { files?: unknown };
        if (alive && Array.isArray(payload.files)) {
          setFiles(payload.files);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // An empty box IS the default file (the server reads it as "settings.json"),
  // so the default stays listable, highlighted, and previewable without typing
  // its name.
  const name = value.trim() || DEFAULT_SETTINGS_FILE;
  const listed = files?.includes(name) ?? false;
  // The preview belongs to one file: editing the box away from it hides it.
  const open = preview !== null && preview.name === name;
  const isDefault = isDefaultSettingsFile(name);

  useEffect(() => {
    if (!preview || preview.content !== null || preview.error) return;
    const file = preview.name;
    fetch(`/api/claude-settings?file=${encodeURIComponent(file)}`)
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        const content =
          response.ok && typeof payload?.content === "string"
            ? payload.content
            : null;
        // A late answer for a file the user already moved away from is dropped.
        setPreview((current) =>
          current?.name === file
            ? { name: file, content, error: content === null }
            : current
        );
      })
      .catch(() => {
        setPreview((current) =>
          current?.name === file
            ? { name: file, content: null, error: true }
            : current
        );
      });
  }, [preview]);

  const newPreview = (file: string): FilePreview => ({
    name: file,
    content: null,
    error: false,
  });

  return (
    <div className="min-w-0 space-y-2">
      <label htmlFor="settingsFile" className="text-sm font-medium">
        Settings file
      </label>
      <Input
        id="settingsFile"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setPreview(null);
        }}
        placeholder={DEFAULT_SETTINGS_FILE}
        autoCapitalize="off"
        spellCheck={false}
      />
      <p className="text-destructive text-xs">
        Do not change this if you use the default settings and an Anthropic
        subscription.
      </p>
      <p className="text-muted-foreground text-xs">
        To use Claude Code with another provider (Kimi, GLM, Alibaba, …), add a
        .json file to ~/.claude whose name contains “settings” or “config” and
        pick it here.
      </p>

      {files && files.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-muted-foreground text-xs">In ~/.claude:</span>
          {files.map((file) => (
            <button
              key={file}
              type="button"
              aria-pressed={file === name}
              onClick={() => {
                // Selecting a file sets it; it does not dump its contents into
                // the dialog. "View file" below is the explicit step.
                onChange(file);
                setPreview(null);
              }}
              className={cn(
                "hover:bg-accent hover:text-foreground max-w-full rounded border px-2 py-0.5 text-left text-xs wrap-anywhere transition-colors",
                file === name
                  ? "border-primary/50 bg-primary/10 text-foreground"
                  : "border-border text-muted-foreground"
              )}
            >
              {file}
            </button>
          ))}
        </div>
      )}

      {listed && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            aria-expanded={open}
            onClick={() => setPreview(open ? null : newPreview(name))}
          >
            {open ? "Hide file" : "View file (API keys shown as XXX)"}
          </Button>
          {open && (
            <pre className="bg-muted/50 max-h-48 overflow-auto rounded-md px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
              {preview?.error
                ? "Could not load this file."
                : (preview?.content ?? "Loading…")}
            </pre>
          )}
        </>
      )}

      {files && !listed && !isDefault && (
        <p className="text-muted-foreground text-xs">
          (no such file in ~/.claude: a plain .json file whose name contains
          “settings” or “config”, typed exactly — no path or link)
        </p>
      )}
    </div>
  );
}
