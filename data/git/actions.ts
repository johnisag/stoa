/**
 * Pure client-side fetch helpers for the single-checkout Git routes.
 * No React hooks and no server-only imports: safe to call from any component
 * (including surfaces whose `@/data/git/queries` module is partially mocked in
 * tests, and hosts without extra providers beyond QueryClient).
 */

export interface GitCheckInfo {
  isGitRepo: boolean;
  branches?: string[];
  defaultBranch?: string | null;
  currentBranch?: string | null;
}

/**
 * Parse a JSON response body defensively. A proxy/server failure can return an
 * empty or non-JSON body (or a mocked Response without .json()); never throw a
 * TypeError from the parser that would mask the real HTTP/command failure.
 */
export async function readJsonObject(
  res: Response
): Promise<Record<string, unknown>> {
  try {
    if (typeof res.json !== "function") return {};
    const data: unknown = await res.json();
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function bodyError(
  data: Record<string, unknown>,
  fallback: string
): string {
  return typeof data.error === "string" && data.error.trim()
    ? data.error
    : fallback;
}

async function postJson(
  url: string,
  payload: unknown,
  fallbackError: string
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, fallbackError));
  }
  return data;
}

export async function fetchGitCheck(path: string): Promise<GitCheckInfo> {
  const data = await postJson(
    "/api/git/check",
    { path },
    "Failed to check git repository"
  );
  return {
    isGitRepo: Boolean(data.isGitRepo),
    branches: Array.isArray(data.branches)
      ? data.branches.filter((b): b is string => typeof b === "string")
      : [],
    defaultBranch:
      typeof data.defaultBranch === "string" ? data.defaultBranch : null,
    currentBranch:
      typeof data.currentBranch === "string" ? data.currentBranch : null,
  };
}

export async function fetchGitFileDiff(
  path: string,
  file: string,
  staged: boolean
): Promise<string> {
  const params = new URLSearchParams({
    path,
    file,
    staged: String(staged),
  });
  const res = await fetch(`/api/git/status?${params.toString()}`);
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, "Failed to load diff"));
  }
  if (typeof data.diff !== "string") {
    throw new Error("Invalid diff response from server");
  }
  return data.diff;
}

export async function stageGitFiles(
  path: string,
  files: string[] | undefined,
  fallbackError = "Failed to stage files"
): Promise<Record<string, unknown>> {
  return postJson("/api/git/stage", { path, files }, fallbackError);
}

export async function unstageGitFiles(
  path: string,
  files: string[] | undefined,
  fallbackError = "Failed to unstage files"
): Promise<Record<string, unknown>> {
  return postJson("/api/git/unstage", { path, files }, fallbackError);
}

export async function discardGitFile(
  path: string,
  file: string,
  fallbackError = "Failed to discard changes"
): Promise<Record<string, unknown>> {
  // Callers reach this only from the Git surface's explicit discard dialog, so
  // the confirmation the route demands is the confirmation the user just gave.
  return postJson(
    "/api/git/discard",
    { path, file, confirm: true },
    fallbackError
  );
}

export interface CommitResult {
  success?: boolean;
  output?: string;
}

export async function commitGit(
  path: string,
  message: string
): Promise<CommitResult> {
  const data = await postJson(
    "/api/git/commit",
    { path, message },
    "Commit failed"
  );
  return {
    success: typeof data.success === "boolean" ? data.success : undefined,
    output: typeof data.output === "string" ? data.output : undefined,
  };
}

export interface GitBranchInfo {
  branch: string;
  branches: string[];
  defaultBranch: string | null;
}

export async function fetchGitBranchInfo(path: string): Promise<GitBranchInfo> {
  const res = await fetch(`/api/git/branch?path=${encodeURIComponent(path)}`);
  const data = await readJsonObject(res);
  if (!res.ok || data.error) {
    throw new Error(bodyError(data, "Failed to load branch info"));
  }
  if (typeof data.branch !== "string" || !Array.isArray(data.branches)) {
    throw new Error("Invalid branch response from server");
  }
  return {
    branch: data.branch,
    branches: data.branches.filter((b): b is string => typeof b === "string"),
    defaultBranch:
      typeof data.defaultBranch === "string" ? data.defaultBranch : null,
  };
}

/** Create and switch to a new branch in ONE checkout via POST /api/git/branch. */
export async function createGitBranch(
  path: string,
  branchName: string
): Promise<void> {
  const data = await postJson(
    "/api/git/branch",
    { path, branchName },
    "Failed to create branch"
  );
  if (data.success !== true) {
    throw new Error("Failed to create branch");
  }
}

export interface PushResult {
  pushed?: boolean;
  message?: string;
  output?: string;
}

export async function pushGitBranch(path: string): Promise<PushResult> {
  const data = await postJson("/api/git/push", { path }, "Push failed");
  if (typeof data.pushed !== "boolean") {
    throw new Error("Invalid push response from server");
  }
  return {
    pushed: data.pushed,
    message: typeof data.message === "string" ? data.message : undefined,
    output: typeof data.output === "string" ? data.output : undefined,
  };
}
