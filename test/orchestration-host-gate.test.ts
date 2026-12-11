/**
 * Real spawnWorker host gate: on native Windows, FreeHand must throw BEFORE
 * creating a worktree or inserting a session row (no orphaned worktree/row).
 * @/lib/orchestration is NOT mocked here — only its I/O seams are.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  isWindows: true,
}));

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
  backendCreate: vi.fn(),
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

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return { ...actual, createWorktree: mocks.createWorktree };
});

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ create: mocks.backendCreate }),
  useContainer: () => false,
}));

import { spawnWorker } from "@/lib/orchestration";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec("DELETE FROM sessions;");
  holder.isWindows = true;
  vi.clearAllMocks();
});

describe("spawnWorker — FreeHand host gate", () => {
  it("rejects FreeHand on native Windows before any worktree or DB row", async () => {
    await expect(
      spawnWorker({
        task: "implement the thing",
        workingDirectory: "~/project",
        agentType: "freehand",
        useWorktree: true,
      })
    ).rejects.toThrow(/WSL2/);
    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(mocks.backendCreate).not.toHaveBeenCalled();
    expect(
      holder.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()
    ).toMatchObject({ n: 0 });
  });
});
