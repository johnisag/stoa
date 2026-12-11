"use client";

import { Check, Monitor } from "lucide-react";
import { useTheme } from "next-themes";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useViewport } from "@/hooks/useViewport";
import {
  DARK_THEMES,
  LIGHT_THEMES,
  buildTheme,
  parseTheme,
  type ThemeOption,
} from "@/lib/theme-config";

// One full-width choice: a quiet fill on hover, the selected fill when chosen.
const CHOICE =
  "hover:bg-sidebar-accent/60 aria-pressed:bg-sidebar-accent focus-visible:ring-ring/60 flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset";

/**
 * Theme picker, opened from Settings & tools and from Ctrl/Cmd+K. Same theme
 * strings as the old palette dropdown, flattened into one list so it fits a
 * phone. A choice applies at once and leaves the dialog open for the next one.
 */
export function ThemeDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { theme, setTheme } = useTheme();
  const { mode, variant } = parseTheme(theme || "system");
  const { isMobile } = useViewport();

  // One block per mode; the swatch colours are data from lib/theme-config.ts,
  // so they stay inline styles.
  const block = (
    blockMode: "light" | "dark",
    caption: string,
    options: ThemeOption[]
  ) => (
    <div role="group" aria-label={`${caption} themes`}>
      <div
        aria-hidden="true"
        className="text-muted-foreground px-2 pb-1 text-xs"
      >
        {caption}
      </div>
      {options.map((option) => {
        const pressed = mode === blockMode && variant === option.id;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={pressed}
            onClick={() => setTheme(buildTheme(blockMode, option.id))}
            className={CHOICE}
          >
            <span
              aria-hidden="true"
              className="border-border/50 h-4 w-4 shrink-0 rounded-sm border"
              style={{ backgroundColor: option.preview.background }}
            />
            <span
              aria-hidden="true"
              className="border-border/50 h-4 w-4 shrink-0 rounded-sm border"
              style={{ backgroundColor: option.preview.accent }}
            />
            <span className="min-w-0 flex-1">
              <span className="block">{option.label}</span>
              <span className="text-muted-foreground block truncate text-xs">
                {option.description}
              </span>
            </span>
            {pressed && <Check className="h-4 w-4 shrink-0" />}
          </button>
        );
      })}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        sheet={isMobile}
        className="flex max-h-[85vh] flex-col gap-4 overflow-hidden sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Theme</DialogTitle>
          <DialogDescription>
            Pick a light or dark palette, or follow your system. It applies at
            once.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-2 min-h-0 flex-1 space-y-3 overflow-y-auto px-2">
          <button
            type="button"
            aria-pressed={mode === "system"}
            onClick={() => setTheme("system")}
            className={CHOICE}
          >
            <Monitor className="text-muted-foreground h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">Match the system</span>
            {mode === "system" && <Check className="h-4 w-4 shrink-0" />}
          </button>
          {block("light", "Light", LIGHT_THEMES)}
          {block("dark", "Dark", DARK_THEMES)}
        </div>
      </DialogContent>
    </Dialog>
  );
}
