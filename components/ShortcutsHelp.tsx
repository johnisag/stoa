"use client";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatChord, isMacPlatform, type Keybinding } from "@/lib/keybindings";

interface ShortcutsHelpProps {
  bindings: Keybinding[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Keyboard-shortcut cheatsheet. Renders straight from the keybinding list (the
 * single source of truth), so it can never drift from what's actually wired.
 * Each chord is shown with platform glyphs (⌘/⌥/⇧ on macOS, Ctrl/Alt/Shift else).
 */
export function ShortcutsHelp({
  bindings,
  open,
  onOpenChange,
}: ShortcutsHelpProps) {
  const isMac = isMacPlatform();
  const rows = bindings.filter((b) => b.description);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-0.5 py-1">
          {rows.map((b) => (
            <div
              key={`${b.action}-${b.chord}`}
              className="flex items-center justify-between gap-4 rounded-md px-2 py-1.5 text-sm"
            >
              <span className="text-muted-foreground">{b.description}</span>
              <kbd className="bg-muted rounded px-2 py-0.5 font-mono text-xs whitespace-nowrap">
                {formatChord(b.chord, isMac)}
              </kbd>
            </div>
          ))}
        </div>
        {/* My Stoa's view-local keys (they are not global bindings, so they
            don't come from the keybinding list). */}
        <div className="mt-2 border-t pt-2">
          <p className="text-muted-foreground px-2 pb-1 text-xs font-medium tracking-wide uppercase">
            My Stoa
          </p>
          <div className="flex flex-col gap-0.5">
            {[
              ["Send the message (on phones: the Send button)", "Enter"],
              ["Insert a newline", "Shift+Enter"],
              ["Close a panel or dialog", "Esc"],
            ].map(([description, chord]) => (
              <div
                key={chord}
                className="flex items-center justify-between gap-4 rounded-md px-2 py-1.5 text-sm"
              >
                <span className="text-muted-foreground">{description}</span>
                <kbd className="bg-muted rounded px-2 py-0.5 font-mono text-xs whitespace-nowrap">
                  {chord}
                </kbd>
              </div>
            ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
