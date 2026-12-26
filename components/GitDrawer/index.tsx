"use client";

import { GitSurface } from "@/components/GitPanel/GitSurface";
import type { GitFile } from "@/lib/git-status";

interface GitDrawerProps {
  onOpenChange: (open: boolean) => void;
  /** Checkout root (worktree root or repository root) to operate on. */
  workingDirectory: string;
  onOpenFile?: (file: GitFile) => void;
  contextLabel?: string;
  // Ignored multi-repo metadata kept optional for host call-site compatibility.
  projectId?: string;
  repositories?: readonly unknown[];
  repoPaths?: string[];
}

/**
 * Per-session desktop Git drawer: a thin wrapper over the shared single-checkout
 * `GitSurface` with a close button reporting `onOpenChange(false)`.
 */
export function GitDrawer({
  onOpenChange,
  workingDirectory,
  onOpenFile,
  contextLabel,
}: GitDrawerProps) {
  return (
    <GitSurface
      workingDirectory={workingDirectory}
      onOpenFile={onOpenFile}
      contextLabel={contextLabel}
      title="Git Changes"
      defaultTab="changes"
      onClose={() => onOpenChange(false)}
      className="bg-muted/30 animate-in fade-in-0 slide-in-from-right-4 duration-200 ease-out"
    />
  );
}
