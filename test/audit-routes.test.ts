import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { COMMAND_AUDIT_KEY } from "@/lib/command/audit";
import { internalSessionProfile } from "./internal-session-fixture";

// Drive the real route handlers against a real in-memory DB — only getDb() is
// swapped for the test database; queries/readers/backend-key logic stay real.
const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => holder.db };
});

import { queries } from "@/lib/db";
import { GET as fleetAudit } from "@/app/api/audit/route";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const reqOf = (url: string): any => ({ url });

const db = () => holder.db;
const addEvent = (
  key: string,
  type: string,
  createdAt: number,
  payload: string | null = null
) => queries.appendSessionEvent(db()).run(key, type, payload, createdAt);

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM session_events; DELETE FROM sessions; DELETE FROM projects;"
  );
  queries
    .createProject(db())
    .run("proj1", "grid", "~/work/grid", "claude", "sonnet", null, 1);
  // Session "sess-a" has tmux_name "claude-a", so its backend key is exactly "claude-a".
  queries
    .createSession(db())
    .run(
      "sess-a",
      "My Agent",
      "claude-a",
      "~/work/grid",
      null,
      "opus",
      null,
      "/",
      "claude",
      0,
      "proj1"
    );
  const internalProfile = internalSessionProfile("fleet_supervisor");
  db()
    .prepare(
      `INSERT INTO sessions (
        id, name, tmux_name, working_directory, group_path, agent_type,
        session_role, launch_profile_json, launch_profile_hash
      ) VALUES (
        'internal-supervisor', 'Managed supervisor', 'claude-internal',
        '~/tmp/internal', '__fleet_internal__', 'claude', 'fleet_supervisor',
        ?, ?
      )`
    )
    .run(internalProfile.profileJson, internalProfile.profileHash);
  addEvent("claude-a", "session_create", 100);
  addEvent("claude-a", "input_text", 300, '{"length":5}');
  addEvent("claude-a", "input_enter", 400);
  addEvent("claude-ghost", "session_kill", 500); // no session row (deleted)
  addEvent(COMMAND_AUDIT_KEY, "command_executed", 600);
  addEvent("claude-internal", "input_text", 700, '{"secret":true}');
});

describe("GET /api/audit (fleet)", () => {
  it("returns all events enriched with the session name", async () => {
    const res = await fleetAudit(reqOf("http://x/api/audit"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.total).toBe(5);
    const byKey = Object.fromEntries(
      body.events.map(
        (e: { session_key: string; session_name: string | null }) => [
          e.session_key,
          e.session_name,
        ]
      )
    );
    expect(byKey["claude-a"]).toBe("My Agent"); // enriched
    expect(byKey[COMMAND_AUDIT_KEY]).toBe("Command Stoa"); // synthetic key labelled
    expect(byKey["claude-ghost"]).toBeNull(); // deleted session → no name
  });

  it("?session=<id> scopes to that session's backend key", async () => {
    const res = await fleetAudit(reqOf("http://x/api/audit?session=sess-a"));
    const body = await res.json();
    expect(body.total).toBe(3);
    expect(
      body.events.every(
        (e: { session_key: string }) => e.session_key === "claude-a"
      )
    ).toBe(true);
  });

  it("?session=<missing> → 404", async () => {
    const res = await fleetAudit(reqOf("http://x/api/audit?session=ghost"));
    expect(res.status).toBe(404);
  });

  it("hides internal events fleet-wide and rejects direct internal scoping", async () => {
    const fleet = await fleetAudit(reqOf("http://x/api/audit"));
    const body = await fleet.json();
    expect(body.total).toBe(5);
    expect(
      body.events.some(
        (event: { session_key: string }) =>
          event.session_key === "claude-internal"
      )
    ).toBe(false);

    const scoped = await fleetAudit(
      reqOf("http://x/api/audit?session=internal-supervisor")
    );
    expect(scoped.status).toBe(409);
  });

  it("format=csv streams a fleet download", async () => {
    const res = await fleetAudit(reqOf("http://x/api/audit?format=csv"));
    expect(res.headers.get("content-type")).toContain("text/csv");
    const text = await res.text();
    expect(text).toContain("Command Stoa");
  });
});
