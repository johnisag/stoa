/**
 * POST /api/sessions no longer accepts a per-session budget. A body that still
 * carries `budgetUsd` is refused with a stable REMOVED_FIELD code before the
 * route touches the database or the backend, and the dormant `sessions.budget_usd`
 * column is never written.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  dbReads: 0,
  claudeDir: "",
}));

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
  backend: {
    getPanePath: vi.fn(async () => null),
    getEnv: vi.fn(async () => null),
    capture: vi.fn(async () => ""),
    create: vi.fn(async () => undefined),
  },
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    get db() {
      holder.dbReads++;
      return holder.db;
    },
    getDb: () => {
      holder.dbReads++;
      return holder.db;
    },
  };
});

vi.mock("@/lib/claude-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/claude-settings")>();
  return {
    ...actual,
    resolveSettingsFile: (name: string) =>
      actual.resolveSettingsFile(name, holder.claudeDir),
  };
});

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return { ...actual, createWorktree: mocks.createWorktree };
});

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => mocks.backend,
}));

vi.mock("@/lib/session-cost", () => ({
  readClaudeSessionUsage: vi.fn(async () => null),
}));

vi.mock("@/lib/checkpoints", () => ({
  prepareForkFromSnapshot: vi.fn(),
  createCheckpoint: vi.fn(async () => ({ id: "cp-test" })),
  buildForkFeatureName: () => "budget-test",
}));

vi.mock("@/lib/claude-oneshot", () => ({
  runClaudeOneshot: vi.fn(),
}));

import { queries, type Session } from "@/lib/db";
import {
  GET as listSessions,
  POST as createSession,
} from "@/app/api/sessions/route";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function createBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Budget",
    projectId: "proj1",
    workingDirectory: projectRoot,
    useTmux: false,
    ...extra,
  };
}

function sessionCount(): number {
  return (
    holder.db.prepare("SELECT COUNT(*) AS count FROM sessions").get() as {
      count: number;
    }
  ).count;
}

function storedBudgets(): Array<{ budget_usd: number | null }> {
  return holder.db.prepare("SELECT budget_usd FROM sessions").all() as Array<{
    budget_usd: number | null;
  }>;
}

let fixtureRoot = "";
let projectRoot = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-session-budget-"));
  projectRoot = path.join(fixtureRoot, "project");
  holder.claudeDir = path.join(fixtureRoot, "claude");
  for (const dir of [projectRoot, holder.claudeDir]) {
    mkdirSync(dir);
  }
  queries
    .createProject(holder.db)
    .run("proj1", "Project", projectRoot, "claude", "sonnet", null, 1);
  holder.dbReads = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("POST /api/sessions — the removed budgetUsd field", () => {
  it.each([
    ["a positive number", 5],
    ["zero", 0],
    ["null", null],
    ["a string", "5"],
  ])(
    "rejects a body containing budgetUsd (%s) with 400 REMOVED_FIELD before any side effect",
    async (_label, budgetUsd) => {
      const response = await createSession(request(createBody({ budgetUsd })));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: expect.any(String),
        code: "REMOVED_FIELD",
        field: "budgetUsd",
      });
      // Not one database read, no row, no backend session.
      expect(holder.dbReads).toBe(0);
      expect(sessionCount()).toBe(0);
      expect(mocks.backend.create).not.toHaveBeenCalled();
      expect(mocks.createWorktree).not.toHaveBeenCalled();
    }
  );

  it("still creates the session without the field and leaves the dormant column null", async () => {
    const response = await createSession(request(createBody({})));
    expect(response.status).toBe(201);
    expect(sessionCount()).toBe(1);
    expect(storedBudgets()).toEqual([{ budget_usd: null }]);
    const created = (await response.json()) as { session: Session };
    expect(created.session).not.toHaveProperty("budget_usd");

    const listResponse = await listSessions();
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as { sessions: Session[] };
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]).not.toHaveProperty("budget_usd");
  });
});
