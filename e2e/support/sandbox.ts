import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { ApiClient, SessionRecord } from "./api";
import {
  createTempGitRepo,
  type GitRunnerOptions,
  type TempGitRepo,
} from "./git";
import { recordPendingSandboxRoot } from "./pending-roots";

export interface SandboxPaths {
  homeDir: string;
  stoaHome: string;
  dbPath: string;
}

/**
 * Per-test isolated filesystem + resource tracker. Every repo, canary file and
 * symlink/junction lives under one fresh temp directory in os.tmpdir(). Cleanup
 * kills only tracked sessions (and name-tagged sessions in this isolated server
 * DB), reclaims removable Stoa-owned orphan worktrees via the API, removes
 * tracked projects, and finally deletes only this sandbox's own temp root.
 */
export class TestSandbox {
  readonly rootDir: string;
  readonly tag: string;
  readonly gitOptions: GitRunnerOptions;
  readonly trackedSessionIds = new Set<string>();
  readonly trackedProjectIds = new Set<string>();
  private projectSeq = 0;
  private sessionSeq = 0;

  constructor(
    readonly api: ApiClient,
    readonly serverPaths: SandboxPaths
  ) {
    this.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-e2e-test-"));
    this.tag = `e2e${randomBytes(3).toString("hex")}`;
    const hooksDir = path.join(this.rootDir, "empty-hooks");
    const globalConfigPath = path.join(this.rootDir, "empty.gitconfig");
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(globalConfigPath, "");
    this.gitOptions = { hooksDir, globalConfigPath };
  }

  noteSessionCreated(session: SessionRecord): void {
    this.trackedSessionIds.add(session.id);
  }

  uniqueName(label: string): string {
    this.sessionSeq += 1;
    return `${this.tag}-${label}-${this.sessionSeq}`;
  }

  makeDir(relative: string): string {
    const dir = path.resolve(this.rootDir, relative);
    if (!dir.startsWith(this.rootDir + path.sep) && dir !== this.rootDir) {
      throw new Error(`Refusing to create directory outside sandbox: ${dir}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  writeFile(relative: string, content: string): string {
    const filePath = path.resolve(this.rootDir, relative);
    if (!filePath.startsWith(this.rootDir + path.sep)) {
      throw new Error(`Refusing to write file outside sandbox: ${filePath}`);
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    return filePath;
  }

  newGitRepo(name: string): TempGitRepo {
    return createTempGitRepo(
      path.join(this.rootDir, "repos"),
      name,
      this.gitOptions
    );
  }

  async createProject(name: string, directory: string) {
    this.projectSeq += 1;
    const project = await this.api.createProject(
      `${this.tag}-proj-${name}-${this.projectSeq}`,
      directory
    );
    this.trackedProjectIds.add(project.id);
    return project;
  }

  async createShellSession(options: {
    name?: string;
    workingDirectory: string;
    projectId?: string | null;
    useWorktree?: boolean;
    featureName?: string;
    baseBranch?: string;
    existingWorktreePath?: string;
  }): Promise<SessionRecord> {
    const session = await this.api.createShellSession({
      ...options,
      name: options.name || this.uniqueName("sess"),
    });
    this.trackedSessionIds.add(session.id);
    return session;
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    ms: number
  ): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async cleanup(): Promise<void> {
    // 1. Kill PTYs and delete session rows for every session this sandbox created
    // (plus a name sweep inside the isolated DB for any session created via raw
    // API or dialog without a known ID).
    const sessions =
      (await this.withTimeout(this.api.listSessions(), 10_000)) ?? [];
    const toDelete = sessions.filter(
      (s) =>
        this.trackedSessionIds.has(s.id) || s.name.startsWith(`${this.tag}-`)
    );
    await Promise.all(
      toDelete.map((s) =>
        this.withTimeout(this.api.deleteSession(s.id), 15_000)
      )
    );

    // 2. Best-effort removal of clean, Stoa-owned orphan worktrees created by
    // our sessions via the guarded reclaim API (dirty/unsafe ones are simply
    // left for the per-run temp HOME teardown after server shutdown).
    const worktrees =
      (await this.withTimeout(this.api.listWorktrees(), 10_000)) ?? [];
    const worktreesRoot = path.join(
      this.serverPaths.homeDir,
      ".stoa",
      "worktrees"
    );
    for (const wt of worktrees) {
      const insideWorktrees = path
        .resolve(wt.path)
        .startsWith(path.resolve(worktreesRoot) + path.sep);
      if (!insideWorktrees) continue;
      await this.withTimeout(
        this.api.deleteWorktreeRaw({
          path: wt.path,
          confirm: true,
          confirmation: wt.path,
        }),
        8_000
      );
    }

    // 3. Remove project grouping rows for projects this sandbox registered.
    for (const projectId of this.trackedProjectIds) {
      await this.withTimeout(this.api.deleteProject(projectId), 8_000);
    }

    // 4. Delete the per-test temp root (only our own os.tmpdir child).
    const resolvedRoot = path.resolve(this.rootDir);
    const safeRoot =
      path.dirname(resolvedRoot) === path.resolve(os.tmpdir()) &&
      path.basename(resolvedRoot).startsWith("stoa-e2e-test-");
    if (!safeRoot) {
      throw new Error(`Refusing to remove non-sandbox path: ${resolvedRoot}`);
    }
    try {
      fs.rmSync(resolvedRoot, {
        recursive: true,
        force: true,
        maxRetries: 12,
        retryDelay: 250,
      });
    } catch {
      // Handled by exact-path deferred retry below.
    }
    // PTY child handles can lag behind session DELETE on Windows: defer ONLY
    // this exact rootDir to worker/runner exit retries (never a temp sweep).
    if (fs.existsSync(resolvedRoot)) {
      recordPendingSandboxRoot(resolvedRoot);
    }
  }
}
