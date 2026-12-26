"use client";

import { GitSurface } from "./GitSurface";
import type { GitFile } from "@/lib/git-status";
import type { GitTab } from "./GitPanelTabs";

export interface GitPanelProps {
  /** Checkout root (worktree root or repository/project root) to operate on. */
  workingDirectory: string;
  /** Open a non-deleted changed file in the host editor/files view. */
  onOpenFile?: (file: GitFile) => void;
  /** Optional session/project label shown above the branch. */
  contextLabel?: string;
  defaultTab?: GitTab;
  className?: string;
  active?: boolean;
}

/**
 * Single-checkout Git panel — used for per-session mobile Git, the pane's
 * top-level Git view tab, and directly by top-level navigation hosts.
 */
export function GitPanel({
  workingDirectory,
  onOpenFile,
  contextLabel,
  defaultTab,
  className,
  active,
}: GitPanelProps) {
  return (
    <GitSurface
      workingDirectory={workingDirectory}
      onOpenFile={onOpenFile}
      contextLabel={contextLabel}
      defaultTab={defaultTab}
      className={className}
      active={active}
    />
  );
}

export { GitSurface } from "./GitSurface";
export type { GitSurfaceProps } from "./GitSurface";
export type { GitTab } from "./GitPanelTabs";
