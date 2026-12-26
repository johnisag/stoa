/**
 * Session-only deletion tombstones and identity fences on clean createSchema.
 * No conductor graph, no members table, no Fleet roles, no migrations.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import {
  claimSessionDeletion,
  commitSessionDeletion,
  isSessionDeletionBackendKeyFenced,
  isSessionDeletionBoundaryFenced,
  isSessionDeletionFenced,
  SessionDeletionRejectedError,
} from "@/lib/session-deletion";

let database: InstanceType<typeof Database>;

function addSession(input: {
  id: string;
  agentType?: string;
  tmuxName?: string | null;
  parentId?: string | null;
}): void {
  const agentType = input.agentType ?? "claude";
  database
    .prepare(
      `INSERT INTO sessions
       (id, name, tmux_name, agent_type, model, auto_approve, approval_mode, parent_session_id)
       VALUES (?, ?, ?, ?, NULL, 0, 'prompt', ?)`
    )
    .run(
      input.id,
      input.id,
      input.tmuxName === undefined
        ? `${agentType}-${input.id}`
        : input.tmuxName,
      agentType,
      input.parentId ?? null
    );
}

beforeEach(() => {
  database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
});

afterEach(() => {
  database.pragma("foreign_keys = ON");
  database.close();
});

describe("session-only deletion claim and commit", () => {
  it("deletes ONLY the target session row and lets ON DELETE SET NULL unfile fork children", () => {
    addSession({ id: "parent" });
    addSession({ id: "fork-child", parentId: "parent" });
    addSession({ id: "bystander" });

    const plan = claimSessionDeletion(database, "parent");
    expect(plan.sessionId).toBe("parent");
    expect(plan.backendKey).toBe("claude-parent");
    commitSessionDeletion(database, plan);

    const remaining = database
      .prepare(`SELECT id, parent_session_id FROM sessions ORDER BY id`)
      .all();
    expect(remaining).toEqual([
      { id: "bystander", parent_session_id: null },
      { id: "fork-child", parent_session_id: null },
    ]);
    // Tombstones only for the claimed session (children are NOT deleted).
    expect(
      database
        .prepare(`SELECT DISTINCT session_id FROM session_deletion_tombstones`)
        .all()
    ).toEqual([{ session_id: "parent" }]);
  });

  it("rejects a missing session or unclaimed commit without side effects", () => {
    addSession({ id: "present" });
    expect(() => claimSessionDeletion(database, "absent")).toThrow(
      SessionDeletionRejectedError
    );
    expect(
      database
        .prepare(`SELECT COUNT(*) n FROM session_deletion_tombstones`)
        .get()
    ).toEqual({ n: 0 });

    expect(() =>
      commitSessionDeletion(database, {
        sessionId: "present",
        backendKey: "claude-present",
        backendKeys: ["claude-present"],
      })
    ).toThrow(/was not claimed/i);
    expect(
      database.prepare(`SELECT id FROM sessions WHERE id = 'present'`).get()
    ).toEqual({ id: "present" });
  });

  it("preflights restrictive foreign-key blockers before publishing a claim", () => {
    addSession({ id: "s1" });
    database.exec(`
      CREATE TABLE test_session_delete_blocker (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id)
      );
      INSERT INTO test_session_delete_blocker (id, session_id)
      VALUES ('blocker', 's1');
    `);

    try {
      expect(() => claimSessionDeletion(database, "s1")).toThrow(
        /database record still references it/i
      );
      expect(
        database
          .prepare(`SELECT COUNT(*) n FROM session_deletion_tombstones`)
          .get()
      ).toEqual({ n: 0 });
    } finally {
      database.exec(`DROP TABLE test_session_delete_blocker`);
    }
  });

  it("rolls back commit when a restrictive FK blocker appears after the claim, and recovers on retry", () => {
    addSession({ id: "s1" });
    const plan = claimSessionDeletion(database, "s1");

    // Simulate an out-of-schema writer adding a NO ACTION reference post-claim.
    database.exec(`
      CREATE TABLE test_session_delete_blocker (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id)
      );
      INSERT INTO test_session_delete_blocker (id, session_id)
      VALUES ('blocker', 's1');
    `);

    try {
      expect(() => commitSessionDeletion(database, plan)).toThrow(
        /foreign key constraint/i
      );
      expect(
        database.prepare(`SELECT id FROM sessions WHERE id = 's1'`).get()
      ).toEqual({ id: "s1" });
      expect(isSessionDeletionFenced(database, "s1")).toBe(true);

      database
        .prepare(`DELETE FROM test_session_delete_blocker WHERE id = 'blocker'`)
        .run();
      commitSessionDeletion(database, plan);
      expect(
        database.prepare(`SELECT id FROM sessions WHERE id = 's1'`).get()
      ).toBeUndefined();
    } finally {
      database.exec(`DROP TABLE test_session_delete_blocker`);
    }
  });

  it("freezes claimed backend identity while permitting status-only progress writes", () => {
    addSession({ id: "s1" });
    claimSessionDeletion(database, "s1");

    expect(() =>
      database
        .prepare(`UPDATE sessions SET tmux_name = 'renamed' WHERE id = 's1'`)
        .run()
    ).toThrow(/session deletion is in progress/i);
    expect(() =>
      database
        .prepare(`UPDATE sessions SET id = 'other-id' WHERE id = 's1'`)
        .run()
    ).toThrow(/session deletion is in progress/i);
    expect(() => addSession({ id: "s1", tmuxName: "other-key" })).toThrow(
      /session deletion is in progress/i
    );

    expect(() =>
      database
        .prepare(`UPDATE sessions SET status = 'dead' WHERE id = 's1'`)
        .run()
    ).not.toThrow();
  });

  it("retains compact tombstone fences after commit even with foreign_keys OFF", () => {
    addSession({ id: "s1", tmuxName: "custom-key" });
    const plan = claimSessionDeletion(database, "s1");
    commitSessionDeletion(database, plan);

    database.pragma("foreign_keys = OFF");
    expect(() => addSession({ id: "s1" })).toThrow(
      /session deletion is in progress/i
    );
    expect(() => addSession({ id: "new", tmuxName: "custom-key" })).toThrow(
      /session deletion is in progress/i
    );
    expect(
      database
        .prepare(`SELECT session_id FROM session_deletion_tombstones`)
        .all()
    ).not.toHaveLength(0);
  });

  it("fences claimed and deleted identities by session id and exact backend keys (custom and canonical)", () => {
    addSession({ id: "s1", agentType: "claude", tmuxName: "custom-tmux-key" });
    const plan = claimSessionDeletion(database, "s1");
    expect(plan.backendKeys.sort()).toEqual(
      ["custom-tmux-key", "claude-s1"].sort()
    );
    expect(isSessionDeletionFenced(database, "s1")).toBe(true);
    expect(isSessionDeletionBackendKeyFenced(database, "custom-tmux-key")).toBe(
      true
    );
    expect(isSessionDeletionBackendKeyFenced(database, "claude-s1")).toBe(true);
    expect(isSessionDeletionBackendKeyFenced(database, "unrelated")).toBe(
      false
    );
    expect(isSessionDeletionBoundaryFenced(database, "s1", [])).toBe(true);
    expect(
      isSessionDeletionBoundaryFenced(database, "other-id", ["claude-s1"])
    ).toBe(true);

    commitSessionDeletion(database, plan);
    expect(isSessionDeletionFenced(database, "s1")).toBe(true);
    expect(isSessionDeletionBackendKeyFenced(database, "custom-tmux-key")).toBe(
      true
    );
  });

  it("prevents another session from reusing a completed backend-key tombstone", () => {
    addSession({ id: "s1", tmuxName: "retired-backend-key" });
    const plan = claimSessionDeletion(database, "s1");
    commitSessionDeletion(database, plan);

    expect(() =>
      database
        .prepare(
          `INSERT INTO sessions (id, name, tmux_name, agent_type)
           VALUES ('replacement', 'Replacement', 'retired-backend-key', 'claude')`
        )
        .run()
    ).toThrow(/session deletion is in progress/i);

    addSession({ id: "unrelated" });
    expect(() =>
      database
        .prepare(
          `UPDATE sessions SET tmux_name = 'retired-backend-key' WHERE id = 'unrelated'`
        )
        .run()
    ).toThrow(/session deletion is in progress/i);
  });
});
