/**
 * My Stoa turn service (V3-07, MY-010…017) over a real in-memory SQLite with a
 * FAKE propose runner (never a real agent CLI): the send transaction
 * (idempotent retry, one active turn, stale revision), the background settle
 * (answer/proposal/plan + actual provider/model on the assistant row), failure
 * semantics (PROVIDER_FAILED / UNKNOWN / CANCELED with retryOfTurnId, never a
 * second provider call), cancel through the AbortController boundary,
 * attachment validation, and startup reconciliation.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({ db: null as unknown }));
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

import {
  cancelAssistantTurn,
  getTurn,
  reconcileAssistantTurnsAtStartup,
  sendAssistantMessage,
  type AssistantTurnDeps,
} from "@/lib/assistant/turns";
import {
  cancelActiveTurn,
  findTurnByIdempotencyKey,
  getAssistantTurn,
  sendAssistantMessage as sendViaService,
} from "@/lib/assistant/service";
import {
  archiveConversation,
  createConversation,
  getConversation,
  listMessagesPage,
} from "@/lib/assistant/conversations";
import { ProposeProviderError, runPropose } from "@/lib/assistant/propose";
import type { ProposeInput, ProposeReply } from "@/lib/assistant/propose";
import { AssistantError } from "@/lib/assistant/errors";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { AskCanceledError } from "@/lib/ask";
import type { AssistantMessage } from "@/lib/assistant/contract";
import { queries } from "@/lib/db";

function db() {
  return state.db as InstanceType<typeof Database>;
}

/** Refusals are rejected promises (async service) — await them. */
async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return (error as AssistantError).code;
  }
  throw new Error("expected an AssistantError");
}

/** A propose runner fake: records its input, returns the queued replies. */
function fakeRunner(replies: (ProposeReply | Error)[]) {
  const calls: ProposeInput[] = [];
  const deps: AssistantTurnDeps = {
    runPropose: (input) => {
      calls.push(input);
      const next = replies.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next as ProposeReply);
    },
  };
  return { calls, deps };
}

/** A runner that resolves only when the turn is aborted (cancel test). */
function hangingRunner() {
  const calls: ProposeInput[] = [];
  const deps: AssistantTurnDeps = {
    runPropose: (input) =>
      new Promise<ProposeReply>((_resolve, reject) => {
        calls.push(input);
        input.signal?.addEventListener(
          "abort",
          () => reject(new AskCanceledError(true)),
          {
            once: true,
          }
        );
      }),
  };
  return { calls, deps };
}

function seedProject() {
  db()
    .prepare(
      "INSERT INTO projects (id, name, working_directory) VALUES (?, ?, ?)"
    )
    .run("proj_1", "Alpha", "/repo");
}

function seedSession(id: string, name: string) {
  queries
    .createSession(db())
    .run(
      id,
      name,
      `claude-${id}`,
      "/repo",
      null,
      "opus",
      null,
      "",
      "claude",
      0,
      null
    );
}

async function send(
  id: string,
  input: Record<string, unknown>,
  deps?: AssistantTurnDeps
) {
  return sendAssistantMessage({
    conversationId: id,
    text: input.text,
    revision: input.revision,
    idempotencyKey: input.idempotencyKey,
    attachments: input.attachments,
    provider: input.provider,
    model: input.model,
    retryOfTurnId: input.retryOfTurnId,
    deps,
  });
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
  db().exec("DELETE FROM sessions;");
});

describe("send + settle", () => {
  it("accepts the turn (202 shape), then settles an answer in the background", async () => {
    const conv = await createConversation({ title: "Q&A" });
    const { deps, calls } = fakeRunner([
      { kind: "answer", text: "42 sessions" },
    ]);

    const { conversation, turn, completion } = await send(
      conv.id,
      { text: "how many sessions ran today?", revision: 1 },
      deps
    );

    // Accepted BEFORE the provider reply: the request returns the user message
    // and the claim without awaiting the background call.
    expect(conversation.status).toBe("generating");
    expect(conversation.activeTurnId).toBe(turn.id);
    expect(turn.status).toBe("generating");
    const userMessage = turn.messages[0];
    expect(userMessage.role).toBe("user");
    expect(userMessage.body).toEqual({
      text: "how many sessions ran today?",
      context: {
        attachments: [],
        historyMessages: 0,
        historyBytes: 0,
        olderMessagesOmitted: 0,
      },
    });
    // The user row records no profile.
    expect(userMessage.provider).toBeNull();
    expect(userMessage.model).toBeNull();

    await completion;
    expect(calls).toHaveLength(1);

    const settled = getTurn(conv.id, turn.id)!;
    expect(settled.status).toBe("completed");
    expect(settled.messages).toHaveLength(2);
    const reply = settled.messages[1];
    expect(reply.role).toBe("assistant");
    expect(reply.kind).toBe("text");
    expect(reply.body).toEqual({ text: "42 sessions" });
    // The actual profile is recorded on the assistant message.
    expect(reply.provider).toBe("claude");
    expect(reply.model).toBeNull();

    expect(conversation.status).toBe("generating"); // stale snapshot stays put
    const fresh = getConversation(conv.id);
    expect(fresh.status).toBe("active");
    expect(fresh.activeTurnId).toBeNull();
    const page = listMessagesPage(conv.id, { limit: 10 });
    expect(page.messages.map((m) => m.kind)).toEqual(["text", "text"]);
  });

  it("threads the conversation history into the next prompt", async () => {
    const conv = await createConversation({ title: "Thread" });
    const first = fakeRunner([{ kind: "answer", text: "first reply" }]);
    const sent = await send(
      conv.id,
      { text: "first question", revision: 1 },
      first.deps
    );
    await sent.completion;
    const second = fakeRunner([{ kind: "answer", text: "second reply" }]);
    const next = await send(
      conv.id,
      { text: "second question", revision: 1 },
      second.deps
    );
    await next.completion;
    expect(second.calls[0].history).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first reply" },
    ]);
    expect(second.calls[0].message).toBe("second question");
  });

  it("counts every eligible older message omitted from the bounded prompt", async () => {
    const conv = await createConversation({ title: "Long history" });
    const insert = db().prepare(
      `INSERT INTO assistant_messages
         (id, conversation_id, sequence, turn_id, role, kind, body, search_text,
          provider, model, idempotency_key, action_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, NULL, NULL, NULL, ?)`
    );
    const now = new Date().toISOString();
    for (let sequence = 1; sequence <= 35; sequence++) {
      const eligible = sequence <= 30;
      insert.run(
        `history-${sequence}`,
        conv.id,
        sequence,
        `old-turn-${sequence}`,
        eligible ? "user" : "action",
        eligible ? "text" : "action_result",
        JSON.stringify(eligible ? { text: `old ${sequence}` } : { ok: true }),
        now
      );
    }

    const { deps, calls } = fakeRunner([{ kind: "answer", text: "ok" }]);
    const sent = await send(conv.id, { text: "next", revision: 1 }, deps);
    await sent.completion;

    expect(calls[0].history).toHaveLength(20);
    expect(sent.turn.messages[0].body).toMatchObject({
      context: {
        historyMessages: 20,
        olderMessagesOmitted: 10,
      },
    });
  });

  it("settles a proposal with digest, actionId, and the server-built preview", async () => {
    seedProject();
    const conv = await createConversation({ title: "Propose" });
    const params = {
      projectId: "proj_1",
      agentType: "claude" as const,
      model: "opus",
      name: "Builder",
    };
    // The server-built preview the propose service resolved (MY-020) — the
    // turn persists it verbatim; nothing here rebuilds or trims it.
    const preview = {
      action: "create_session",
      summary: 'Create a new Claude session named "Builder" in Alpha.',
      target: "Alpha",
      workingDirectory: "/repo",
      provider: "claude",
      model: "opus",
      revision: null,
      unattended: [
        "The session starts with auto-approve off — permission prompts wait for you.",
      ],
    };
    const { deps } = fakeRunner([
      {
        kind: "proposal",
        action: "create_session",
        params,
        summary: preview.summary,
        digest: proposalDigest("create_session", params),
        preview,
        project: { id: "proj_1", name: "Alpha" },
      },
    ]);
    const { turn, completion } = await send(
      conv.id,
      { text: "start a session", revision: 1 },
      deps
    );
    await completion;

    const settled = getTurn(conv.id, turn.id)!;
    expect(settled.status).toBe("needs_approval");
    const message = settled.messages[1];
    expect(message.kind).toBe("proposal");
    const body = message.body as Record<string, unknown>;
    expect(body.action).toBe("create_session");
    expect(body.digest).toBe(proposalDigest("create_session", params));
    expect(typeof body.actionId).toBe("string");
    expect(body.preview).toEqual(preview);
    // The proposal's actionId also lands on the message row's canonical link.
    expect(message.actionId).toBe(body.actionId);
  });

  it("settles a plan with the resolved project names", async () => {
    seedProject();
    const conv = await createConversation({ title: "Plan" });
    const steps = [
      {
        stepId: "step-1",
        description: "Research",
        action: "create_session" as const,
        params: { projectId: "proj_1", agentType: "claude" as const },
      },
      {
        stepId: "step-2",
        description: "Build",
        action: "create_session" as const,
        params: { projectId: "proj_1", agentType: "claude" as const },
      },
    ];
    const { deps } = fakeRunner([
      {
        kind: "plan",
        name: "Research then build",
        steps,
        projectNames: { proj_1: "Alpha" },
        digest: proposalDigest("execute_plan", {
          name: "Research then build",
          steps,
        }),
      },
    ]);
    const { turn, completion } = await send(
      conv.id,
      { text: "plan it", revision: 1 },
      deps
    );
    await completion;
    const settled = getTurn(conv.id, turn.id)!;
    expect(settled.status).toBe("needs_approval");
    const body = (settled.messages[1].body as { plan: Record<string, unknown> })
      .plan;
    expect(body.name).toBe("Research then build");
    expect(body.projectNames).toEqual({ proj_1: "Alpha" });
    // The plan card's confirmation digest rides in the persisted body too.
    expect(body.digest).toBe(
      proposalDigest("execute_plan", { name: "Research then build", steps })
    );
  });

  it("records a per-send provider/model override on the reply", async () => {
    const conv = await createConversation({ title: "Override" });
    const { deps } = fakeRunner([{ kind: "answer", text: "ok" }]);
    const { completion } = await send(
      conv.id,
      { text: "hi", revision: 1, provider: "codex", model: "gpt-5.4" },
      deps
    );
    await completion;
    const message = listMessagesPage(conv.id, { limit: 10 })
      .messages[1] as AssistantMessage;
    expect(message.provider).toBe("codex");
    expect(message.model).toBe("gpt-5.4");
  });

  it("ignores a model outside the provider's Ask catalog", async () => {
    const conv = await createConversation({ title: "Clamp" });
    const { deps, calls } = fakeRunner([{ kind: "answer", text: "ok" }]);
    const { completion } = await send(
      conv.id,
      { text: "hi", revision: 1, provider: "codex", model: "../../etc/passwd" },
      deps
    );
    await completion;
    expect(calls[0].model).toBeUndefined();
  });

  it("rejects a provider outside ASK_PROVIDERS", async () => {
    const conv = await createConversation({ title: "Bad" });
    expect(
      await codeOf(() =>
        send(conv.id, { text: "hi", revision: 1, provider: "gpt" })
      )
    ).toBe("VALIDATION");
  });
});

describe("send guards", () => {
  it("refuses a stale revision (409 REVISION_CONFLICT)", async () => {
    const conv = await createConversation({ title: "t" });
    expect(
      await codeOf(() => send(conv.id, { text: "hi", revision: 99 }))
    ).toBe("REVISION_CONFLICT");
  });

  it("refuses a second concurrent send with 409 TURN_ACTIVE + the active turn id", async () => {
    const conv = await createConversation({ title: "t" });
    const { deps } = hangingRunner();
    const first = await send(
      conv.id,
      { text: "one", revision: 1, idempotencyKey: "k1" },
      deps
    );
    let activeTurnId: string | null = null;
    try {
      await send(
        conv.id,
        { text: "two", revision: 1, idempotencyKey: "k2" },
        deps
      );
      throw new Error("expected TURN_ACTIVE");
    } catch (error) {
      const err = error as AssistantError;
      expect(err.code).toBe("TURN_ACTIVE");
      expect(err.status).toBe(409);
      expect(err.activeTurnId).toBe(first.turn.id);
      activeTurnId = err.activeTurnId;
    }
    expect(activeTurnId).toBe(first.turn.id);
    await cancelAssistantTurn(conv.id);
    await first.completion;
  });

  it("404s on an unknown conversation and refuses an archived one", async () => {
    expect(
      await codeOf(() => send("missing", { text: "hi", revision: 1 }))
    ).toBe("NOT_FOUND");
    const conv = await createConversation({ title: "gone" });
    archiveConversation(conv.id);
    expect(await codeOf(() => send(conv.id, { text: "hi", revision: 1 }))).toBe(
      "VALIDATION"
    );
  });

  it("rejects an oversized message", async () => {
    const conv = await createConversation({ title: "big" });
    expect(
      await codeOf(() =>
        send(conv.id, { text: "x".repeat(64 * 1024 + 1), revision: 1 })
      )
    ).toBe("VALIDATION");
  });

  it("rejects a message whose UTF-8 bytes exceed 64 KiB even when its character count fits", async () => {
    const conv = await createConversation({ title: "multibyte" });
    const { deps } = fakeRunner([{ kind: "answer", text: "must not run" }]);
    expect(
      await codeOf(() =>
        send(conv.id, { text: "😀".repeat(16 * 1024 + 1), revision: 1 }, deps)
      )
    ).toBe("VALIDATION");
  });
});

describe("idempotent retry (MY-014)", () => {
  it("returns the existing turn without a second provider call", async () => {
    const conv = await createConversation({ title: "retry" });
    const { deps, calls } = hangingRunner();
    const first = await send(
      conv.id,
      { text: "once", revision: 1, idempotencyKey: "same-key" },
      deps
    );

    const retry = await send(
      conv.id,
      { text: "once", revision: 1, idempotencyKey: "same-key" },
      deps
    );
    expect(retry.turn.id).toBe(first.turn.id);
    // Reattached to the still-generating turn; the provider was not asked twice.
    expect(retry.turn.status).toBe("generating");
    expect(retry.turn.messages).toHaveLength(1);

    await cancelAssistantTurn(conv.id);
    await first.completion;

    // After settle the key still returns the settled turn — never a re-run.
    const after = await send(
      conv.id,
      { text: "once", revision: 1, idempotencyKey: "same-key" },
      fakeRunner([{ kind: "answer", text: "nope" }]).deps
    );
    expect(after.turn.id).toBe(first.turn.id);
    expect(after.turn.status).toBe("canceled");
    expect(after.turn.messages).toHaveLength(2);
    // Exactly ONE provider invocation across the original send, the duplicate,
    // and the post-settle retry.
    expect(calls).toHaveLength(1);
  });

  it("a repeat send answers before its attachments are read again", async () => {
    seedSession("sess_1", "Builder session");
    const conv = await createConversation({ title: "retry-attachments" });
    const { deps } = fakeRunner([{ kind: "answer", text: "seen" }]);
    const input = {
      text: "what is this session?",
      revision: 1,
      idempotencyKey: "same-key",
      attachments: [{ kind: "session", id: "sess_1" }],
    };
    const first = await send(conv.id, input, deps);
    await first.completion;

    // The reference is gone by the time the client retries the same send.
    db().exec("DELETE FROM sessions WHERE id = 'sess_1'");
    const retry = await send(conv.id, input, deps);
    expect(retry.turn.id).toBe(first.turn.id);
    expect(retry.turn.status).toBe("completed");
  });
});

describe("failures (MY-017)", () => {
  it("settles PROVIDER_FAILED with retryOfTurnId; never a second call", async () => {
    const conv = await createConversation({ title: "fail" });
    const { deps, calls } = fakeRunner([new ProposeProviderError("claude")]);
    const { turn, completion } = await send(
      conv.id,
      { text: "hi", revision: 1 },
      deps
    );
    await completion;
    expect(calls).toHaveLength(1);

    const settled = getTurn(conv.id, turn.id)!;
    expect(settled.status).toBe("failed");
    const message = settled.messages[1];
    expect(message.kind).toBe("error");
    expect(message.body).toEqual({
      code: "PROVIDER_FAILED",
      message: "Couldn't reach the claude agent",
      retryOfTurnId: turn.id,
    });
    expect(message.provider).toBe("claude");
    const fresh = getConversation(conv.id);
    expect(fresh.status).toBe("error");
    expect(fresh.activeTurnId).toBeNull();
  });

  it("settles an unexpected internal error as UNKNOWN", async () => {
    const conv = await createConversation({ title: "boom" });
    const { deps } = fakeRunner([new Error("disk on fire")]);
    const { turn, completion } = await send(
      conv.id,
      { text: "hi", revision: 1 },
      deps
    );
    await completion;
    const settled = getTurn(conv.id, turn.id)!;
    expect(settled.status).toBe("failed");
    expect((settled.messages[1].body as { code: string }).code).toBe("UNKNOWN");
    expect(
      (settled.messages[1].body as { retryOfTurnId: string }).retryOfTurnId
    ).toBe(turn.id);
  });

  it("an explicit retry links to the failed turn and must belong to this conversation", async () => {
    const conv = await createConversation({ title: "retry-link" });
    const { deps } = fakeRunner([new ProposeProviderError("claude")]);
    const failed = await send(conv.id, { text: "hi", revision: 1 }, deps);
    await failed.completion;

    expect(
      await codeOf(() =>
        send(conv.id, { text: "again", revision: 1, retryOfTurnId: "nope" })
      )
    ).toBe("VALIDATION");

    const { deps: deps2 } = fakeRunner([{ kind: "answer", text: "worked" }]);
    const retried = await send(
      conv.id,
      { text: "again", revision: 1, retryOfTurnId: failed.turn.id },
      deps2
    );
    expect(retried.turn.id).not.toBe(failed.turn.id);
    await retried.completion;
    expect(getTurn(conv.id, retried.turn.id)!.status).toBe("completed");
  });
});

describe("cancel", () => {
  it("aborts the active call through the Ask cancellation boundary", async () => {
    const conv = await createConversation({ title: "cancel" });
    const { deps, calls } = hangingRunner();
    const sent = await send(conv.id, { text: "long", revision: 1 }, deps);

    const result = cancelAssistantTurn(conv.id);
    expect(result).toEqual({ ok: true, conversationId: conv.id });
    await sent.completion;
    expect(calls).toHaveLength(1);

    const settled = getTurn(conv.id, sent.turn.id)!;
    expect(settled.status).toBe("canceled");
    expect(settled.messages[1].body).toEqual({
      code: "CANCELED",
      message: "The turn was canceled before the agent replied.",
      retryOfTurnId: sent.turn.id,
    });
    const fresh = getConversation(conv.id);
    // A canceled turn is not an error state: the operator can send again.
    expect(fresh.status).toBe("active");
    expect(fresh.activeTurnId).toBeNull();
  });

  it("refuses to cancel a different turn than the occurrence expects", async () => {
    const conv = await createConversation({ title: "cancel-exact-turn" });
    const { deps } = hangingRunner();
    const sent = await send(conv.id, { text: "long", revision: 1 }, deps);

    expect(
      await codeOf(() => cancelAssistantTurn(conv.id, "another-turn"))
    ).toBe("VALIDATION");
    expect(getTurn(conv.id, sent.turn.id)?.status).toBe("generating");

    cancelAssistantTurn(conv.id, sent.turn.id);
    await sent.completion;
    expect(getTurn(conv.id, sent.turn.id)?.status).toBe("canceled");
  });

  it("settles canceled through the real runPropose wrapper", async () => {
    const conv = await createConversation({ title: "cancel-wrapper" });
    const deps: AssistantTurnDeps = {
      runPropose: (input) =>
        runPropose({
          ...input,
          runAskImpl: () =>
            new Promise<string>((_resolve, reject) => {
              if (input.signal?.aborted) {
                reject(new AskCanceledError(true));
                return;
              }
              input.signal?.addEventListener(
                "abort",
                () => reject(new AskCanceledError(true)),
                { once: true }
              );
            }),
        }),
    };
    const sent = await send(conv.id, { text: "long", revision: 1 }, deps);
    cancelAssistantTurn(conv.id);
    await sent.completion;

    expect(getTurn(conv.id, sent.turn.id)?.status).toBe("canceled");
    expect(getConversation(conv.id).status).toBe("active");
  });

  it("409s with nothing active and 404s on an unknown conversation", async () => {
    const conv = await createConversation({ title: "idle" });
    expect(await codeOf(() => cancelAssistantTurn(conv.id))).toBe("VALIDATION");
    expect(await codeOf(() => cancelAssistantTurn("missing"))).toBe(
      "NOT_FOUND"
    );
  });

  it("does not touch linked sessions", async () => {
    seedSession("sess_keep", "Unrelated");
    const conv = await createConversation({ title: "linked" });
    const { deps } = hangingRunner();
    const sent = await send(conv.id, { text: "long", revision: 1 }, deps);
    cancelAssistantTurn(conv.id);
    await sent.completion;
    expect(
      (
        queries.getSession(db()).get("sess_keep") as
          { status: string } | undefined
      )?.status
    ).toBe("idle");
  });
});

describe("attachments (MY-012, MY-023)", () => {
  it("fails closed naming an unknown reference", async () => {
    const conv = await createConversation({ title: "att" });
    let message = "";
    try {
      await send(conv.id, {
        text: "hi",
        revision: 1,
        attachments: [{ kind: "session", id: "ghost" }],
      });
      throw new Error("expected VALIDATION");
    } catch (error) {
      const err = error as AssistantError;
      expect(err.code).toBe("VALIDATION");
      message = err.message;
    }
    expect(message).toContain("session");
    expect(message).toContain("ghost");
  });

  it("passes a validated attachment through to the prompt context", async () => {
    seedSession("sess_1", "Builder session");
    const conv = await createConversation({ title: "att-ok" });
    const { deps, calls } = fakeRunner([{ kind: "answer", text: "seen" }]);
    const { completion } = await send(
      conv.id,
      {
        text: "what is this session?",
        revision: 1,
        attachments: [{ kind: "session", id: "sess_1" }],
      },
      deps
    );
    await completion;
    expect(calls[0].extraContext).toContain("ATTACHED CONTEXT");
    expect(calls[0].extraContext).toContain("Builder session");
    // A proposal may only name ids the context supplied: the attached
    // session's id and this conversation's own id (an assistant_turn target).
    expect(calls[0].extraContext).toContain("(id sess_1, agent");
    expect(calls[0].extraContext).toContain(`- id: ${conv.id}`);

    // The disclosure lives on the user message.
    const user = listMessagesPage(conv.id, { limit: 10 })
      .messages[0] as AssistantMessage;
    expect(
      (user.body as { context: { attachments: unknown[] } }).context.attachments
    ).toEqual([{ kind: "session", id: "sess_1" }]);
  });

  it("caps the attachment count", async () => {
    const conv = await createConversation({ title: "many" });
    const many = Array.from({ length: 17 }, () => ({
      kind: "project",
      id: "proj_1",
    }));
    expect(
      await codeOf(() =>
        send(conv.id, { text: "hi", revision: 1, attachments: many })
      )
    ).toBe("VALIDATION");
  });
});

describe("startup reconciliation", () => {
  it("settles a restart-killed turn INTERRUPTED without relaunching any provider", async () => {
    const conv = await createConversation({ title: "killed" });
    db()
      .prepare(
        "UPDATE assistant_conversations SET active_turn_id = 'dead-turn', status = 'generating' WHERE id = ?"
      )
      .run(conv.id);

    const ids = reconcileAssistantTurnsAtStartup();
    expect(ids).toContain(conv.id);

    const settled = getTurn(conv.id, "dead-turn")!;
    expect(settled.status).toBe("failed");
    expect(settled.messages[0].body).toMatchObject({
      code: "INTERRUPTED",
      retryOfTurnId: "dead-turn",
    });
    const fresh = getConversation(conv.id);
    expect(fresh.status).toBe("error");
    expect(fresh.activeTurnId).toBeNull();
  });

  it("leaves clean conversations alone", async () => {
    createConversation({ title: "calm" });
    expect(reconcileAssistantTurnsAtStartup()).toEqual([]);
  });
});

describe("turn reattach", () => {
  it("getTurn derives generating/needs_approval from persisted state", async () => {
    const conv = await createConversation({ title: "attach" });
    const { deps } = fakeRunner([
      {
        kind: "proposal",
        action: "open_view",
        params: { view: "analytics" },
        summary: "Navigate to the analytics view.",
        digest: proposalDigest("open_view", { view: "analytics" }),
        preview: {
          action: "open_view",
          summary: "Navigate to the analytics view.",
          target: "analytics",
          workingDirectory: null,
          provider: null,
          model: null,
          revision: null,
          unattended: [],
        },
        project: { id: "", name: "" },
      },
    ]);
    const { turn, completion } = await send(
      conv.id,
      { text: "go", revision: 1 },
      deps
    );
    await completion;
    expect(getTurn(conv.id, turn.id)!.status).toBe("needs_approval");
    expect(getTurn(conv.id, "missing")).toBeUndefined();
  });

  it("tolerates approval/action_result rows written by the command boundary", async () => {
    const conv = await createConversation({ title: "approved" });
    const { deps } = fakeRunner([{ kind: "answer", text: "done" }]);
    const sent = await send(conv.id, { text: "q", revision: 1 }, deps);
    await sent.completion;

    // lib/command inserts role "action" rows after the operator confirms.
    const insertAction = db().prepare(
      `INSERT INTO assistant_messages
         (id, conversation_id, sequence, turn_id, role, kind, body, search_text,
          provider, model, idempotency_key, action_id, created_at)
       VALUES (?, ?, ?, ?, 'action', ?, ?, '', NULL, NULL, NULL, ?, ?)`
    );
    const now = new Date().toISOString();
    insertAction.run(
      "act_1",
      conv.id,
      3,
      sent.turn.id,
      "approval",
      JSON.stringify({
        actionId: "a",
        action: "create_session",
        approvedAt: now,
      }),
      "a",
      now
    );
    insertAction.run(
      "act_2",
      conv.id,
      4,
      sent.turn.id,
      "action_result",
      JSON.stringify({
        actionId: "a",
        action: "create_session",
        ok: true,
        result: {},
      }),
      "a",
      now
    );

    // Pages include the action rows; the turn still reads back by its last
    // assistant message.
    const page = listMessagesPage(conv.id, { limit: 10 });
    expect(page.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "action",
      "action",
    ]);
    expect(getTurn(conv.id, sent.turn.id)!.status).toBe("completed");

    // Action rows never ride to the provider as prompt history.
    const second = fakeRunner([{ kind: "answer", text: "next" }]);
    const next = await send(
      conv.id,
      { text: "again", revision: 1 },
      second.deps
    );
    await next.completion;
    expect(second.calls[0].history).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: "done" },
    ]);
  });
});

describe("public service surface (lib/assistant/service.ts)", () => {
  it("exposes cancel/get/find under the stable names", async () => {
    const conv = await createConversation({ title: "facade" });
    const { deps } = hangingRunner();
    const sent = await sendViaService({
      conversationId: conv.id,
      text: "find me",
      revision: 1,
      idempotencyKey: "occurrence_7",
      deps,
    });

    expect(getAssistantTurn(conv.id, sent.turn.id)?.status).toBe("generating");
    expect(getAssistantTurn(conv.id, "missing")).toBeNull();
    const found = findTurnByIdempotencyKey(conv.id, "occurrence_7");
    expect(found?.id).toBe(sent.turn.id);
    expect(findTurnByIdempotencyKey(conv.id, "unknown-key")).toBeNull();

    expect(cancelActiveTurn(conv.id)).toEqual({
      ok: true,
      conversationId: conv.id,
    });
    await sent.completion;
    expect(getAssistantTurn(conv.id, sent.turn.id)?.status).toBe("canceled");
    expect(findTurnByIdempotencyKey(conv.id, "occurrence_7")?.status).toBe(
      "canceled"
    );

    // With nothing active, the cancel facade refuses like the route.
    await expect(async () => cancelActiveTurn(conv.id)).rejects.toMatchObject({
      code: "VALIDATION",
      status: 409,
    });
  });

  it("a repeat send through the facade returns the existing turn", async () => {
    const conv = await createConversation({ title: "facade-idem" });
    const { deps, calls } = hangingRunner();
    const first = await sendViaService({
      conversationId: conv.id,
      text: "scheduled work",
      revision: 1,
      idempotencyKey: "occurrence_8",
      deps,
    });
    const replay = await sendViaService({
      conversationId: conv.id,
      text: "scheduled work",
      revision: 1,
      idempotencyKey: "occurrence_8",
      deps,
    });
    expect(replay.turn.id).toBe(first.turn.id);
    expect(replay.turn.status).toBe("generating");
    await cancelActiveTurn(conv.id);
    await first.completion;
    expect(findTurnByIdempotencyKey(conv.id, "occurrence_8")?.status).toBe(
      "canceled"
    );
    expect(calls).toHaveLength(1);
  });
});
