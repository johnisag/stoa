import { useQuery } from "@tanstack/react-query";
import { worktreesKeys } from "./keys";

export interface StoaWorktree {
  path: string;
  branch: string;
  projectId: string;
  projectName: string;
  attached: boolean;
  sessionId: string | null;
  sessionName: string | null;
  /** All sessions referencing this worktree (sessionId/sessionName are first). */
  sessions?: Array<{ id: string; name: string }>;
  dirty: boolean;
  ahead: number;
  behind: number;
  /** True only when backed by an owned=1 worktrees row (removable candidate). */
  owned?: boolean;
}

async function fetchWorktrees(): Promise<StoaWorktree[]> {
  const res = await fetch("/api/worktrees");
  if (!res.ok) throw new Error("Failed to fetch worktrees");
  const data = await res.json();
  return data.worktrees || [];
}

export function useWorktrees({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: worktreesKeys.all,
    queryFn: fetchWorktrees,
    enabled,
    staleTime: 10000,
  });
}
