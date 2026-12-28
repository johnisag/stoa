/**
 * Acceptance spec: prompt-queue idle-boundary delivery and queue HTTP route
 * (docs/acceptance.md, "Prompt queue idle-boundary and startScheduler..." box).
 *
 *  - Real `lib/prompt-queue` wired into the real `queueActor` / `runWriteActor` /
 *    `makeClaimWrite` exactly as `server.ts` wires them: blocked ticks never
 *    mutate queue contents, paste resolves before dequeue, slow-paste overlap
 *    cannot double-paste, once-per-idle blocks a second prompt until a non-idle
 *    observation (`idle -> waiting(prompt=null) -> idle` included) re-arms the
 *    guard, and a rejected paste is NOT dequeued and re-arms for retry.
 *  - Real route handlers of `app/api/sessions/[id]/queue` against the isolated
 *    per-worker test DB (`test/setup.ts` pins DB_PATH): 400/413 validation,
 *    per-session `clientId` idempotency, and `PATCH` stale-`text` no-op guards.
 *
 * Lives in the parallel `unit` project (no real PTY, no real tmux, no real timers).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import {
  queueActor,
  runWriteActor,
  makeClaimWrite,
  type TickContext,
} from "@/lib/status-tick";
import type { ManagedStatus } from "@/lib/session-status";
import type { SessionBackend } from "@/lib/session-backend";
import type { SessionStatus } from "@/lib/status-detector";
import {
  enqueuePrompt,
  peekPrompt,
  dequeuePrompt,
  listQueue,
  clearQueue,
} from "@/lib/prompt-queue";
import { db } from "@/lib/db";
import { GET, POST, PATCH } from "@/app/api/sessions/[id]/queue/route";

// ── Idle-boundary delivery harness (mirrors server.ts status-tick wiring) ──

interface PasteCall {
  name: string;
  text: string;
  opts?: { enter?: boolean };
  resolve: () => void;
  reject: (err: unknown) => void;
}

function fakePasteBackend() {
  const calls: PasteCall[] = [];
  const backend = {
    pasteText(name: string, text: string, opts?: { enter?: boolean }) {
      return new Promise<void>((resolve, reject) => {
        calls.push({ name, text, opts, resolve, reject });
      });
    },
  } as unknown as SessionBackend;
  return { backend, calls };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function managedStatus(
  id: string,
  over: Partial<ManagedStatus> = {}
): ManagedStatus {
  return {
    id,
    name: `claude-${id}`,
    status: (over.status ?? "idle") as SessionStatus,
    lastLine: over.lastLine ?? "",
    rateLimit: over.rateLimit ?? null,
    prompt: over.prompt ?? null,
  };
}

function makeTickRunner(fb: ReturnType<typeof fakePasteBackend>) {
  // Persistent cross-tick map, exactly like `queueDispatched` in server.ts.
  const queueDispatched = new Set<string>();
  const acknowledge = vi.fn();

  return {
    maps: queueDispatched,
    acknowledge,
    /** Run one status tick pass with a fresh per-tick claimWrite arbiter. */
    tick(s: ManagedStatus): void {
      const ctx: TickContext = {
        maps: { queueDispatched },
        deps: {
          backend: () => fb.backend,
          peekPrompt,
          dequeuePrompt: (id, expectedText) => {
            dequeuePrompt(id, expectedText);
          },
          acknowledge,
        },
        claimWrite: makeClaimWrite(),
      };
      runWriteActor(queueActor, ctx, s);
    },
  };
}

const usedQueueIds = new Set<string>();

function clearTrackedQueues(): void {
  for (const id of usedQueueIds) clearQueue(id);
  usedQueueIds.clear();
}

beforeEach(() => {
  clearTrackedQueues();
  db.prepare("DELETE FROM sessions WHERE id LIKE 'pq-acc-%'").run();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearTrackedQueues();
  db.prepare("DELETE FROM sessions WHERE id LIKE 'pq-acc-%'").run();
});

describe("prompt queue idle-boundary delivery (real prompt-queue + queueActor)", () => {
  it("blocks while running or prompted with queue intact, dequeues only after paste resolves, blocks a second paste in the same idle period, and rearms across idle -> waiting(prompt=null) -> idle", async () => {
    const id = "pq-acc-life";
    usedQueueIds.add(id);
    const first = "echo one\nprintf 'two; $HOME'\n";
    const second = "echo second";
    enqueuePrompt(id, first);
    enqueuePrompt(id, second);

    const fb = fakePasteBackend();
    const runner = makeTickRunner(fb);

    // Blocked ticks: running session, then idle session at an open prompt.
    runner.tick(managedStatus(id, { status: "running" }));
    runner.tick(
      managedStatus(id, {
        status: "idle",
        prompt: { kind: "continue", line: "Proceed? [Y/n]" } as never,
      })
    );
    expect(fb.calls).toEqual([]);
    expect(listQueue(id)).toEqual([first, second]);
    expect(runner.maps.has(id)).toBe(false);

    // Idle boundary, no open prompt: exactly one paste of RAW text + enter.
    runner.tick(managedStatus(id, { status: "idle", prompt: null }));
    expect(fb.calls).toHaveLength(1);
    expect(fb.calls[0].name).toBe(`claude-${id}`);
    expect(fb.calls[0].text).toBe(first); // raw, unescaped
    expect(fb.calls[0].opts).toEqual({ enter: true });
    expect(runner.maps.has(id)).toBe(true); // guard set synchronously before paste resolves
    expect(listQueue(id)).toEqual([first, second]); // not dequeued yet

    // Slow paste in flight + overlapping/next tick with fresh claimWrite: no double paste.
    runner.tick(managedStatus(id, { status: "idle", prompt: null }));
    runner.tick(managedStatus(id, { status: "idle", prompt: null }));
    expect(fb.calls).toHaveLength(1);

    // Paste 1 resolves -> item 0 dequeued by expectedText, second stays queued.
    fb.calls[0].resolve();
    await flushMicrotasks();
    expect(listQueue(id)).toEqual([second]);

    // Still in the SAME idle period: second prompt is NOT dispatched yet.
    runner.tick(managedStatus(id, { status: "idle", prompt: null }));
    expect(fb.calls).toHaveLength(1);
    expect(listQueue(id)).toEqual([second]);

    // Session is observed non-idle: waiting with prompt == null acknowledges
    // (no paste on this tick) AND re-arms the once-per-idle guard.
    runner.tick(managedStatus(id, { status: "waiting", prompt: null }));
    expect(fb.calls).toHaveLength(1);
    expect(runner.acknowledge).toHaveBeenCalledWith(`claude-${id}`);
    expect(runner.maps.has(id)).toBe(false);

    // Back to idle after non-idle observation -> second prompt dispatches once.
    runner.tick(managedStatus(id, { status: "idle", prompt: null }));
    expect(fb.calls).toHaveLength(2);
    expect(fb.calls[1].text).toBe(second);
    fb.calls[1].resolve();
    await flushMicrotasks();
    expect(listQueue(id)).toEqual([]);
  });

  it("does NOT dequeue when paste rejects, re-arms the idle guard, and delivers on retry", async () => {
    const id = "pq-acc-reject";
    usedQueueIds.add(id);
    enqueuePrompt(id, "fragile prompt");
    enqueuePrompt(id, "behind it");

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fb = fakePasteBackend();
    const runner = makeTickRunner(fb);

    runner.tick(managedStatus(id, { status: "idle" }));
    expect(fb.calls).toHaveLength(1);
    expect(runner.maps.has(id)).toBe(true);

    // Reject in-flight paste -> onFail re-arms guard, onCommit (dequeue) never runs.
    fb.calls[0].reject(new Error("simulated paste failure"));
    await flushMicrotasks();

    expect(errSpy).toHaveBeenCalled();
    expect(listQueue(id)).toEqual(["fragile prompt", "behind it"]);
    expect(peekPrompt(id)).toBe("fragile prompt");
    expect(runner.maps.has(id)).toBe(false); // re-armed for a later tick

    // Next idle tick retries the SAME item; resolving now dequeues only item 0.
    runner.tick(managedStatus(id, { status: "idle" }));
    expect(fb.calls).toHaveLength(2);
    expect(fb.calls[1].text).toBe("fragile prompt");
    fb.calls[1].resolve();
    await flushMicrotasks();
    expect(listQueue(id)).toEqual(["behind it"]);
  });
});

// ── HTTP route tests (/api/sessions/[id]/queue) ──

function seedSessionRow(id: string): void {
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, 'shell', 0, 'prompt')`
  ).run(id, `Session ${id}`, process.cwd());
}

function routeCtx(id: string) {
  return { params: Promise.resolve({ id }) };
}

function postReq(id: string, body: unknown): Promise<Response> {
  return POST(
    new Request(`http://stoa.local/api/sessions/${id}/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    routeCtx(id)
  );
}

function patchReq(id: string, body: unknown): Promise<Response> {
  return PATCH(
    new Request(`http://stoa.local/api/sessions/${id}/queue`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    routeCtx(id)
  );
}

async function jsonQueue(res: Response): Promise<string[]> {
  const body = (await res.json()) as { queue?: string[] };
  expect(Array.isArray(body.queue)).toBe(true);
  return body.queue!;
}

describe("queue HTTP route (/api/sessions/[id]/queue)", () => {
  const sid = "pq-acc-route-a";
  const sid2 = "pq-acc-route-b";

  beforeEach(() => {
    clearQueue(sid);
    clearQueue(sid2);
    seedSessionRow(sid);
    seedSessionRow(sid2);
  });

  afterEach(() => {
    clearQueue(sid);
    clearQueue(sid2);
  });

  it("POST rejects blank/non-string with 400 and >100,000 chars with 413 without mutating the queue", async () => {
    const before = await jsonQueue(
      await GET(
        new Request("http://stoa.local") as unknown as NextRequest,
        routeCtx(sid)
      )
    );
    expect(before).toEqual([]);

    for (const body of [{}, { text: "" }, { text: "   \n\t" }, { text: 42 }]) {
      const res = await postReq(sid, body);
      expect(res.status).toBe(400);
    }
    const tooLong = await postReq(sid, { text: "x".repeat(100_001) });
    expect(tooLong.status).toBe(413);
    expect(listQueue(sid)).toEqual([]);

    const exact = await postReq(sid, { text: "x".repeat(100_000) });
    expect(exact.status).toBe(200);
    expect((await exact.json()).queue).toHaveLength(1);

    // Missing session id is refused with 404 across methods.
    expect((await postReq("pq-acc-missing", { text: "hi" })).status).toBe(404);
    expect(
      (
        await GET(
          new Request("http://stoa.local") as unknown as NextRequest,
          routeCtx("pq-acc-missing")
        )
      ).status
    ).toBe(404);
  });

  it("POST dedupes repeated clientId per session while distinct clientIds each enqueue", async () => {
    const cid = "route-cid-dedupe-1";
    expect(
      await jsonQueue(await postReq(sid, { text: "hello", clientId: cid }))
    ).toEqual(["hello"]);
    // Replay of the same POST (lost response retry): no duplicate item.
    expect(
      await jsonQueue(await postReq(sid, { text: "hello", clientId: cid }))
    ).toEqual(["hello"]);
    expect(listQueue(sid)).toEqual(["hello"]);

    // Different clientId with identical text is a genuine second send.
    expect(
      await jsonQueue(
        await postReq(sid, { text: "hello", clientId: "route-cid-dedupe-2" })
      )
    ).toEqual(["hello", "hello"]);

    // Same clientId scoped to a different session still enqueues there.
    expect(
      await jsonQueue(await postReq(sid2, { text: "hello", clientId: cid }))
    ).toEqual(["hello"]);
    expect(listQueue(sid)).toEqual(["hello", "hello"]);
  });

  it("PATCH reorder/remove with mismatched text at index is a no-op and matching text applies", async () => {
    await postReq(sid, { text: "one" });
    await postReq(sid, { text: "two" });
    await postReq(sid, { text: "three" });

    // Stale client text at every action type leaves the queue untouched.
    for (const action of ["remove", "up", "down"]) {
      const res = await patchReq(sid, { action, index: 1, text: "STALE" });
      expect(res.status).toBe(200);
      expect(await jsonQueue(res)).toEqual(["one", "two", "three"]);
      expect(listQueue(sid)).toEqual(["one", "two", "three"]);
    }

    // Matching expected text mutates as requested.
    expect(
      await jsonQueue(
        await patchReq(sid, { action: "up", index: 1, text: "two" })
      )
    ).toEqual(["two", "one", "three"]);
    expect(
      await jsonQueue(
        await patchReq(sid, { action: "remove", index: 0, text: "two" })
      )
    ).toEqual(["one", "three"]);

    // Bad indices and unknown actions are rejected with 400 and no change.
    for (const body of [
      { action: "remove", index: -1 },
      { action: "remove", index: 1.5 },
      { action: "remove", index: "0" },
      { action: "bogus", index: 0 },
    ]) {
      expect((await patchReq(sid, body)).status).toBe(400);
    }
    expect(listQueue(sid)).toEqual(["one", "three"]);
  });
});
