"use client";

import { useRef, useCallback, useEffect } from "react";
import dynamic from "next/dynamic";
import { X, Copy, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";
import type { TerminalHandle } from "@/components/Terminal";
import { getActiveBackend } from "@/lib/client/backend";
import { shellQuoteArg } from "@/lib/providers";
import { sessionKey } from "@/lib/providers/registry";

const Terminal = dynamic(
  () => import("@/components/Terminal").then((mod) => mod.Terminal),
  { ssr: false }
);

interface ShellDrawerProps {
  /** Owning pane: two panes at the same cwd get distinct shell sessions. */
  paneId: string;
  onOpenChange: (open: boolean) => void;
  workingDirectory: string;
}

export function ShellDrawer({
  paneId,
  onOpenChange,
  workingDirectory,
}: ShellDrawerProps) {
  const terminalRef = useRef<TerminalHandle | null>(null);
  const hasInitialized = useRef(false);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const { copied, copy } = useCopyToClipboard();

  useEffect(
    () => () => {
      for (const timer of timersRef.current) clearTimeout(timer);
    },
    []
  );

  // When the terminal connects, start (or reattach to) this pane's shell in the
  // working directory. Keyed by pane + cwd, never cwd alone: two panes open in
  // the same directory must not attach to (and type into) the same PTY.
  const handleConnected = useCallback(async () => {
    if (!terminalRef.current || hasInitialized.current) return;
    hasInitialized.current = true;
    const cwd = workingDirectory || "~";
    try {
      const backend = await getActiveBackend();
      if (!terminalRef.current) {
        hasInitialized.current = false;
        return;
      }
      if (backend === "pty") {
        // Native: spawn/attach a shell session (empty binary => platform shell)
        // started directly in the working directory — no `cd` needed.
        terminalRef.current.attachSession({
          key: sessionKey({ kind: "shell", id: `${paneId}:${cwd}` }),
          spawn: { binary: "", args: [], cwd },
        });
      } else if (workingDirectory) {
        // tmux mode: the WS auto-spawned a shell; cd into the directory.
        timersRef.current.push(
          setTimeout(() => {
            terminalRef.current?.sendInput("\x15"); // Ctrl+U to clear line
            timersRef.current.push(
              setTimeout(() => {
                terminalRef.current?.sendCommand(
                  `cd ${shellQuoteArg(workingDirectory)} && clear`
                );
              }, 50)
            );
          }, 100)
        );
      }
    } catch {
      // Allow a later onConnected to retry initialization.
      hasInitialized.current = false;
    }
  }, [paneId, workingDirectory]);

  return (
    <div className="bg-muted/30 animate-in fade-in-0 slide-in-from-bottom-4 flex h-full flex-col duration-200 ease-out">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground font-mono text-sm">
            {">_"}
          </span>
          <span className="text-muted-foreground truncate text-xs">
            {workingDirectory}
          </span>
          <button
            type="button"
            onClick={() => copy(workingDirectory)}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex-shrink-0 rounded p-0.5 outline-none focus-visible:ring-2"
            title="Copy path"
            aria-label="Copy path"
          >
            {copied ? (
              <Check className="h-3 w-3 text-green-500" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onOpenChange(false)}
          className="h-7 w-7"
          aria-label="Close shell drawer"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* Terminal */}
      <div className="flex-1 overflow-hidden">
        <Terminal
          ref={terminalRef}
          onConnected={handleConnected}
          showImageButton={false}
          filePickerInitialPath={workingDirectory}
        />
      </div>
    </div>
  );
}
