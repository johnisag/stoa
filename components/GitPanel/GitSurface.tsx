"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  GitBranch,
  RefreshCw,
  Loader2,
  AlertCircle,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  AlertTriangle,
  X,
  Check,
  SquarePen,
  ChevronDown,
  Send,
  Plus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FileChanges } from "./FileChanges";
import { CommitForm } from "./CommitForm";
import { GitPanelTabs, type GitTab } from "./GitPanelTabs";
import { CommitHistory } from "./CommitHistory";
import { DiffView } from "@/components/DiffViewer/DiffModal";
import { useGitStatus, gitKeys } from "@/data/git/queries";
import {
  fetchGitBranchInfo,
  createGitBranch,
  fetchGitFileDiff,
  stageGitFiles,
  unstageGitFiles,
  discardGitFile,
  pushGitBranch,
} from "@/data/git/actions";
import { isValidBranchName } from "./branch-name";
import type { GitFile } from "@/lib/git-status";
import { baseName } from "@/lib/path-display";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

export interface GitSurfaceProps {
  /**
   * Path of ONE checkout (session worktree root, repository root, or project
   * checkout). Every status, diff, stage, discard, commit, push, and history
   * call is scoped to this checkout only — never fanned out to sibling repos.
   */
  workingDirectory: string;
  /** Optional label for the selected session/project shown above the branch. */
  contextLabel?: string;
  /** Open a non-deleted file in the host editor/files view. */
  onOpenFile?: (file: GitFile) => void;
  /** Render a close button that invokes this handler (drawer embedding). */
  onClose?: () => void;
  /** Header title text. Defaults to "Git". */
  title?: string;
  /** Initial tab. Defaults to "changes". */
  defaultTab?: GitTab;
  /** Enable status polling (defaults true). */
  active?: boolean;
  /** Extra classes on the outer container. */
  className?: string;
}

interface SelectedFileDiff {
  file: GitFile;
  diff: string;
  /** Checkout root this diff was fetched from. */
  root: string;
}

/**
 * Reusable, worktree-aware single-checkout Git surface. Used by `GitPanel` (the
 * per-session mobile Git view and the top-level Git destination in Pane) and by
 * `GitDrawer` (the desktop right-hand per-session Git drawer).
 */
export function GitSurface({
  workingDirectory,
  contextLabel,
  onOpenFile,
  onClose,
  title = "Git",
  defaultTab = "changes",
  active = true,
  className,
}: GitSurfaceProps) {
  const queryClient = useQueryClient();
  const branchesPanelId = useId();
  const [activeTab, setActiveTab] = useState<GitTab>(defaultTab);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [selectedDiff, setSelectedDiff] = useState<SelectedFileDiff | null>(
    null
  );
  const [diffLoading, setDiffLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);

  const [discardTarget, setDiscardTarget] = useState<{
    file: GitFile;
    root: string;
  } | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  // Refs mirroring the live props/selection so async git callbacks never act on
  // or resurrect a stale checkout's diff after rapid clicks or navigation.
  const workingDirectoryRef = useRef(workingDirectory);
  workingDirectoryRef.current = workingDirectory;
  const selectedDiffRef = useRef<SelectedFileDiff | null>(null);
  const diffRequestIdRef = useRef(0);

  const updateSelectedDiff = useCallback((next: SelectedFileDiff | null) => {
    selectedDiffRef.current = next;
    setSelectedDiff(next);
  }, []);

  const statusQuery = useGitStatus(workingDirectory, { enabled: active });
  const {
    data: status,
    isPending: loading,
    isError,
    error,
    isRefetching,
  } = statusQuery;

  // Local branch list for branch visualization (read-only). Uses react-query
  // directly + the pure fetch helper so hosts/tests that mock a subset of
  // `@/data/git/queries` exports never break rendering.
  const branchesQuery = useQuery({
    queryKey: [...gitKeys.all, "branches", workingDirectory],
    queryFn: () => fetchGitBranchInfo(workingDirectory),
    staleTime: 30000,
    enabled: active && !!workingDirectory,
  });

  // Never keep a diff or discard dialog bound to a previous checkout when the
  // selected session/project changes without a remount, and cancel stale work
  // on unmount.
  useEffect(() => {
    diffRequestIdRef.current += 1;
    updateSelectedDiff(null);
    setDiscardTarget(null);
    setDiscardError(null);
    setActionError(null);
    setDiffLoading(false);
    setNewBranchName("");
    setBranchError(null);
    setCreatingBranch(false);
  }, [workingDirectory, updateSelectedDiff]);

  useEffect(() => {
    return () => {
      diffRequestIdRef.current += 1;
    };
  }, []);

  const invalidateGit = useCallback(
    () => queryClient.invalidateQueries({ queryKey: gitKeys.all }),
    [queryClient]
  );

  const handleRefresh = useCallback(() => {
    void invalidateGit();
  }, [invalidateGit]);

  const closeDiff = useCallback(() => {
    diffRequestIdRef.current += 1;
    setDiffLoading(false);
    updateSelectedDiff(null);
  }, [updateSelectedDiff]);

  const loadFileDiff = useCallback(
    async (file: GitFile, root: string, stagedOverride?: boolean) => {
      const reqId = ++diffRequestIdRef.current;
      const staged = stagedOverride ?? file.staged;
      setDiffLoading(true);
      try {
        const diff = await fetchGitFileDiff(root, file.path, staged);
        if (
          reqId !== diffRequestIdRef.current ||
          root !== workingDirectoryRef.current
        ) {
          return;
        }
        updateSelectedDiff({ file: { ...file, staged }, diff, root });
        setActionError(null);
      } catch (err) {
        if (
          reqId !== diffRequestIdRef.current ||
          root !== workingDirectoryRef.current
        ) {
          return;
        }
        const msg =
          err instanceof Error && err.message
            ? err.message
            : "Failed to load diff";
        toast.error(msg);
        setActionError(msg);
      } finally {
        if (reqId === diffRequestIdRef.current) {
          setDiffLoading(false);
        }
      }
    },
    [updateSelectedDiff]
  );

  const handleFileClick = useCallback(
    (file: GitFile) => {
      // Every file row opens its diff (deleted, modified, added, untracked);
      // non-deleted files also get an explicit "Open in editor" affordance.
      void loadFileDiff(file, workingDirectory);
    },
    [loadFileDiff, workingDirectory]
  );

  const handleStage = useCallback(
    async (file: GitFile, root: string = workingDirectory) => {
      try {
        await stageGitFiles(
          root,
          [file.path],
          `Failed to stage ${baseName(file.path)}`
        );
        setActionError(null);
        await invalidateGit();
        const cur = selectedDiffRef.current;
        if (cur && cur.root === root && cur.file.path === file.path) {
          const nextFile: GitFile = {
            ...cur.file,
            staged: true,
            status: cur.file.status === "untracked" ? "added" : cur.file.status,
          };
          await loadFileDiff(nextFile, root, true);
        }
      } catch (err) {
        const msg =
          err instanceof Error && err.message
            ? err.message
            : `Failed to stage ${baseName(file.path)}`;
        toast.error(msg);
        setActionError(msg);
      }
    },
    [workingDirectory, invalidateGit, loadFileDiff]
  );

  const handleUnstage = useCallback(
    async (file: GitFile, root: string = workingDirectory) => {
      try {
        await unstageGitFiles(
          root,
          [file.path],
          `Failed to unstage ${baseName(file.path)}`
        );
        setActionError(null);
        await invalidateGit();
        const cur = selectedDiffRef.current;
        if (cur && cur.root === root && cur.file.path === file.path) {
          const nextFile: GitFile = {
            ...cur.file,
            staged: false,
            status: cur.file.status === "added" ? "untracked" : cur.file.status,
          };
          await loadFileDiff(nextFile, root, false);
        }
      } catch (err) {
        const msg =
          err instanceof Error && err.message
            ? err.message
            : `Failed to unstage ${baseName(file.path)}`;
        toast.error(msg);
        setActionError(msg);
      }
    },
    [workingDirectory, invalidateGit, loadFileDiff]
  );

  const handleStageAll = useCallback(async () => {
    try {
      await stageGitFiles(workingDirectory, undefined, "Failed to stage files");
      setActionError(null);
      await invalidateGit();
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Failed to stage files";
      toast.error(msg);
      setActionError(msg);
    }
  }, [workingDirectory, invalidateGit]);

  const handleUnstageAll = useCallback(async () => {
    try {
      await unstageGitFiles(
        workingDirectory,
        undefined,
        "Failed to unstage files"
      );
      setActionError(null);
      await invalidateGit();
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Failed to unstage files";
      toast.error(msg);
      setActionError(msg);
    }
  }, [workingDirectory, invalidateGit]);

  const handlePush = useCallback(async () => {
    if (pushing || !workingDirectory) return;
    setPushing(true);
    try {
      const data = await pushGitBranch(workingDirectory);
      toast.success(
        data.pushed
          ? "Pushed successfully!"
          : data.message || "Already up to date"
      );
      setActionError(null);
      await invalidateGit();
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : "Push failed";
      toast.error(msg);
      setActionError(msg);
      await invalidateGit();
    } finally {
      setPushing(false);
    }
  }, [pushing, workingDirectory, invalidateGit]);

  const openDiscard = useCallback((file: GitFile, root: string) => {
    setDiscardError(null);
    setDiscardTarget({ file, root });
  }, []);

  const handleCreateBranch = useCallback(async () => {
    const name = newBranchName.trim();
    if (creatingBranch || !name) return;
    if (!isValidBranchName(name)) {
      setBranchError("Invalid branch name");
      return;
    }

    const root = workingDirectory;
    setCreatingBranch(true);
    setBranchError(null);
    try {
      await createGitBranch(root, name);
      if (workingDirectoryRef.current !== root) return;
      setNewBranchName("");
      toast.success(`Switched to new branch ${name}`);
      await invalidateGit();
    } catch (err) {
      if (workingDirectoryRef.current !== root) return;
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Failed to create branch";
      setBranchError(msg);
      toast.error(msg);
      await invalidateGit();
    } finally {
      setCreatingBranch(false);
    }
  }, [creatingBranch, newBranchName, workingDirectory, invalidateGit]);

  const handleDiscardConfirm = async () => {
    if (!discardTarget || discarding) return;

    setDiscarding(true);
    setDiscardError(null);
    try {
      await discardGitFile(
        discardTarget.root,
        discardTarget.file.path,
        `Failed to discard ${baseName(discardTarget.file.path)}`
      );
      // Only close after confirmed success.
      const cur = selectedDiffRef.current;
      if (
        cur &&
        cur.root === discardTarget.root &&
        cur.file.path === discardTarget.file.path
      ) {
        closeDiff();
      }
      setDiscardTarget(null);
      setActionError(null);
      await invalidateGit();
    } catch (err) {
      // Destructive failure: keep the confirmation dialog open, show the error
      // inline in the dialog AND toast it. Never report a failed discard as done.
      const msg =
        err instanceof Error && err.message
          ? err.message
          : `Failed to discard ${baseName(discardTarget.file.path)}`;
      setDiscardError(msg);
      toast.error(msg);
      await invalidateGit();
    } finally {
      setDiscarding(false);
    }
  };

  const changesCount = status
    ? status.staged.length + status.unstaged.length + status.untracked.length
    : 0;
  const baseWorktree = status?.baseWorktree;

  return (
    <>
      <div
        className={cn(
          "bg-background flex h-full min-h-0 w-full flex-col",
          className
        )}
      >
        {/* Header */}
        <div className="shrink-0 px-3 py-2">
          <div className="flex items-center gap-2">
            <GitBranch className="text-muted-foreground h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              {contextLabel && (
                <p className="text-muted-foreground truncate text-xs">
                  {contextLabel}
                </p>
              )}
              <div className="flex items-center gap-1.5">
                <p className="truncate text-sm font-medium">
                  {status?.branch
                    ? status.branch === "HEAD"
                      ? "HEAD (detached)"
                      : status.branch
                    : title}
                </p>
                {baseWorktree && (
                  <span
                    className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
                    title={`Linked worktree (base checkout: ${baseWorktree.path})`}
                  >
                    Worktree
                  </span>
                )}
              </div>
              <p
                className="text-muted-foreground/80 truncate font-mono text-[11px]"
                title={workingDirectory}
              >
                {workingDirectory}
              </p>
            </div>

            {status && (status.ahead > 0 || status.behind > 0) && (
              <div
                className="text-muted-foreground flex shrink-0 items-center gap-2 text-xs"
                title="Commits ahead of / behind upstream"
              >
                {status.ahead > 0 && (
                  <span
                    className="flex items-center gap-0.5"
                    aria-label={`${status.ahead} commits ahead`}
                  >
                    <ArrowUp className="h-3 w-3" />
                    {status.ahead}
                  </span>
                )}
                {status.behind > 0 && (
                  <span
                    className="flex items-center gap-0.5"
                    aria-label={`${status.behind} commits behind`}
                  >
                    <ArrowDown className="h-3 w-3" />
                    {status.behind}
                  </span>
                )}
              </div>
            )}

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Push branch"
              title="Push branch to remote"
              onClick={handlePush}
              disabled={pushing || !workingDirectory}
              className="h-8 w-8 shrink-0"
            >
              {pushing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh git status"
              title="Refresh"
              onClick={handleRefresh}
              disabled={isRefetching}
              className="h-8 w-8 shrink-0"
            >
              <RefreshCw
                className={cn("h-4 w-4", isRefetching && "animate-spin")}
              />
            </Button>
            {onClose && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Close git panel"
                onClick={onClose}
                className="h-8 w-8 shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>

          {/* Branch list / visualization toggle */}
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              aria-expanded={branchesOpen}
              aria-controls={branchesPanelId}
              onClick={() => setBranchesOpen((o) => !o)}
              className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs transition-colors"
            >
              <ChevronDown
                className={cn(
                  "h-3 w-3 transition-transform",
                  !branchesOpen && "-rotate-90"
                )}
              />
              Branches
              {branchesQuery.data?.branches?.length
                ? ` (${branchesQuery.data.branches.length})`
                : ""}
            </button>
          </div>

          {branchesOpen && (
            <div
              id={branchesPanelId}
              className="border-border/60 bg-muted/30 mt-2 rounded-md border p-2 text-xs"
            >
              {branchesQuery.isPending ? (
                <p className="text-muted-foreground py-1">Loading branches…</p>
              ) : branchesQuery.isError ? (
                <p role="alert" className="py-1 text-red-500">
                  {branchesQuery.error instanceof Error
                    ? branchesQuery.error.message
                    : "Failed to load branches"}
                </p>
              ) : (
                <>
                  <ul
                    className="max-h-48 space-y-0.5 overflow-y-auto"
                    aria-label="Local branches"
                  >
                    {(branchesQuery.data?.branches ?? []).map((b) => {
                      const isCurrent = b === status?.branch;
                      const isDefault = b === branchesQuery.data?.defaultBranch;
                      return (
                        <li
                          key={b}
                          aria-current={isCurrent ? "true" : undefined}
                          className={cn(
                            "flex items-center gap-1.5 rounded px-1.5 py-1 font-mono",
                            isCurrent
                              ? "bg-primary/10 text-foreground font-medium"
                              : "text-muted-foreground"
                          )}
                        >
                          <Check
                            className={cn(
                              "h-3 w-3 shrink-0",
                              isCurrent ? "text-primary" : "opacity-0"
                            )}
                          />
                          <span className="min-w-0 flex-1 truncate">{b}</span>
                          {isDefault && (
                            <span className="bg-muted text-muted-foreground rounded px-1 font-sans text-[10px]">
                              default
                            </span>
                          )}
                        </li>
                      );
                    })}
                    {(branchesQuery.data?.branches?.length ?? 0) === 0 && (
                      <li className="text-muted-foreground px-1.5 py-1">
                        No local branches found
                      </li>
                    )}
                  </ul>
                </>
              )}

              {/* Create & switch to a new branch in THIS checkout */}
              <form
                className="mt-2 flex items-center gap-1.5 border-t pt-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCreateBranch();
                }}
              >
                <Input
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  placeholder="new-branch-name"
                  aria-label="New branch name"
                  disabled={creatingBranch}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 font-mono text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  aria-label="Create branch"
                  disabled={creatingBranch || !newBranchName.trim()}
                  className="shrink-0"
                >
                  {creatingBranch ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  Create
                </Button>
              </form>
              {branchError && (
                <p
                  role="alert"
                  className="mt-1.5 text-xs break-words text-red-500"
                >
                  {branchError}
                </p>
              )}
              <p className="text-muted-foreground/80 mt-2 text-[11px]">
                Creates and switches to a new branch in this checkout.
              </p>
            </div>
          )}
        </div>

        <GitPanelTabs
          activeTab={activeTab}
          onTabChange={setActiveTab}
          changesCount={changesCount}
        />

        {/* Linked worktree base-checkout drift info (never mixed into lists) */}
        {baseWorktree && baseWorktree.count > 0 && (
          <div className="mx-3 mt-2 flex shrink-0 items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <p>
                <strong>{baseWorktree.count}</strong> uncommitted change
                {baseWorktree.count > 1 ? "s" : ""} in the base checkout
                {baseWorktree.branch ? (
                  <>
                    {" "}
                    (branch{" "}
                    <code className="font-mono">{baseWorktree.branch}</code>)
                  </>
                ) : null}
                , outside this worktree.
              </p>
              <p
                className="truncate font-mono text-[10px] opacity-80"
                title={baseWorktree.path}
              >
                {baseWorktree.path}
              </p>
            </div>
          </div>
        )}

        {/* Inline action failure banner (never hides git command failures) */}
        {actionError && (
          <div
            role="alert"
            className="mx-3 mt-2 flex shrink-0 items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{actionError}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setActionError(null)}
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Tab content */}
        {activeTab === "history" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden pt-2">
            <CommitHistory workingDirectory={workingDirectory} />
          </div>
        ) : loading ? (
          <div className="flex flex-1 items-center justify-center py-8">
            <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
          </div>
        ) : isError || !status ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
            <AlertCircle className="h-8 w-8 text-red-500" />
            <p className="text-muted-foreground text-sm">
              {error instanceof Error
                ? error.message
                : "Failed to load git status"}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => statusQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : selectedDiff ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="bg-muted/30 flex shrink-0 flex-wrap items-center gap-2 p-2">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Back to changes"
                onClick={closeDiff}
              >
                <ArrowLeft className="h-5 w-5" />
              </Button>
              <p className="min-w-0 flex-1 truncate text-sm font-medium">
                {selectedDiff.file.path}
              </p>
              {diffLoading && (
                <Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />
              )}
              {selectedDiff.file.staged ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    handleUnstage(selectedDiff.file, selectedDiff.root)
                  }
                >
                  Unstage
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() =>
                      handleStage(selectedDiff.file, selectedDiff.root)
                    }
                  >
                    Stage
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-red-500"
                    onClick={() =>
                      openDiscard(selectedDiff.file, selectedDiff.root)
                    }
                  >
                    Discard
                  </Button>
                </>
              )}
              {onOpenFile && selectedDiff.file.status !== "deleted" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenFile(selectedDiff.file)}
                >
                  <SquarePen className="mr-1 h-3.5 w-3.5" />
                  Open
                </Button>
              )}
            </div>
            <div className="flex-1 overflow-auto p-3">
              {selectedDiff.diff ? (
                <DiffView
                  key={`${selectedDiff.root}:${selectedDiff.file.path}:${selectedDiff.file.staged}`}
                  diff={selectedDiff.diff}
                  fileName={selectedDiff.file.path}
                />
              ) : selectedDiff.file.status === "untracked" ? (
                <p className="text-muted-foreground py-8 text-center text-sm">
                  Untracked file — stage it to preview a diff against HEAD, or
                  open it in the editor.
                </p>
              ) : (
                <DiffView diff="" fileName={selectedDiff.file.path} />
              )}
            </div>
          </div>
        ) : changesCount === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center py-8 text-center">
            <p className="text-muted-foreground text-sm">No changes</p>
            <p className="text-muted-foreground/70 mt-1 text-xs">
              Working tree clean in this checkout
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto py-2">
            {diffLoading && (
              <div className="text-muted-foreground flex items-center gap-2 px-3 py-1 text-xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading diff…
              </div>
            )}
            {status.staged.length > 0 && (
              <FileChanges
                files={status.staged}
                title="Staged Changes"
                onFileClick={handleFileClick}
                onUnstage={(f) => handleUnstage(f, workingDirectory)}
                onUnstageAll={handleUnstageAll}
                onOpenFile={onOpenFile}
                isStaged={true}
              />
            )}

            {status.unstaged.length > 0 && (
              <FileChanges
                files={status.unstaged}
                title="Unstaged Changes"
                onFileClick={handleFileClick}
                onStage={(f) => handleStage(f, workingDirectory)}
                onStageAll={handleStageAll}
                onDiscard={(f) => openDiscard(f, workingDirectory)}
                onOpenFile={onOpenFile}
                isStaged={false}
              />
            )}

            {status.untracked.length > 0 && (
              <FileChanges
                files={status.untracked}
                title="Untracked Files"
                onFileClick={handleFileClick}
                onStage={(f) => handleStage(f, workingDirectory)}
                onStageAll={handleStageAll}
                onDiscard={(f) => openDiscard(f, workingDirectory)}
                onOpenFile={onOpenFile}
                isStaged={false}
              />
            )}
          </div>
        )}

        {/* Commit form footer (Changes tab, list view, staged files present) */}
        {activeTab === "changes" &&
          status &&
          !selectedDiff &&
          status.staged.length > 0 && (
            <CommitForm
              workingDirectory={workingDirectory}
              stagedCount={status.staged.length}
              branch={status.branch}
              onCommit={() => {
                void invalidateGit();
              }}
            />
          )}
      </div>

      {/* Explicit discard confirmation — stays open on failure with the error */}
      <Dialog
        open={!!discardTarget}
        onOpenChange={(o) => {
          if (!o && !discarding) {
            setDiscardTarget(null);
            setDiscardError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500" />
              Discard Changes
            </DialogTitle>
            <DialogDescription>
              Permanently discard changes to{" "}
              <span className="font-mono font-medium">
                {discardTarget ? baseName(discardTarget.file.path) : ""}
              </span>{" "}
              in this checkout? An untracked file is deleted; a tracked file is
              reverted to its last commit. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {discardError && (
            <p
              role="alert"
              className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs break-words text-red-600 dark:text-red-400"
            >
              {discardError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDiscardTarget(null);
                setDiscardError(null);
              }}
              disabled={discarding}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleDiscardConfirm}
              disabled={discarding}
            >
              {discarding ? "Discarding..." : "Discard"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
