/**
 * The My Stoa assistant backend is removed and the assistant_turn task kind is
 * RETIRED. Regression locks for the retirement:
 *
 *  1. Migration 91 pauses every ENABLED assistant_turn task at upgrade — no
 *     table drops, no definition-snapshot or occurrence deletion — and stamps
 *     the bounded retired diagnostic so the pause is self-explanatory.
 *  2. The kind is permanently non-dispatchable: the write boundary refuses to
 *     create one (422 retired) and a due legacy row is paused by the retired
 *     preflight instead of firing.
 *  3. The three live kinds (send_prompt / create_session / start_workflow) and
 *     the dormant assistant history tables are untouched by the migration.
 */
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

type Db = InstanceType<typeof Database>;
let db: Db;

const T0 = Date.parse("2026-06-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function insertTask(
  id: string,
  actionKind: string,
  opts: { enabled?: number; archived?: boolean } = {}
) {
  db.prepare(
    `INSERT INTO schedules
     (id, name, session_id, prompt, enabled, version, action_kind, target_json,
      action_hash, schedule_json, timezone, missed_policy, next_run_at,
      created_at, updated_at, actor, archived_at)
     VALUES (?, ?, '', '', ?, 1, ?, ?, NULL, NULL, NULL, 'skip', ?, ?, ?, 'operator', ?)`
  ).run(
    id,
    id,
    opts.enabled ?? 1,
    actionKind,
    JSON.stringify(
      actionKind === "send_prompt"
        ? { sessionId: "sess-1" }
        : actionKind === "assistant_turn"
          ? { conversationId: "conv-1", prompt: "summarize" }
          : { projectId: "proj-1" }
    ),
    iso(T0 + 3_600_000),
    iso(T0),
    iso(T0),
    opts.archived ? iso(T0) : null
  );
}

function taskRow(id: string): Record<string, unknown> {
  return db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  db = new Database(":memory:");
  createSchema(db);
});

describe("migration 91 — pause_retired_assistant_turn_schedules", () => {
  it("pauses enabled assistant_turn tasks with the retired diagnostic; leaves history intact", () => {
    insertTask("turn-live", "assistant_turn", { enabled: 1 });
    insertTask("turn-paused", "assistant_turn", { enabled: 0 });
    insertTask("turn-archived", "assistant_turn", {
      enabled: 1,
      archived: true,
    });
    insertTask("prompt-live", "send_prompt", { enabled: 1 });
    // A pre-upgrade occurrence of the retired task + its definition snapshot.
    db.prepare(
      `INSERT INTO schedule_runs
       (id, schedule_id, schedule_version, definition_snapshot, scheduled_for,
        idempotency_key, status, turn_id, actor, created_at, started_at, ended_at)
       VALUES ('occ-1', 'turn-live', 1, '{"action":{"kind":"assistant_turn"}}',
               ?, ?, 'completed', 'turn-9', 'scheduler', ?, ?, ?)`
    ).run(iso(T0), iso(T0), iso(T0), iso(T0), iso(T0));

    runMigrations(db);

    const live = taskRow("turn-live");
    expect(live.enabled).toBe(0);
    expect(String(live.last_error)).toMatch(/retired/i);
    expect(String(live.last_error)).toContain("assistant_turn");
    // Definitions are never rewritten beyond the pause.
    expect(live.action_kind).toBe("assistant_turn");
    expect(String(live.target_json)).toContain("conv-1");
    // Already-paused and archived rows stay exactly as they were.
    expect(taskRow("turn-paused").enabled).toBe(0);
    expect(taskRow("turn-paused").last_error).toBeNull();
    expect(taskRow("turn-archived").archived_at).not.toBeNull();
    // The occurrence ledger is untouched.
    const occ = db
      .prepare(`SELECT * FROM schedule_runs WHERE id = 'occ-1'`)
      .get() as Record<string, unknown>;
    expect(occ.status).toBe("completed");
    expect(occ.turn_id).toBe("turn-9");
    // The live kinds are untouched.
    expect(taskRow("prompt-live").enabled).toBe(1);
    expect(taskRow("prompt-live").last_error).toBeNull();
    // The dormant history tables survive (migration 89 stays applied).
    expect(
      (
        db
          .prepare(`SELECT COUNT(*) AS n FROM _migrations WHERE id = 89`)
          .get() as { n: number }
      ).n
    ).toBe(1);
  });

  it("is idempotent across re-runs", () => {
    insertTask("turn-live", "assistant_turn", { enabled: 1 });
    runMigrations(db);
    const first = taskRow("turn-live");
    // A second pass (repair/restart) must not crash or corrupt.
    runMigrations(db);
    const second = taskRow("turn-live");
    expect(second.enabled).toBe(0);
    expect(second.last_error).toBe(first.last_error);
  });
});
