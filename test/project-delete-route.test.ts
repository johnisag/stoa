import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

// In-memory DB swap as in test/startup-commands-routes.test.ts.
const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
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

vi.mock("@/lib/dev-servers", () => ({
  removeServer: vi.fn(async () => {}),
}));

import { db, queries } from "@/lib/db";
import { removeServer } from "@/lib/dev-servers";
import { DELETE } from "@/app/api/projects/[id]/route";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const req = (): any => ({
  url: "http://x",
  headers: new Headers(),
});
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
});

afterAll(() => {
  holder.db.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec("DELETE FROM dev_servers; DELETE FROM projects;");
});

describe("DELETE /api/projects/[id] dev-server cleanup", () => {
  it("removes the project's running dev servers before deleting the project", async () => {
    queries
      .createProject(db)
      .run("proj1", "P1", "~/p1", "claude", "sonnet", null, 1);
    queries
      .createDevServer(db)
      .run(
        "ds1",
        "proj1",
        "node",
        "web",
        "npm run dev",
        "running",
        1234,
        null,
        "[3000]",
        "~/p1"
      );
    queries
      .createDevServer(db)
      .run(
        "ds2",
        "proj1",
        "docker",
        "db",
        "docker compose up",
        "running",
        null,
        "cid1",
        "[5432]",
        "~/p1"
      );

    const res = await DELETE(req(), ctx("proj1"));

    expect(res.status).toBe(200);
    expect(
      vi
        .mocked(removeServer)
        .mock.calls.map((c) => c[0])
        .sort()
    ).toEqual(["ds1", "ds2"]);
    expect(queries.getProject(db).get("proj1")).toBeUndefined();
    expect(queries.getDevServersByProject(db).all("proj1")).toHaveLength(0);
  });

  it("404s for an unknown project without calling removeServer", async () => {
    const res = await DELETE(req(), ctx("nope"));

    expect(res.status).toBe(404);
    expect(removeServer).not.toHaveBeenCalled();
  });
});
