/**
 * Status-tick prompt-queue idle delivery actor + write arbiter (#31).
 * The retained tick runs ONE terminal-writing stage: queueActor (idle-boundary
 * prompt delivery through lib/prompt-queue) funneled through makeClaimWrite() and
 * executed fire-and-forget by runWriteActor().
 */
import { describe, it, expect, vi } from "vitest";
import {
  makeClaimWrite,
  runWriteActor,
  queueActor,
  type TickContext,
  type TickMaps,
  type TickDeps,
} from "@/lib/status-tick";
import type { ManagedStatus } from "@/lib/session-status";
import type { SessionBackend } from "@/lib/session-backend";
import type { SessionStatus } from "@/lib/status-detector";

function status(over: Partial<ManagedStatus> = {}): ManagedStatus {
  return {
    id: over.id ?? "s1",
    name: over.name ?? "claude-s1",
    status: (over.status ?? "idle") as SessionStatus,
    lastLine: over.lastLine ?? "",
    rateLimit: over.rateLimit ?? null,
    prompt: over.prompt ?? null,
  };
}

/** A backend whose pasteText returns a controllable deferred so a test can
 * drive onCommit (.then) / onFail (.catch). */
function fakeBackend() {
  const calls: Array<{ op: string; name: string; text?: string }> = [];
  let settle: { resolve: () => void; reject: (e: unknown) => void } | null =
    null;
  const defer = () =>
    new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
  const backend = {
    pasteText: (name: string, text: string) => {
      calls.push({ op: "pasteText", name, text });
      return defer();
    },
  } as unknown as SessionBackend;
  return {
    backend,
    calls,
    async commit() {
      settle?.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
    async fail(e: unknown = new Error("boom")) {
      settle?.reject(e);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function emptyMaps(): TickMaps {
  return {
    queueDispatched: new Set<string>(),
  };
}

function makeCtx(
  over: {
    maps?: TickMaps;
    deps?: Partial<TickDeps>;
    fb?: ReturnType<typeof fakeBackend>;
  } = {}
): TickContext {
  const fb = over.fb ?? fakeBackend();
  const deps: TickDeps = {
    backend: () => fb.backend,
    peekPrompt: () => null,
    dequeuePrompt: vi.fn(),
    acknowledge: vi.fn(),
    ...over.deps,
  };
  return {
    maps: over.maps ?? emptyMaps(),
    deps,
    claimWrite: makeClaimWrite(),
  };
}

describe("makeClaimWrite (the per-tick arbiter)", () => {
  it("grants the first caller and denies later callers for the same id this tick", () => {
    const claim = makeClaimWrite();
    expect(claim("a")).toBe(true);
    expect(claim("a")).toBe(false);
    expect(claim("a")).toBe(false);
  });
  it("grants different ids independently", () => {
    const claim = makeClaimWrite();
    expect(claim("a")).toBe(true);
    expect(claim("b")).toBe(true);
  });
  it("a fresh arbiter (next tick) re-grants an id claimed last tick", () => {
    expect(makeClaimWrite()("a")).toBe(true);
    expect(makeClaimWrite()("a")).toBe(true);
  });
});

describe("queueActor", () => {
  it("dispatches a queued prompt for an idle session (claims + guards + intent)", () => {
    const ctx = makeCtx({ deps: { peekPrompt: () => "do the thing" } });
    const s = status({ status: "idle" });
    const intent = queueActor.decide(ctx, s);
    expect(intent).toMatchObject({
      kind: "pasteText",
      sessionName: "claude-s1",
      text: "do the thing",
    });
    expect(ctx.maps.queueDispatched.has("s1")).toBe(true); // guard set synchronously
    expect(ctx.claimWrite("s1")).toBe(false); // it claimed the write
  });

  it("HARD-gates a rate-limited session and re-arms the guard for later", () => {
    const maps = emptyMaps();
    maps.queueDispatched.add("s1");
    const ctx = makeCtx({
      maps,
      deps: { peekPrompt: () => "x" },
    });
    const s = status({
      status: "idle",
      rateLimit: { reason: "limit", resetAt: null },
    });
    expect(queueActor.decide(ctx, s)).toBeNull();
    expect(maps.queueDispatched.has("s1")).toBe(false); // re-armed
    // claimWrite is still free — proving the gate is rateLimit, not the arbiter.
    expect(ctx.claimWrite("s1")).toBe(true);
  });

  it("acknowledges a settled waiting turn (no write) but NOT one with a prompt", () => {
    const ack = vi.fn();
    const ctxSettled = makeCtx({
      deps: { peekPrompt: () => "x", acknowledge: ack },
    });
    expect(
      queueActor.decide(ctxSettled, status({ status: "waiting" }))
    ).toBeNull();
    expect(ack).toHaveBeenCalledWith("claude-s1");

    const ack2 = vi.fn();
    const ctxPrompt = makeCtx({
      deps: { peekPrompt: () => "x", acknowledge: ack2 },
    });
    const withPrompt = status({
      status: "waiting",
      prompt: { kind: "continue", line: "Continue? (y/n)" },
    });
    expect(queueActor.decide(ctxPrompt, withPrompt)).toBeNull();
    expect(ack2).not.toHaveBeenCalled();
  });

  it("never writes to running, error, dead, or non-idle sessions, or over an open prompt on idle", () => {
    for (const st of ["running", "error", "dead"] as const) {
      const ctx = makeCtx({ deps: { peekPrompt: () => "x" } });
      expect(queueActor.decide(ctx, status({ status: st }))).toBeNull();
      expect(ctx.maps.queueDispatched.size).toBe(0);
    }
    const ctxIdlePrompt = makeCtx({ deps: { peekPrompt: () => "x" } });
    expect(
      queueActor.decide(
        ctxIdlePrompt,
        status({
          status: "idle",
          prompt: { kind: "continue", line: "[Y/n]" },
        })
      )
    ).toBeNull();
  });

  it("is once-per-idle: a second decide in the same idle period does not re-dispatch", () => {
    const maps = emptyMaps();
    maps.queueDispatched.add("s1");
    const ctx = makeCtx({ maps, deps: { peekPrompt: () => "x" } });
    expect(queueActor.decide(ctx, status({ status: "idle" }))).toBeNull();
  });

  it("clears the once-guard when the session is no longer ready (re-arms)", () => {
    const maps = emptyMaps();
    maps.queueDispatched.add("s1");
    const ctx = makeCtx({ maps, deps: { peekPrompt: () => null } });
    expect(queueActor.decide(ctx, status({ status: "idle" }))).toBeNull();
    expect(maps.queueDispatched.has("s1")).toBe(false);
  });

  it("is blocked when claimWrite denies the slot (another writer won this tick)", () => {
    const ctx = makeCtx({ deps: { peekPrompt: () => "x" } });
    expect(ctx.claimWrite("s1")).toBe(true); // pre-claim
    expect(queueActor.decide(ctx, status({ status: "idle" }))).toBeNull();
    expect(ctx.maps.queueDispatched.has("s1")).toBe(false);
  });
});

describe("runWriteActor (fire-and-forget executor)", () => {
  it("returns synchronously without awaiting the backend send", () => {
    const fb = fakeBackend();
    const ctx = makeCtx({ fb, deps: { peekPrompt: () => "x" } });
    // never resolve the deferred → runWriteActor must still return synchronously
    runWriteActor(queueActor, ctx, status({ status: "idle" }));
    expect(fb.calls).toEqual([
      { op: "pasteText", name: "claude-s1", text: "x" },
    ]);
  });

  it("runs onCommit on success and onFail on rejection (queue dequeue / re-arm)", async () => {
    const fbOk = fakeBackend();
    const dequeue = vi.fn();
    const ctxOk = makeCtx({
      fb: fbOk,
      deps: { peekPrompt: () => "x", dequeuePrompt: dequeue },
    });
    runWriteActor(queueActor, ctxOk, status({ status: "idle" }));
    await fbOk.commit();
    expect(dequeue).toHaveBeenCalledWith("s1", "x");

    const fbBad = fakeBackend();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctxBad = makeCtx({ fb: fbBad, deps: { peekPrompt: () => "x" } });
      runWriteActor(queueActor, ctxBad, status({ status: "idle" }));
      expect(ctxBad.maps.queueDispatched.has("s1")).toBe(true);
      await fbBad.fail();
      expect(ctxBad.maps.queueDispatched.has("s1")).toBe(false); // rolled back
    } finally {
      errSpy.mockRestore();
    }
  });

  it("at most one terminal write per session per tick", () => {
    const fb = fakeBackend();
    const ctx = makeCtx({ fb, deps: { peekPrompt: () => "task" } });
    const s = status({ status: "idle" });
    runWriteActor(queueActor, ctx, s);
    runWriteActor(queueActor, ctx, s);
    expect(fb.calls).toEqual([
      { op: "pasteText", name: "claude-s1", text: "task" },
    ]);
  });

  it("a rate-limited session gets ZERO writes from the tick", () => {
    const fb = fakeBackend();
    const ctx = makeCtx({ fb, deps: { peekPrompt: () => "task" } });
    const s = status({
      status: "idle",
      rateLimit: { reason: "limit", resetAt: null },
    });
    runWriteActor(queueActor, ctx, s);
    expect(fb.calls).toEqual([]);
  });
});
