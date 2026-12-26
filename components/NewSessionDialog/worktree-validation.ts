import type { GitInfo } from "./NewSessionDialog.types";
import type { WorktreeMode } from "./WorktreeSection";

export interface NewSessionWorktreeSelection {
  useWorktree: boolean;
  worktreeMode: WorktreeMode;
  featureName: string;
  existingWorktreePath: string;
  gitInfo: GitInfo | null;
  /** Present only while multi-repo folder selection is wired by the form. */
  isWorkspace?: boolean;
}

/**
 * The mode the picker UI actually renders: "existing" only makes sense while
 * at least one attachable candidate is listed, otherwise it falls back to "new"
 * so the visible Feature Name form and validation never disagree.
 */
export function effectiveWorktreeMode(
  mode: WorktreeMode,
  gitInfo: GitInfo | null
): WorktreeMode {
  return mode === "existing" &&
    (gitInfo?.worktrees?.some((w) => !w.attached) ?? false)
    ? "existing"
    : "new";
}

/** One predicate shared by the submit handler and its disabled state. */
export function isNewSessionWorktreeSelectionValid(
  input: NewSessionWorktreeSelection
): boolean {
  if (input.isWorkspace) return input.featureName.trim().length > 0;
  if (!input.useWorktree) return true;
  if (!input.gitInfo?.isGitRepo) return false;
  if (effectiveWorktreeMode(input.worktreeMode, input.gitInfo) === "new") {
    return /[a-z0-9]/i.test(input.featureName);
  }
  return Boolean(
    input.existingWorktreePath &&
    input.gitInfo.worktrees?.some(
      (worktree) =>
        worktree.path === input.existingWorktreePath && !worktree.attached
    )
  );
}
