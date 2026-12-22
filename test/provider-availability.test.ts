/**
 * FreeHand availability (native Windows is now supported — FreeHand ships a
 * Windows Preview installed via install.ps1) and prompt-gating boundary
 * tests. Runs in the node environment (no jsdom / real agent binaries):
 *  - pure prompt decisions (lib/provider-availability.ts)
 *  - the Dispatch delivery gate (lib/providers/host-support.ts)
 *  - API route + executor enforcement (sessions, orchestrate/spawn, dispatch
 *    repos, projects PATCH, Command Stoa create_session).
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
import { launchPromptForAgent } from "@/lib/provider-availability";
import { dispatchProviderError } from "@/lib/providers/host-support";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  isWindows: true,
}));

const mocks = vi.hoisted(() => ({
  spawnWorker: vi.fn(),
}));

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    get isWindows() {
      return holder.isWindows;
    },
  };
});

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

vi.mock("@/lib/orchestration", () => ({
  spawnWorker: mocks.spawnWorker,
}));

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as orchestrateSpawn } from "@/app/api/orchestrate/spawn/route";
import { POST as createDispatchRepo } from "@/app/api/dispatch/repos/route";
import { PATCH as patchDispatchRepo } from "@/app/api/dispatch/repos/[id]/route";
import { PATCH as patchProject } from "@/app/api/projects/[id]/route";
import { executeCreateSession } from "@/lib/command/create-session";

function jsonRequest(url: string, body: unknown, method = "POST"): NextRequest {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

const PROJECT_ID = "proj_providers";
let fixtureRoot = "";
let projectRoot = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec(
    "DELETE FROM sessions; DELETE FROM dispatch_repos; DELETE FROM projects;"
  );
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-provider-gates-"));
  projectRoot = path.join(fixtureRoot, "project");
  mkdirSync(projectRoot, { recursive: true });
  queries
    .createProject(holder.db)
    .run(PROJECT_ID, "Providers", projectRoot, "claude", "sonnet", null, 1);
  holder.isWindows = true;
  vi.clearAllMocks();
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("provider-availability — pure prompt decisions", () => {
  it("never submits a hidden launch prompt for FreeHand, and trims for others", () => {
    expect(launchPromptForAgent("freehand", "fix the bug")).toBeNull();
    expect(launchPromptForAgent("freehand", "   ")).toBeNull();
    expect(launchPromptForAgent("opencode", "  fix the bug  ")).toBe(
      "fix the bug"
    );
    expect(launchPromptForAgent("claude", "fix the bug")).toBe("fix the bug");
    expect(launchPromptForAgent("opencode", "   ")).toBeNull();
  });
});

describe("host-support — dispatch delivery gate", () => {
  it("rejects FreeHand for Dispatch (no launch-prompt flag)", () => {
    expect(dispatchProviderError("freehand")).toContain("launch prompt");
  });

  it("accepts prompt-capable providers", () => {
    expect(dispatchProviderError("opencode")).toBeNull();
    expect(dispatchProviderError("claude")).toBeNull();
  });
});

describe("POST /api/sessions + POST /api/orchestrate/spawn FreeHand acceptance", () => {
  it("creates a FreeHand session on native Windows — no host gate, no WSL2 error", async () => {
    const res = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "freehand",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const body = (await res.json()) as { session: Session; error?: string };
    expect(res.status, body.error).toBe(201);
    expect(body.session.agent_type).toBe("freehand");
  });

  it("allows FreeHand on POSIX too, and OpenCode on native Windows", async () => {
    holder.isWindows = false;
    const posix = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "freehand",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const posixBody = (await posix.json()) as {
      session: Session;
      error?: string;
    };
    expect(posix.status, posixBody.error).toBe(201);
    expect(posixBody.session).toMatchObject({ agent_type: "freehand" });

    holder.isWindows = true;
    const win = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "opencode",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const winBody = (await win.json()) as { session: Session; error?: string };
    expect(win.status, winBody.error).toBe(201);
    // OpenCode picks its model in-session (/models), so Stoa records none.
    expect(winBody.session).toMatchObject({ agent_type: "opencode" });
    expect(winBody.session.model || null).toBeNull();
  });

  it("passes FreeHand through orchestrate/spawn to spawnWorker on native Windows", async () => {
    mocks.spawnWorker.mockResolvedValue({ id: "worker-1" });
    const res = await orchestrateSpawn(
      jsonRequest("http://stoa.local/api/orchestrate/spawn", {
        conductorSessionId: "conductor-1",
        task: "do work",
        workingDirectory: projectRoot,
        agentType: "freehand",
      })
    );
    expect(res.status).toBe(200);
    expect(mocks.spawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: "freehand" })
    );
  });
});

describe("Dispatch repos gate (POST + PATCH)", () => {
  const repoBody = {
    repoPath: "~/repos/app",
    repoSlug: "owner/app",
  };

  it("rejects FreeHand on POST even on POSIX, and accepts OpenCode", async () => {
    holder.isWindows = false;
    const rejected = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "freehand",
      })
    );
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { error: string }).error).toContain(
      "launch prompt"
    );

    const accepted = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "opencode",
      })
    );
    expect(accepted.status).toBe(201);
    expect(
      ((await accepted.json()) as { repo: { agent_type: string } }).repo
        .agent_type
    ).toBe("opencode");
  });

  it("rejects switching an existing repo to FreeHand, but still allows non-agent edits", async () => {
    const created = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "opencode",
      })
    );
    const { repo } = (await created.json()) as { repo: { id: string } };
    const params = Promise.resolve({ id: repo.id });

    const rejected = await patchDispatchRepo(
      jsonRequest(
        `http://stoa.local/api/dispatch/repos/${repo.id}`,
        { agentType: "freehand" },
        "PATCH"
      ),
      { params }
    );
    expect(rejected.status).toBe(400);

    const quotaOnly = await patchDispatchRepo(
      jsonRequest(
        `http://stoa.local/api/dispatch/repos/${repo.id}`,
        { dailyQuota: 3 },
        "PATCH"
      ),
      { params }
    );
    expect(quotaOnly.status).toBe(200);
  });
});

describe("PATCH /api/projects/[id] agent validation", () => {
  it("accepts OpenCode and FreeHand project defaults and rejects unknown agents", async () => {
    const params = Promise.resolve({ id: PROJECT_ID });

    const bad = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "not-an-agent" },
        "PATCH"
      ),
      { params }
    );
    expect(bad.status).toBe(400);

    const openCode = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "opencode", defaultModel: "kimi/k3.1-pro" },
        "PATCH"
      ),
      { params }
    );
    expect(openCode.status).toBe(200);
    expect(
      ((await openCode.json()) as { project: { agent_type: string } }).project
        .agent_type
    ).toBe("opencode");

    const freehand = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "freehand", defaultModel: "glm-5.4" },
        "PATCH"
      ),
      { params }
    );
    expect(freehand.status).toBe(200);
    expect(
      ((await freehand.json()) as { project: { agent_type: string } }).project
        .agent_type
    ).toBe("freehand");
  });
});

describe("Command Stoa + launch-prompt boundaries", () => {
  const resolvedProject = {
    id: PROJECT_ID,
    working_directory: projectRoot,
    default_model: "sonnet",
  };

  it("executeCreateSession creates a FreeHand session on native Windows (no host rejection)", () => {
    const created = executeCreateSession(
      { projectId: PROJECT_ID, agentType: "freehand" },
      resolvedProject
    );
    expect(created.id).toBeTruthy();
    expect(
      holder.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()
    ).toMatchObject({ n: 1 });
  });

  it("executeCreateSession never returns a seed prompt for FreeHand", () => {
    const created = executeCreateSession(
      {
        projectId: PROJECT_ID,
        agentType: "freehand",
        initialPrompt: "do not drop me silently",
      },
      resolvedProject
    );
    expect(created.initialPrompt).toBeUndefined();

    const openCode = executeCreateSession(
      {
        projectId: PROJECT_ID,
        agentType: "opencode",
        initialPrompt: "  fix the tests  ",
      },
      resolvedProject
    );
    expect(openCode.initialPrompt).toBe("fix the tests");
  });
});
