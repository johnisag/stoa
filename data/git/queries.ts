import {
  skipToken,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { gitKeys } from "./keys";
import { isWithinRoot } from "@/lib/git-surfaces-root";
import {
  fetchGitCheck,
  stageGitFiles,
  unstageGitFiles,
  readJsonObject,
  bodyError,
  type GitCheckInfo,
} from "./actions";

export { gitKeys };
export type { GitCheckInfo };

import type { CommitSummary, CommitDetail } from "@/lib/git-history";
import type { GitStatus } from "@/lib/git-status";

// --- Git Check ---

export function useGitCheck(path: string) {
  return useQuery({
    queryKey: gitKeys.check(path),
    queryFn: () => fetchGitCheck(path),
    staleTime: 10000,
    enabled: !!path && path !== "~",
  });
}

// --- Git Repo Root ---

async function fetchGitRepoRoot(path: string): Promise<string | null> {
  const res = await fetch(`/api/git/root?path=${encodeURIComponent(path)}`);
  const data = await readJsonObject(res);
  if (!res.ok) {
    throw new Error(bodyError(data, "Failed to resolve repo root"));
  }
  return typeof data.repoRoot === "string" ? data.repoRoot : null;
}

/**
 * The checkout root containing a path (null when the path is not inside a work
 * tree). For a linked worktree `git rev-parse --show-toplevel` resolves to that
 * worktree's own root, never the base checkout's root — which is what keeps
 * porcelain-relative file actions anchored to the right checkout.
 */
export function useGitRepoRoot(path: string) {
  return useQuery({
    queryKey: gitKeys.repoRoot(path),
    queryFn: () => fetchGitRepoRoot(path),
    staleTime: 15000,
    // A cd within the same checkout borrows the previous root while resolving
    // so git surfaces don't flash/remount on a subdirectory; switching to a
    // different checkout never borrows it.
    placeholderData: (previous) =>
      previous && isWithinRoot(path, previous) ? previous : undefined,
    enabled: !!path && path !== "~",
  });
}

// --- Git Status ---

async function fetchGitStatus(workingDir: string): Promise<GitStatus> {
  const res = await fetch(
    `/api/git/status?path=${encodeURIComponent(workingDir)}`
  );
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, "Failed to fetch git status"));
  }
  if (
    !Array.isArray(data.staged) ||
    !Array.isArray(data.unstaged) ||
    !Array.isArray(data.untracked)
  ) {
    throw new Error("Invalid git status response from server");
  }
  return {
    branch: typeof data.branch === "string" ? data.branch : "",
    ahead: typeof data.ahead === "number" ? data.ahead : 0,
    behind: typeof data.behind === "number" ? data.behind : 0,
    staged: data.staged as GitStatus["staged"],
    unstaged: data.unstaged as GitStatus["unstaged"],
    untracked: data.untracked as GitStatus["untracked"],
    baseWorktree: (data.baseWorktree as GitStatus["baseWorktree"]) ?? null,
  };
}

export function useGitStatus(
  workingDir: string,
  options?: { enabled?: boolean }
) {
  return useQuery({
    queryKey: gitKeys.status(workingDir),
    queryFn: () => fetchGitStatus(workingDir),
    staleTime: 10000,
    refetchInterval: 15000,
    enabled: !!workingDir && (options?.enabled ?? true),
  });
}

// --- Mutations ---

export function useStageFiles(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (files?: string[]) => stageGitFiles(workingDir, files),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
}

export function useUnstageFiles(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (files?: string[]) => unstageGitFiles(workingDir, files),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: gitKeys.all });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
}

// --- Commit History ---

async function fetchCommitHistory(
  workingDir: string,
  limit: number = 30
): Promise<CommitSummary[]> {
  const res = await fetch(
    `/api/git/history?path=${encodeURIComponent(workingDir)}&limit=${limit}`
  );
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, "Failed to fetch commit history"));
  }
  if (!Array.isArray(data.commits)) {
    throw new Error("Invalid commit history response from server");
  }
  return data.commits as CommitSummary[];
}

async function fetchCommitDetail(
  workingDir: string,
  hash: string
): Promise<CommitDetail> {
  const res = await fetch(
    `/api/git/history/${encodeURIComponent(hash)}?path=${encodeURIComponent(workingDir)}`
  );
  const data = await readJsonObject(res);
  if (!res.ok || data.error || !data.commit) {
    throw new Error(bodyError(data, "Failed to fetch commit detail"));
  }
  return data.commit as CommitDetail;
}

async function fetchCommitFileDiff(
  workingDir: string,
  hash: string,
  file: string
): Promise<string> {
  const params = new URLSearchParams({ path: workingDir, file });
  const res = await fetch(
    `/api/git/history/${encodeURIComponent(hash)}/diff?${params.toString()}`
  );
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, "Failed to fetch commit file diff"));
  }
  if (typeof data.diff !== "string") {
    throw new Error("Invalid commit file diff response from server");
  }
  return data.diff;
}

export function useCommitHistory(workingDir: string, limit: number = 30) {
  return useQuery({
    queryKey: [...gitKeys.history(workingDir), limit],
    queryFn: () => fetchCommitHistory(workingDir, limit),
    staleTime: 30000,
    enabled: !!workingDir,
  });
}

export function useCommitDetail(workingDir: string, hash: string | null) {
  return useQuery({
    queryKey: gitKeys.commitDetail(workingDir, hash ?? "__disabled__"),
    queryFn: hash ? () => fetchCommitDetail(workingDir, hash) : skipToken,
    staleTime: 60000, // Commit details don't change
  });
}

export function useCommitFileDiff(
  workingDir: string,
  hash: string | null,
  file: string | null
) {
  return useQuery({
    queryKey: gitKeys.commitFileDiff(
      workingDir,
      hash ?? "__disabled__",
      file ?? "__disabled__"
    ),
    queryFn:
      hash && file
        ? () => fetchCommitFileDiff(workingDir, hash, file)
        : skipToken,
    staleTime: 60000, // Diffs don't change
  });
}
