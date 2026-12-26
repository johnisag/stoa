/**
 * Session-deletion tombstone backend keys across every registry provider
 * (lib/db/session-deletion-claim-schema.ts + lib/session-deletion.ts).
 *
 * A session row with a NULL tmux_name is addressed by `{agent_type}-{id}`.
 * Both `claimSessionDeletion` and the tombstone INSERT/UPDATE triggers must
 * reconstruct that key for EVERY registry provider — a stale hardcoded list
 * would silently fence `claude-{id}` instead of e.g. `qwen-{id}`.
 * Clean createSchema only (no migrations). All databases in-memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import {
  claimSessionDeletion,
  commitSessionDeletion,
} from "@/lib/session-deletion";
import { PROVIDER_IDS } from "@/lib/providers/registry";

let database: InstanceType<typeof Database>;

function addAgentSession(
  id: string,
  agentType: string,
  tmuxName: string | null = null
): void {
  database
    .prepare(
      `INSERT INTO sessions (id, name, agent_type, tmux_name, model, auto_approve, approval_mode)
       VALUES (?, ?, ?, ?, NULL, 0, 'prompt')`
    )
    .run(id, id, agentType, tmuxName);
}

beforeEach(() => {
  database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
});

afterEach(() => database.close());

describe("deletion tombstone backend keys per provider", () => {
  it("keys every provider's null-tmux_name row by agent_type and also tombstones custom tmux_name", () => {
    for (const provider of PROVIDER_IDS) {
      const id = `s-${provider}`;
      addAgentSession(id, provider, null);
      const plan = claimSessionDeletion(database, id);
      expect(plan.backendKey).toBe(`${provider}-${id}`);
      expect(plan.backendKeys).toContain(`${provider}-${id}`);
      const rows = database
        .prepare(
          `SELECT backend_key FROM session_deletion_tombstones WHERE session_id = ?`
        )
        .all(id) as Array<{ backend_key: string }>;
      expect(rows.map((r) => r.backend_key)).toEqual([`${provider}-${id}`]);

      // Custom renamed tmux_name: both custom key and canonical key are fenced.
      const customId = `custom-${provider}`;
      addAgentSession(customId, provider, `renamed-${provider}-key`);
      const customPlan = claimSessionDeletion(database, customId);
      expect(customPlan.backendKey).toBe(`renamed-${provider}-key`);
      expect(customPlan.backendKeys.sort()).toEqual(
        [`${provider}-${customId}`, `renamed-${provider}-key`].sort()
      );
    }
  });

  it("a completed claim fences every provider's id and backend key against resurrection", () => {
    for (const provider of PROVIDER_IDS) {
      const id = `s-${provider}`;
      addAgentSession(id, provider, null);
      const plan = claimSessionDeletion(database, id);
      commitSessionDeletion(database, plan);

      expect(() => addAgentSession(id, provider)).toThrow(
        /session deletion is in progress/i
      );
      // Another new row trying to steal the tombstoned backend key is refused.
      expect(() =>
        addAgentSession(`other-${provider}`, provider, `${provider}-${id}`)
      ).toThrow(/session deletion is in progress/i);
    }

    // A brand-new identity is untouched by the fence.
    expect(() => addAgentSession("brand-new", "qwen")).not.toThrow();
  });
});
