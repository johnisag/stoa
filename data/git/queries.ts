import {
  skipToken,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { gitKeys } from "./keys";
import { isWithinRoot } from "@/lib/git-surfaces-root";

// Re-export for convenience
export { gitKeys };
import type { CommitSummary, CommitDetail } from "@/lib/git-history";
import type { GitStatus } from "@/lib/git-status";
import type { MultiRepoGitStatus } from "@/lib/multi-repo-git";
import type { ProjectRepository } from "@/lib/db";
// pr-badge is the client-safe seam (no node builtins) for these shapes; importing
// from lib/pr.ts here would pull the server-only dispatch DB chain into the client.
import type { ReviewDecision, CheckSummary } from "@/lib/pr-badge";

export interface PRInfo {
  number: number;
  url: string;
  state: string;
  title: string;
  reviewDecision: ReviewDecision;
  isDraft: boolean;
  checks: CheckSummary;
}

export interface PRData {
  branch: string;
  baseBranch: string;
  existingPR: PRInfo | null;
  commits: { hash: string; subject: string }[];
  suggestedTitle: string;
  suggestedBody: string;
}

// --- Git Check ---

async function fetchGitCheck(path: string): Promise<{ isGitRepo: boolean }> {
  const res = await fetch("/api/git/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) throw new Error("Failed to check git repository");
  return res.json();
}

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
  if (!res.ok) throw new Error("Failed to resolve repo root");
  const data = (await res.json()) as { repoRoot: string | null };
  return data.repoRoot ?? null;
}

/**
 * The repository ROOT containing a path (null when the path is not inside a
 * work tree). Git porcelain paths and per-file pathspecs are relative to this
 * root regardless of the cwd git runs from — the Git surfaces anchor on it so
 * a subdirectory live cwd can't break per-file actions. Deliberately the
 * lightweight /api/git/root probe, not the heavier /api/git/check payload.
 */
export function useGitRepoRoot(path: string) {
  return useQuery({
    queryKey: gitKeys.repoRoot(path),
    queryFn: () => fetchGitRepoRoot(path),
    staleTime: 15000,
    // A cd within the same repo must not flash the git surfaces onto the
    // subdirectory (and remount them) while the new root resolves. Only a path
    // INSIDE the previous root borrows it — a switch to another session or
    // repo must not.
    placeholderData: (previous) =>
      previous && isWithinRoot(path, previous) ? previous : undefined,
    enabled: !!path && path !== "~",
  });
}

// --- Git Clone ---

async function cloneRepo(data: {
  url: string;
  directory: string;
}): Promise<{ path: string; name: string }> {
  const res = await fetch("/api/git/clone", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || "Failed to clone repository");
  }
  return res.json();
}

export function useCloneRepo() {
  return useMutation({ mutationFn: cloneRepo });
}

// --- Git Status ---

async function fetchGitStatus(workingDir: string): Promise<GitStatus> {
  const res = await fetch(
    `/api/git/status?path=${encodeURIComponent(workingDir)}`
  );
  const data = await res.json();
  if (!res.ok || data.error)
    throw new Error(data.error || "Failed to fetch git status");
  return data;
}

export function useGitStatus(
  workingDir: string,
  options?: { enabled?: boolean }
) {
  return useQuery({
    queryKey: gitKeys.status(workingDir),
    queryFn: () => fetchGitStatus(workingDir),
    staleTime: 10000, // Consider fresh for 10s
    refetchInterval: 15000, // Poll every 15s (was 3s)
    enabled: !!workingDir && (options?.enabled ?? true),
  });
}

// --- PR Status ---

async function fetchPRData(workingDir: string): Promise<PRData | null> {
  const res = await fetch(`/api/git/pr?path=${encodeURIComponent(workingDir)}`);
  if (!res.ok) throw new Error("Failed to fetch PR data");
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data;
}

export function usePRStatus(workingDir: string) {
  return useQuery({
    queryKey: gitKeys.pr(workingDir),
    queryFn: () => fetchPRData(workingDir),
    staleTime: 60000, // 1 minute - PR status doesn't change often
    gcTime: 5 * 60 * 1000, // Keep in cache for 5 minutes
    enabled: !!workingDir,
  });
}

// --- Mutations ---

export function useCreatePR(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      // First get suggested content (with generate=true for AI generation)
      const infoRes = await fetch(
        `/api/git/pr?path=${encodeURIComponent(workingDir)}&generate=true`
      );
      const info = await infoRes.json();

      if (!infoRes.ok || info.error)
        throw new Error(info.error || "Failed to generate PR content");

      if (info.existingPR) {
        // PR already exists, just return it
        return { pr: info.existingPR, created: false };
      }

      // Create the PR with auto-generated content
      const createRes = await fetch("/api/git/pr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: workingDir,
          title: info.suggestedTitle,
          description: info.suggestedBody,
          baseBranch: info.baseBranch,
        }),
      });

      const result = await createRes.json();
      if (!createRes.ok || result.error)
        throw new Error(result.error || "Failed to create PR");

      return { pr: result.pr, created: true };
    },
    onSuccess: (data) => {
      // Open PR in browser
      if (data.pr?.url) {
        window.open(data.pr.url, "_blank");
      }
      // Invalidate PR status and local git status (pushing the branch changes it)
      queryClient.invalidateQueries({ queryKey: gitKeys.pr(workingDir) });
      queryClient.invalidateQueries({ queryKey: gitKeys.status(workingDir) });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
}

export function useStageFiles(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (files?: string[]) => {
      const res = await fetch("/api/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workingDir, files }),
      });
      const data = await res.json();
      if (!res.ok || data.error)
        throw new Error(data.error || "Failed to stage files");
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: gitKeys.status(workingDir) });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
}

export function useUnstageFiles(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (files?: string[]) => {
      const res = await fetch("/api/git/unstage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workingDir, files }),
      });
      const data = await res.json();
      if (!res.ok || data.error)
        throw new Error(data.error || "Failed to unstage files");
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: gitKeys.status(workingDir) });
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
}

export function useCommitAndPush(workingDir: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      message,
      branchName,
      push = true,
    }: {
      message: string;
      branchName?: string;
      push?: boolean;
    }) => {
      // Commit
      const commitRes = await fetch("/api/git/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: workingDir,
          message,
          branchName,
        }),
      });
      const commitData = await commitRes.json();
      if (!commitRes.ok || commitData.error) {
        throw new Error(commitData.error || "Commit failed");
      }

      // Push if requested
      if (push) {
        const pushRes = await fetch("/api/git/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: workingDir }),
        });
        const pushData = await pushRes.json();
        if (!pushRes.ok || pushData.error) {
          throw new Error(pushData.error || "Push failed");
        }
        return { commit: commitData, push: pushData };
      }

      return { commit: commitData };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: gitKeys.status(workingDir) });
      queryClient.invalidateQueries({ queryKey: gitKeys.pr(workingDir) });
      queryClient.invalidateQueries({ queryKey: gitKeys.history(workingDir) });
    },
  });
}

async function fetchCommitHistory(
  workingDir: string,
  limit: number = 30
): Promise<CommitSummary[]> {
  const res = await fetch(
    `/api/git/history?path=${encodeURIComponent(workingDir)}&limit=${limit}`
  );
  if (!res.ok) throw new Error("Failed to fetch commit history");
  const data = await res.json();
  return data.commits || [];
}

async function fetchCommitDetail(
  workingDir: string,
  hash: string
): Promise<CommitDetail> {
  const res = await fetch(
    `/api/git/history/${hash}?path=${encodeURIComponent(workingDir)}`
  );
  if (!res.ok) throw new Error("Failed to fetch commit detail");
  const data = await res.json();
  return data.commit;
}

async function fetchCommitFileDiff(
  workingDir: string,
  hash: string,
  file: string
): Promise<string> {
  const res = await fetch(
    `/api/git/history/${hash}/diff?path=${encodeURIComponent(workingDir)}&file=${encodeURIComponent(file)}`
  );
  if (!res.ok) throw new Error("Failed to fetch commit file diff");
  const data = await res.json();
  return data.diff || "";
}

export function useCommitHistory(workingDir: string, limit: number = 30) {
  return useQuery({
    queryKey: gitKeys.history(workingDir),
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

// --- Multi-repo Git Status ---

async function fetchMultiRepoGitStatus(
  projectId?: string,
  fallbackPath?: string,
  paths?: string[]
): Promise<MultiRepoGitStatus> {
  const params = new URLSearchParams();
  // Explicit `paths` (a multi-repo workspace session's worktrees) take precedence
  // server-side, so the panel shows the session's worktrees, not a project's repos.
  if (paths && paths.length > 0) params.set("paths", JSON.stringify(paths));
  if (projectId) params.set("projectId", projectId);
  if (fallbackPath) params.set("fallbackPath", fallbackPath);

  const res = await fetch(`/api/git/multi-status?${params}`);
  const data = await res.json();
  if (!res.ok || data.error)
    throw new Error(data.error || "Failed to fetch multi-repo status");
  return data;
}

export function useMultiRepoGitStatus(
  projectId?: string,
  fallbackPath?: string,
  options?: { enabled?: boolean; paths?: string[] }
) {
  const paths = options?.paths;
  return useQuery({
    // When explicit paths are set the server ignores fallbackPath entirely —
    // keep it OUT of the key so a live-cwd change can't mint duplicate cache
    // entries for byte-identical workspace data.
    queryKey: gitKeys.multiStatus(
      projectId || "",
      paths && paths.length > 0 ? undefined : fallbackPath,
      paths
    ),
    queryFn: () => fetchMultiRepoGitStatus(projectId, fallbackPath, paths),
    staleTime: 10000, // Consider fresh for 10s
    refetchInterval: 15000, // Poll every 15s
    enabled:
      (!!projectId || !!fallbackPath || (paths?.length ?? 0) > 0) &&
      (options?.enabled ?? true),
  });
}

// Multi-repo stage/unstage mutations
export function useMultiRepoStageFiles(repoPath: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (files?: string[]) => {
      const res = await fetch("/api/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath, files }),
      });
      const data = await res.json();
      if (!res.ok || data.error)
        throw new Error(data.error || "Failed to stage files");
      return data;
    },
    onSuccess: () => {
      // Invalidate all multi-status queries since we don't know which project
      queryClient.invalidateQueries({
        queryKey: gitKeys.all,
      });
    },
  });
}

export function useMultiRepoUnstageFiles(repoPath: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (files?: string[]) => {
      const res = await fetch("/api/git/unstage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath, files }),
      });
      const data = await res.json();
      if (!res.ok || data.error)
        throw new Error(data.error || "Failed to unstage files");
      return data;
    },
    onSuccess: () => {
      // Invalidate all multi-status queries since we don't know which project
      queryClient.invalidateQueries({
        queryKey: gitKeys.all,
      });
    },
  });
}
