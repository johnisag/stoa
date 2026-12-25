import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSchema } from "@/lib/db/schema";
import { getFleetSupervisorSnapshot } from "@/lib/fleet/supervisor";
import { recommendFleetSupervisorActions } from "@/lib/fleet/supervisor-rules";
import type { FleetSupervisorSnapshotState } from "@/lib/fleet/supervisor-types";

const RUN_ID = "supervisor-run";
const PLAN_HASH = "1".repeat(64);
const POLICY_HASH = "2".repeat(64);
const BASE_SHA = "a".repeat(40);

function insertTask(
  db: Database.Database,
  input: {
    id: string;
    order: number;
    status: string;
    providerState?: string;
    failureCode?: string | null;
    verificationStatus?: string | null;
    reviewStatus?: string | null;
    integrationState?: string;
  }
): void {
  db.prepare(
    `INSERT INTO fleet_tasks
     (id, fleet_run_id, title, description, status, task_type, sort_order,
      file_claims_json, priority, working_directory, base_branch, base_sha,
      head_sha, provider_state, provider_last_error, max_attempts,
      current_attempt, verification_status, review_status, integration_state,
      failure_code, fix_error)
     VALUES (?, ?, ?, ?, ?, 'implementation', ?, '[]', ?, '/repo', 'main',
      ?, ?, ?, 'TOP_SECRET_PROVIDER_ERROR', 3, 1, ?, ?, ?, ?,
      'TOP_SECRET_FIX_ERROR')`
  ).run(
    input.id,
    RUN_ID,
    `TOP_SECRET_TITLE_${input.id}`,
    `TOP_SECRET_DESCRIPTION_${input.id}`,
    input.status,
    input.order,
    input.order,
    BASE_SHA,
    String(input.order + 3)
      .repeat(40)
      .slice(0, 40),
    input.providerState ?? "ready",
    input.verificationStatus ?? null,
    input.reviewStatus ?? null,
    input.integrationState ?? "pending",
    input.failureCode ?? null
  );
}

function insertWorker(
  db: Database.Database,
  id: string,
  taskId: string,
  status: string
): void {
  db.prepare(
    `INSERT INTO fleet_workers
     (id, fleet_run_id, task_id, status, provider, model, attempt,
      worktree_path, report_path, report_state, report_status, report_error,
      failure_code)
     VALUES (?, ?, ?, ?, 'codex', 'TOP_SECRET_MODEL', 1,
      '/TOP_SECRET_WORKTREE', '/TOP_SECRET_REPORT', 'invalid', 'failed',
      'TOP_SECRET_REPORT_ERROR', 'worker_report_failed')`
  ).run(id, RUN_ID, taskId, status);
}

function seed(db: Database.Database): void {
  db.prepare(
    `INSERT INTO fleet_runs
     (id, name, goal, status, desired_state, approval_state, plan_hash,
      approved_plan_hash, automation_policy_json, automation_policy_hash,
      automation_base_sha, integration_state, max_concurrency,
      recovery_required, settings_json)
     VALUES (?, 'TOP_SECRET_RUN_NAME', 'TOP_SECRET_RUN_GOAL', 'running',
      'running', 'approved', ?, ?, '{}', ?, ?, 'idle', 3, 1, '{}')`
  ).run(RUN_ID, PLAN_HASH, PLAN_HASH, POLICY_HASH, BASE_SHA);
  insertTask(db, {
    id: "retry-task",
    order: 0,
    status: "failed",
    providerState: "failed",
    failureCode: "spawn_failed",
  });
  insertTask(db, {
    id: "inspect-task",
    order: 1,
    status: "needs_inspection",
    providerState: "ready",
    failureCode: "verification_error",
    verificationStatus: "error",
    reviewStatus: "changes_requested",
  });
  insertTask(db, {
    id: "backoff-task",
    order: 2,
    status: "ready",
    providerState: "backoff",
  });
  insertWorker(db, "worker-failed", "retry-task", "failed");
  insertWorker(db, "worker-waiting", "inspect-task", "waiting_for_operator");
  db.prepare(
    `INSERT INTO fleet_artifacts
     (id, fleet_run_id, artifact_type, title, body, severity, actor)
     VALUES ('secret-artifact', ?, 'note', 'TOP_SECRET_ARTIFACT_TITLE',
       'TOP_SECRET_ARTIFACT_BODY', 'info', 'test')`
  ).run(RUN_ID);
}

describe("Fleet supervisor", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    createSchema(db);
    seed(db);
  });

  afterEach(() => db.close());

  it("builds a bounded, deterministic, secret-safe durable snapshot", () => {
    const first = getFleetSupervisorSnapshot(RUN_ID, db, {
      tasks: 2,
      workers: 1,
      attention: 3,
      recommendations: 2,
    });
    const second = getFleetSupervisorSnapshot(RUN_ID, db, {
      tasks: 2,
      workers: 1,
      attention: 3,
      recommendations: 2,
    });

    expect(first).toEqual(second);
    expect(first?.advisoryOnly).toBe(true);
    expect(first?.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.tasks).toHaveLength(2);
    expect(first?.workers).toHaveLength(1);
    expect(first?.attention.length).toBeLessThanOrEqual(3);
    expect(first?.recommendations.length).toBeLessThanOrEqual(2);
    expect(first?.truncation).toMatchObject({
      tasks: true,
      workers: true,
      attention: true,
    });
    expect(JSON.stringify(first)).not.toContain("TOP_SECRET");
    expect(JSON.stringify(first)).not.toContain("/repo");
    expect(db.inTransaction).toBe(false);
  });

  it("fails closed when the durable execution graph exceeds hard safety bounds", () => {
    const insert = db.prepare(
      `INSERT INTO fleet_tasks
       (id, fleet_run_id, title, status, task_type, sort_order, file_claims_json,
        working_directory, base_branch, provider_state)
       VALUES (?, ?, 'bounded task', 'ready', 'implementation', ?, '[]',
        '/repo', 'main', 'ready')`
    );
    db.transaction(() => {
      for (let index = 3; index < 257; index += 1) {
        insert.run(`bounded-task-${index}`, RUN_ID, index);
      }
    })();

    const snapshot = getFleetSupervisorSnapshot(RUN_ID, db);
    expect(snapshot?.tasks).toHaveLength(64);
    expect(snapshot?.truncation).toMatchObject({
      tasks: true,
      executionContract: true,
    });
    expect(snapshot?.bindings).toMatchObject({
      executionHash: null,
      contractComplete: false,
    });
    expect(snapshot?.merge).toMatchObject({
      assessmentComplete: false,
      canFinalize: false,
    });
    expect(snapshot?.attention).toContainEqual(
      expect.objectContaining({
        rank: 1,
        severity: "critical",
        code: "execution_contract_exceeds_safety_bounds",
      })
    );
  });

  it("changes the snapshot hash when durable Fleet truth changes", () => {
    const before = getFleetSupervisorSnapshot(RUN_ID, db);
    db.prepare(
      `UPDATE fleet_tasks SET status = 'ready', provider_state = 'ready',
       failure_code = NULL WHERE id = 'retry-task'`
    ).run();
    const after = getFleetSupervisorSnapshot(RUN_ID, db);
    expect(after?.snapshotHash).not.toBe(before?.snapshotHash);
  });

  it("orders attention by stable safety rank before task and worker identity", () => {
    const snapshot = getFleetSupervisorSnapshot(RUN_ID, db);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.attention[0]).toMatchObject({
      rank: 0,
      severity: "critical",
      code: "run_recovery_required",
    });
    const ordered = [...(snapshot?.attention ?? [])].sort(
      (left, right) =>
        left.rank - right.rank ||
        (left.taskId ?? "").localeCompare(right.taskId ?? "") ||
        (left.workerId ?? "").localeCompare(right.workerId ?? "") ||
        left.code.localeCompare(right.code)
    );
    expect(snapshot?.attention).toEqual(ordered);
  });

  it("uses a pure rules engine for approval, retry, inspect, pause, and merge readiness", () => {
    const snapshot = getFleetSupervisorSnapshot(RUN_ID, db);
    if (!snapshot) throw new Error("missing test snapshot");
    const state: FleetSupervisorSnapshotState = {
      ...snapshot,
      run: { ...snapshot.run, approvalState: "needs_approval" },
      bindings: {
        ...snapshot.bindings,
        contractComplete: true,
        planHash: PLAN_HASH,
        policyHash: POLICY_HASH,
        executionHash: "3".repeat(64),
        baseSha: BASE_SHA,
      },
      gates: {
        ...snapshot.gates,
        planReview: {
          required: 4,
          exactCleanLenses: 4,
          independentReviewers: 4,
          complete: true,
        },
      },
      merge: {
        ...snapshot.merge,
        assessmentComplete: true,
        readyTaskIds: ["retry-task"],
        canFinalize: false,
      },
    };
    const before = JSON.stringify(state);
    const recommendations = recommendFleetSupervisorActions(state);
    expect(JSON.stringify(state)).toBe(before);
    expect(new Set(recommendations.map((item) => item.kind))).toEqual(
      new Set(["approval", "retry", "inspect", "pause", "merge_readiness"])
    );
    expect(recommendFleetSupervisorActions(state)).toEqual(recommendations);
  });

  it("keeps framework-neutral supervisor contracts client-import safe", () => {
    const root = process.cwd();
    for (const relative of [
      "lib/fleet/supervisor-types.ts",
      "lib/fleet/supervisor-rules.ts",
    ]) {
      const source = fs.readFileSync(path.join(root, relative), "utf8");
      expect(source).not.toMatch(/from ["']next(?:\/|["'])/);
      expect(source).not.toMatch(/from ["']@\/lib\/db(?:\/|["'])/);
      expect(source).not.toMatch(/from ["']better-sqlite3["']/);
      expect(source).not.toMatch(/from ["'](?:node:)?(?:fs|path|crypto)["']/);
    }
  });
});
