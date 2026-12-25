"use client";

import { useRef, useCallback } from "react";
import dynamic from "next/dynamic";
import { X, Copy, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";
import type { TerminalHandle } from "@/components/Terminal";
import { getActiveBackend } from "@/lib/client/backend";

const Terminal = dynamic(
  () => import("@/components/Terminal").then((mod) => mod.Terminal),
  { ssr: false }
);

interface ShellDrawerProps {
  onOpenChange: (open: boolean) => void;
  workingDirectory: string;
}

export function ShellDrawer({
  onOpenChange,
  workingDirectory,
}: ShellDrawerProps) {
  const terminalRef = useRef<TerminalHandle | null>(null);
  const hasInitialized = useRef(false);
  const { copied, copy } = useCopyToClipboard();

  // When the terminal connects, start a shell in the working directory.
  const handleConnected = useCallback(async () => {
    if (!terminalRef.current || hasInitialized.current) return;
    hasInitialized.current = true;
    const cwd = workingDirectory || "~";
    const backend = await getActiveBackend();
    if (backend === "pty") {
      // Native: spawn/attach a shell session (empty binary => platform shell)
      // started directly in the working directory — no `cd` needed.
      terminalRef.current.attachSession({
        key: `shell:${cwd}`,
        spawn: { binary: "", args: [], cwd },
      });
    } else if (workingDirectory) {
      // tmux mode: the WS auto-spawned a shell; cd into the directory.
      setTimeout(() => {
        terminalRef.current?.sendInput("\x15"); // Ctrl+U to clear line
        setTimeout(() => {
          terminalRef.current?.sendCommand(`cd ${workingDirectory} && clear`);
        }, 50);
      }, 100);
    }
  }, [workingDirectory]);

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
            onClick={() => copy(workingDirectory)}
            className="text-muted-foreground hover:text-foreground flex-shrink-0 p-0.5"
            title="Copy path"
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
