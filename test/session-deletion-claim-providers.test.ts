/**
 * Session-deletion claim backend keys across every current provider
 * (lib/db/session-deletion-claim-schema.ts + lib/session-deletion.ts).
 *
 * A session row with a NULL tmux_name is addressed by `{agent_type}-{id}`.
 * Both the claim insert (JS, backendKeyForSession) and the SQL triggers /
 * migration-82 repair (session-deletion-claim-schema.ts) must reconstruct
 * that key for EVERY registry provider — a stale hardcoded id list silently
 * re-keys e.g. a qwen row as `claude-{id}` and the deletion fence then guards
 * a key the session never had. All databases are in-memory; 3-OS safe.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { ensureSessionDeletionClaimSchema } from "@/lib/db/session-deletion-claim-schema";
import {
  claimConductorSessionDeletion,
  commitConductorSessionDeletion,
} from "@/lib/session-deletion";
import { PROVIDER_IDS } from "@/lib/providers/registry";

let database: InstanceType<typeof Database>;

function addAgentSession(
  id: string,
  agentType: string,
  conductorId: string | null = null
): void {
  database
    .prepare(
      `INSERT INTO sessions (id, name, agent_type, tmux_name, conductor_session_id)
       VALUES (?, ?, ?, NULL, ?)`
    )
    .run(id, id, agentType, conductorId);
}

function deleteMemberKeys(): Array<{
  session_id: string;
  backend_key: string;
}> {
  return database
    .prepare(
      `SELECT session_id, backend_key
       FROM session_deletion_claim_members
       WHERE disposition = 'delete'
       ORDER BY session_id`
    )
    .all() as Array<{ session_id: string; backend_key: string }>;
}

beforeEach(() => {
  database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  runMigrations(database);
});

afterEach(() => database.close());

describe("deletion claim backend keys per provider", () => {
  it("keys every current provider's null-tmux_name row by agent_type, never claude", () => {
    addAgentSession("conductor", "claude");
    for (const provider of PROVIDER_IDS) {
      addAgentSession(`w-${provider}`, provider, "conductor");
    }

    claimConductorSessionDeletion(database, "conductor");

    const keys = deleteMemberKeys();
    expect(keys).toHaveLength(PROVIDER_IDS.length + 1);
    for (const provider of PROVIDER_IDS) {
      expect(keys).toContainEqual({
        session_id: `w-${provider}`,
        backend_key: `${provider}-w-${provider}`,
      });
    }
    expect(keys).toContainEqual({
      session_id: "conductor",
      backend_key: "claude-conductor",
    });
  });

  it("migration-82 repair reconstructs each provider's key from agent_type", () => {
    // The intermediate pre-repair shape (migration 82): the members table has
    // no backend_key column and holds one null-tmux_name row per provider,
    // plus one row of an agent type Stoa no longer knows (it must keep the
    // claude fallback). A standalone in-memory DB stands in for a developer
    // database stuck at that step.
    const legacy = new Database(":memory:");
    try {
      legacy.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          session_role TEXT,
          conductor_session_id TEXT,
          parent_session_id TEXT,
          tmux_name TEXT,
          agent_type TEXT,
          working_directory TEXT,
          worktree_path TEXT,
          worktree_paths TEXT,
          dev_server_port INTEGER
        );
        CREATE TABLE session_deletion_claims (
          conductor_session_id TEXT PRIMARY KEY,
          state TEXT NOT NULL DEFAULT 'claimed'
            CHECK (state IN ('claimed', 'deleted')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at TEXT
        );
        CREATE TABLE session_deletion_claim_members (
          claim_conductor_session_id TEXT NOT NULL,
          session_id TEXT NOT NULL UNIQUE,
          disposition TEXT NOT NULL CHECK (disposition IN ('delete', 'detach')),
          session_role TEXT NOT NULL,
          conductor_session_id TEXT,
          parent_session_id TEXT,
          tmux_name TEXT,
          agent_type TEXT,
          worktree_path TEXT,
          PRIMARY KEY (claim_conductor_session_id, session_id),
          FOREIGN KEY (claim_conductor_session_id)
            REFERENCES session_deletion_claims(conductor_session_id)
            ON DELETE CASCADE
        );
        INSERT INTO session_deletion_claims (conductor_session_id)
        VALUES ('conductor');
      `);
      const insertMember = legacy.prepare(
        `INSERT INTO session_deletion_claim_members
         (claim_conductor_session_id, session_id, disposition, session_role,
          tmux_name, agent_type)
         VALUES ('conductor', ?, 'delete', 'interactive', NULL, ?)`
      );
      for (const provider of PROVIDER_IDS) {
        insertMember.run(`w-${provider}`, provider);
      }
      insertMember.run("w-retired", "retired-agent");

      ensureSessionDeletionClaimSchema(legacy);

      const keys = legacy
        .prepare(
          `SELECT session_id, backend_key
           FROM session_deletion_claim_members
           WHERE disposition = 'delete'
           ORDER BY session_id`
        )
        .all() as Array<{ session_id: string; backend_key: string }>;
      for (const provider of PROVIDER_IDS) {
        expect(keys).toContainEqual({
          session_id: `w-${provider}`,
          backend_key: `${provider}-w-${provider}`,
        });
      }
      // Unknown agent types still fall back to the claude key.
      expect(keys).toContainEqual({
        session_id: "w-retired",
        backend_key: "claude-w-retired",
      });
      // The repair also creates the fence index.
      expect(
        legacy
          .prepare(
            `SELECT 1 FROM sqlite_master
             WHERE type = 'index'
               AND name = 'idx_session_deletion_claim_members_backend'`
          )
          .get()
      ).toBeTruthy();
    } finally {
      legacy.close();
    }
  });

  it("a completed claim fences every provider's id against resurrection", () => {
    addAgentSession("conductor", "claude");
    for (const provider of PROVIDER_IDS) {
      addAgentSession(`w-${provider}`, provider, "conductor");
    }

    const plan = claimConductorSessionDeletion(database, "conductor");
    commitConductorSessionDeletion(database, plan);

    // A stale client recreating the deleted session under its own id must hit
    // the tombstone fence — for every provider, qwen included.
    for (const provider of PROVIDER_IDS) {
      expect(
        () => addAgentSession(`w-${provider}`, provider),
        `resurrecting ${provider}`
      ).toThrow(/session deletion is in progress/i);
    }
    expect(() => addAgentSession("conductor", "claude")).toThrow(
      /session deletion is in progress/i
    );

    // A brand-new identity is untouched by the fence.
    expect(() => addAgentSession("brand-new", "qwen")).not.toThrow();
  });
});
