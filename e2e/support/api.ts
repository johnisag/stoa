import type { APIRequestContext, APIResponse } from "@playwright/test";

export interface ApiEnvelope<T = unknown> {
  status: number;
  ok: boolean;
  body: T | null;
  text: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  working_directory?: string;
  directory?: string;
}

export interface SessionRecord {
  id: string;
  name: string;
  tmux_name?: string | null;
  working_directory: string;
  project_id?: string | null;
  agent_type?: string;
  worktree_path?: string | null;
  branch_name?: string | null;
  base_branch?: string | null;
  [key: string]: unknown;
}

export interface WorktreeRow {
  path: string;
  branch: string;
  projectId: string;
  projectName: string;
  attached: boolean;
  sessionId: string | null;
  sessionName: string | null;
  dirty: boolean;
}

export interface GitFileEntry {
  path: string;
  status: string;
  staged: boolean;
  oldPath?: string;
}

export interface GitStatusPayload {
  branch: string;
  ahead: number;
  behind: number;
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
  baseWorktree?: {
    path: string;
    branch: string | null;
    count: number;
  } | null;
}

export interface FileNodeRecord {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: FileNodeRecord[];
}

async function toEnvelope(res: APIResponse): Promise<ApiEnvelope> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status(), ok: res.ok(), body, text };
}

/**
 * HTTP API client for test SETUP and ASSERTIONS only. Behavior specs drive the
 * browser UI; API helpers never substitute for clicking/typing in the page.
 */
export class ApiClient {
  constructor(
    private readonly request: APIRequestContext,
    readonly baseURL: string,
    private readonly onSessionCreated?: (session: SessionRecord) => void
  ) {}

  private url(path: string): string {
    return new URL(path, this.baseURL).toString();
  }

  async raw(
    method: "GET" | "POST" | "DELETE" | "PATCH",
    path: string,
    body?: unknown
  ): Promise<ApiEnvelope> {
    const res = await this.request.fetch(this.url(path), {
      method,
      data: body === undefined ? undefined : body,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      timeout: 60_000,
    });
    return toEnvelope(res);
  }

  private async mustJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<T> {
    const env = await this.raw(method, path, body);
    if (!env.ok) {
      throw new Error(
        `API ${method} ${path} failed (${env.status}): ${env.text.slice(0, 500)}`
      );
    }
    return env.body as T;
  }

  async createProject(name: string, directory: string): Promise<ProjectRecord> {
    const res = await this.mustJson<{ project: ProjectRecord }>(
      "POST",
      "/api/projects",
      { name, directory }
    );
    return res.project;
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const res = await this.mustJson<
      { projects?: ProjectRecord[] } | ProjectRecord[]
    >("GET", "/api/projects");
    return Array.isArray(res) ? res : (res.projects ?? []);
  }

  async deleteProject(id: string): Promise<void> {
    await this.raw("DELETE", `/api/projects/${encodeURIComponent(id)}`);
  }

  /**
   * Always creates a plain shell (`agentType: "shell"`) so a browser attaching
   * to the session can only spawn a platform shell, never an agent CLI binary.
   */
  async createShellSession(options: {
    name: string;
    workingDirectory: string;
    projectId?: string | null;
    useWorktree?: boolean;
    featureName?: string;
    baseBranch?: string;
    existingWorktreePath?: string;
  }): Promise<SessionRecord> {
    const res = await this.mustJson<{ session: SessionRecord }>(
      "POST",
      "/api/sessions",
      {
        name: options.name,
        workingDirectory: options.workingDirectory,
        agentType: "shell",
        projectId: options.projectId ?? undefined,
        useWorktree: options.useWorktree ?? false,
        featureName: options.featureName,
        baseBranch: options.baseBranch ?? "main",
        existingWorktreePath: options.existingWorktreePath,
      }
    );
    if (res.session.agent_type !== "shell") {
      throw new Error(
        `Expected shell session, got agent_type=${res.session.agent_type}`
      );
    }
    this.onSessionCreated?.(res.session);
    return res.session;
  }

  async createSessionRaw(body: Record<string, unknown>): Promise<ApiEnvelope> {
    const env = await this.raw("POST", "/api/sessions", body);
    const created = (env.body as { session?: SessionRecord } | null)?.session;
    if (env.ok && created) this.onSessionCreated?.(created);
    return env;
  }

  async listSessions(): Promise<SessionRecord[]> {
    const res = await this.mustJson<{ sessions: SessionRecord[] }>(
      "GET",
      "/api/sessions"
    );
    return res.sessions;
  }

  async deleteSession(id: string): Promise<void> {
    await this.raw("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
  }

  async readSessionScreen(
    id: string
  ): Promise<{ content: string; status?: string }> {
    return this.mustJson<{ content: string; status?: string }>(
      "POST",
      `/api/sessions/${encodeURIComponent(id)}/read`,
      { maxLines: 80 }
    );
  }

  async listWorktrees(): Promise<WorktreeRow[]> {
    const res = await this.mustJson<{ worktrees: WorktreeRow[] }>(
      "GET",
      "/api/worktrees"
    );
    return res.worktrees;
  }

  async deleteWorktreeRaw(body: unknown): Promise<ApiEnvelope> {
    return this.raw("DELETE", "/api/worktrees", body);
  }

  async gitStatus(path: string): Promise<GitStatusPayload> {
    return this.mustJson<GitStatusPayload>(
      "GET",
      `/api/git/status?path=${encodeURIComponent(path)}`
    );
  }

  async gitStatusRaw(path: string): Promise<ApiEnvelope> {
    return this.raw("GET", `/api/git/status?path=${encodeURIComponent(path)}`);
  }

  async gitFileDiff(
    repoPath: string,
    file: string,
    staged = false
  ): Promise<string> {
    const res = await this.mustJson<{ diff: string }>(
      "GET",
      `/api/git/status?path=${encodeURIComponent(
        repoPath
      )}&file=${encodeURIComponent(file)}&staged=${staged ? "true" : "false"}`
    );
    return res.diff;
  }

  async gitBranch(path: string): Promise<{
    branch: string | null;
    branches: string[];
    defaultBranch: string | null;
  }> {
    return this.mustJson(
      "GET",
      `/api/git/branch?path=${encodeURIComponent(path)}`
    );
  }

  async listFiles(
    path: string,
    options: { recursive?: boolean; depth?: number } = {}
  ): Promise<FileNodeRecord[]> {
    const params = new URLSearchParams({ path });
    if (options.recursive) params.set("recursive", "true");
    if (options.depth !== undefined) {
      params.set("depth", String(options.depth));
    }
    const res = await this.mustJson<{
      files: FileNodeRecord[];
      path: string;
    }>("GET", `/api/files?${params.toString()}`);
    return res.files;
  }

  async filesRaw(path: string, extraParams?: Record<string, string>) {
    const params = new URLSearchParams({ path, ...extraParams });
    return this.raw("GET", `/api/files?${params.toString()}`);
  }

  async fileContentRaw(path: string): Promise<ApiEnvelope> {
    return this.raw(
      "GET",
      `/api/files/content?path=${encodeURIComponent(path)}`
    );
  }

  async codeSearchRaw(
    root: string,
    query: string,
    extraParams?: Record<string, string>
  ): Promise<ApiEnvelope> {
    const params = new URLSearchParams({
      path: root,
      query,
      fixedStrings: "true",
      ...extraParams,
    });
    return this.raw("GET", `/api/code-search?${params.toString()}`);
  }
}
