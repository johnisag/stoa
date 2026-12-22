/**
 * Workflow-run worker sessions (V3-05): exact server-owned launch identity.
 * The canonical workflow_worker profile + its sha256 verify against the session
 * row, and terminateWorkflowWorker kills ONLY the exact session whose stored
 * profile provably belongs to the given run — a missing session, an interactive
 * session, another run's worker, or a tampered profile is a NO-OP that never
 * touches the backend (direct regression for Architecture invariant 4).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { sessionKey } from "@/lib/providers/registry";

const state = vi.hoisted(() => ({
  db: null as unknown,
  killedKeys: [] as string[],
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    kill: async (key: string) => {
      state.killedKeys.push(key);
    },
    exists: async () => false,
  }),
  useContainer: undefined,
}));

import {
  workflowWorkerProfile,
  workflowWorkerProfileError,
  WORKFLOW_SESSION_ROLE,
} from "@/lib/pipeline/worker-sessions";
import { terminateWorkflowWorker } from "@/lib/orchestration";
import { queries, type Session } from "@/lib/db";

function db() {
  return state.db as InstanceType<typeof Database>;
}

interface WorkerRow {
  id: string;
  runId: string;
  stepId: string;
  task?: string;
  model?: string | null;
  worktreePath?: string | null;
}

function insertWorkflowWorker(row: WorkerRow): Session {
  const id = row.id;
  const task = row.task ?? "build the thing";
  const backendKey = sessionKey({ kind: "agent", provider: "claude", id });
  const model = row.model ?? null;
  const binding = workflowWorkerProfile({
    runId: row.runId,
    stepId: row.stepId,
    sessionId: id,
    backendKey,
    provider: "claude",
    model,
    approvalMode: "full-bypass",
    workingDirectory: "/repo",
    worktreePath: row.worktreePath ?? null,
    branchName: row.worktreePath ? "wf-branch" : null,
    baseBranch: row.worktreePath ? "main" : null,
    workerTask: task,
  });
  queries.createWorkerSession(db()).run(
    id,
    "wf worker",
    backendKey,
    "/repo",
    // A workflow worker NEVER references an interactive session.
    null,
    task,
    model,
    "sessions",
    "claude",
    "uncategorized",
    row.worktreePath ?? null,
    row.worktreePath ? "wf-branch" : null,
    row.worktreePath ? "main" : null,
    null, // fleet_ownership_key
    "full-bypass",
    binding.role,
    binding.profileJson,
    binding.profileHash
  );
  return queries.getSession(db()).get(id) as Session;
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM sessions;");
  state.killedKeys = [];
});

describe("workflowWorkerProfile", () => {
  it("builds the canonical v1 profile with a sha256 hash", () => {
    const binding = workflowWorkerProfile({
      runId: "run-1",
      stepId: "a",
      sessionId: "s1",
      backendKey: "claude-s1",
      provider: "claude",
      model: "sonnet",
      approvalMode: "full-bypass",
      workingDirectory: "/repo",
      worktreePath: null,
      branchName: null,
      baseBranch: null,
      workerTask: "do a",
    });
    expect(binding.role).toBe("workflow_worker");
    const profile = JSON.parse(binding.profileJson) as Record<string, unknown>;
    expect(profile.version).toBe(1);
    expect(profile.role).toBe("workflow_worker");
    expect(profile.workflowRunId).toBe("run-1");
    expect(profile.stepId).toBe("a");
    expect(profile.sessionId).toBe("s1");
    expect(profile.backendKey).toBe("claude-s1");
    expect(profile.provider).toBe("claude");
    expect(profile.model).toBe("sonnet");
    expect(profile.workingDirectory).toBe("/repo");
    // The prompt is hashed, never stored verbatim in the profile.
    expect(profile.workerTaskHash).toMatch(/^[0-9a-f]{64}$/);
    expect(binding.profileHash).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic: the same input rebuilds byte-identical JSON + hash.
    const again = workflowWorkerProfile({
      runId: "run-1",
      stepId: "a",
      sessionId: "s1",
      backendKey: "claude-s1",
      provider: "claude",
      model: "sonnet",
      approvalMode: "full-bypass",
      workingDirectory: "/repo",
      worktreePath: null,
      branchName: null,
      baseBranch: null,
      workerTask: "do a",
    });
    expect(again.profileJson).toBe(binding.profileJson);
    expect(again.profileHash).toBe(binding.profileHash);
  });
});

describe("workflowWorkerProfileError", () => {
  it("accepts the exact owning session", () => {
    const session = insertWorkflowWorker({
      id: "s1",
      runId: "run-1",
      stepId: "a",
    });
    expect(
      workflowWorkerProfileError(session, { runId: "run-1", sessionId: "s1" })
    ).toBeNull();
  });

  it("rejects a worker of ANOTHER run", () => {
    const session = insertWorkflowWorker({
      id: "s1",
      runId: "run-1",
      stepId: "a",
    });
    expect(
      workflowWorkerProfileError(session, { runId: "run-9", sessionId: "s1" })
    ).toMatch(/different run/);
  });

  it("rejects an interactive session (never a workflow worker)", () => {
    db()
      .prepare(
        `INSERT INTO sessions (id, name, tmux_name, working_directory, session_role)
         VALUES ('plain', 'plain', 'claude-plain', '/repo', 'interactive')`
      )
      .run();
    const session = queries.getSession(db()).get("plain") as Session;
    expect(
      workflowWorkerProfileError(session, {
        runId: "run-1",
        sessionId: "plain",
      })
    ).toMatch(/not a workflow worker/);
  });

  it("rejects a tampered profile or hash", () => {
    // Tampering is simulated by INSERT (the immutability trigger forbids any
    // UPDATE of launch fields): a row that LOOKS like a workflow worker but
    // whose stored hash does not match sha256 of its profile JSON.
    const binding = workflowWorkerProfile({
      runId: "run-1",
      stepId: "a",
      sessionId: "s1",
      backendKey: sessionKey({ kind: "agent", provider: "claude", id: "s1" }),
      provider: "claude",
      model: null,
      approvalMode: "full-bypass",
      workingDirectory: "/repo",
      worktreePath: null,
      branchName: null,
      baseBranch: null,
      workerTask: "build the thing",
    });
    queries.createWorkerSession(db()).run(
      "s1",
      "wf worker",
      sessionKey({ kind: "agent", provider: "claude", id: "s1" }),
      "/repo",
      null,
      "build the thing",
      null,
      "sessions",
      "claude",
      "uncategorized",
      null,
      null,
      null,
      null,
      "full-bypass",
      binding.role,
      binding.profileJson,
      "f".repeat(64) // stored hash ≠ sha256(profileJson) — tampered
    );
    const tampered = queries.getSession(db()).get("s1") as Session;
    expect(
      workflowWorkerProfileError(tampered, { runId: "run-1", sessionId: "s1" })
    ).toMatch(/does not match/);
  });

  it("rejects a missing session", () => {
    expect(
      workflowWorkerProfileError(undefined, { runId: "run-1", sessionId: "x" })
    ).toMatch(/missing/);
  });
});

describe("terminateWorkflowWorker", () => {
  it("kills the exact owning worker and records the final status", async () => {
    insertWorkflowWorker({ id: "s1", runId: "run-1", stepId: "a" });
    await terminateWorkflowWorker("s1", {
      runId: "run-1",
      cleanupWorktree: false,
      finalStatus: "failed",
    });
    expect(state.killedKeys).toEqual([
      sessionKey({ kind: "agent", provider: "claude", id: "s1" }),
    ]);
    const row = queries.getSession(db()).get("s1") as Session;
    expect(row.worker_status).toBe("failed");
  });

  it("is a no-op for a missing session (never touches the backend)", async () => {
    await terminateWorkflowWorker("ghost", {
      runId: "run-1",
      cleanupWorktree: true,
    });
    expect(state.killedKeys).toEqual([]);
  });

  it("is a no-op for an interactive session with the same id", async () => {
    db()
      .prepare(
        `INSERT INTO sessions (id, name, tmux_name, working_directory, session_role)
         VALUES ('plain', 'plain', 'claude-plain', '/repo', 'interactive')`
      )
      .run();
    await terminateWorkflowWorker("plain", {
      runId: "run-1",
      cleanupWorktree: true,
    });
    expect(state.killedKeys).toEqual([]);
    expect(
      (queries.getSession(db()).get("plain") as Session).worker_status ?? null
    ).toBeNull();
  });

  it("is a no-op for another run's worker (ambiguous/mismatched ownership)", async () => {
    insertWorkflowWorker({ id: "s2", runId: "run-A", stepId: "a" });
    await terminateWorkflowWorker("s2", {
      runId: "run-B",
      cleanupWorktree: true,
    });
    expect(state.killedKeys).toEqual([]);
  });

  it("is a no-op when the stored profile was tampered with", async () => {
    // Same INSERT-based tamper: hash mismatches the stored profile JSON, so the
    // ownership proof fails and the backend must never be touched.
    const binding = workflowWorkerProfile({
      runId: "run-1",
      stepId: "a",
      sessionId: "s3",
      backendKey: sessionKey({ kind: "agent", provider: "claude", id: "s3" }),
      provider: "claude",
      model: null,
      approvalMode: "full-bypass",
      workingDirectory: "/repo",
      worktreePath: null,
      branchName: null,
      baseBranch: null,
      workerTask: "build the thing",
    });
    queries.createWorkerSession(db()).run(
      "s3",
      "wf worker",
      sessionKey({ kind: "agent", provider: "claude", id: "s3" }),
      "/repo",
      null,
      "build the thing",
      null,
      "sessions",
      "claude",
      "uncategorized",
      null,
      null,
      null,
      null,
      "full-bypass",
      binding.role,
      binding.profileJson,
      "a".repeat(64) // tampered hash
    );
    await terminateWorkflowWorker("s3", {
      runId: "run-1",
      cleanupWorktree: true,
    });
    expect(state.killedKeys).toEqual([]);
  });

  it("defaults cleanupWorktree to false (keep) and finalStatus to failed", async () => {
    insertWorkflowWorker({ id: "s4", runId: "run-1", stepId: "b" });
    await terminateWorkflowWorker("s4", { runId: "run-1" });
    expect(state.killedKeys).toHaveLength(1);
    expect((queries.getSession(db()).get("s4") as Session).worker_status).toBe(
      "failed"
    );
  });

  it("the session row carries role workflow_worker with a verifiable profile", () => {
    const session = insertWorkflowWorker({
      id: "s5",
      runId: "run-1",
      stepId: "c",
    });
    expect(session.session_role).toBe(WORKFLOW_SESSION_ROLE);
    expect(session.conductor_session_id).toBeNull();
    expect(
      workflowWorkerProfileError(session, { runId: "run-1", sessionId: "s5" })
    ).toBeNull();
  });
});
