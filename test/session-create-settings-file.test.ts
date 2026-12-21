/**
 * POST /api/sessions settingsFile: a settings file NAME in Claude Code's config
 * dir that launches the session with `claude --settings <file>`. The default
 * passes no flag; anything else is stored only as an existing file Stoa
 * resolved itself, and never for another agent. Forks keep their parent's file
 * so the branch stays on the same provider backend.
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
import { randomUUID } from "crypto";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  claudeDir: "",
}));

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
  prepareSnapshotFork: vi.fn(),
  runClaudeOneshot: vi.fn(),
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
      return holder.db;
    },
    getDb: () => holder.db,
  };
});

// The route resolves a name against the REAL Claude config dir. Point that one
// resolver at a fixture dir, so nothing here reads ~/.claude.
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

// A native fork reads the parent's transcript usage for its cost baseline.
vi.mock("@/lib/session-cost", () => ({
  readClaudeSessionUsage: vi.fn(async () => null),
}));

vi.mock("@/lib/checkpoints", () => ({
  prepareForkFromSnapshot: mocks.prepareSnapshotFork,
  createCheckpoint: vi.fn(async () => ({ id: "cp-fork-origin" })),
  buildForkFeatureName: () => "settings-fork",
}));

vi.mock("@/lib/claude-oneshot", () => ({
  runClaudeOneshot: mocks.runClaudeOneshot,
}));

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as forkSession } from "@/app/api/sessions/[id]/fork/route";
import { POST as forkSnapshot } from "@/app/api/sessions/[id]/snapshots/[seq]/fork/route";
import { POST as summarizeSession } from "@/app/api/sessions/[id]/summarize/route";

const KIMI_FILE = "settings-kimi.json";
const MISSING_FILE = "settings-glm.json";
const INVALID_NAME_ERROR =
  "settingsFile must be a settings file name in ~/.claude (for example settings-kimi.json)";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function createBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Settings",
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

function storedSettingsFile(id: string): string | null | undefined {
  return (queries.getSession(holder.db).get(id) as Session).settings_file;
}

function insertParent(settingsFile: string | null): string {
  const id = randomUUID();
  queries
    .createSession(holder.db)
    .run(
      id,
      "Parent",
      `claude-${id}`,
      projectRoot,
      null,
      "sonnet",
      null,
      "sessions",
      "claude",
      0,
      "proj1"
    );
  if (settingsFile) {
    queries.setSessionSettingsFile(holder.db).run(settingsFile, id);
  }
  return id;
}

// One shape for every response these routes return; each test reads its fields.
interface RouteBody {
  error: string;
  session: Session;
  newSession: Session;
}

async function responseBody(response: Response): Promise<RouteBody> {
  return (await response.json()) as RouteBody;
}

// The summarize route sleeps 2 s after creating its backend session. The
// assertion doesn't need that wait, so let the timer fire at once.
function fireTimersImmediately() {
  const realSetTimeout = globalThis.setTimeout;
  return vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((fn: () => void) =>
      realSetTimeout(fn, 0)) as unknown as typeof setTimeout);
}

let fixtureRoot = "";
let projectRoot = "";
let kimiPath = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");

  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-session-settings-"));
  projectRoot = path.join(fixtureRoot, "project");
  holder.claudeDir = path.join(fixtureRoot, "claude");
  for (const dir of [projectRoot, holder.claudeDir]) {
    mkdirSync(dir);
  }
  // Only the custom file exists: the fixture has no settings.json, which is
  // how a default Claude Code install looks too.
  kimiPath = path.join(holder.claudeDir, KIMI_FILE);
  writeFileSync(kimiPath, "{}");

  queries
    .createProject(holder.db)
    .run("proj1", "Project", projectRoot, "claude", "sonnet", null, 1);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("POST /api/sessions settingsFile", () => {
  it.each([
    ["absent", undefined],
    ["null", null],
    ["empty", ""],
    ["whitespace", "   "],
    ['"settings.json"', "settings.json"],
  ])(
    "stores no settings file for the default (%s), with no settings.json on disk",
    async (_label, settingsFile) => {
      const response = await createSession(
        request(createBody({ settingsFile }))
      );
      expect(response.status).toBe(201);
      const { session } = await responseBody(response);
      expect(session.settings_file).toBeNull();
      expect(storedSettingsFile(session.id)).toBeNull();
    }
  );

  it("keeps the default flag-free when ~/.claude/settings.json exists", async () => {
    writeFileSync(path.join(holder.claudeDir, "settings.json"), "{}");
    const response = await createSession(
      request(createBody({ settingsFile: "settings.json" }))
    );
    expect(response.status).toBe(201);
    const { session } = await responseBody(response);
    expect(storedSettingsFile(session.id)).toBeNull();
  });

  it("stores the resolved absolute path of an existing settings file", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: KIMI_FILE }))
    );
    expect(response.status).toBe(201);
    const { session } = await responseBody(response);
    expect(session.settings_file).toBe(kimiPath);
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it("ignores spaces around the file name", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: `  ${KIMI_FILE}  ` }))
    );
    expect(response.status).toBe(201);
    const { session } = await responseBody(response);
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it.each([
    ["a parent-folder escape", "../settings-kimi.json"],
    ["a subfolder", "sub/settings-kimi.json"],
    ["a hidden file", ".claude/settings-kimi.json"],
    ["a name without 'settings'", "kimi.json"],
    ["another extension", "settings-kimi.txt"],
    ["shell characters", "settings-kimi.json;echo pwned"],
    ["a very long name", `settings-${"a".repeat(70)}.json`],
  ])("rejects %s as a settings file name", async (_label, settingsFile) => {
    const response = await createSession(request(createBody({ settingsFile })));
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(INVALID_NAME_ERROR);
    expect(sessionCount()).toBe(0);
  });

  it("rejects even the real absolute path of an existing file", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: kimiPath }))
    );
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(INVALID_NAME_ERROR);
    expect(sessionCount()).toBe(0);
  });

  it("rejects a valid name whose file is missing", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: MISSING_FILE }))
    );
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(
      `Settings file not found in ~/.claude: ${MISSING_FILE}`
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects a folder named like a settings file", async () => {
    mkdirSync(path.join(holder.claudeDir, "settings-folder.json"));
    const response = await createSession(
      request(createBody({ settingsFile: "settings-folder.json" }))
    );
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(
      "Settings file not found in ~/.claude: settings-folder.json"
    );
    expect(sessionCount()).toBe(0);
  });

  it.each([
    ["a number", 42],
    ["a boolean", true],
    ["an object", { name: KIMI_FILE }],
    ["an array", [KIMI_FILE]],
  ])("rejects %s", async (_label, settingsFile) => {
    const response = await createSession(request(createBody({ settingsFile })));
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(
      "settingsFile must be a string"
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects the settings file before creating a worktree", async () => {
    const response = await createSession(
      request(
        createBody({
          useWorktree: true,
          featureName: "risky",
          baseBranch: "main",
          settingsFile: "../settings-kimi.json",
        })
      )
    );
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(INVALID_NAME_ERROR);
    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(sessionCount()).toBe(0);
  });
});

describe("POST /api/sessions settingsFile for another agent", () => {
  it("rejects a custom settings file", async () => {
    const response = await createSession(
      request(createBody({ agentType: "codex", settingsFile: KIMI_FILE }))
    );
    expect(response.status).toBe(400);
    expect((await responseBody(response)).error).toBe(
      "settingsFile is only supported for Claude Code"
    );
    expect(sessionCount()).toBe(0);
  });

  it.each([null, "", "settings.json"])(
    "accepts the default (%s)",
    async (settingsFile) => {
      const response = await createSession(
        request(createBody({ agentType: "codex", settingsFile }))
      );
      expect(response.status).toBe(201);
      const { session } = await responseBody(response);
      expect(session.agent_type).toBe("codex");
      expect(storedSettingsFile(session.id)).toBeNull();
    }
  );
});

describe("forks keep the parent's settings file", () => {
  it("a plain fork copies it", async () => {
    const parentId = insertParent(kimiPath);
    const response = await forkSession(request({}) as never, {
      params: Promise.resolve({ id: parentId }),
    });
    expect(response.status).toBe(201);
    const { session } = await responseBody(response);
    expect(session.parent_session_id).toBe(parentId);
    expect(session.settings_file).toBe(kimiPath);
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it("a snapshot fork copies it", async () => {
    const parentId = insertParent(kimiPath);
    mocks.prepareSnapshotFork.mockResolvedValue({
      worktreePath: path.join(fixtureRoot, "fork-worktree"),
      branchName: "feature/fork",
      projectPath: projectRoot,
      sourceCheckpointId: null,
    });
    const response = await forkSnapshot(request({}) as never, {
      params: Promise.resolve({ id: parentId, seq: "1" }),
    });
    expect(response.status).toBe(201);
    const { session } = await responseBody(response);
    expect(session.parent_session_id).toBe(parentId);
    expect(session.settings_file).toBe(kimiPath);
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it("a summarize fork copies it", async () => {
    const parentId = insertParent(kimiPath);
    mocks.backend.capture.mockResolvedValue("scrollback ".repeat(30));
    mocks.runClaudeOneshot.mockResolvedValue("A summary of the work.");
    fireTimersImmediately();
    const response = await summarizeSession(
      request({ createFork: true, sendContext: false }) as never,
      { params: Promise.resolve({ id: parentId }) }
    );
    expect(response.status).toBe(200);
    const { newSession } = await responseBody(response);
    expect(newSession.settings_file).toBe(kimiPath);
    expect(storedSettingsFile(newSession.id)).toBe(kimiPath);
    expect(mocks.backend.create).toHaveBeenCalledTimes(1);
  });

  it("a fork created through POST /api/sessions copies it unless the request sends a value", async () => {
    const parentId = insertParent(kimiPath);
    const glmPath = path.join(holder.claudeDir, "settings-glm.json");
    writeFileSync(glmPath, "{}");
    const cases: Array<[Record<string, unknown>, string | null]> = [
      // Omitted or null: the parent's file.
      [{ parentSessionId: parentId }, kimiPath],
      [{ parentSessionId: parentId, settingsFile: null }, kimiPath],
      // A file of its own.
      [
        { parentSessionId: parentId, settingsFile: "settings-glm.json" },
        glmPath,
      ],
      // The default, asked for explicitly: back to no flag.
      [{ parentSessionId: parentId, settingsFile: "settings.json" }, null],
      // Never for another agent.
      [{ parentSessionId: parentId, agentType: "codex" }, null],
    ];

    const stored: Array<string | null | undefined> = [];
    for (const [extra] of cases) {
      const response = await createSession(request(createBody(extra)));
      expect(response.status).toBe(201);
      const { session } = await responseBody(response);
      stored.push(storedSettingsFile(session.id));
    }
    expect(stored).toEqual(cases.map(([, wanted]) => wanted));
  });

  it("a summarize fork is refused while the file is gone, before any work", async () => {
    const gone = path.join(holder.claudeDir, "settings-gone.json");
    const parentId = insertParent(gone);

    const response = await summarizeSession(
      request({ createFork: true, sendContext: false }) as never,
      { params: Promise.resolve({ id: parentId }) }
    );

    expect(response.status).toBe(409);
    expect((await responseBody(response)).error).toBe(
      `Settings file not found: ${gone}`
    );
    expect(mocks.runClaudeOneshot).not.toHaveBeenCalled();
    expect(mocks.backend.create).not.toHaveBeenCalled();
    expect(sessionCount()).toBe(1);
  });

  it("keeps every fork on the default settings when the parent is", async () => {
    const parentId = insertParent(null);
    mocks.prepareSnapshotFork.mockResolvedValue({
      worktreePath: path.join(fixtureRoot, "fork-worktree"),
      branchName: "feature/fork",
      projectPath: projectRoot,
      sourceCheckpointId: null,
    });
    mocks.backend.capture.mockResolvedValue("scrollback ".repeat(30));
    mocks.runClaudeOneshot.mockResolvedValue("A summary of the work.");
    fireTimersImmediately();
    const responses = [
      await forkSession(request({}) as never, {
        params: Promise.resolve({ id: parentId }),
      }),
      await forkSnapshot(request({}) as never, {
        params: Promise.resolve({ id: parentId, seq: "1" }),
      }),
      await summarizeSession(
        request({ createFork: true, sendContext: false }) as never,
        { params: Promise.resolve({ id: parentId }) }
      ),
    ];
    expect(responses.map((response) => response.status)).toEqual([
      201, 201, 200,
    ]);
    for (const response of responses) {
      const { session, newSession } = await responseBody(response);
      expect((session ?? newSession).settings_file).toBeNull();
    }
  });
});
