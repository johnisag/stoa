import { createHash } from "crypto";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { expandHome, tmpDir } from "@/lib/platform";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import {
  containerPathForMountedHostPath,
  containerPathUnderHome,
  validateFleetWritableRootLayouts,
} from "@/lib/container/mounts";

const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);

const state = vi.hoisted(() => ({
  db: null as unknown,
  binaries: {
    claude: true,
    codex: true,
    hermes: false,
    kilo: false,
    kimi: false,
  },
  spawn: vi.fn(),
  persistSpawn: null as unknown,
  stop: vi.fn(async () => true),
  remove: vi.fn(async () => undefined),
  runGit: vi.fn(),
  resolvedBaseSha: "a".repeat(40),
  worktreeHeadSha: "a".repeat(40),
  artifactRoot: "",
}));

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    stoaHomeDir: () => state.artifactRoot,
  };
});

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

vi.mock("@/lib/git-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git-status")>();
  return {
    ...actual,
    getDefaultBranch: () => "main",
    isGitRepo: () => true,
    resolveGitCommit: () => state.resolvedBaseSha,
  };
});

vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return { ...actual, runGit: state.runGit };
});

vi.mock("@/lib/readiness-server", () => ({
  detectAgentBinaries: () => state.binaries,
}));

vi.mock("@/lib/orchestration", () => {
  class WorkerSpawnError extends Error {
    constructor(
      message: string,
      readonly sessionId: string | null,
      readonly worktreePath: string | null
    ) {
      super(message);
    }
  }
  return {
    WorkerSpawnError,
    spawnWorker: async (options: unknown) => {
      const spawned = await state.spawn(options);
      const persist = state.persistSpawn as
        ((launch: unknown, result: unknown) => unknown) | null;
      return persist ? persist(options, spawned) : spawned;
    },
  };
});

vi.mock("@/lib/fleet/stop", () => ({
  stopFleetSession: state.stop,
}));

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return { ...actual, deleteWorktree: state.remove };
});

import { queries } from "@/lib/db";
import { generateBranchName } from "@/lib/git";
import {
  cancelFleetPlanner,
  fleetPlannerResultPath,
  pollFleetPlanner,
  readBoundedFleetPlannerFile,
  reconcileFleetPlanners,
  startFleetPlanner,
} from "@/lib/fleet/planner";
import { reserveFleetPaidSession } from "@/lib/fleet/session-admission";
import { hashFleetAutomationPolicy } from "@/lib/fleet/hash";
import { createDraftFleetRun as createDraftFleetRunService } from "@/lib/fleet/service";
import type { FleetRunRow } from "@/lib/fleet/types";
import { insertFleetOwnedSession } from "./fleet-session-fixture";

function db() {
  return state.db as InstanceType<typeof Database>;
}

function createDraftFleetRun(input: Record<string, unknown>) {
  const automationPolicy =
    input.automationPolicy &&
    typeof input.automationPolicy === "object" &&
    !Array.isArray(input.automationPolicy)
      ? (input.automationPolicy as Record<string, unknown>)
      : {};
  return createDraftFleetRunService({
    ...input,
    automationPolicy: {
      allowUnconfinedAgents: true,
      ...automationPolicy,
    },
  });
}

beforeAll(async () => {
  state.artifactRoot = await mkdtemp(
    join(tmpDir(), "stoa-fleet-planner-home-")
  );
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  state.db = memory;
});

afterAll(async () => {
  db().close();
  await rm(state.artifactRoot, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(state.binaries, {
    claude: true,
    codex: true,
    hermes: false,
    kilo: false,
    kimi: false,
  });
  state.spawn.mockReset();
  state.stop.mockClear();
  state.remove.mockClear();
  state.resolvedBaseSha = BASE_A;
  state.worktreeHeadSha = BASE_A;
  state.runGit.mockReset();
  state.runGit.mockImplementation(
    async (_cwd?: string, args: string[] = []) => ({
      stdout: args[0] === "rev-parse" ? `${state.worktreeHeadSha}\n` : "",
      stderr: "",
    })
  );
  state.persistSpawn = (options: any, spawned: any) => {
    const existing = db()
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(spawned.id);
    if (existing) return existing;
    return insertFleetOwnedSession(db(), {
      runId: options.fleetOwner.runId,
      ownerType: "planner",
      ownerId: options.fleetOwner.ownerId,
      sessionId: spawned.id,
      provider: options.agentType,
      model: options.model ?? null,
      approvalMode: options.approvalMode,
      workingDirectory: spawned.worktree_path ?? options.workingDirectory,
      workerTask: options.task,
      worktreePath: spawned.worktree_path ?? null,
      branchName: spawned.branch_name ?? null,
      baseBranch: spawned.base_branch ?? options.baseBranch ?? null,
      conductorSessionId: options.conductorSessionId ?? null,
      fleetOwnershipKey: options.fleetOwnershipKey ?? null,
    });
  };
  db().exec(`
    DELETE FROM fleet_events;
    DELETE FROM fleet_provider_cooldowns;
    DELETE FROM fleet_artifacts;
    DELETE FROM fleet_workers;
    DELETE FROM fleet_tasks;
    DELETE FROM fleet_runs;
    DELETE FROM sessions;
    DELETE FROM dispatch_repos;
    DELETE FROM projects;
  `);
  queries
    .createProject(db())
    .run("planner-project", "Planner", "C:\\repo", "claude", "sonnet", null, 1);
  queries
    .createDispatchRepo(db())
    .run(
      "planner-repo",
      "C:\\repo",
      "owner/repo",
      "claude",
      10,
      4,
      null,
      "main",
      "review",
      1,
      0,
      0,
      0,
      0,
      null,
      "planner-project"
    );
  state.spawn.mockImplementation(async (options) => ({
    id: "planner-session",
    worktree_path: "C:\\worktrees\\planner",
    branch_name: generateBranchName(options.branchName),
    base_branch: options.baseBranch,
  }));
});

function persistedPlanner(runId: string) {
  const row = db()
    .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
    .get(runId) as { settings_json: string };
  return JSON.parse(row.settings_json).planner as {
    state: string;
    requestId: string;
    attempt: number;
    baseSha: string;
    resultPath: string;
    nonceHash: string;
  };
}

function deliveredPlannerNonce(): string {
  const deliveryTask = String(state.spawn.mock.calls.at(-1)?.[0].deliveryTask);
  const match = deliveryTask.match(/"nonce":\s*"([A-Za-z0-9_-]+)"/);
  if (!match?.[1]) throw new Error("planner nonce was not delivered");
  return match[1];
}

async function writePlannerResult(
  runId: string,
  tasks: unknown[],
  overrides: Partial<{
    nonce: string;
    requestId: string;
    attempt: number;
    baseSha: string;
  }> = {}
): Promise<void> {
  const planner = persistedPlanner(runId);
  await writeFile(
    planner.resultPath,
    JSON.stringify({
      schemaVersion: 1,
      nonce: overrides.nonce ?? deliveredPlannerNonce(),
      runId,
      requestId: overrides.requestId ?? planner.requestId,
      attempt: overrides.attempt ?? planner.attempt,
      baseSha: overrides.baseSha ?? planner.baseSha,
      tasks,
    }),
    "utf8"
  );
}

function plannerTask(overrides: Record<string, unknown> = {}) {
  return {
    key: "api",
    title: "API",
    description: "Build API",
    taskType: "implementation",
    fileClaims: ["lib/api"],
    dependsOn: [],
    acceptanceCriteria: "The API behavior is covered and passes verification.",
    riskNotes: [
      {
        severity: "medium",
        risk: "The API contract may affect existing callers.",
        mitigation: "Run compatibility tests and review changed call sites.",
      },
    ],
    verifyCommand: "npm test",
    suggestedProvider: "codex",
    suggestedModel: "gpt-5.5",
    ...overrides,
  };
}

describe("Fleet planner lifecycle", () => {
  it("reads planner output from one bounded regular-file handle", async () => {
    const directory = await mkdtemp(join(tmpDir(), "stoa-fleet-file-"));
    try {
      const plan = join(directory, "PLAN.md");
      await writeFile(plan, "x".repeat(128 * 1024 + 1), "utf8");
      await expect(readBoundedFleetPlannerFile(plan)).resolves.toMatchObject({
        error: expect.stringContaining("128 KiB"),
      });
      await expect(
        readBoundedFleetPlannerFile(directory)
      ).resolves.toMatchObject({ error: expect.stringContaining("regular") });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "POSIX",
      home: "/home/u",
      stoaHome: "/srv/stoa-custom",
      expected:
        "/root/stoa-custom/fleet/run-one/planner/request-one/result.json",
    },
    {
      name: "Windows",
      home: "C:\\Users\\u",
      stoaHome: "D:\\stoa-custom",
      expected:
        "/root/stoa-custom/fleet/run-one/planner/request-one/result.json",
    },
  ])(
    "maps the $name planner result through a custom STOA_HOME mount",
    ({ home, stoaHome, expected }) => {
      const resultPath = fleetPlannerResultPath(
        { runId: "run-one", requestId: "request-one" },
        stoaHome
      );
      expect(
        containerPathForMountedHostPath(resultPath, {
          hostPath: stoaHome,
          containerPath: containerPathUnderHome(stoaHome, home),
        })
      ).toBe(expected);
    }
  );

  it("builds host-native planner result paths that pass writable-root validation", () => {
    const id = { runId: "run-one", requestId: "request-one" };
    expect(fleetPlannerResultPath(id, "/srv/stoa")).toBe(
      "/srv/stoa/fleet/run-one/planner/request-one/result.json"
    );
    expect(fleetPlannerResultPath(id, "D:\\stoa")).toBe(
      "D:\\stoa\\fleet\\run-one\\planner\\request-one\\result.json"
    );
    expect(() =>
      validateFleetWritableRootLayouts(
        ["/srv/stoa/fleet/run-one/planner/request-one"],
        "/srv/stoa"
      )
    ).not.toThrow();
  });

  it("claims one launch, uses an isolated worktree, and rejects a duplicate", async () => {
    const created = createDraftFleetRun({
      name: "Automatic plan",
      goal: "Split the work",
      repoId: "planner-repo",
      provider: "codex",
      model: "gpt-5.5",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;

    const started = await startFleetPlanner(runId, { taskCap: 80 });
    if ("error" in started) throw new Error(started.error);
    expect(started.run.run.plannerState).toBe("running");
    expect(started.run.run.plannerProvider).toBe("codex");
    expect(state.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: "codex",
        model: "gpt-5.5",
        useWorktree: true,
        requireWorktree: true,
        requireTaskDelivery: true,
        skipSetup: true,
        approvalMode: "full-bypass",
      })
    );
    expect(state.spawn.mock.calls[0]?.[0].task).toContain("at most 40");
    const options = state.spawn.mock.calls[0]?.[0];
    const nonce = deliveredPlannerNonce();
    const planner = persistedPlanner(runId);
    expect(options).toMatchObject({
      baseBranch: BASE_A,
      fleetArtifactPaths: [planner.resultPath],
      fleetWritableRoots: [dirname(planner.resultPath)],
    });
    expect(options.task).toContain("[redacted ephemeral nonce]");
    expect(options.task).not.toContain(nonce);
    expect(options.deliveryTask).toContain(nonce);
    expect(planner).toMatchObject({
      state: "running",
      attempt: 1,
      baseSha: BASE_A,
      nonceHash: createHash("sha256").update(nonce).digest("hex"),
    });
    expect(
      db()
        .prepare(
          `SELECT automation_base_sha, settings_json FROM fleet_runs WHERE id = ?`
        )
        .get(runId)
    ).toMatchObject({ automation_base_sha: BASE_A });
    const durableText = JSON.stringify({
      run: db()
        .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
        .get(runId),
      events: db()
        .prepare(`SELECT payload FROM fleet_events WHERE fleet_run_id = ?`)
        .all(runId),
      persistedTask: options.task,
    });
    expect(durableText).not.toContain(nonce);

    await expect(startFleetPlanner(runId)).resolves.toMatchObject({
      error: "a planner is already active or cleaning up",
      status: 409,
    });
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });

  it("uses the run's own planner task cap when the request names none", async () => {
    const created = createDraftFleetRun({
      name: "Capped plan",
      goal: "Split the work",
      repoId: "planner-repo",
      provider: "codex",
      automationPolicy: { plannerTaskCap: 12 },
    });
    if ("error" in created) throw new Error(created.error);
    const started = await startFleetPlanner(created.run.run.id);
    if ("error" in started) throw new Error(started.error);
    expect(state.spawn.mock.calls[0]?.[0].task).toContain("at most 12");
  });

  it("spawns the planner with a bare feature name matching the persisted branch", async () => {
    const created = createDraftFleetRun({
      name: "Planner branch prefix",
      goal: "Match the spawned worktree branch to planner.branchName",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    let persistedBranchName: string | undefined;
    state.spawn.mockImplementationOnce(async (options) => {
      const row = db()
        .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
        .get(runId) as { settings_json: string };
      persistedBranchName = JSON.parse(row.settings_json).planner.branchName;
      return {
        id: "planner-session",
        worktree_path: "C:\\worktrees\\planner",
        branch_name: generateBranchName(options.branchName),
        base_branch: options.baseBranch,
      };
    });

    const started = await startFleetPlanner(runId);
    if ("error" in started) throw new Error(started.error);

    expect(persistedBranchName).toMatch(/^feature\/fleet-plan-/);
    expect(generateBranchName(state.spawn.mock.calls[0][0].branchName)).toBe(
      persistedBranchName
    );
  });

  it("pins planner launch to A when the repository branch moves to B", async () => {
    const created = createDraftFleetRun({
      name: "Moving planner base",
      goal: "Plan only the approved repository state",
      repoId: "planner-repo",
      provider: "codex",
    });
    if ("error" in created) throw new Error(created.error);
    state.spawn.mockImplementationOnce(async (options) => {
      state.resolvedBaseSha = BASE_B;
      return {
        id: "planner-moving-base",
        worktree_path: "C:\\worktrees\\planner-moving-base",
        branch_name: generateBranchName(options.branchName),
        base_branch: options.baseBranch,
      };
    });

    const started = await startFleetPlanner(created.run.run.id);
    if ("error" in started) throw new Error(started.error);

    expect(state.spawn.mock.calls[0]?.[0].baseBranch).toBe(BASE_A);
    expect(persistedPlanner(created.run.run.id).baseSha).toBe(BASE_A);
    expect(
      db()
        .prepare(`SELECT automation_base_sha FROM fleet_runs WHERE id = ?`)
        .get(created.run.run.id)
    ).toEqual({ automation_base_sha: BASE_A });
  });

  it("fails closed before activation when the spawned worktree base is not bound A", async () => {
    const created = createDraftFleetRun({
      name: "Mismatched planner worktree",
      goal: "Reject an unbound planner checkout",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    state.spawn.mockResolvedValueOnce({
      id: "planner-wrong-base",
      worktree_path: "C:\\worktrees\\planner-wrong-base",
      branch_name: "feature/planner-wrong-base",
      base_branch: BASE_B,
    });

    await expect(startFleetPlanner(created.run.run.id)).resolves.toMatchObject({
      error: expect.stringContaining("session base contract"),
      status: 500,
    });
    expect(persistedPlanner(created.run.run.id).state).toBe("failed");
    expect(state.stop).toHaveBeenCalledWith("planner-wrong-base", "failed");
    expect(state.remove).toHaveBeenCalledWith(
      "C:\\worktrees\\planner-wrong-base",
      "C:\\repo",
      false
    );
  });

  it("does not re-claim planning after an already-bound base moves", async () => {
    const created = createDraftFleetRun({
      name: "Bound planner base",
      goal: "Keep the original planning snapshot",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    db()
      .prepare(`UPDATE fleet_runs SET automation_base_sha = ? WHERE id = ?`)
      .run(BASE_A, created.run.run.id);
    state.resolvedBaseSha = BASE_B;

    await expect(startFleetPlanner(created.run.run.id)).resolves.toEqual({
      error: "Fleet run base commit changed",
      status: 409,
    });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("never selects Kilo for an unattended planner", async () => {
    state.binaries.kilo = true;
    const created = createDraftFleetRun({
      name: "Kilo fallback",
      goal: "Plan without an interactive permission prompt",
      repoId: "planner-repo",
      provider: "kilo",
      model: "kilo/model",
    });
    if ("error" in created) throw new Error(created.error);

    const started = await startFleetPlanner(created.run.run.id, {
      provider: "kilo",
    });
    if ("error" in started) throw new Error(started.error);
    expect(started.run.run.plannerProvider).toBe("claude");
    expect(state.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: "claude",
        model: undefined,
      })
    );
    expect(state.spawn.mock.calls[0]?.[0].task).not.toContain("kilo");
  });

  it("reports no Fleet provider when Kilo is the only installed CLI", async () => {
    Object.assign(state.binaries, {
      claude: false,
      codex: false,
      hermes: false,
      kilo: true,
      kimi: false,
    });
    const created = createDraftFleetRun({
      name: "Kilo only",
      goal: "Do not launch an interactive TUI unattended",
      repoId: "planner-repo",
      provider: "kilo",
    });
    if ("error" in created) throw new Error(created.error);

    await expect(startFleetPlanner(created.run.run.id)).resolves.toMatchObject({
      error: "no installed agent provider is available",
      status: 409,
    });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("redacts legacy goal prose and spawn failures before durable planner writes", async () => {
    const canary = "sk-PLANNERERRORCANARY012345";
    const created = createDraftFleetRun({
      name: "Planner redaction",
      goal: "Plan safely",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    db()
      .prepare(`UPDATE fleet_runs SET goal = ? WHERE id = ?`)
      .run(`Legacy goal ${canary}`, runId);
    state.spawn.mockRejectedValueOnce(
      new Error(`planner failed password=${canary}`)
    );

    const failed = await startFleetPlanner(runId);
    expect(failed).toMatchObject({ status: 500 });
    expect(JSON.stringify(failed)).not.toContain(canary);
    expect(state.spawn.mock.calls[0]?.[0].task).not.toContain(canary);
    expect(state.spawn.mock.calls[0]?.[0].task).toContain("[REDACTED]");
    const row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    const events = db()
      .prepare(
        `SELECT payload FROM fleet_events
         WHERE fleet_run_id = ? AND event_type LIKE 'planner_%'`
      )
      .all(runId);
    expect(
      JSON.stringify({ settings: row.settings_json, events })
    ).not.toContain(canary);
    expect(JSON.stringify({ settings: row.settings_json, events })).toContain(
      "[REDACTED]"
    );
  });

  it("persists a bounded rate-limit retry, honors cooldown after restart, then launches", async () => {
    const created = createDraftFleetRun({
      name: "Restart-safe planner retry",
      goal: "Retry a transient provider launch",
      repoId: "planner-repo",
      provider: "codex",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    state.spawn.mockRejectedValueOnce(new Error("429 too many requests"));

    await expect(startFleetPlanner(runId)).resolves.toMatchObject({
      status: 500,
    });
    let row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    let planner = JSON.parse(row.settings_json).planner as {
      state: string;
      failureCount: number;
      retryNotBefore: string;
    };
    expect(planner).toMatchObject({ state: "idle", failureCount: 1 });
    expect(Date.parse(planner.retryNotBefore)).toBeGreaterThan(Date.now());

    // A fresh process would only have the persisted row. It must not launch
    // before the owner deadline, and the global provider cooldown is a second
    // admission barrier if that owner deadline is stale or manually altered.
    await expect(startFleetPlanner(runId)).resolves.toMatchObject({
      error: expect.stringContaining("deferred until"),
      status: 429,
    });
    expect(state.spawn).toHaveBeenCalledTimes(1);

    const settings = JSON.parse(row.settings_json);
    settings.planner.retryNotBefore = "2000-01-01T00:00:00.000Z";
    db()
      .prepare(`UPDATE fleet_runs SET settings_json = ? WHERE id = ?`)
      .run(JSON.stringify(settings), runId);
    await expect(startFleetPlanner(runId)).resolves.toMatchObject({
      error: "planner capacity is currently full",
      status: 429,
    });
    expect(state.spawn).toHaveBeenCalledTimes(1);

    row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    const dueSettings = JSON.parse(row.settings_json);
    dueSettings.planner.retryNotBefore = "2000-01-01T00:00:00.000Z";
    db()
      .prepare(`UPDATE fleet_runs SET settings_json = ? WHERE id = ?`)
      .run(JSON.stringify(dueSettings), runId);
    db()
      .prepare(
        `UPDATE fleet_provider_cooldowns SET blocked_until = ? WHERE provider = ?`
      )
      .run("2000-01-01T00:00:00.000Z", "codex");

    const retried = await startFleetPlanner(runId);
    if ("error" in retried) throw new Error(retried.error);
    expect(retried.run.run.plannerState).toBe("running");
    expect(state.spawn).toHaveBeenCalledTimes(2);
  });

  it("rolls back the planner launch claim when its audit event exceeds quota", async () => {
    const created = createDraftFleetRun({
      name: "Planner event rollback",
      goal: "Never launch without audit evidence",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    db()
      .prepare(`UPDATE fleet_runs SET resource_limits_json = ? WHERE id = ?`)
      .run(JSON.stringify({ eventBytesTotal: 1 }), runId);

    await expect(startFleetPlanner(runId)).rejects.toThrow(/event_bytes_total/);
    expect(state.spawn).not.toHaveBeenCalled();
    const row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    expect(JSON.parse(row.settings_json).planner?.state).not.toBe("starting");
    expect(
      db()
        .prepare(
          `SELECT COUNT(*) AS n FROM fleet_cost_accounts
           WHERE fleet_run_id = ? AND owner_type = 'planner'`
        )
        .get(runId)
    ).toEqual({ n: 0 });
    expect(
      db()
        .prepare(
          `SELECT COUNT(*) AS n FROM fleet_runtime_leases
           WHERE fleet_run_id = ? AND owner_type = 'planner'`
        )
        .get(runId)
    ).toEqual({ n: 0 });
  });

  it("keeps a planner starting when the started audit event cannot commit", async () => {
    const created = createDraftFleetRun({
      name: "Planner started rollback",
      goal: "Keep transition and evidence atomic",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    state.spawn.mockImplementationOnce(async () => {
      db()
        .prepare(`UPDATE fleet_runs SET resource_limits_json = ? WHERE id = ?`)
        .run(JSON.stringify({ eventBytesTotal: 1 }), runId);
      return {
        id: "planner-session",
        worktree_path: "C:\\worktrees\\planner",
        branch_name: generateBranchName(
          state.spawn.mock.calls.at(-1)?.[0].branchName
        ),
        base_branch: BASE_A,
      };
    });

    await expect(startFleetPlanner(runId)).rejects.toThrow(/event_bytes_total/);
    const row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    expect(JSON.parse(row.settings_json).planner.state).toBe("starting");
    expect(
      db()
        .prepare(
          `SELECT event_type FROM fleet_events
           WHERE fleet_run_id = ? AND event_type LIKE 'planner_%'
           ORDER BY id`
        )
        .all(runId)
    ).toEqual([{ event_type: "planner_requested" }]);
  });

  it("keeps polling later planners when an earlier planner throws", async () => {
    const createdA = createDraftFleetRun({
      name: "Quota exhausted planner",
      goal: "Exhaust event bytes quota",
      repoId: "planner-repo",
    });
    if ("error" in createdA) throw new Error(createdA.error);
    const runAId = createdA.run.run.id;
    state.spawn.mockImplementationOnce(async (options) => {
      db()
        .prepare(`UPDATE fleet_runs SET resource_limits_json = ? WHERE id = ?`)
        .run(JSON.stringify({ eventBytesTotal: 1 }), runAId);
      return {
        id: "planner-quota",
        worktree_path: "C:\\worktrees\\planner-quota",
        branch_name: options.branchName,
        base_branch: BASE_A,
      };
    });
    await expect(startFleetPlanner(runAId)).rejects.toThrow(
      /event_bytes_total/
    );

    const createdB = createDraftFleetRun({
      name: "Healthy planner",
      goal: "Finish planning",
      repoId: "planner-repo",
      provider: "codex",
    });
    if ("error" in createdB) throw new Error(createdB.error);
    const runBId = createdB.run.run.id;
    state.spawn.mockImplementationOnce(async (options) => ({
      id: "planner-session-b",
      worktree_path: "C:\\worktrees\\planner-b",
      branch_name: options.branchName,
      base_branch: BASE_A,
    }));
    const startedB = await startFleetPlanner(runBId);
    if ("error" in startedB) throw new Error(startedB.error);
    await writePlannerResult(runBId, [plannerTask()]);

    db()
      .prepare(`UPDATE fleet_runs SET updated_at = ? WHERE id = ?`)
      .run("2000-01-01 00:00:00", runAId);

    await expect(reconcileFleetPlanners()).resolves.toBeUndefined();
    expect(persistedPlanner(runBId).state).toBe("ready");
  });

  it.each([
    [false, "prompt"],
    [true, "full-bypass"],
  ] as const)(
    "requires create-time consent for automatic planner permissions (%s)",
    async (allowUnconfinedAgents, expectedMode) => {
      const created = createDraftFleetRun({
        name: "Automatic planner permissions",
        goal: "Write one exact PLAN.md",
        repoId: "planner-repo",
        provider: "codex",
        automationPolicy: {
          automaticPlanning: true,
          allowUnconfinedAgents,
        },
      });
      if (!allowUnconfinedAgents) {
        expect(created).toEqual({
          error:
            "executable Fleet runs require explicit unconfined-agent consent until strong Fleet isolation is available",
        });
        expect(state.spawn).not.toHaveBeenCalled();
        return;
      }
      if ("error" in created) throw new Error(created.error);

      const started = await startFleetPlanner(
        created.run.run.id,
        {},
        "fleet-automation"
      );
      if ("error" in started) throw new Error(started.error);

      expect(state.spawn).toHaveBeenCalledWith(
        expect.objectContaining({ approvalMode: expectedMode })
      );
    }
  );

  it("rejects an operator-started legacy planner before spawning in prompt mode", async () => {
    const created = createDraftFleetRun({
      name: "Legacy planner",
      goal: "Must not open a hidden prompt",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const policy = {
      ...created.run.run.automationPolicy,
      allowUnconfinedAgents: false,
    };
    db()
      .prepare(
        `UPDATE fleet_runs
         SET automation_policy_json = ?, automation_policy_hash = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(policy),
        hashFleetAutomationPolicy(policy),
        created.run.run.id
      );

    await expect(startFleetPlanner(created.run.run.id)).resolves.toEqual({
      error:
        "Fleet run lacks explicit unconfined-agent consent; recreate it with consent before planning",
      status: 409,
    });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("accepts the same launch when reconciliation wins the starting race", async () => {
    const created = createDraftFleetRun({
      name: "Slow launch recovery",
      goal: "Do not kill a recovered live planner",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    let resolveSpawn!: (value: {
      id: string;
      worker_status: string;
      worktree_path: string;
      branch_name: string;
      base_branch: string;
    }) => void;
    state.spawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSpawn = resolve;
        })
    );
    const starting = startFleetPlanner(created.run.run.id);
    await vi.waitFor(() => {
      const row = db()
        .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
        .get(created.run.run.id) as { settings_json: string };
      expect(JSON.parse(row.settings_json).planner.state).toBe("starting");
    });
    const row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(created.run.run.id) as { settings_json: string };
    const settings = JSON.parse(row.settings_json);
    settings.planner = {
      ...settings.planner,
      state: "running",
      sessionId: "race-session",
      worktreePath: "C:\\worktrees\\race",
    };
    db()
      .prepare(`UPDATE fleet_runs SET settings_json = ? WHERE id = ?`)
      .run(JSON.stringify(settings), created.run.run.id);
    resolveSpawn({
      id: "race-session",
      worker_status: "running",
      worktree_path: "C:\\worktrees\\race",
      branch_name: settings.planner.branchName,
      base_branch: BASE_A,
    });

    const result = await starting;
    if ("error" in result) throw new Error(result.error);
    expect(result.run.run.plannerState).toBe("running");
    expect(state.stop).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("cancels the claimed planner before stopping and reclaiming its worktree", async () => {
    const created = createDraftFleetRun({
      name: "Cancel plan",
      goal: "Stop safely",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    const started = await startFleetPlanner(runId);
    if ("error" in started) throw new Error(started.error);

    const canceled = await cancelFleetPlanner(runId);
    if ("error" in canceled) throw new Error(canceled.error);
    expect(canceled.run.run.plannerState).toBe("idle");
    expect(state.stop).toHaveBeenCalledWith("planner-session", "failed");
    expect(state.remove).toHaveBeenCalledWith(
      "C:\\worktrees\\planner",
      "C:\\repo",
      false
    );
    expect(state.runGit).toHaveBeenCalledWith(
      "C:\\repo",
      ["branch", "-D", expect.stringMatching(/^feature\/fleet-plan-/)],
      10_000
    );
  });

  it("expands a ~ repository path before running cleanup git commands", async () => {
    queries
      .createDispatchRepo(db())
      .run(
        "planner-tilde-repo",
        "~/planner-tilde",
        "owner/planner-tilde",
        "claude",
        10,
        4,
        null,
        "main",
        "review",
        1,
        0,
        0,
        0,
        0,
        null,
        "planner-project"
      );
    const created = createDraftFleetRun({
      name: "Tilde repo plan",
      goal: "Expand repository home path",
      repoId: "planner-tilde-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    const started = await startFleetPlanner(runId);
    if ("error" in started) throw new Error(started.error);

    const canceled = await cancelFleetPlanner(runId);
    if ("error" in canceled) throw new Error(canceled.error);
    expect(canceled.run.run.plannerState).toBe("idle");
    expect(state.runGit).toHaveBeenCalledWith(
      expandHome("~/planner-tilde"),
      ["branch", "-D", expect.stringMatching(/^feature\/fleet-plan-/)],
      10_000
    );
    for (const [cwd] of state.runGit.mock.calls) {
      expect(String(cwd).startsWith("~")).toBe(false);
    }
  });

  it("never ingests a preexisting repository PLAN.md", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-stale-plan-"));
    try {
      await writeFile(
        join(worktree, "PLAN.md"),
        `STOA_FLEET_PLAN_BEGIN\n{"tasks":[{"key":"stale","title":"Stale","description":"Do not ingest","taskType":"review","fileClaims":[],"dependsOn":[]}]}\nSTOA_FLEET_PLAN_END`,
        "utf8"
      );
      state.spawn.mockResolvedValueOnce({
        id: "planner-stale-plan",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Stale repository plan",
        goal: "Ignore old planner output",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);

      const polled = await pollFleetPlanner(created.run.run.id);
      if ("error" in polled) throw new Error(polled.error);
      expect(polled.run.run.plannerState).toBe("failed");
      expect(polled.run.tasks.map((task) => task.title)).toEqual([
        "Draft scope",
      ]);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("rejects a result copied from another planner request", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-cross-plan-"));
    try {
      state.spawn.mockResolvedValueOnce({
        id: "planner-cross-request",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Cross-request plan",
        goal: "Authenticate planner output",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);
      await writePlannerResult(created.run.run.id, [plannerTask()], {
        requestId: "another-planner-request",
      });

      const polled = await pollFleetPlanner(created.run.run.id);
      if ("error" in polled) throw new Error(polled.error);
      expect(polled.run.run.plannerState).toBe("failed");
      expect(polled.run.run.plannerError).toContain("requestId does not match");
      expect(polled.run.tasks.map((task) => task.title)).toEqual([
        "Draft scope",
      ]);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("lets only one concurrent poll finalize a generated plan", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-planner-"));
    try {
      state.spawn.mockResolvedValueOnce({
        id: "planner-concurrent",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Concurrent planner",
        goal: "Plan once",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);
      await writePlannerResult(created.run.run.id, [plannerTask()]);

      await Promise.all([
        pollFleetPlanner(created.run.run.id),
        pollFleetPlanner(created.run.run.id),
      ]);

      const detail = await pollFleetPlanner(created.run.run.id);
      if ("error" in detail) throw new Error(detail.error);
      expect(detail.run.run.plannerState).toBe("ready");
      expect(detail.run.run.plannerError).toBeNull();
      expect(detail.run.tasks).toHaveLength(1);
      expect(
        db()
          .prepare(
            `SELECT acceptance_criteria, risk_notes_json, agent_type, model
             FROM fleet_tasks WHERE fleet_run_id = ?`
          )
          .get(created.run.run.id)
      ).toEqual({
        acceptance_criteria:
          "The API behavior is covered and passes verification.",
        risk_notes_json: JSON.stringify(plannerTask().riskNotes),
        agent_type: "codex",
        model: "gpt-5.5",
      });
      expect(state.stop).toHaveBeenCalledTimes(1);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("does not persist a foreign static model on a dynamic provider", async () => {
    state.binaries.hermes = true;
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-model-owner-"));
    try {
      state.spawn.mockResolvedValueOnce({
        id: "planner-model-owner",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Planner model ownership",
        goal: "Keep models scoped to their provider",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);
      await writePlannerResult(created.run.run.id, [
        plannerTask({ suggestedProvider: "hermes", suggestedModel: "opus" }),
      ]);

      const polled = await pollFleetPlanner(created.run.run.id);
      if ("error" in polled) throw new Error(polled.error);
      expect(polled.run.run.plannerState).toBe("failed");
      expect(polled.run.run.plannerError).toContain(
        "different provider catalog"
      );
      expect(polled.run.tasks.map((task) => task.title)).toEqual([
        "Draft scope",
      ]);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("retries an interrupted durable finalization after restart", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-finalize-"));
    try {
      state.spawn.mockResolvedValueOnce({
        id: "planner-restart",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Restart finalizer",
        goal: "Recover finalization",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);
      await writePlannerResult(created.run.run.id, [
        plannerTask({
          key: "docs",
          title: "Docs",
          description: "Update docs",
          taskType: "docs",
          fileClaims: ["docs/fleet.md"],
        }),
      ]);
      const row = db()
        .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
        .get(created.run.run.id) as { settings_json: string };
      const settings = JSON.parse(row.settings_json);
      settings.planner.state = "finalizing";
      db()
        .prepare(`UPDATE fleet_runs SET settings_json = ? WHERE id = ?`)
        .run(JSON.stringify(settings), created.run.run.id);

      const recovered = await pollFleetPlanner(created.run.run.id);
      if ("error" in recovered) throw new Error(recovered.error);
      expect(recovered.run.run.plannerState).toBe("ready");
      expect(recovered.run.tasks).toHaveLength(1);
      expect(state.stop).toHaveBeenCalledTimes(1);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("recovers a starting planner identity and ingests its completed plan", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-starting-"));
    try {
      const created = createDraftFleetRun({
        name: "Recover starting",
        goal: "Resume after process restart",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const runId = created.run.run.id;
      const requestId = "recover-start";
      const nonce = "restart-only-planner-nonce";
      const resultPath = fleetPlannerResultPath({ runId, requestId });
      await mkdir(dirname(resultPath), { recursive: true });
      await writeFile(
        resultPath,
        JSON.stringify({
          schemaVersion: 1,
          nonce,
          runId,
          requestId,
          attempt: 1,
          baseSha: BASE_A,
          tasks: [
            plannerTask({
              key: "test",
              title: "Test",
              description: "Add tests",
              taskType: "test",
              fileClaims: ["test/fleet.ts"],
            }),
          ],
        }),
        "utf8"
      );
      db()
        .prepare(
          `UPDATE fleet_runs SET settings_json = ?, automation_base_sha = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify({
            phase: "planning",
            canSpawnWorkers: false,
            planner: {
              state: "starting",
              requestId,
              attempt: 1,
              baseSha: BASE_A,
              resultPath,
              nonceHash: createHash("sha256")
                .update(nonce, "utf8")
                .digest("hex"),
              projectPath: "C:\\repo",
              branchName: "feature/fleet-plan-recover",
              provider: "claude",
              taskCap: 8,
              startedAt: new Date().toISOString(),
            },
          }),
          BASE_A,
          runId
        );
      const run = db()
        .prepare(`SELECT * FROM fleet_runs WHERE id = ?`)
        .get(runId) as FleetRunRow;
      const now = new Date();
      expect(
        reserveFleetPaidSession(db(), {
          run,
          ownerType: "planner",
          ownerId: requestId,
          taskType: "planning",
          provider: "claude",
          model: run.model,
          repositoryKey: "C:\\repo",
          now,
          leaseExpiresAt: new Date(now.getTime() + 90_000).toISOString(),
        })
      ).toMatchObject({ admitted: true });
      insertFleetOwnedSession(db(), {
        runId,
        ownerType: "planner",
        ownerId: requestId,
        sessionId: "recovered-planner-session",
        provider: "claude",
        model: run.model,
        approvalMode: "full-bypass",
        workingDirectory: worktree,
        workerTask: "Write planner result",
        worktreePath: worktree,
        branchName: "feature/fleet-plan-recover",
        baseBranch: BASE_A,
      });

      const recovered = await pollFleetPlanner(runId);
      if ("error" in recovered) throw new Error(recovered.error);
      expect(recovered.run.run.plannerState).toBe("ready");
      expect(recovered.run.tasks[0]?.title).toBe("Test");
      expect(
        recovered.run.events.some(
          (event) => event.eventType === "planner_recovered"
        )
      ).toBe(true);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("fails closed after restart when the recovered worktree HEAD is not the durable base", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-restart-base-"));
    try {
      state.spawn.mockResolvedValueOnce({
        id: "planner-restart-base",
        worker_status: "running",
        worktree_path: worktree,
        base_branch: BASE_A,
      });
      const created = createDraftFleetRun({
        name: "Restart base mismatch",
        goal: "Never recover onto a changed checkout",
        repoId: "planner-repo",
      });
      if ("error" in created) throw new Error(created.error);
      const started = await startFleetPlanner(created.run.run.id);
      if ("error" in started) throw new Error(started.error);
      state.worktreeHeadSha = BASE_B;

      const recovered = await pollFleetPlanner(created.run.run.id);
      if ("error" in recovered) throw new Error(recovered.error);
      expect(recovered.run.run.plannerState).toBe("failed");
      expect(recovered.run.run.plannerError).toContain(
        "worktree HEAD does not match"
      );
      expect(recovered.run.tasks.map((task) => task.title)).toEqual([
        "Draft scope",
      ]);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("rejects and cleans up a recovered Kilo planner without activating it", async () => {
    const worktree = await mkdtemp(join(tmpDir(), "stoa-fleet-kilo-planner-"));
    try {
      const created = createDraftFleetRun({
        name: "Reject recovered Kilo planner",
        goal: "Never adopt an interactive provider after restart",
        repoId: "planner-repo",
        provider: "claude",
        model: "sonnet",
      });
      if ("error" in created) throw new Error(created.error);
      const runId = created.run.run.id;
      const requestId = "recover-kilo-planner";
      const branchName = "feature/fleet-plan-recover-kilo";
      const resultPath = fleetPlannerResultPath({ runId, requestId });
      db()
        .prepare(
          `UPDATE fleet_runs SET settings_json = ?, automation_base_sha = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify({
            phase: "planning",
            canSpawnWorkers: false,
            planner: {
              state: "starting",
              requestId,
              attempt: 1,
              baseSha: BASE_A,
              resultPath,
              nonceHash: "c".repeat(64),
              projectPath: "C:\\repo",
              branchName,
              provider: "kilo",
              model: null,
              taskCap: 8,
              startedAt: new Date().toISOString(),
            },
          }),
          BASE_A,
          runId
        );
      insertFleetOwnedSession(db(), {
        runId,
        ownerType: "planner",
        ownerId: requestId,
        sessionId: "recovered-kilo-planner",
        provider: "kilo",
        model: null,
        approvalMode: "full-bypass",
        workingDirectory: worktree,
        workerTask: "Write planner result",
        worktreePath: worktree,
        branchName,
        baseBranch: BASE_A,
      });
      const run = db()
        .prepare(`SELECT * FROM fleet_runs WHERE id = ?`)
        .get(runId) as FleetRunRow;
      const now = new Date();
      expect(
        reserveFleetPaidSession(db(), {
          run,
          ownerType: "planner",
          ownerId: requestId,
          taskType: "planning",
          provider: "kilo",
          model: null,
          repositoryKey: "C:\\repo",
          now,
          leaseExpiresAt: new Date(now.getTime() + 90_000).toISOString(),
        })
      ).toMatchObject({ admitted: true });

      const recovered = await pollFleetPlanner(runId);
      if ("error" in recovered) throw new Error(recovered.error);

      expect(recovered.run.run.plannerState).toBe("failed");
      expect(recovered.run.run.plannerError).toContain("cannot run unattended");
      expect(recovered.run.tasks.map((task) => task.title)).toEqual([
        "Draft scope",
      ]);
      expect(
        recovered.run.events.some(
          (event) => event.eventType === "planner_recovered"
        )
      ).toBe(false);
      expect(state.stop).toHaveBeenCalledWith(
        "recovered-kilo-planner",
        "failed"
      );
      expect(state.remove).toHaveBeenCalledWith(worktree, "C:\\repo", false);
      expect(
        db()
          .prepare(
            `SELECT session_id, reservation_released_at IS NOT NULL AS released
             FROM fleet_cost_accounts
             WHERE fleet_run_id = ? AND owner_type = 'planner' AND owner_id = ?`
          )
          .get(runId, requestId)
      ).toEqual({ session_id: null, released: 1 });
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("retains cleanup identity and capacity until a failed stop can retry", async () => {
    const created = createDraftFleetRun({
      name: "Cleanup retry",
      goal: "Keep ownership until cleanup",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const started = await startFleetPlanner(created.run.run.id);
    if ("error" in started) throw new Error(started.error);
    state.stop.mockResolvedValueOnce(false);

    const pending = await cancelFleetPlanner(created.run.run.id);
    if ("error" in pending) throw new Error(pending.error);
    expect(pending.run.run.plannerState).toBe("cleanup_pending");
    expect(state.remove).not.toHaveBeenCalled();

    const retried = await pollFleetPlanner(created.run.run.id);
    if ("error" in retried) throw new Error(retried.error);
    expect(retried.run.run.plannerState).toBe("idle");
    expect(state.stop).toHaveBeenCalledTimes(2);
    expect(state.remove).toHaveBeenCalledWith(
      "C:\\worktrees\\planner",
      "C:\\repo",
      false
    );
  });

  it("keeps cleanup pending when Git cannot prove the branch is absent", async () => {
    const created = createDraftFleetRun({
      name: "Git cleanup retry",
      goal: "Do not forget a branch on Git failure",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const started = await startFleetPlanner(created.run.run.id);
    if ("error" in started) throw new Error(started.error);
    state.runGit.mockImplementation(async (_cwd?: string, args = []) => {
      if (args[0] === "worktree") return { stdout: "", stderr: "" };
      const error = Object.assign(new Error("git unavailable"), { code: 128 });
      throw error;
    });

    const pending = await cancelFleetPlanner(created.run.run.id);
    if ("error" in pending) throw new Error(pending.error);
    expect(pending.run.run.plannerState).toBe("cleanup_pending");

    state.runGit.mockResolvedValue({ stdout: "", stderr: "" });
    const retried = await pollFleetPlanner(created.run.run.id);
    if ("error" in retried) throw new Error(retried.error);
    expect(retried.run.run.plannerState).toBe("idle");
  });

  it("enforces global and per-provider planner admission", async () => {
    let spawned = 0;
    state.spawn.mockImplementation(async () => {
      spawned += 1;
      return {
        id: `planner-session-${spawned}`,
        worktree_path: `C:\\worktrees\\planner-${spawned}`,
        base_branch: BASE_A,
      };
    });
    const create = (name: string, provider: "claude" | "codex") => {
      const created = createDraftFleetRun({
        name,
        goal: "Plan within capacity",
        repoId: "planner-repo",
        provider,
      });
      if ("error" in created) throw new Error(created.error);
      return created.run.run.id;
    };
    const ids = [
      create("Claude one", "claude"),
      create("Claude two", "claude"),
      create("Codex one", "codex"),
      create("Codex two", "codex"),
      create("Overflow", "codex"),
    ];
    for (const id of ids.slice(0, 4)) {
      const result = await startFleetPlanner(id);
      if ("error" in result) throw new Error(result.error);
    }
    await expect(startFleetPlanner(ids[4])).resolves.toMatchObject({
      error: "planner capacity is currently full",
      status: 429,
    });
  });

  it("shares planner admission with active Fleet worker capacity", async () => {
    const workerRun = createDraftFleetRun({
      name: "Worker capacity",
      goal: "Occupy shared PTYs",
      repoId: "planner-repo",
      provider: "codex",
    });
    if ("error" in workerRun) throw new Error(workerRun.error);
    const insert = db().prepare(
      `INSERT INTO fleet_workers (id, fleet_run_id, status, provider)
       VALUES (?, ?, 'running', 'codex')`
    );
    for (let index = 0; index < 6; index += 1) {
      insert.run(`active-worker-${index}`, workerRun.run.run.id);
    }
    const plannerRun = createDraftFleetRun({
      name: "Blocked planner",
      goal: "Wait for shared capacity",
      repoId: "planner-repo",
      provider: "codex",
    });
    if ("error" in plannerRun) throw new Error(plannerRun.error);
    await expect(
      startFleetPlanner(plannerRun.run.run.id)
    ).resolves.toMatchObject({
      error: "planner capacity is currently full",
      status: 429,
    });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("fails and reclaims a planner that exceeds its bounded runtime", async () => {
    const created = createDraftFleetRun({
      name: "Timed planner",
      goal: "Do not occupy capacity forever",
      repoId: "planner-repo",
    });
    if ("error" in created) throw new Error(created.error);
    const runId = created.run.run.id;
    const started = await startFleetPlanner(runId);
    if ("error" in started) throw new Error(started.error);
    const row = db()
      .prepare(`SELECT settings_json FROM fleet_runs WHERE id = ?`)
      .get(runId) as { settings_json: string };
    const settings = JSON.parse(row.settings_json);
    settings.planner.startedAt = "2000-01-01T00:00:00.000Z";
    db()
      .prepare(`UPDATE fleet_runs SET settings_json = ? WHERE id = ?`)
      .run(JSON.stringify(settings), runId);

    const polled = await pollFleetPlanner(runId);
    if ("error" in polled) throw new Error(polled.error);
    expect(polled.run.run.plannerState).toBe("failed");
    expect(polled.run.run.plannerError).toContain("15-minute timeout");
    expect(state.stop).toHaveBeenCalledWith("planner-session", "failed");
    expect(state.remove).toHaveBeenCalledTimes(1);
  });
});
