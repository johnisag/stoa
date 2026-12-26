/**
 * Canonical in-process session creation service.
 *
 * - `createSession` backs POST /api/sessions (ordinary interactive agents/shell).
 * - `createTaskSession` backs Durable Tasks `create_session` (see
 *   lib/schedule-targets.ts): always `auto_approve = 0` / `approval_mode =
 *   'prompt'`, `task_occurrence_id` provenance, one IMMEDIATE transaction that
 *   adopts an existing row for the occurrence rather than spawning a duplicate,
 *   and exact-once initial prompt delivery via `enqueuePromptIdempotent`
 *   keyed by `occurrenceId`.
 */

import { realpathSync, statSync } from "fs";
import { randomUUID } from "crypto";
import {
  getDb,
  queries,
  type Session,
  type SessionApprovalMode,
} from "@/lib/db";
import {
  canonicalFolderPath,
  ensureProjectForDirectory,
  getAllProjects,
  getProject,
  isRegistrableFolder,
  type Project,
} from "@/lib/projects";
import {
  dialogAutoApprove,
  isValidAgentType,
  type AgentType,
} from "@/lib/providers";
import { getProviderDefinition, sessionKey } from "@/lib/providers/registry";
import { isSafeModel, resolveModelForAgent } from "@/lib/model-catalog";
import {
  createWorktree as createGitWorktree,
  getMainRepoPath,
  getWorktreeRecordByPath,
  listWorktrees,
  normalizeWorktreePath,
  upsertWorktreeRecord,
} from "@/lib/worktrees";
import { claudeSettingsDir, resolveSettingsFile } from "@/lib/claude-settings";
import {
  isDefaultSettingsFile,
  isValidSettingsFileName,
} from "@/lib/settings-file";
import {
  resolveRealSandboxedPath,
  sanitizeSessionName,
} from "@/lib/api-security";
import { expandHome, homeDir } from "@/lib/platform";
import { composeLaunchPrompt } from "@/lib/prompt-compose";
import { enqueuePromptIdempotent } from "@/lib/prompt-queue";

export const INITIAL_PROMPT_MAX_LENGTH = 100_000;
export const TASK_PROMPT_MAX_LENGTH = 20_000;

export class SessionCreateError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400
  ) {
    super(message);
    this.name = "SessionCreateError";
  }
}

export interface CreateTaskSessionInput {
  projectId: string;
  agentType: string;
  model?: string | null;
  prompt: string;
  occurrenceId: string;
}

export interface CreateSessionInput {
  name?: string | null;
  workingDirectory?: string | null;
  agentType?: string | null;
  model?: string | null;
  autoApprove?: boolean | null;
  settingsFile?: unknown;
  projectId?: string | null;
  initialPrompt?: string | null;
  useWorktree?: boolean | null;
  featureName?: string | null;
  baseBranch?: string | null;
  existingWorktreePath?: unknown;
  claudeSessionId?: string | null;
}

export interface CreateSessionResult {
  session: Session;
  /** Initial prompt for launch argv (providers with initialPromptFlag only).
   * Queue-delivered prompts are enqueued here and omitted so delivery is once. */
  initialPrompt?: string;
}

function inImmediateTransaction<T>(
  db: ReturnType<typeof getDb>,
  fn: () => T
): T {
  if (db.inTransaction) return fn();
  return db.transaction(fn).immediate();
}

function isDirectoryOnDisk(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function resolveStoredModel(
  agentType: AgentType,
  requestedModel: string | null | undefined
): string | null {
  const def = getProviderDefinition(agentType);
  if (!def.modelFlag) {
    if (typeof requestedModel === "string" && requestedModel.trim()) {
      throw new SessionCreateError(
        `Model is not supported for ${agentType}`,
        400
      );
    }
    return null;
  }
  if (requestedModel == null || requestedModel.trim() === "") {
    return resolveModelForAgent(agentType, null) || null;
  }
  const trimmed = requestedModel.trim();
  if (trimmed.startsWith("-") || !isSafeModel(trimmed)) {
    throw new SessionCreateError(`Invalid model: ${requestedModel}`, 400);
  }
  return resolveModelForAgent(agentType, trimmed) || null;
}

function resolveSettingsFilePath(
  agentType: AgentType,
  requested: unknown
): string | null {
  if (requested === undefined || requested === null) return null;
  if (typeof requested !== "string") {
    throw new SessionCreateError("settingsFile must be a string", 400);
  }
  const name = requested.trim();
  if (name === "" || isDefaultSettingsFile(name)) return null;
  if (agentType !== "claude") {
    throw new SessionCreateError(
      "settingsFile is only supported for Claude Code",
      400
    );
  }
  if (!isValidSettingsFileName(name)) {
    throw new SessionCreateError(
      "settingsFile must be a settings or config file name in the Claude config directory",
      400
    );
  }
  const filePath = resolveSettingsFile(name);
  if (!filePath) {
    throw new SessionCreateError(
      `Settings file not found in ${claudeSettingsDir()}: ${name}`,
      400
    );
  }
  return filePath;
}

function canonicalPathIdentity(candidate: string): string | null {
  try {
    return normalizeWorktreePath(realpathSync(expandHome(candidate)));
  } catch {
    return null;
  }
}

async function resolveExistingWorktreeAttach(
  input: unknown,
  repositoryRoot: string
): Promise<
  | { ok: true; path: string; branch: string | null; repositoryPath: string }
  | { ok: false; status: number; error: string }
> {
  if (typeof input !== "string" || !input.trim() || input.includes("\0")) {
    return {
      ok: false,
      status: 400,
      error: "existingWorktreePath must be a valid path",
    };
  }
  try {
    const candidatePath = expandHome(input);
    if (!isDirectoryOnDisk(candidatePath)) {
      return {
        ok: false,
        status: 400,
        error: `Worktree no longer exists: ${input}`,
      };
    }
    const candidateMainRepoPath = await getMainRepoPath(candidatePath);
    const selectedMainRepoPath = await getMainRepoPath(repositoryRoot);
    const candidateRepository = candidateMainRepoPath
      ? canonicalPathIdentity(candidateMainRepoPath)
      : null;
    const selectedRepository = selectedMainRepoPath
      ? canonicalPathIdentity(selectedMainRepoPath)
      : null;
    if (
      !candidateMainRepoPath ||
      !candidateRepository ||
      candidateRepository !== selectedRepository
    ) {
      return {
        ok: false,
        status: 403,
        error: "Worktree is not registered with this repository",
      };
    }
    const normalizedCandidate = canonicalPathIdentity(candidatePath);
    if (
      !normalizedCandidate ||
      normalizedCandidate === canonicalPathIdentity(candidateMainRepoPath)
    ) {
      return {
        ok: false,
        status: 400,
        error: "The main checkout cannot be attached as a worktree",
      };
    }
    const registered = (await listWorktrees(repositoryRoot)).find(
      (worktree) => canonicalPathIdentity(worktree.path) === normalizedCandidate
    );
    if (!registered) {
      return {
        ok: false,
        status: 403,
        error: "Worktree is not registered with this repository",
      };
    }
    return {
      ok: true,
      path: registered.path,
      branch: registered.branch || null,
      repositoryPath: candidateMainRepoPath,
    };
  } catch {
    return {
      ok: false,
      status: 400,
      error: "existingWorktreePath must be a valid path",
    };
  }
}

/** Default "Session N" display name with minimal read. */
function defaultSessionName(db: ReturnType<typeof getDb>): string {
  const rows = queries.getAllSessions(db).all() as Array<{ name: string }>;
  let max = 0;
  for (const r of rows) {
    const m = /^Session (\d+)$/.exec(r.name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `Session ${max + 1}`;
}

/** Ordinary interactive session creation for POST /api/sessions. */
export async function createSession(
  input: CreateSessionInput
): Promise<CreateSessionResult> {
  const rawAgentType = input.agentType ?? "claude";
  if (typeof rawAgentType !== "string" || !isValidAgentType(rawAgentType)) {
    throw new SessionCreateError("Invalid agentType", 400);
  }
  const agentType: AgentType = rawAgentType;
  const providerDef = getProviderDefinition(agentType);
  const db = getDb();
  const id = randomUUID();

  const rawProjectId =
    typeof input.projectId === "string" ? input.projectId.trim() : "";
  const projectId =
    rawProjectId && rawProjectId !== "uncategorized" ? rawProjectId : null;
  let scopedProject: Project | null = null;
  if (projectId) {
    scopedProject = getProject(projectId) ?? null;
    if (!scopedProject) {
      throw new SessionCreateError("Project not found", 400);
    }
  }

  const hasExistingWorktree =
    input.existingWorktreePath !== undefined &&
    input.existingWorktreePath !== null;
  const useWorktree = input.useWorktree === true || hasExistingWorktree;
  const featureName =
    typeof input.featureName === "string" ? input.featureName.trim() : "";
  if (useWorktree && !hasExistingWorktree && !featureName) {
    throw new SessionCreateError(
      "featureName is required to create a worktree",
      400
    );
  }

  let workingDirectoryInput: string;
  if (input.workingDirectory === undefined || input.workingDirectory === null) {
    workingDirectoryInput = scopedProject ? scopedProject.directory : "~";
  } else if (
    typeof input.workingDirectory !== "string" ||
    !input.workingDirectory.trim() ||
    input.workingDirectory.includes("\0")
  ) {
    throw new SessionCreateError("workingDirectory must be a valid path", 400);
  } else {
    workingDirectoryInput = input.workingDirectory;
  }

  const model = resolveStoredModel(agentType, input.model);

  if (
    input.initialPrompt !== undefined &&
    input.initialPrompt !== null &&
    typeof input.initialPrompt !== "string"
  ) {
    throw new SessionCreateError("initialPrompt must be a string", 400);
  }
  if (
    typeof input.initialPrompt === "string" &&
    input.initialPrompt.length > INITIAL_PROMPT_MAX_LENGTH
  ) {
    throw new SessionCreateError("initialPrompt exceeds maximum length", 400);
  }
  const sessionPrompt =
    typeof input.initialPrompt === "string" ? input.initialPrompt.trim() : "";
  if (sessionPrompt && agentType === "shell") {
    throw new SessionCreateError(
      "Plain shell sessions do not accept an initial prompt",
      400
    );
  }
  const settingsFile = resolveSettingsFilePath(agentType, input.settingsFile);

  const autoApprove = Boolean(
    input.autoApprove && dialogAutoApprove(agentType, true)
  );
  const approvalMode: SessionApprovalMode = autoApprove
    ? "full-bypass"
    : "prompt";

  let effectiveProject: Project | null = scopedProject;
  let sessionWorkingDirectory = "";
  let worktreePath: string | null = null;
  let branchName: string | null = null;
  let newWorktreeRowId: string | null = null;

  if (hasExistingWorktree) {
    const repositoryRoot = scopedProject
      ? scopedProject.directory
      : canonicalFolderPath(expandHome(workingDirectoryInput));
    const resolved = await resolveExistingWorktreeAttach(
      input.existingWorktreePath,
      repositoryRoot
    );
    if (!resolved.ok) {
      throw new SessionCreateError(resolved.error, resolved.status);
    }
    // Canonical `worktrees` upsert: new attach rows persist owned=0 and an
    // already-owned row is never downgraded (MAX(owned)).
    const wtRow = upsertWorktreeRecord(
      {
        path: resolved.path,
        repositoryPath: resolved.repositoryPath,
        projectId: effectiveProject?.id ?? null,
        branchName: resolved.branch,
        owned: false,
      },
      db
    );
    worktreePath = wtRow.path;
    newWorktreeRowId = wtRow.id;
    branchName = resolved.branch;
    sessionWorkingDirectory = wtRow.path;
  } else if (useWorktree) {
    const canonicalSource = canonicalFolderPath(
      expandHome(workingDirectoryInput)
    );
    if (scopedProject) {
      const check = await resolveRealSandboxedPath(workingDirectoryInput, [
        expandHome(scopedProject.directory),
      ]);
      if (!check.allowed) {
        throw new SessionCreateError(
          "workingDirectory is outside the project workspace",
          403
        );
      }
    } else if (isRegistrableFolder(canonicalSource) && agentType !== "shell") {
      if (!isDirectoryOnDisk(canonicalSource)) {
        throw new SessionCreateError(
          `workingDirectory does not exist: ${workingDirectoryInput}`,
          400
        );
      }
      const ensured = ensureProjectForDirectory({ directory: canonicalSource });
      if (ensured) effectiveProject = ensured.project;
    } else {
      const check = await resolveRealSandboxedPath(canonicalSource, [
        homeDir(),
        ...getAllProjects().map((p) => expandHome(p.directory)),
      ]);
      if (!check.allowed) {
        throw new SessionCreateError(
          "workingDirectory is outside your home folder and known projects",
          403
        );
      }
    }
    if (!isDirectoryOnDisk(canonicalSource)) {
      throw new SessionCreateError(
        `workingDirectory does not exist: ${workingDirectoryInput}`,
        400
      );
    }

    const requestedBaseBranch =
      typeof input.baseBranch === "string" && input.baseBranch.trim()
        ? input.baseBranch.trim()
        : "main";
    if (
      requestedBaseBranch.startsWith("-") ||
      requestedBaseBranch.includes("\0")
    ) {
      throw new SessionCreateError("Invalid baseBranch", 400);
    }
    try {
      const wt = await createGitWorktree({
        projectPath: canonicalSource,
        featureName,
        baseBranch: requestedBaseBranch,
        projectId: effectiveProject?.id ?? null,
        db,
      });
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      sessionWorkingDirectory = wt.worktreePath;
      newWorktreeRowId = wt.worktreeId ?? null;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      throw new SessionCreateError(
        `Failed to create worktree: ${message}`,
        400
      );
    }
  } else if (scopedProject) {
    const check = await resolveRealSandboxedPath(workingDirectoryInput, [
      expandHome(scopedProject.directory),
    ]);
    if (!check.allowed) {
      throw new SessionCreateError(
        "workingDirectory is outside the project workspace",
        403
      );
    }
    if (!isDirectoryOnDisk(check.resolved)) {
      throw new SessionCreateError(
        `workingDirectory is not a directory or does not exist: ${workingDirectoryInput}`,
        400
      );
    }
    sessionWorkingDirectory = check.resolved;
  } else {
    const target = canonicalFolderPath(expandHome(workingDirectoryInput));
    if (!isDirectoryOnDisk(target)) {
      throw new SessionCreateError(
        `workingDirectory does not exist or is not a directory: ${workingDirectoryInput}`,
        400
      );
    }
    if (agentType !== "shell" && isRegistrableFolder(target)) {
      const ensured = ensureProjectForDirectory({ directory: target });
      effectiveProject = ensured?.project ?? null;
      sessionWorkingDirectory = target;
    } else {
      const check = await resolveRealSandboxedPath(target, [
        homeDir(),
        ...getAllProjects().map((p) => expandHome(p.directory)),
      ]);
      if (!check.allowed) {
        throw new SessionCreateError(
          "workingDirectory is outside your home folder and known projects",
          403
        );
      }
      // Shell and non-registrable folders stay Unfiled (never project-bound).
      effectiveProject = null;
      sessionWorkingDirectory = target;
    }
  }

  const name =
    sanitizeSessionName(input.name) ||
    sanitizeSessionName(input.featureName) ||
    defaultSessionName(db);
  const tmuxName = sessionKey({ kind: "agent", provider: agentType, id });
  const effectiveProjectId = effectiveProject?.id ?? null;
  const claudeSessionId =
    typeof input.claudeSessionId === "string" &&
    input.claudeSessionId.trim() &&
    providerDef.supportsResume
      ? input.claudeSessionId.trim()
      : null;
  const wtPath = worktreePath;

  try {
    inImmediateTransaction(db, () => {
      let worktreeId: string | null = newWorktreeRowId;
      if (wtPath) {
        if (hasExistingWorktree) {
          const sessions = queries.getAllSessions(db).all() as Session[];
          const wtNorm = normalizeWorktreePath(wtPath);
          if (
            sessions.some(
              (s) =>
                (worktreeId && s.worktree_id === worktreeId) ||
                (s.worktree_path &&
                  normalizeWorktreePath(s.worktree_path) === wtNorm) ||
                (s.working_directory &&
                  normalizeWorktreePath(s.working_directory) === wtNorm)
            )
          ) {
            throw new SessionCreateError(
              "Worktree is already attached to another session",
              409
            );
          }
        }
        worktreeId =
          worktreeId ?? getWorktreeRecordByPath(wtPath, db)?.id ?? null;
      }

      queries.createSession(db).run(
        id,
        name,
        tmuxName,
        sessionWorkingDirectory,
        agentType,
        model,
        autoApprove ? 1 : 0,
        approvalMode,
        effectiveProjectId,
        worktreeId,
        wtPath,
        branchName,
        null, // parent_session_id
        claudeSessionId,
        settingsFile,
        null, // launch_options_json
        null // task_occurrence_id
      );
    });
  } catch (error) {
    if (error instanceof SessionCreateError) throw error;
    if (
      error instanceof Error &&
      /session deletion is in progress/i.test(error.message)
    ) {
      throw new SessionCreateError("Session deletion is in progress", 409);
    }
    throw error;
  }

  const session = queries.getSession(db).get(id) as Session;
  if (sessionPrompt) {
    const composed = composeLaunchPrompt({
      leadInstruction: wtPath
        ? `[Stoa] You are working inside a git worktree — make ALL file edits inside your current directory (its cwd), not the base checkout or any other branch.`
        : undefined,
      sessionPrompt,
      volatileSuffix: wtPath
        ? `[Stoa] Worktree: ${wtPath}${branchName ? ` · branch "${branchName}"` : ""}`
        : undefined,
    });
    if (composed) {
      if (providerDef.initialPromptFlag !== undefined) {
        return { session, initialPrompt: composed };
      }
      enqueuePromptIdempotent(session.id, composed, session.id);
    }
  }
  return { session };
}

/**
 * Canonical Durable Tasks `create_session` service.
 * Returns synchronously with the created (or already-linked) Session.
 */
export function createTaskSession(input: CreateTaskSessionInput): Session {
  if (typeof input.projectId !== "string" || !input.projectId.trim()) {
    throw new SessionCreateError("projectId is required", 400);
  }
  if (
    typeof input.occurrenceId !== "string" ||
    !input.occurrenceId.trim() ||
    input.occurrenceId.length > 200
  ) {
    throw new SessionCreateError("occurrenceId must be a valid id", 400);
  }
  const agentTypeStr =
    typeof input.agentType === "string" && input.agentType.trim()
      ? input.agentType
      : "claude";
  if (!isValidAgentType(agentTypeStr) || agentTypeStr === "shell") {
    throw new SessionCreateError(
      `Invalid task session agentType: ${agentTypeStr}`,
      400
    );
  }
  const agentType: AgentType = agentTypeStr;
  if (typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new SessionCreateError("prompt must be a non-empty string", 400);
  }
  if (input.prompt.length > TASK_PROMPT_MAX_LENGTH) {
    throw new SessionCreateError("prompt exceeds maximum length", 400);
  }

  const model = resolveStoredModel(agentType, input.model ?? null);
  const project = getProject(input.projectId);
  if (!project) {
    throw new SessionCreateError("Project not found", 400);
  }
  if (!isDirectoryOnDisk(project.directory)) {
    throw new SessionCreateError("Project folder does not exist", 400);
  }

  const db = getDb();
  const sessionId = inImmediateTransaction(db, () => {
    const existing = (
      queries
        .getSessionsByTaskOccurrence(db)
        .all(input.occurrenceId) as Session[]
    )[0];
    if (existing) return existing.id;

    const id = randomUUID();
    queries
      .createSession(db)
      .run(
        id,
        `Task ${agentType}`,
        sessionKey({ kind: "agent", provider: agentType, id }),
        project.directory,
        agentType,
        model,
        0,
        "prompt",
        project.id,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        input.occurrenceId
      );
    return id;
  });

  const session = queries.getSession(db).get(sessionId) as Session;
  enqueuePromptIdempotent(session.id, input.prompt, input.occurrenceId);
  return session;
}
