"use client";

import { useState, useCallback, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  GitBranch,
  GitPullRequest,
  RefreshCw,
  Loader2,
  AlertCircle,
  ArrowUp,
  ArrowDown,
  Plus,
  Minus,
  ArrowLeft,
  FileCode,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { FileChanges } from "./FileChanges";
import { CommitForm } from "./CommitForm";
import { PRCreationModal } from "@/components/PRCreationModal";
import { GitPanelTabs, type GitTab } from "./GitPanelTabs";
import { CommitHistory } from "./CommitHistory";
import { DiffView } from "@/components/DiffViewer/DiffModal";
import { useViewport } from "@/hooks/useViewport";
import { useConfirm } from "@/components/ConfirmProvider";
import { baseName } from "@/lib/path-display";
import {
  useGitStatus,
  usePRStatus,
  useCreatePR,
  useStageFiles,
  useUnstageFiles,
  useMultiRepoGitStatus,
  gitKeys,
} from "@/data/git/queries";
import type { GitStatus, GitFile } from "@/lib/git-status";
import { stageAllAcrossRepos } from "@/lib/multi-repo-stage";
import { toast } from "sonner";
import type {
  MultiRepoGitFile,
  MultiRepoGitStatus,
} from "@/lib/multi-repo-git";
import type { ProjectRepository } from "@/lib/db";
import { cn } from "@/lib/utils";
import {
  prBadgeTone,
  PR_TONE_STYLES,
  type ReviewDecision,
  type CheckSummary,
} from "@/lib/pr-badge";

/**
 * Where a commit should land in multi-repo mode. The workspace root is a
 * non-git directory, so committing against it 400s — we target the first repo
 * that actually has staged changes (mirroring GitDrawer), falling back to the
 * primary repo path/branch when nothing is staged yet. Pure so it's unit-tested.
 */
export function multiRepoCommitTarget(
  data: MultiRepoGitStatus | null | undefined,
  fallbackRepoPath: string,
  fallbackBranch: string
): {
  path: string;
  name?: string;
  branch: string;
  multipleReposStaged: boolean;
} {
  const reposWithStagedChanges = data
    ? data.repositories.filter((repo) =>
        data.staged.some((f) => f.repoId === repo.id)
      )
    : [];

  if (reposWithStagedChanges.length > 0) {
    const target = reposWithStagedChanges[0];
    return {
      path: target.path,
      name: target.name,
      branch: target.branch,
      multipleReposStaged: reposWithStagedChanges.length > 1,
    };
  }

  return {
    path: fallbackRepoPath,
    name: undefined,
    branch: fallbackBranch,
    multipleReposStaged: false,
  };
}

interface GitPanelProps {
  workingDirectory: string;
  projectId?: string;
  repositories?: ProjectRepository[];
  /** Explicit repo paths to aggregate (a multi-repo workspace session's worktrees)
   * — drives the multi-status query so it shows THOSE, not the project's repos. */
  repoPaths?: string[];
  onFileSelect?: (file: GitFile, diff: string) => void;
  onOpenFile?: (file: GitFile | MultiRepoGitFile) => void;
}

interface SelectedFile {
  file: GitFile | MultiRepoGitFile;
  diff: string;
  repoPath?: string;
}

export function GitPanel({
  workingDirectory,
  projectId,
  repositories = [],
  repoPaths,
  onOpenFile,
}: GitPanelProps) {
  const { isMobile } = useViewport();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<GitTab>("changes");
  const [showPRModal, setShowPRModal] = useState(false);

  // Determine if we're in multi-repo mode
  const isMultiRepo = repositories.length > 0;

  // Single-repo mode hooks
  const singleRepoQuery = useGitStatus(workingDirectory, {
    enabled: !isMultiRepo,
  });

  // Multi-repo mode hooks
  const multiRepoQuery = useMultiRepoGitStatus(projectId, workingDirectory, {
    enabled: isMultiRepo,
    paths: repoPaths,
  });

  // Unified status based on mode
  const loading = isMultiRepo
    ? multiRepoQuery.isPending
    : singleRepoQuery.isPending;
  const isError = isMultiRepo
    ? multiRepoQuery.isError
    : singleRepoQuery.isError;
  const error = isMultiRepo ? multiRepoQuery.error : singleRepoQuery.error;
  const isRefetching = isMultiRepo
    ? multiRepoQuery.isRefetching
    : singleRepoQuery.isRefetching;

  // Convert multi-repo status to single-repo-like status for unified handling
  const status: GitStatus | null = isMultiRepo
    ? multiRepoQuery.data
      ? {
          // Use first repo's branch or "Multiple"
          branch:
            multiRepoQuery.data.repositories.length === 1
              ? multiRepoQuery.data.repositories[0]?.branch || ""
              : `${multiRepoQuery.data.repositories.length} repos`,
          ahead: multiRepoQuery.data.repositories.reduce(
            (sum, r) => sum + r.ahead,
            0
          ),
          behind: multiRepoQuery.data.repositories.reduce(
            (sum, r) => sum + r.behind,
            0
          ),
          staged: multiRepoQuery.data.staged,
          unstaged: multiRepoQuery.data.unstaged,
          untracked: multiRepoQuery.data.untracked,
        }
      : null
    : singleRepoQuery.data || null;

  // For PR status, use the primary repo or first repo in multi-repo mode
  const primaryRepoPath = isMultiRepo
    ? repositories.find((r) => r.is_primary)?.path ||
      repositories[0]?.path ||
      workingDirectory
    : workingDirectory;
  const historyPath = repositories.some((r) => r.path === workingDirectory)
    ? workingDirectory
    : primaryRepoPath;

  const { data: prData } = usePRStatus(primaryRepoPath);
  const existingPR = prData?.existingPR ?? null;

  const createPRMutation = useCreatePR(primaryRepoPath);
  const stageMutation = useStageFiles(primaryRepoPath);
  const unstageMutation = useUnstageFiles(primaryRepoPath);

  // In multi-repo mode the workspace root isn't a git repo, so the commit must
  // target the repo that holds the staged changes (the worktree root 400s).
  const commitTarget = isMultiRepo
    ? multiRepoCommitTarget(
        multiRepoQuery.data,
        primaryRepoPath,
        status?.branch ?? ""
      )
    : {
        path: workingDirectory,
        name: undefined,
        branch: "",
        multipleReposStaged: false,
      };

  // Selected file for diff view
  const [selectedFile, setSelectedFile] = useState<SelectedFile | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  // Resizable panel state (desktop)
  const [listWidth, setListWidth] = useState(300);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);

  const handleRefresh = () =>
    queryClient.invalidateQueries({ queryKey: gitKeys.all });

  const handleFileClick = async (file: GitFile | MultiRepoGitFile) => {
    if (onOpenFile && file.status !== "deleted") {
      onOpenFile(file);
      return;
    }

    setLoadingDiff(true);
    try {
      const isUntracked = file.status === "untracked";
      // In multi-repo mode, use the file's repoPath
      const repoPath =
        "repoPath" in file && file.repoPath ? file.repoPath : workingDirectory;
      const params = new URLSearchParams({
        path: repoPath,
        file: file.path,
        staged: file.staged.toString(),
        ...(isUntracked && { untracked: "true" }),
      });

      const res = await fetch(`/api/git/status?${params}`);
      if (!res.ok) throw new Error("Failed to load diff");
      const data = await res.json();

      if (data.diff !== undefined) {
        setSelectedFile({ file, diff: data.diff, repoPath });
      }
    } catch {
      // Ignore errors
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleStage = async (file: GitFile | MultiRepoGitFile) => {
    // In multi-repo mode, use the file's repoPath
    const repoPath =
      "repoPath" in file && file.repoPath ? file.repoPath : primaryRepoPath;
    try {
      const res = await fetch("/api/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath, files: [file.path] }),
      });
      // Don't optimistically mark the row staged on a failed POST (a non-2xx
      // resolves, it doesn't reject) — that would lie about the git state.
      if (!res.ok) throw new Error(`Failed to stage file: ${res.status}`);
      // Invalidate queries to refresh
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
      // Update selected file's staged status if it's the same file
      if (selectedFile?.file.path === file.path) {
        setSelectedFile({ ...selectedFile, file: { ...file, staged: true } });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Git action failed");
    }
  };

  const handleUnstage = async (file: GitFile | MultiRepoGitFile) => {
    // In multi-repo mode, use the file's repoPath
    const repoPath =
      "repoPath" in file && file.repoPath ? file.repoPath : primaryRepoPath;
    try {
      const res = await fetch("/api/git/unstage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath, files: [file.path] }),
      });
      // Don't optimistically flip the row to unstaged on a failed POST.
      if (!res.ok) throw new Error(`Failed to unstage file: ${res.status}`);
      // Invalidate queries to refresh
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
      // Update selected file's staged status if it's the same file
      if (selectedFile?.file.path === file.path) {
        setSelectedFile({
          ...selectedFile,
          file: { ...file, staged: false },
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Git action failed");
    }
  };

  // Destructive: drop a file's uncommitted edits. Fail-closed — gated behind the
  // themed confirm dialog (whose Cancel button is focused on open, so a stray
  // Enter cancels) BEFORE the route ever runs. Only then do we POST to
  // /api/git/discard, which runs `git checkout -- <file>` (execFile argv, no
  // shell) for a tracked file. Scoped to unstaged/untracked rows.
  const handleDiscard = async (file: GitFile | MultiRepoGitFile) => {
    const confirmed = await confirm({
      title: "Discard changes?",
      description: `Permanently discard the uncommitted changes to ${baseName(
        file.path
      )}? This can't be undone — an untracked file is deleted, a tracked file is reverted to its last commit.`,
      confirmLabel: "Discard",
      destructive: true,
    });
    if (!confirmed) return;

    // In multi-repo mode, use the file's repoPath
    const repoPath =
      "repoPath" in file && file.repoPath ? file.repoPath : primaryRepoPath;
    try {
      const res = await fetch("/api/git/discard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath, file: file.path }),
      });
      // A failed discard must not present as done (close the diff / drop the row).
      if (!res.ok) throw new Error(`Failed to discard changes: ${res.status}`);
      // Close the diff if we just discarded the file it was showing.
      if (selectedFile?.file.path === file.path) {
        setSelectedFile(null);
      }
      // Refetch git status so the row disappears.
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Git action failed");
    }
  };

  // Stage/unstage every change. Single-repo mode hits the mutation bound to the
  // one repo. Multi-repo mode must fan out per repo (with explicit file lists
  // grouped by repoPath via the shared helper) — a single mutate(undefined)
  // would only touch the primary repo — then invalidate gitKeys.all so the
  // multiStatus query refetches.
  const stageAllMultiRepo = async (
    files: MultiRepoGitFile[],
    endpoint: "stage" | "unstage"
  ) => {
    try {
      await stageAllAcrossRepos(files, endpoint);
    } catch (e) {
      // stageAllAcrossRepos throws an aggregated error if any per-repo POST
      // failed; surface it (consuming the rejection here so the void callers
      // don't produce an unhandled rejection). The finally still refetches, so
      // the list re-shows the true post-failure state.
      toast.error(
        e instanceof Error ? e.message : `Failed to ${endpoint} all repos`
      );
    } finally {
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
    }
  };

  const handleStageAll = () => {
    if (isMultiRepo) {
      const files = [
        ...(multiRepoQuery.data?.unstaged ?? []),
        ...(multiRepoQuery.data?.untracked ?? []),
      ];
      void stageAllMultiRepo(files, "stage");
      return;
    }
    stageMutation.mutate(undefined);
  };

  const handleUnstageAll = () => {
    if (isMultiRepo) {
      void stageAllMultiRepo(multiRepoQuery.data?.staged ?? [], "unstage");
      return;
    }
    unstageMutation.mutate(undefined);
  };

  // Resize handle for desktop
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDragging.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current || !containerRef.current) return;
      const containerRect = containerRef.current.getBoundingClientRect();
      const newWidth = e.clientX - containerRect.left;
      setListWidth(Math.max(200, Math.min(500, newWidth)));
    };

    const handleMouseUp = () => {
      isDragging.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  }, []);

  if (loading) {
    return (
      <div className="bg-background flex h-full w-full flex-col">
        <Header
          branch=""
          ahead={0}
          behind={0}
          onRefresh={handleRefresh}
          refreshing={false}
        />
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
        </div>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="bg-background flex h-full w-full flex-col">
        <Header
          branch=""
          ahead={0}
          behind={0}
          onRefresh={handleRefresh}
          refreshing={isRefetching}
          existingPR={existingPR}
        />
        <div className="flex flex-1 flex-col items-center justify-center p-4">
          <AlertCircle className="text-muted-foreground mb-2 h-8 w-8" />
          <p className="text-muted-foreground text-center text-sm">
            {error?.message ?? "Failed to load git status"}
          </p>
        </div>
      </div>
    );
  }

  if (!status) {
    return null;
  }

  const hasChanges =
    status.staged.length > 0 ||
    status.unstaged.length > 0 ||
    status.untracked.length > 0;

  // Mobile layout: full-screen list OR full-screen diff
  if (isMobile) {
    return (
      <MobileGitPanel
        status={status}
        hasChanges={hasChanges}
        selectedFile={selectedFile}
        loadingDiff={loadingDiff}
        refreshing={isRefetching}
        showPRModal={showPRModal}
        workingDirectory={workingDirectory}
        historyPath={historyPath}
        isMultiRepo={isMultiRepo}
        commitDirectory={isMultiRepo ? commitTarget.path : workingDirectory}
        commitBranch={isMultiRepo ? commitTarget.branch : status.branch}
        commitRepoName={isMultiRepo ? commitTarget.name : undefined}
        multipleReposStaged={
          isMultiRepo ? commitTarget.multipleReposStaged : false
        }
        activeTab={activeTab}
        existingPR={existingPR}
        creatingPR={createPRMutation.isPending}
        onTabChange={setActiveTab}
        onRefresh={handleRefresh}
        onFileClick={handleFileClick}
        onStage={handleStage}
        onUnstage={handleUnstage}
        onStageAll={handleStageAll}
        onUnstageAll={handleUnstageAll}
        onDiscard={handleDiscard}
        onBack={() => setSelectedFile(null)}
        onCommit={() => {
          // multi-repo reads gitKeys.multiStatus(...); invalidate gitKeys.all so
          // the changes list AND the PR badge refresh after a commit.
          queryClient.invalidateQueries({ queryKey: gitKeys.all });
        }}
        onShowPRModal={() => setShowPRModal(true)}
        onClosePRModal={() => setShowPRModal(false)}
        onCreatePR={() => createPRMutation.mutate()}
      />
    );
  }

  // Desktop layout: side-by-side for Changes, or CommitHistory for History
  if (activeTab === "history") {
    return (
      <div className="bg-background flex h-full w-full flex-col">
        <Header
          branch={status.branch}
          ahead={status.ahead}
          behind={status.behind}
          onRefresh={handleRefresh}
          refreshing={isRefetching}
          existingPR={existingPR}
        />
        <GitPanelTabs activeTab={activeTab} onTabChange={setActiveTab} />
        <CommitHistory workingDirectory={workingDirectory} />
      </div>
    );
  }

  // Desktop layout: side-by-side (Changes tab)
  return (
    <div
      ref={containerRef}
      className="bg-background flex h-full w-full flex-col"
    >
      <div className="flex min-h-0 flex-1">
        {/* Left panel - file list */}
        <div className="flex h-full flex-col" style={{ width: listWidth }}>
          <Header
            branch={status.branch}
            ahead={status.ahead}
            behind={status.behind}
            onRefresh={handleRefresh}
            refreshing={isRefetching}
          />
          <GitPanelTabs activeTab={activeTab} onTabChange={setActiveTab} />

          <div className="flex-1 overflow-y-auto">
            {!hasChanges ? (
              <div className="flex h-32 flex-col items-center justify-center gap-3">
                <p className="text-muted-foreground text-sm">No changes</p>
                {status.branch !== "main" &&
                  status.branch !== "master" &&
                  !existingPR && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => createPRMutation.mutate()}
                      disabled={createPRMutation.isPending}
                      className="gap-1.5"
                    >
                      {createPRMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitPullRequest className="h-3.5 w-3.5" />
                      )}
                      Create PR
                    </Button>
                  )}
              </div>
            ) : (
              <div className="py-2">
                {/* Staged section */}
                {status.staged.length > 0 && (
                  <FileChanges
                    files={status.staged}
                    title="Staged Changes"
                    emptyMessage="No staged changes"
                    selectedPath={selectedFile?.file.path}
                    selectedRepoPath={selectedFile?.repoPath}
                    onFileClick={handleFileClick}
                    onUnstage={handleUnstage}
                    onUnstageAll={handleUnstageAll}
                    isStaged={true}
                  />
                )}

                {/* Unstaged section */}
                {status.unstaged.length > 0 && (
                  <FileChanges
                    files={status.unstaged}
                    title="Changes"
                    emptyMessage="No changes"
                    selectedPath={selectedFile?.file.path}
                    selectedRepoPath={selectedFile?.repoPath}
                    onFileClick={handleFileClick}
                    onStage={handleStage}
                    onStageAll={handleStageAll}
                    onDiscard={handleDiscard}
                    isStaged={false}
                  />
                )}

                {/* Untracked section */}
                {status.untracked.length > 0 && (
                  <FileChanges
                    files={status.untracked}
                    title="Untracked Files"
                    emptyMessage="No untracked files"
                    selectedPath={selectedFile?.file.path}
                    selectedRepoPath={selectedFile?.repoPath}
                    onFileClick={handleFileClick}
                    onStage={handleStage}
                    onDiscard={handleDiscard}
                    isStaged={false}
                  />
                )}
              </div>
            )}
          </div>

          {/* Commit form */}
          <CommitForm
            workingDirectory={
              isMultiRepo ? commitTarget.path : workingDirectory
            }
            stagedCount={status.staged.length}
            branch={isMultiRepo ? commitTarget.branch : status.branch}
            repoName={isMultiRepo ? commitTarget.name : undefined}
            multipleReposWarning={
              isMultiRepo ? commitTarget.multipleReposStaged : undefined
            }
            onCommit={() => {
              // multi-repo reads gitKeys.multiStatus(...); invalidate gitKeys.all
              // so the changes list AND the PR badge refresh after a commit.
              queryClient.invalidateQueries({ queryKey: gitKeys.all });
            }}
          />
        </div>

        {/* Resize handle */}
        <div
          className="bg-muted/50 hover:bg-primary/50 active:bg-primary w-1 flex-shrink-0 cursor-col-resize transition-colors"
          onMouseDown={handleMouseDown}
        />

        {/* Right panel - diff viewer */}
        <div className="bg-muted/20 flex h-full min-w-0 flex-1 flex-col">
          {loadingDiff ? (
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : selectedFile ? (
            <>
              {/* Diff header with stage/unstage */}
              <div className="bg-background/50 flex items-center gap-2 p-3">
                <FileCode className="text-muted-foreground h-4 w-4" />
                <span className="flex-1 truncate text-sm font-medium">
                  {selectedFile.file.path}
                </span>
                <Button
                  variant={selectedFile.file.staged ? "outline" : "default"}
                  size="sm"
                  onClick={() =>
                    selectedFile.file.staged
                      ? handleUnstage(selectedFile.file)
                      : handleStage(selectedFile.file)
                  }
                >
                  {selectedFile.file.staged ? (
                    <>
                      <Minus className="mr-1 h-4 w-4" />
                      Unstage
                    </>
                  ) : (
                    <>
                      <Plus className="mr-1 h-4 w-4" />
                      Stage
                    </>
                  )}
                </Button>
              </div>
              {/* Diff content */}
              <div className="flex-1 overflow-auto p-3">
                <DiffView
                  diff={selectedFile.diff}
                  fileName={selectedFile.file.path}
                />
              </div>
            </>
          ) : (
            <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center">
              <FileCode className="mb-4 h-12 w-12 opacity-50" />
              <p className="text-sm">Select a file to view diff</p>
            </div>
          )}
        </div>
      </div>

      {/* PR Creation Modal */}
      {showPRModal && (
        <PRCreationModal
          workingDirectory={workingDirectory}
          onClose={() => setShowPRModal(false)}
        />
      )}
    </div>
  );
}

// Mobile layout component
interface MobileGitPanelProps {
  status: GitStatus;
  hasChanges: boolean;
  selectedFile: SelectedFile | null;
  loadingDiff: boolean;
  refreshing: boolean;
  showPRModal: boolean;
  workingDirectory: string;
  historyPath: string;
  isMultiRepo: boolean;
  /** Commit target — equals workingDirectory in single-repo, else the staged repo. */
  commitDirectory: string;
  commitBranch: string;
  commitRepoName?: string;
  multipleReposStaged: boolean;
  activeTab: GitTab;
  existingPR: {
    number: number;
    url: string;
    state: string;
    title: string;
    reviewDecision?: ReviewDecision;
    isDraft?: boolean;
    checks?: CheckSummary;
  } | null;
  creatingPR: boolean;
  onTabChange: (tab: GitTab) => void;
  onRefresh: () => void;
  onFileClick: (file: GitFile) => void;
  onStage: (file: GitFile) => void;
  onUnstage: (file: GitFile) => void;
  onStageAll: () => void;
  onUnstageAll: () => void;
  onDiscard: (file: GitFile) => void;
  onBack: () => void;
  onCommit: () => void;
  onShowPRModal: () => void;
  onClosePRModal: () => void;
  onCreatePR: () => void;
}

function MobileGitPanel({
  status,
  hasChanges,
  selectedFile,
  loadingDiff,
  refreshing,
  showPRModal,
  workingDirectory,
  historyPath,
  isMultiRepo,
  commitDirectory,
  commitBranch,
  commitRepoName,
  multipleReposStaged,
  activeTab,
  existingPR,
  creatingPR,
  onTabChange,
  onRefresh,
  onFileClick,
  onStage,
  onUnstage,
  onStageAll,
  onUnstageAll,
  onDiscard,
  onBack,
  onCommit,
  onShowPRModal,
  onClosePRModal,
  onCreatePR,
}: MobileGitPanelProps) {
  // History tab
  if (activeTab === "history") {
    return (
      <div className="bg-background flex h-full w-full flex-col">
        <Header
          branch={status.branch}
          ahead={status.ahead}
          behind={status.behind}
          onRefresh={onRefresh}
          refreshing={refreshing}
          existingPR={existingPR}
        />
        <GitPanelTabs activeTab={activeTab} onTabChange={onTabChange} />
        <CommitHistory workingDirectory={historyPath} />
      </div>
    );
  }

  // Show diff view when file is selected
  if (selectedFile) {
    return (
      <div className="bg-background flex h-full w-full flex-col">
        {/* Header */}
        <div className="bg-muted/30 flex items-center gap-2 p-2">
          <Button variant="ghost" size="icon-sm" onClick={onBack}>
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">
              {selectedFile.file.path}
            </p>
          </div>
          <Button
            variant={selectedFile.file.staged ? "outline" : "default"}
            size="sm"
            onClick={() =>
              selectedFile.file.staged
                ? onUnstage(selectedFile.file)
                : onStage(selectedFile.file)
            }
          >
            {selectedFile.file.staged ? "Unstage" : "Stage"}
          </Button>
        </div>

        {/* Diff content */}
        <div className="flex-1 overflow-auto p-3">
          {loadingDiff ? (
            <div className="flex h-32 items-center justify-center">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : (
            <DiffView
              diff={selectedFile.diff}
              fileName={selectedFile.file.path}
            />
          )}
        </div>
      </div>
    );
  }

  // Show file list (Changes tab)
  return (
    <div className="bg-background flex h-full w-full flex-col">
      <Header
        branch={status.branch}
        ahead={status.ahead}
        behind={status.behind}
        onRefresh={onRefresh}
        refreshing={refreshing}
        existingPR={existingPR}
      />
      <GitPanelTabs activeTab={activeTab} onTabChange={onTabChange} />

      <div className="flex-1 overflow-y-auto">
        {!hasChanges ? (
          <div className="flex h-32 flex-col items-center justify-center gap-3">
            <p className="text-muted-foreground text-sm">No changes</p>
            {status.branch !== "main" &&
              status.branch !== "master" &&
              !existingPR && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={onCreatePR}
                  disabled={creatingPR}
                  className="gap-1.5"
                >
                  {creatingPR ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <GitPullRequest className="h-3.5 w-3.5" />
                  )}
                  Create PR
                </Button>
              )}
          </div>
        ) : (
          <div className="py-2">
            {/* Staged section */}
            {status.staged.length > 0 && (
              <FileChanges
                files={status.staged}
                title="Staged Changes"
                emptyMessage="No staged changes"
                onFileClick={onFileClick}
                onUnstage={onUnstage}
                onUnstageAll={onUnstageAll}
                isStaged={true}
                groupByRepo={isMultiRepo}
              />
            )}

            {/* Unstaged section */}
            {status.unstaged.length > 0 && (
              <FileChanges
                files={status.unstaged}
                title="Changes"
                emptyMessage="No changes"
                onFileClick={onFileClick}
                onStage={onStage}
                onStageAll={onStageAll}
                onDiscard={onDiscard}
                isStaged={false}
                groupByRepo={isMultiRepo}
              />
            )}

            {/* Untracked section */}
            {status.untracked.length > 0 && (
              <FileChanges
                files={status.untracked}
                title="Untracked Files"
                emptyMessage="No untracked files"
                onFileClick={onFileClick}
                onStage={onStage}
                onDiscard={onDiscard}
                isStaged={false}
                groupByRepo={isMultiRepo}
              />
            )}
          </div>
        )}
      </div>

      {/* Commit form */}
      <CommitForm
        workingDirectory={commitDirectory}
        stagedCount={status.staged.length}
        branch={commitBranch}
        repoName={commitRepoName}
        multipleReposWarning={multipleReposStaged}
        onCommit={onCommit}
      />

      {/* Mobile hint */}
      {hasChanges && status.staged.length === 0 && (
        <div className="px-3 py-2">
          <p className="text-muted-foreground text-center text-xs">
            Swipe right to stage, left to unstage
          </p>
        </div>
      )}

      {/* PR Creation Modal */}
      {showPRModal && (
        <PRCreationModal
          workingDirectory={workingDirectory}
          onClose={onClosePRModal}
        />
      )}
    </div>
  );
}

interface HeaderProps {
  branch: string;
  ahead: number;
  behind: number;
  onRefresh: () => void;
  refreshing: boolean;
  existingPR?: {
    number: number;
    url: string;
    title: string;
    reviewDecision?: ReviewDecision;
    isDraft?: boolean;
    checks?: CheckSummary;
  } | null;
}

function Header({
  branch,
  ahead,
  behind,
  onRefresh,
  refreshing,
  existingPR,
}: HeaderProps) {
  return (
    <div className="flex items-center gap-2 p-3">
      <GitBranch className="text-muted-foreground h-4 w-4 flex-shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-medium">
            {branch || "Git Status"}
          </p>
          {existingPR &&
            (() => {
              // Tint the pill by the PR's review status — same map as the desktop
              // git drawer (shared from lib/pr-badge), so the badge matches on both.
              const tone =
                PR_TONE_STYLES[
                  prBadgeTone({
                    reviewDecision: existingPR.reviewDecision ?? "",
                    isDraft: existingPR.isDraft ?? false,
                    checks: existingPR.checks ?? "none",
                  })
                ];
              return (
                <button
                  onClick={() => window.open(existingPR.url, "_blank")}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs transition-colors",
                    tone.className
                  )}
                  title={`${existingPR.title} (#${existingPR.number}) — ${tone.label}`}
                  aria-label={`View PR #${existingPR.number}, ${tone.label}`}
                >
                  <GitPullRequest className="h-3 w-3" />
                  PR
                  <ExternalLink className="h-2.5 w-2.5" />
                </button>
              );
            })()}
        </div>
        {(ahead > 0 || behind > 0) && (
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            {ahead > 0 && (
              <span className="flex items-center gap-0.5">
                <ArrowUp className="h-3 w-3" />
                {ahead}
              </span>
            )}
            {behind > 0 && (
              <span className="flex items-center gap-0.5">
                <ArrowDown className="h-3 w-3" />
                {behind}
              </span>
            )}
          </div>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={onRefresh}
        disabled={refreshing}
        className="h-8 w-8"
      >
        <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
      </Button>
    </div>
  );
}
