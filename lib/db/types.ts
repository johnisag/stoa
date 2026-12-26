import type { AgentType } from "../providers";

/** Rendered-screen lifecycle status persisted as last-known session state. */
export type SessionStatus = "idle" | "running" | "waiting" | "error" | "dead";

/** Launch permission tier: prompt (default), sandboxed-auto, or full-bypass. */
export type SessionApprovalMode = "prompt" | "sandboxed-auto" | "full-bypass";

/**
 * An interactive user session. Deliberately contains NO role/conductor/worker/
 * fleet/MCP/cost/verify/group/workspace/launch-profile/orchestration fields.
 * `working_directory` is the exact requested launch cwd and is never rewritten
 * by project grouping. `current_directory` is optional observed live cwd.
 */
export interface Session {
  id: string;
  name: string;
  tmux_name: string | null;
  created_at: string;
  updated_at: string;
  status: SessionStatus;
  working_directory: string;
  current_directory: string | null;
  project_id: string | null;
  worktree_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  parent_session_id: string | null;
  claude_session_id: string | null;
  model: string | null;
  agent_type: AgentType;
  /** SQLite 0/1 flag (coerce with Boolean()). Always 0 for task-created rows. */
  auto_approve: boolean;
  /** 'prompt' by default; forced to 'prompt' for task-created rows. */
  approval_mode: SessionApprovalMode;
  settings_file: string | null;
  /** JSON-encoded structured launch options (resume/fork/seed delivery, etc.). */
  launch_options_json: string | null;
  /** Provenance id of the task occurrence that created this session, if any. */
  task_occurrence_id: string | null;
}

/** A registered project folder (grouping only; canonical folder in `directory`). */
export interface Project {
  id: string;
  name: string;
  directory: string;
  created_at: string;
  updated_at: string;
}

/** A first-class Git worktree record (`owned` is a SQLite 0/1 integer). */
export interface Worktree {
  id: string;
  project_id: string | null;
  repository_path: string;
  path: string;
  branch_name: string | null;
  base_branch: string | null;
  owned: number;
  created_at: string;
  updated_at: string;
}
