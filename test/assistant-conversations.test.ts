/**
 * My Stoa conversation service (V3-07) over a real in-memory SQLite (real
 * schema + migrations, getDb()/db mocked to point at it): create/get/list,
 * bounded title+message search with LIKE escaping, optimistic-revision patch
 * with provider/model clamping, archive (the normal DELETE) vs the separate
 * physical purge, and bounded message pagination.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({ db: null as unknown }));
// Override BOTH getDb AND the `db` proxy (see test/saved-workflows.test.ts —
// the service reads through the proxy, whose internal getDb is module-local).
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

import { AssistantError } from "@/lib/assistant/errors";
import {
  archiveConversation,
  createConversation,
  getConversation,
  listConversations,
  listMessagesPage,
  patchConversation,
  purgeConversation,
} from "@/lib/assistant/conversations";
import { normalizeSearchText } from "@/lib/assistant/history";
import { queries } from "@/lib/db";

function db() {
  return state.db as InstanceType<typeof Database>;
}

/** Refusals may be sync throws or rejected promises (async service) — await them. */
async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return (error as AssistantError).code;
  }
  throw new Error("expected an AssistantError");
}

function insertMessage(
  conversationId: string,
  sequence: number,
  text: string,
  turnId = `turn_${sequence}`
) {
  queries
    .insertMessage(db())
    .run(
      `msg_${conversationId}_${sequence}`,
      conversationId,
      sequence,
      turnId,
      "user",
      "text",
      JSON.stringify({ text }),
      normalizeSearchText(text),
      null,
      null,
      null,
      null,
      new Date().toISOString()
    );
}

function seedProject(id = "proj_1", name = "Alpha") {
  db()
    .prepare(
      "INSERT INTO projects (id, name, working_directory) VALUES (?, ?, ?)"
    )
    .run(id, name, "/repo");
}

async function seedProjectFreeConversation(title: string): Promise<string> {
  const created = await createConversation({ title });
  return created.id;
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM assistant_messages;");
  db().exec("DELETE FROM assistant_conversations;");
  db().exec("DELETE FROM projects;");
});

describe("createConversation", () => {
  it("creates a project-free conversation with Ask defaults", async () => {
    const created = await createConversation({ title: "Fleet check" });
    expect(created.id).toBeTruthy();
    expect(created.title).toBe("Fleet check");
    expect(created.projectId).toBeNull();
    expect(created.defaultProvider).toBe("claude");
    expect(created.defaultModel).toBeNull();
    expect(created.attachments).toEqual([]);
    expect(created.status).toBe("active");
    expect(created.revision).toBe(1);
    expect(created.activeTurnId).toBeNull();
    expect(created.lastMessageAt).toBeNull();

    expect(getConversation(created.id).title).toBe("Fleet check");
  });

  it("honors an Ask-catalog model and drops a foreign one", async () => {
    expect(
      (await createConversation({ defaultModel: "opus" })).defaultModel
    ).toBe("opus");
    expect(
      (await createConversation({ defaultModel: "not-a-model" })).defaultModel
    ).toBeNull();
  });

  it("rejects a provider outside ASK_PROVIDERS and an unknown project", async () => {
    expect(
      await codeOf(() => createConversation({ defaultProvider: "gpt" }))
    ).toBe("VALIDATION");
    expect(
      await codeOf(() => createConversation({ projectId: "missing" }))
    ).toBe("VALIDATION");
  });

  it("validates attachments and keeps the resolved list", async () => {
    seedProject();
    queries.createNoteWithProject(db()).run("note_1", "T", "C", 0, null);
    queries.upsertAgentMemory(db()).run("k", "v");

    expect(
      await codeOf(() =>
        createConversation({ attachments: [{ kind: "note", id: "nope" }] })
      )
    ).toBe("VALIDATION");

    const created = await createConversation({
      projectId: "proj_1",
      attachments: [
        { kind: "note", id: "note_1" },
        { kind: "memory", key: "k" },
        { kind: "project", id: "proj_1" },
      ],
    });
    expect(getConversation(created.id).attachments).toEqual([
      { kind: "note", id: "note_1" },
      { kind: "memory", key: "k" },
      { kind: "project", id: "proj_1" },
    ]);
  });
});

describe("patchConversation", () => {
  it("patches with the current revision and bumps it", async () => {
    seedProject();
    const id = await seedProjectFreeConversation("Before");
    const patched = await patchConversation(id, {
      revision: 1,
      title: "After",
      projectId: "proj_1",
      defaultProvider: "codex",
      defaultModel: "gpt-5.4",
    });
    expect(patched.title).toBe("After");
    expect(patched.projectId).toBe("proj_1");
    expect(patched.defaultProvider).toBe("codex");
    expect(patched.defaultModel).toBe("gpt-5.4");
    expect(patched.revision).toBe(2);
  });

  it("refuses a stale revision with the current one", async () => {
    const id = await seedProjectFreeConversation("t");
    try {
      await patchConversation(id, { revision: 99, title: "x" });
      throw new Error("expected a conflict");
    } catch (error) {
      const err = error as AssistantError;
      expect(err.code).toBe("REVISION_CONFLICT");
      expect(err.status).toBe(409);
      expect(err.currentRevision).toBe(1);
    }
  });

  it("drops a model the new provider does not list", async () => {
    const id = await seedProjectFreeConversation("t");
    await patchConversation(id, {
      revision: 1,
      defaultProvider: "codex",
      defaultModel: "opus",
    });
    expect(getConversation(id).defaultModel).toBeNull();
    // A claude model token is honored again on claude.
    await patchConversation(id, {
      revision: 2,
      defaultProvider: "claude",
      defaultModel: "opus",
    });
    expect(getConversation(id).defaultModel).toBe("opus");
  });

  it("replaces the attachment list", async () => {
    seedProject();
    const id = await seedProjectFreeConversation("t");
    const patched = await patchConversation(id, {
      revision: 1,
      attachments: [{ kind: "project", id: "proj_1" }],
    });
    expect(patched.attachments).toEqual([{ kind: "project", id: "proj_1" }]);
    const cleared = await patchConversation(id, {
      revision: 2,
      attachments: [],
    });
    expect(cleared.attachments).toEqual([]);
  });

  it("rejects an unknown attachment on patch", async () => {
    const id = await seedProjectFreeConversation("t");
    expect(
      await codeOf(() =>
        patchConversation(id, {
          revision: 1,
          attachments: [{ kind: "session", id: "nope" }],
        })
      )
    ).toBe("VALIDATION");
  });
});

describe("archive vs purge", () => {
  it("archive hides the conversation but keeps it readable; sessions survive", async () => {
    seedProject();
    const id = await seedProjectFreeConversation("Hidden");
    insertMessage(id, 1, "hello");
    queries
      .createSession(db())
      .run(
        "sess_1",
        "Linked session",
        "claude-1",
        "/repo",
        null,
        "opus",
        null,
        "",
        "claude",
        0,
        null
      );

    const archived = archiveConversation(id);
    expect(archived.status).toBe("archived");
    expect(
      listConversations({ limit: 50, offset: 0 }).conversations
    ).toHaveLength(0);
    expect(getConversation(id).status).toBe("archived");
    // Archive never deletes evidence.
    expect(queries.getSession(db()).get("sess_1")).toBeTruthy();

    // Idempotent.
    expect(archiveConversation(id).status).toBe("archived");
  });

  it("refuses to archive while a turn is active", async () => {
    const id = await seedProjectFreeConversation("t");
    db()
      .prepare(
        "UPDATE assistant_conversations SET active_turn_id = 't1', status = 'generating' WHERE id = ?"
      )
      .run(id);
    try {
      archiveConversation(id);
      throw new Error("expected TURN_ACTIVE");
    } catch (error) {
      const err = error as AssistantError;
      expect(err.code).toBe("TURN_ACTIVE");
      expect(err.activeTurnId).toBe("t1");
    }
  });

  it("refuses to purge while a turn is active", async () => {
    const id = await seedProjectFreeConversation("active purge");
    db()
      .prepare(
        "UPDATE assistant_conversations SET active_turn_id = 't1', status = 'generating' WHERE id = ?"
      )
      .run(id);
    try {
      purgeConversation(id);
      throw new Error("expected TURN_ACTIVE");
    } catch (error) {
      const err = error as AssistantError;
      expect(err.code).toBe("TURN_ACTIVE");
      expect(err.status).toBe(409);
      expect(err.activeTurnId).toBe("t1");
    }
    expect(getConversation(id).activeTurnId).toBe("t1");
  });

  it("purge physically deletes the conversation and its messages; linked evidence stays", async () => {
    const id = await seedProjectFreeConversation("Doomed");
    insertMessage(id, 1, "one");
    insertMessage(id, 2, "two");
    queries
      .createSession(db())
      .run(
        "sess_2",
        "Kept session",
        "claude-2",
        "/repo",
        null,
        "opus",
        null,
        "",
        "claude",
        0,
        null
      );

    expect(purgeConversation(id)).toEqual({ id });
    expect(queries.getConversation(db()).get(id)).toBeUndefined();
    expect(
      db()
        .prepare(
          "SELECT COUNT(*) AS n FROM assistant_messages WHERE conversation_id = ?"
        )
        .get(id)
    ).toEqual({ n: 0 });
    expect(queries.getSession(db()).get("sess_2")).toBeTruthy();

    expect(await codeOf(() => purgeConversation(id))).toBe("NOT_FOUND");
  });
});

describe("list + search", () => {
  it("pages with nextOffset", async () => {
    await seedProjectFreeConversation("a");
    await seedProjectFreeConversation("b");
    await seedProjectFreeConversation("c");
    const page1 = listConversations({ limit: 2, offset: 0 });
    expect(page1.conversations).toHaveLength(2);
    expect(page1.nextOffset).toBe(2);
    const page2 = listConversations({
      limit: 2,
      offset: page1.nextOffset ?? 0,
    });
    expect(page2.conversations).toHaveLength(1);
    expect(page2.nextOffset).toBeNull();
  });

  it("searches titles and normalized message text", async () => {
    await seedProjectFreeConversation("Retro notes");
    const other = await seedProjectFreeConversation("Misc");
    insertMessage(other, 1, "the ZEBRA   crossings memo");

    expect(
      listConversations({ search: "retro", limit: 50, offset: 0 }).conversations
    ).toHaveLength(1);
    const zebra = listConversations({
      search: "zebra crossings",
      limit: 50,
      offset: 0,
    });
    expect(zebra.conversations).toHaveLength(1);
    expect(zebra.conversations[0].id).toBe(other);
    expect(
      listConversations({ search: "nomatch", limit: 50, offset: 0 })
        .conversations
    ).toHaveLength(0);
  });

  it("searches the attached project name as well as title and message text", async () => {
    seedProject("proj_search", "Hermes Repository");
    const attached = await createConversation({
      title: "General question",
      projectId: "proj_search",
    });
    await seedProjectFreeConversation("Unrelated");

    const hits = listConversations({
      search: "hermes repository",
      limit: 50,
      offset: 0,
    });
    expect(hits.conversations.map((c) => c.id)).toEqual([attached.id]);
  });

  it("sorts a newly created conversation by its creation time before older activity", async () => {
    const old = await seedProjectFreeConversation("Old active");
    insertMessage(old, 1, "old message");
    db()
      .prepare(
        "UPDATE assistant_conversations SET created_at = '2000-01-01T00:00:00.000Z', last_message_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
      )
      .run(old);
    const fresh = await seedProjectFreeConversation("Fresh draft");

    expect(
      listConversations({ limit: 50, offset: 0 }).conversations[0].id
    ).toBe(fresh);
  });

  it("matches a term containing LIKE wildcards only literally", async () => {
    await seedProjectFreeConversation("100% done");
    await seedProjectFreeConversation("100x done");
    const hits = listConversations({ search: "100%", limit: 50, offset: 0 });
    expect(hits.conversations).toHaveLength(1);
    expect(hits.conversations[0].title).toBe("100% done");
  });
});

describe("listMessagesPage", () => {
  it("404s on an unknown conversation", async () => {
    expect(await codeOf(() => listMessagesPage("nope", { limit: 50 }))).toBe(
      "NOT_FOUND"
    );
  });

  it("returns the latest page ascending with nextBefore, then older pages", async () => {
    const id = await seedProjectFreeConversation("paged");
    for (let i = 1; i <= 60; i++) insertMessage(id, i, `m${i}`);

    const latest = listMessagesPage(id, { limit: 50 });
    expect(latest.messages).toHaveLength(50);
    expect(latest.hasMore).toBe(true);
    expect(latest.messages[0].sequence).toBe(11);
    expect(latest.messages[49].sequence).toBe(60);
    expect(latest.nextBefore).toBe(11);

    const older = listMessagesPage(id, {
      before: latest.nextBefore,
      limit: 50,
    });
    expect(older.messages.map((m) => m.sequence)).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 1)
    );
    expect(older.hasMore).toBe(false);
    expect(older.nextBefore).toBeNull();
  });

  it("maps message rows to the contract shape", async () => {
    const id = await seedProjectFreeConversation("shape");
    insertMessage(id, 1, "hello");
    const page = listMessagesPage(id, { limit: 10 });
    const message = page.messages[0];
    expect(message).toMatchObject({
      conversationId: id,
      sequence: 1,
      role: "user",
      kind: "text",
      provider: null,
      model: null,
      idempotencyKey: null,
      actionId: null,
    });
    expect(message.body).toEqual({ text: "hello" });
  });
});
