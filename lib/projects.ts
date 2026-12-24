/**
 * Projects Module
 *
 * Projects are workspaces that contain sessions and dev server configurations.
 * Sessions inherit settings from their parent project.
 */

import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import {
  db,
  getDb,
  queries,
  type Project,
  type ProjectDevServer,
  type ProjectStartupCommand,
  type ProjectRepository,
  type Session,
  type DevServerType,
} from "./db";
import { resolveModelForAgent, isSafeModel } from "./model-catalog";
import type { AgentType } from "./providers";
import {
  baseName,
  expandHome,
  homeDir,
  isWindows,
  resolveBinary,
  stoaHomeDir,
} from "./platform";
import { normalizeCheckout } from "./worktree-conflict";

const execFileAsync = promisify(execFile);

/**
 * Parse the newline-separated service list emitted by
 * `docker compose config --services` into clean service names.
 * Splits on CRLF/LF and drops empty entries (no phantom "" service).
 */
export function parseDockerComposeServices(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface CreateProjectOptions {
  name: string;
  workingDirectory: string;
  agentType?: AgentType;
  defaultModel?: string;
  initialPrompt?: string;
  devServers?: CreateDevServerOptions[];
}

export interface CreateDevServerOptions {
  name: string;
  type: DevServerType;
  command: string;
  port?: number;
  portEnvVar?: string;
}

export interface DetectedDevServer {
  name: string;
  type: DevServerType;
  command: string;
  port?: number;
  portEnvVar?: string;
}

export interface CreateRepositoryOptions {
  name: string;
  path: string;
  isPrimary?: boolean;
}

export interface ProjectWithDevServers extends Project {
  devServers: ProjectDevServer[];
  /** #14b: per-project startup commands run on new-session boot. */
  startupCommands: ProjectStartupCommand[];
}

export interface ProjectWithRepositories extends ProjectWithDevServers {
  repositories: ProjectRepository[];
}

// Generate project ID
function generateProjectId(): string {
  return `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// Generate dev server config ID
function generateDevServerId(): string {
  return `pds_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// Generate repository config ID
function generateRepositoryId(): string {
  return `repo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/** A rejected default_model (fails isSafeModel). Thrown by create/update so the
 * API layer can map it to a 400 (bad input) instead of a generic 500. */
export class InvalidModelError extends Error {}

/**
 * Reject a default_model that isn't shell-safe BEFORE it is stored. A free-text
 * agent (Hermes) forwards its model verbatim into the POSIX tmux `-m <model>`
 * launch; the downstream shell-quoting is the primary defense, and this is
 * belt-and-suspenders at the write boundary so a metacharacter value (`;`, `|`,
 * `$`, backticks, quotes…) never even persists. Static-agent models are already
 * catalog-clamped by resolveModelForAgent, so this only bites a malicious
 * free-text value.
 */
function assertSafeDefaultModel(model: string): void {
  if (model && !isSafeModel(model)) {
    throw new InvalidModelError(
      `Invalid default model "${model}" — only letters, digits, and . _ - / : are allowed`
    );
  }
}

/**
 * Create a new project
 */
export function createProject(
  opts: CreateProjectOptions
): ProjectWithRepositories {
  const id = generateProjectId();

  // Get next sort order
  const projects = queries.getAllProjects(db).all() as Project[];
  const maxOrder = projects.reduce((max, p) => Math.max(max, p.sort_order), 0);

  const resolvedModel = resolveModelForAgent(
    opts.agentType || "claude",
    opts.defaultModel
  );
  assertSafeDefaultModel(resolvedModel);

  queries
    .createProject(db)
    .run(
      id,
      opts.name,
      canonicalFolderPath(opts.workingDirectory),
      opts.agentType || "claude",
      resolvedModel,
      opts.initialPrompt || null,
      maxOrder + 1
    );

  // Create dev server configs if provided
  const devServers: ProjectDevServer[] = [];
  if (opts.devServers) {
    for (let i = 0; i < opts.devServers.length; i++) {
      const ds = opts.devServers[i];
      const dsId = generateDevServerId();
      queries
        .createProjectDevServer(db)
        .run(
          dsId,
          id,
          ds.name,
          ds.type,
          ds.command,
          ds.port || null,
          ds.portEnvVar || null,
          i
        );
      devServers.push({
        id: dsId,
        project_id: id,
        name: ds.name,
        type: ds.type,
        command: ds.command,
        port: ds.port || null,
        port_env_var: ds.portEnvVar || null,
        sort_order: i,
      });
    }
  }

  const project = queries.getProject(db).get(id) as Project;
  return {
    ...project,
    expanded: Boolean(project.expanded),
    devServers,
    startupCommands: [],
    repositories: [],
  };
}

/**
 * Get a project by ID
 */
export function getProject(id: string): Project | undefined {
  const project = queries.getProject(db).get(id) as Project | undefined;
  if (!project) return undefined;
  return {
    ...project,
    expanded: Boolean(project.expanded),
  };
}

/**
 * The folder key that decides "this folder already has a project".
 *
 * Deliberately NOT a SQLite UNIQUE constraint: "same folder" is a cross-platform
 * notion — a leading `~`, `\` versus `/`, a trailing slash and (on Windows) the
 * drive-letter case all name one directory, and the session sandbox compares
 * REALPATHS (`resolveRealSandboxedPath`), which SQL cannot express. A unique
 * index would look like a guarantee while missing every case that matters.
 *
 * `normalizeCheckout` is the same key the New Session dialog already uses to
 * derive a project from a typed directory (`lib/project-folder.ts`), so the
 * client's idea of "that folder" and the server's cannot drift apart.
 */
export function projectFolderKey(dir: string): string {
  return normalizeCheckout(dir, {
    homeDir: homeDir(),
    caseInsensitive: isWindows,
  });
}

/**
 * The folder a path REALLY is: `~` expanded, symlinks/junctions followed. For a
 * path that does not exist yet, the nearest existing ancestor is resolved and the
 * remainder re-attached, so the result always carries the canonical spelling of the
 * part of the path that is real. Preserves native case and separators — this is
 * what gets stored and shown; comparisons use `canonicalFolderId` below.
 *
 * Exported because the session routes need the SAME canonicalization: a project
 * row's root and the session's stored cwd must be spelled identically, or the
 * project-bound sandbox check diverges from the folder that was registered.
 */
export function canonicalFolderPath(dir: string): string {
  const expanded = expandHome(dir);
  if (!expanded.trim()) return expanded;
  try {
    return fs.realpathSync(expanded);
  } catch {
    // The leaf may simply not exist yet. Resolve the nearest EXISTING ancestor
    // and re-attach the remainder — falling back to the whole lexical string would
    // hand comparisons an unalias'd spelling on macOS (/var vs /private/var) and
    // let a not-yet-created folder under ~/.stoa slip past the refusal rules.
    const missing: string[] = [];
    let parent = expanded;
    for (;;) {
      const next = path.dirname(parent);
      if (next === parent) return expanded;
      missing.unshift(path.basename(parent));
      parent = next;
      try {
        return path.join(fs.realpathSync(parent), ...missing);
      } catch {
        // keep walking up
      }
    }
  }
}

/**
 * A folder's comparison identity: canonical path, then lexical normalization
 * (separators, trailing slash, and case on Windows).
 *
 * The sandbox authorizes by REALPATH (`resolveRealSandboxedWritePath`
 * canonicalizes before it compares), so a purely lexical key cannot decide "same
 * folder": macOS exposes `/var` through `/private/var`, a checkout may be a
 * symlink, and Windows uses junctions. Each alias would otherwise mint its own
 * project row for one directory — the exact duplicate this feature exists to
 * prevent.
 */
function canonicalFolderId(dir: string): string {
  return projectFolderKey(canonicalFolderPath(dir));
}

/** SQLite stores booleans as integers; every read projects them back. */
function withBooleans(project: Project): Project {
  return {
    ...project,
    expanded: Boolean(project.expanded),
  };
}

/** The refusal rules, applied to one already-normalized folder id. */
function idIsRefused(id: string): boolean {
  if (!id) return true;
  // A volume root ("/", "C:") would make the project's workspace the entire
  // filesystem, so no folder beneath it could ever be refused. The drive form is
  // only a root on Windows — on POSIX a bare "C:" is an ordinary directory name.
  if (
    id === "/" ||
    (isWindows && (/^[a-z]:$/i.test(id) || /^\/\/[^/]+\/[^/]+$/.test(id)))
  )
    return true;
  // Compare CANONICAL home and Stoa-home here. The ids reaching this function are
  // realpath-resolved, and macOS exposes /var through /private/var — so comparing
  // them against an unresolved `~/.stoa` spelling silently stopped refusing
  // Stoa's own tree on that platform (caught by CI, invisible on Windows/Linux).
  if (id === canonicalFolderId(homeDir())) return true;
  // A custom STOA_HOME must not make the ordinary ~/.stoa tree registrable:
  // the sandbox protects BOTH locations, including the default worktrees/repo.
  for (const root of [path.join(homeDir(), ".stoa"), stoaHomeDir()]) {
    const stoa = canonicalFolderId(root);
    if (id === stoa || id.startsWith(stoa + "/")) return true;
  }
  return false;
}

/**
 * Folders that must never become projects.
 *
 * The home folder would make a project-bound session's sandbox home-wide, and
 * everything under `~/.stoa` is Stoa's own tree: `repo`, `logs`, `guardrails`,
 * and above all `worktrees`, where every Fleet / Dispatch / worker session lives.
 * Registering those would mint a junk project per session and turn the sidebar
 * into scratch noise, so such folders stay project-less exactly as today.
 *
 * Judged on BOTH spellings: `~/link -> ~/.stoa/worktrees/x` is harmless by its
 * lexical name and dangerous by its real one, so an alias that lands inside
 * Stoa's tree is refused too.
 */
export function isRegistrableFolder(dir: string): boolean {
  return (
    !idIsRefused(projectFolderKey(dir)) && !idIsRefused(canonicalFolderId(dir))
  );
}

export interface EnsureProjectOptions {
  /** The session's resolved folder; stored canonically when a row is created. */
  directory: string;
  /** Display label; defaults to the folder's own name. */
  name?: string;
  agentType?: AgentType;
  defaultModel?: string | null;
}

export interface EnsureProjectResult {
  project: Project;
  /** True only for the row this call inserted, so a failed request can undo it. */
  created: boolean;
}

/**
 * The project for `directory`, created on first use. Existing rows keep their
 * name and defaults. The deepest canonical containing folder wins, including
 * when another writer inserts a parent or child row between the first scan and
 * the IMMEDIATE transaction. Candidate path resolution is cached before that
 * transaction; a concurrently inserted/changed row is resolved during recheck.
 *
 * Returns null without writing for a blank, refused, missing, or non-directory
 * path. New rows store the canonical folder; legacy alias-spelled rows are not
 * rewritten (the realpath sandbox accepts either spelling).
 */
export function ensureProjectForDirectory(
  opts: EnsureProjectOptions
): EnsureProjectResult | null {
  if (!isRegistrableFolder(opts.directory)) return null;
  const target = canonicalFolderPath(opts.directory);
  const id = projectFolderKey(target);
  if (idIsRefused(id)) return null;
  try {
    if (!fs.statSync(target).isDirectory()) return null;
  } catch {
    return null;
  }
  const d = getDb();
  const canonicalRoots = new Map<string, string>();

  const findDeepest = (rows: Project[]): Project | null => {
    let best: Project | null = null;
    let bestLen = -1;
    for (const project of rows) {
      const cacheKey = `${project.id}\0${project.working_directory}`;
      let root = canonicalRoots.get(cacheKey);
      if (root === undefined) {
        root = canonicalFolderId(project.working_directory);
        canonicalRoots.set(cacheKey, root);
      }
      if (
        root &&
        (id === root || id.startsWith(root + "/")) &&
        root.length > bestLen
      ) {
        best = project;
        bestLen = root.length;
      }
    }
    return best;
  };

  const existing = findDeepest(queries.getAllProjects(d).all() as Project[]);
  if (existing) {
    return { project: withBooleans(existing), created: false };
  }

  const name = (opts.name ?? "").trim() || baseName(target) || target;
  const tx = d.transaction((): EnsureProjectResult | null => {
    const fresh = findDeepest(queries.getAllProjects(d).all() as Project[]);
    if (fresh) return { project: withBooleans(fresh), created: false };
    const created = createProject({
      name,
      workingDirectory: target,
      agentType: opts.agentType,
      defaultModel: opts.defaultModel ?? undefined,
    });
    const project = getProject(created.id);
    return project ? { project, created: true } : null;
  });
  return tx.immediate();
}

/** Roll back an unused auto-registration without ever deleting a claimed row. */
export function deleteUnusedAutoProject(id: string): boolean {
  const d = getDb();
  const tx = d.transaction((): boolean => {
    const claimed = d
      .prepare("SELECT 1 FROM sessions WHERE project_id = ? LIMIT 1")
      .get(id);
    if (claimed) return false;
    return queries.deleteProject(d).run(id).changes > 0;
  });
  return tx.immediate();
}

/**
 * Get a project with its dev server configurations
 */
export function getProjectWithDevServers(
  id: string
): ProjectWithRepositories | undefined {
  const project = getProject(id);
  if (!project) return undefined;

  const devServers = queries
    .getProjectDevServers(db)
    .all(id) as ProjectDevServer[];
  const startupCommands = queries
    .getProjectStartupCommands(db)
    .all(id) as ProjectStartupCommand[];
  const rawRepos = queries.getProjectRepositories(db).all(id) as (Omit<
    ProjectRepository,
    "is_primary"
  > & { is_primary: number })[];
  const repositories = rawRepos.map((r) => ({
    ...r,
    is_primary: Boolean(r.is_primary),
  }));
  return {
    ...project,
    devServers,
    startupCommands,
    repositories,
  };
}

/**
 * Get all projects (sorted by sort_order)
 */
export function getAllProjects(): Project[] {
  const projects = queries.getAllProjects(db).all() as Project[];
  return projects.map((p) => ({
    ...p,
    expanded: Boolean(p.expanded),
  }));
}

/**
 * Get all projects with their dev server configurations
 */
export function getAllProjectsWithDevServers(): ProjectWithRepositories[] {
  const projects = getAllProjects();
  return projects.map((p) => {
    const devServers = queries
      .getProjectDevServers(db)
      .all(p.id) as ProjectDevServer[];
    const startupCommands = queries
      .getProjectStartupCommands(db)
      .all(p.id) as ProjectStartupCommand[];
    const rawRepos = queries.getProjectRepositories(db).all(p.id) as (Omit<
      ProjectRepository,
      "is_primary"
    > & {
      is_primary: number;
    })[];
    const repositories = rawRepos.map((r) => ({
      ...r,
      is_primary: Boolean(r.is_primary),
    }));
    return {
      ...p,
      devServers,
      startupCommands,
      repositories,
    };
  });
}

/**
 * Update a project's settings
 */
export function updateProject(
  id: string,
  updates: Partial<
    Pick<
      Project,
      | "name"
      | "working_directory"
      | "agent_type"
      | "default_model"
      | "initial_prompt"
      | "verify_command"
    >
  >
): Project | undefined {
  const project = getProject(id);
  if (!project) return undefined;
  const agentType = updates.agent_type ?? project.agent_type;

  const resolvedModel = resolveModelForAgent(
    agentType,
    updates.default_model ?? project.default_model
  );
  assertSafeDefaultModel(resolvedModel);

  queries
    .updateProject(db)
    .run(
      updates.name ?? project.name,
      updates.working_directory !== undefined
        ? canonicalFolderPath(updates.working_directory)
        : project.working_directory,
      agentType,
      resolvedModel,
      updates.initial_prompt !== undefined
        ? updates.initial_prompt
        : project.initial_prompt,
      id
    );

  // #19: the verify command is validated (parseVerifySteps) at the API layer
  // before it reaches here; an explicit null clears it (badge disabled).
  if (updates.verify_command !== undefined) {
    queries.updateProjectVerifyCommand(db).run(updates.verify_command, id);
  }

  return getProject(id);
}

/**
 * Toggle project expanded state
 */
export function toggleProjectExpanded(id: string, expanded: boolean): void {
  queries.updateProjectExpanded(db).run(expanded ? 1 : 0, id);
}

/**
 * Delete a project (its sessions become unfiled)
 */
export function deleteProject(id: string): boolean {
  const project = getProject(id);
  if (!project) return false;

  // Keep the sessions as unfiled rows; no placeholder project is needed.
  const sessions = queries.getSessionsByProject(db).all(id) as Session[];
  for (const session of sessions) {
    queries.updateSessionProject(db).run(null, session.id);
  }

  // Delete dev server instances
  queries.deleteDevServersByProject(db).run(id);

  // Delete dev server configs (templates)
  queries.deleteProjectDevServers(db).run(id);

  // Delete project
  queries.deleteProject(db).run(id);
  return true;
}

/**
 * Get sessions for a project
 */
export function getProjectSessions(projectId: string): Session[] {
  return queries.getSessionsByProject(db).all(projectId) as Session[];
}

/**
 * Move a session to a project
 */
export function moveSessionToProject(
  sessionId: string,
  projectId: string
): void {
  queries.updateSessionProject(db).run(projectId, sessionId);
}

/**
 * Add a dev server configuration to a project
 */
export function addProjectDevServer(
  projectId: string,
  opts: CreateDevServerOptions
): ProjectDevServer {
  const id = generateDevServerId();

  // Get next sort order
  const existing = queries
    .getProjectDevServers(db)
    .all(projectId) as ProjectDevServer[];
  const maxOrder = existing.reduce(
    (max, ds) => Math.max(max, ds.sort_order),
    -1
  );

  queries
    .createProjectDevServer(db)
    .run(
      id,
      projectId,
      opts.name,
      opts.type,
      opts.command,
      opts.port || null,
      opts.portEnvVar || null,
      maxOrder + 1
    );

  return queries.getProjectDevServer(db).get(id) as ProjectDevServer;
}

/**
 * Update a dev server configuration
 */
export function updateProjectDevServer(
  id: string,
  updates: Partial<CreateDevServerOptions & { sortOrder?: number }>
): ProjectDevServer | undefined {
  const existing = queries.getProjectDevServer(db).get(id) as
    ProjectDevServer | undefined;
  if (!existing) return undefined;

  queries
    .updateProjectDevServer(db)
    .run(
      updates.name ?? existing.name,
      updates.type ?? existing.type,
      updates.command ?? existing.command,
      updates.port ?? existing.port,
      updates.portEnvVar ?? existing.port_env_var,
      updates.sortOrder ?? existing.sort_order,
      id
    );

  return queries.getProjectDevServer(db).get(id) as ProjectDevServer;
}

/**
 * Delete a dev server configuration
 */
export function deleteProjectDevServer(id: string): void {
  queries.deleteProjectDevServer(db).run(id);
}

// Generate startup command config ID (#14b)
function generateStartupCommandId(): string {
  return `psc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Add a startup command to a project (#14b). The route validates the command
 * with tokenizeCommand before calling this, so only argv-safe commands land.
 */
export function addProjectStartupCommand(
  projectId: string,
  opts: { name: string; command: string }
): ProjectStartupCommand {
  const id = generateStartupCommandId();
  const existing = queries
    .getProjectStartupCommands(db)
    .all(projectId) as ProjectStartupCommand[];
  const maxOrder = existing.reduce((max, c) => Math.max(max, c.sort_order), -1);

  queries
    .createProjectStartupCommand(db)
    .run(id, projectId, opts.name, opts.command, maxOrder + 1);

  return queries.getProjectStartupCommand(db).get(id) as ProjectStartupCommand;
}

/**
 * Update a startup command (#14b)
 */
export function updateProjectStartupCommand(
  id: string,
  updates: Partial<{ name: string; command: string; sortOrder: number }>
): ProjectStartupCommand | undefined {
  const existing = queries.getProjectStartupCommand(db).get(id) as
    ProjectStartupCommand | undefined;
  if (!existing) return undefined;

  queries
    .updateProjectStartupCommand(db)
    .run(
      updates.name ?? existing.name,
      updates.command ?? existing.command,
      updates.sortOrder ?? existing.sort_order,
      id
    );

  return queries.getProjectStartupCommand(db).get(id) as ProjectStartupCommand;
}

/**
 * Delete a startup command (#14b)
 */
export function deleteProjectStartupCommand(id: string): void {
  queries.deleteProjectStartupCommand(db).run(id);
}

/**
 * Detect available npm scripts from package.json
 */
export async function detectNpmScripts(
  workingDir: string
): Promise<DetectedDevServer[]> {
  const expandedDir = expandHome(workingDir);
  const packageJsonPath = path.join(expandedDir, "package.json");

  if (!fs.existsSync(packageJsonPath)) return [];

  try {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    const scripts = packageJson.scripts || {};
    const detected: DetectedDevServer[] = [];

    // Common dev server scripts to look for
    const devScripts = [
      "dev",
      "start",
      "serve",
      "develop",
      "preview",
      "start:dev",
    ];

    for (const script of devScripts) {
      if (scripts[script]) {
        const scriptContent: string = scripts[script];

        // Try to detect port from script
        let port: number | undefined;
        const portMatch = scriptContent.match(/(?:port|PORT)[=\s]+(\d+)/i);
        if (portMatch) {
          port = parseInt(portMatch[1], 10);
        }

        // Detect port env var from common patterns
        let portEnvVar: string | undefined;
        if (
          scriptContent.includes("$PORT") ||
          scriptContent.includes("${PORT}")
        ) {
          portEnvVar = "PORT";
        }

        detected.push({
          name: `npm run ${script}`,
          type: "node",
          command: `npm run ${script}`,
          port,
          portEnvVar,
        });
      }
    }

    return detected;
  } catch {
    return [];
  }
}

/**
 * Detect Docker Compose services
 */
export async function detectDockerServices(
  workingDir: string
): Promise<DetectedDevServer[]> {
  const expandedDir = expandHome(workingDir);
  const composeFiles = [
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.yml",
    "compose.yaml",
  ];

  for (const file of composeFiles) {
    const composePath = path.join(expandedDir, file);
    if (fs.existsSync(composePath)) {
      try {
        // execFile (no shell) with an argv array: cmd.exe mangles
        // `2>/dev/null || echo ""`, contaminating stdout with a phantom "".
        // The surrounding try/catch already returns [] on failure, so the
        // shell `|| echo ""` fallback is unnecessary.
        const { stdout } = await execFileAsync(
          resolveBinary("docker") || "docker",
          ["compose", "-f", file, "config", "--services"],
          { cwd: expandedDir, windowsHide: isWindows }
        );
        const services = parseDockerComposeServices(stdout);

        return services.map((service) => ({
          name: service,
          type: "docker" as const,
          command: service,
        }));
      } catch {
        // Docker not available or compose file invalid
      }
    }
  }

  return [];
}

/**
 * Detect all available dev servers in a directory
 */
export async function detectDevServers(
  workingDir: string
): Promise<DetectedDevServer[]> {
  const [npmScripts, dockerServices] = await Promise.all([
    detectNpmScripts(workingDir),
    detectDockerServices(workingDir),
  ]);

  return [...npmScripts, ...dockerServices];
}

/**
 * Validate a working directory exists
 */
export function validateWorkingDirectory(dir: string): boolean {
  const expandedDir = expandHome(dir);
  try {
    return fs.existsSync(expandedDir) && fs.statSync(expandedDir).isDirectory();
  } catch {
    return false;
  }
}

// ============= Repository Management =============

/**
 * Get repositories for a project
 */
export function getProjectRepositories(projectId: string): ProjectRepository[] {
  const rawRepos = queries.getProjectRepositories(db).all(projectId) as (Omit<
    ProjectRepository,
    "is_primary"
  > & {
    is_primary: number;
  })[];
  return rawRepos.map((r) => ({
    ...r,
    is_primary: Boolean(r.is_primary),
  }));
}

/**
 * Add a repository to a project
 */
export function addProjectRepository(
  projectId: string,
  opts: CreateRepositoryOptions
): ProjectRepository {
  const id = generateRepositoryId();

  // Get next sort order
  const existing = getProjectRepositories(projectId);
  const maxOrder = existing.reduce(
    (max, repo) => Math.max(max, repo.sort_order),
    -1
  );

  // If this is the first repository or marked as primary, ensure no other is primary
  const isPrimary = opts.isPrimary || existing.length === 0;
  if (isPrimary) {
    // Clear primary flag from other repositories
    for (const repo of existing) {
      if (repo.is_primary) {
        queries
          .updateProjectRepository(db)
          .run(repo.name, repo.path, 0, repo.sort_order, repo.id);
      }
    }
  }

  queries
    .createProjectRepository(db)
    .run(id, projectId, opts.name, opts.path, isPrimary ? 1 : 0, maxOrder + 1);

  const raw = queries.getProjectRepository(db).get(id) as Omit<
    ProjectRepository,
    "is_primary"
  > & { is_primary: number };
  return {
    ...raw,
    is_primary: Boolean(raw.is_primary),
  };
}

/**
 * Update a repository
 */
export function updateProjectRepository(
  id: string,
  updates: Partial<CreateRepositoryOptions & { sortOrder?: number }>
): ProjectRepository | undefined {
  const raw = queries.getProjectRepository(db).get(id) as
    | (Omit<ProjectRepository, "is_primary"> & { is_primary: number })
    | undefined;
  if (!raw) return undefined;

  const existing = {
    ...raw,
    is_primary: Boolean(raw.is_primary),
  };

  // If setting as primary, clear other primaries
  const newIsPrimary =
    updates.isPrimary !== undefined ? updates.isPrimary : existing.is_primary;
  if (newIsPrimary && !existing.is_primary) {
    const allRepos = getProjectRepositories(existing.project_id);
    for (const repo of allRepos) {
      if (repo.is_primary && repo.id !== id) {
        queries
          .updateProjectRepository(db)
          .run(repo.name, repo.path, 0, repo.sort_order, repo.id);
      }
    }
  }

  queries
    .updateProjectRepository(db)
    .run(
      updates.name ?? existing.name,
      updates.path ?? existing.path,
      newIsPrimary ? 1 : 0,
      updates.sortOrder ?? existing.sort_order,
      id
    );

  const updatedRaw = queries.getProjectRepository(db).get(id) as Omit<
    ProjectRepository,
    "is_primary"
  > & { is_primary: number };
  return {
    ...updatedRaw,
    is_primary: Boolean(updatedRaw.is_primary),
  };
}

/**
 * Delete a repository
 */
export function deleteProjectRepository(id: string): void {
  queries.deleteProjectRepository(db).run(id);
}
