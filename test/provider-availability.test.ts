/**
 * Provider availability on ordinary interactive sessions (POST /api/sessions):
 * all nine agent harnesses plus plain Terminal (`shell`) are accepted on native
 * Windows and POSIX with no host/WSL gate, FreeHand keeps its own connection
 * routing, OpenCode records no launch model, and unknown agents are refused.
 * Runs in the node environment (no real agent binaries or PTY spawns).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  isWindows: true,
  allowedRoot: "",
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

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () =>
      holder.allowedRoot ? [holder.allowedRoot] : actual.getAllowedPathRoots(),
  };
});

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { PROVIDER_IDS } from "@/lib/providers/registry";

function jsonRequest(url: string, body: unknown): NextRequest {
  return new Request(url, {
    method: "POST",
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
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
  fixtureRoot = realpathSync(
    mkdtempSync(path.join(tmpDir(), "stoa-provider-gates-"))
  );
  holder.allowedRoot = fixtureRoot;
  projectRoot = path.join(fixtureRoot, "project");
  mkdirSync(projectRoot, { recursive: true });
  queries.createProject(holder.db).run(PROJECT_ID, "Providers", projectRoot);
  holder.isWindows = true;
  vi.clearAllMocks();
});

afterEach(() => {
  if (fixtureRoot)
    rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5 });
});

afterAll(() => {
  holder.db.close();
});

describe("POST /api/sessions provider availability", () => {
  it("creates a FreeHand session on native Windows — no host gate, no WSL error", async () => {
    const res = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "freehand",
        workingDirectory: projectRoot,
      })
    );
    const body = (await res.json()) as { session: Session; error?: string };
    expect(res.status, body.error).toBe(201);
    expect(body.session.agent_type).toBe("freehand");
  });

  it("allows FreeHand on POSIX too, and OpenCode on native Windows with no model recorded", async () => {
    holder.isWindows = false;
    const posix = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "freehand",
        workingDirectory: projectRoot,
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
      })
    );
    const winBody = (await win.json()) as { session: Session; error?: string };
    expect(win.status, winBody.error).toBe(201);
    expect(winBody.session).toMatchObject({ agent_type: "opencode" });
    expect(winBody.session.model || null).toBeNull();
  });

  it("accepts all nine agent harnesses plus shell on native Windows and rejects unknown agents", async () => {
    expect(PROVIDER_IDS).toHaveLength(10);
    for (const agentType of PROVIDER_IDS) {
      const res = await createSession(
        jsonRequest("http://stoa.local/api/sessions", {
          projectId: PROJECT_ID,
          agentType,
          workingDirectory: projectRoot,
        })
      );
      const body = (await res.json()) as { session?: Session; error?: string };
      expect(res.status, `${agentType}: ${body.error}`).toBe(201);
      expect(body.session?.agent_type).toBe(agentType);
    }

    const bad = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "not-an-agent",
        workingDirectory: projectRoot,
      })
    );
    expect(bad.status).toBe(400);
  });
});
