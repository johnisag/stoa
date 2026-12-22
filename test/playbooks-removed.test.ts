/**
 * Playbooks are removed (V3 SES-005/010-012). A legacy create body carrying
 * `playbookId` is refused with a stable REMOVED_FIELD code before the route
 * touches the database or the backend; the /api/playbooks routes are gone and
 * absent from the public API manifest; and a dormant `playbooks` row (the
 * table and its migration stay for data preservation) is never read into a
 * session prompt.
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
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";
import { PUBLIC_API_ENDPOINTS } from "@/lib/api-manifest";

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
  buildForkFeatureName: () => "playbook-test",
}));

vi.mock("@/lib/claude-oneshot", () => ({
  runClaudeOneshot: vi.fn(),
}));

import { queries } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function createBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Playbook",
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

function playbookCount(): number {
  return (
    holder.db.prepare("SELECT COUNT(*) AS count FROM playbooks").get() as {
      count: number;
    }
  ).count;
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
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-playbook-removed-"));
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

describe("POST /api/sessions — the removed playbookId field", () => {
  it.each([
    ["an id string", "pb1"],
    ["an empty string", ""],
    ["null", null],
    ["a number", 123],
  ])(
    "rejects a body containing playbookId (%s) with 400 REMOVED_FIELD before any side effect",
    async (_label, playbookId) => {
      const response = await createSession(request(createBody({ playbookId })));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: expect.any(String),
        code: "REMOVED_FIELD",
        field: "playbookId",
      });
      // Not one database read, no row, no backend session.
      expect(holder.dbReads).toBe(0);
      expect(sessionCount()).toBe(0);
      expect(mocks.backend.create).not.toHaveBeenCalled();
      expect(mocks.createWorktree).not.toHaveBeenCalled();
    }
  );
});

describe("no dormant playbooks row is read into a launch prompt", () => {
  beforeEach(() => {
    // Seed the dormant storage directly (the table + migration stay; the query
    // layer no longer knows the table exists).
    holder.db
      .prepare(
        "INSERT INTO playbooks (id, name, body, project_id, pinned) VALUES (?, ?, ?, ?, ?)"
      )
      .run("pb_pin", "Pinned", "DORMANT PINNED BODY", "proj1", 1);
    holder.db
      .prepare(
        "INSERT INTO playbooks (id, name, body, project_id, pinned) VALUES (?, ?, ?, NULL, 0)"
      )
      .run("pb_global", "Global", "DORMANT GLOBAL BODY");
  });

  it("composes only what the request sent, and leaves the rows untouched", async () => {
    const response = await createSession(
      request(createBody({ initialPrompt: "hello world" }))
    );
    expect(response.status).toBe(201);
    const data = (await response.json()) as {
      initialPrompt?: string;
    };
    expect(data.initialPrompt).toContain("hello world");
    expect(data.initialPrompt ?? "").not.toContain("DORMANT PINNED BODY");
    expect(data.initialPrompt ?? "").not.toContain("DORMANT GLOBAL BODY");
    // Dormant storage is preserved, never executed or cleaned up as a side effect.
    expect(playbookCount()).toBe(2);
  });
});

describe("the playbook API surface is gone", () => {
  it("has no route files under app/api/playbooks (requests fall through to 404)", () => {
    expect(
      existsSync(path.join(process.cwd(), "app", "api", "playbooks"))
    ).toBe(false);
  });

  it("lists no playbook endpoint in the public API manifest", () => {
    expect(
      PUBLIC_API_ENDPOINTS.filter((e) => e.path.includes("playbook"))
    ).toEqual([]);
  });
});
