/**
 * Executor cancel seam (WF-056): RunOptions.signal is checked at every poll
 * boundary (loop top, after each poll pass) and interrupts the inter-poll
 * sleep. An abort settles the run `canceled` ONCE, cancels every non-terminal
 * step, and reaps launched workers through the injected terminate dep with
 * cleanupWorktree TRUE (nothing succeeded by cancellation). A signal that
 * aborts after a natural terminal transition is a no-op.
 */
import { describe, it, expect, vi } from "vitest";
import { runPipeline } from "@/lib/pipeline/executor";
import type { ExecutorDeps, StepOutcome } from "@/lib/pipeline/executor";
import type { PipelineSpec, PipelineStep } from "@/lib/pipeline/types";

function step(over: Partial<PipelineStep> & { id: string }): PipelineStep {
  return { agent: "claude", task: `do ${over.id}`, ...over };
}
function spec(steps: PipelineStep[]): PipelineSpec {
  return { name: "p", workingDirectory: "/repo", steps };
}

/** Deps whose workers poll "running" every 5ms until the test flips them. */
function gatedDeps(opts: {
  outcomes?: Record<string, StepOutcome>;
  delayMs?: number;
}): ExecutorDeps & {
  launched: string[];
  terminateCalls: Array<{
    id: string;
    opts: { cleanupWorktree: boolean; succeeded: boolean };
  }>;
} {
  const outcomes = opts.outcomes ?? {};
  const delayMs = opts.delayMs ?? 5;
  const deps = {
    launched: [] as string[],
    terminateCalls: [] as Array<{
      id: string;
      opts: { cleanupWorktree: boolean; succeeded: boolean };
    }>,
    async spawn(s: PipelineStep) {
      deps.launched.push(s.id);
      return { sessionId: `sess-${s.id}` };
    },
    async checkOutcome(sessionId: string): Promise<StepOutcome> {
      await new Promise((r) => setTimeout(r, delayMs));
      return outcomes[sessionId] ?? "running";
    },
    now: () => 1000,
    sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  };
  return deps;
}

describe("runPipeline cancel seam", () => {
  it("an already-aborted signal cancels at the loop top without launching", async () => {
    const controller = new AbortController();
    controller.abort();
    const deps = gatedDeps({});
    const snaps: string[] = [];
    const run = await runPipeline(spec([step({ id: "a" })]), deps, {
      signal: controller.signal,
      maxPollCycles: 5,
    });
    expect(deps.launched).toEqual([]);
    expect(run.status).toBe("canceled");
    expect(run.steps.a.status).toBe("canceled");
    expect(run.endedAt).toBe(1000);
    void snaps;
  });

  it("an abort during the sleep settles canceled at the next boundary", async () => {
    const controller = new AbortController();
    const deps = gatedDeps({});
    deps.terminate = async (id, o) => {
      deps.terminateCalls.push({ id, opts: o });
    };
    const done = runPipeline(spec([step({ id: "a" })]), deps, {
      signal: controller.signal,
      pollIntervalMs: 250,
      maxPollCycles: 50,
    });
    // Wait until the worker is launched and we are sleeping between polls.
    while (deps.launched.length === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
    controller.abort();
    const run = await done;
    expect(run.status).toBe("canceled");
    expect(run.steps.a.status).toBe("canceled");
    // Launched workers are reaped with cleanupWorktree TRUE: nothing succeeded
    // by cancellation, so no worktree (work product) may be kept for them.
    expect(deps.terminateCalls).toEqual([
      {
        id: "sess-a",
        opts: { cleanupWorktree: true, succeeded: false },
      },
    ]);
  });

  it("an abort racing a natural SUCCESS is a no-op (settles succeeded exactly once)", async () => {
    const controller = new AbortController();
    const deps = gatedDeps({
      outcomes: { "sess-a": "succeeded", "sess-b": "succeeded" },
    });
    const snaps: string[] = [];
    deps.onUpdate = (r) => snaps.push(r.status);
    const run = await runPipeline(
      spec([step({ id: "a" }), step({ id: "b" })]),
      deps,
      { signal: controller.signal }
    );
    // Natural completion wins the race: the run is succeeded...
    expect(run.status).toBe("succeeded");
    expect(run.steps.a.status).toBe("succeeded");
    // ...and an abort after settlement cannot flip it to canceled.
    controller.abort();
    expect(run.status).toBe("succeeded");
    // The terminal verdict never becomes canceled (settles exactly once).
    expect(snaps).not.toContain("canceled");
    expect(snaps[snaps.length - 1]).toBe("succeeded");
  });

  it("an abort racing a natural FAILURE keeps the failed verdict", async () => {
    const controller = new AbortController();
    const deps = gatedDeps({ outcomes: { "sess-a": "failed" } });
    const run = await runPipeline(
      spec([step({ id: "a" }), step({ id: "b", dependsOn: ["a"] })]),
      deps,
      { signal: controller.signal }
    );
    expect(run.status).toBe("failed");
    expect(run.steps.b.status).toBe("skipped");
    controller.abort();
    expect(run.status).toBe("failed");
  });

  it("repeated aborts settle exactly once (workers reaped once)", async () => {
    const controller = new AbortController();
    const deps = gatedDeps({});
    const terminate = vi.fn(async () => {});
    deps.terminate = terminate;
    const done = runPipeline(spec([step({ id: "a" })]), deps, {
      signal: controller.signal,
      pollIntervalMs: 20,
      maxPollCycles: 50,
    });
    while (deps.launched.length === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
    controller.abort();
    controller.abort();
    controller.abort();
    const run = await done;
    expect(run.status).toBe("canceled");
    // One reap per launched worker, exactly once.
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith("sess-a", {
      cleanupWorktree: true,
      succeeded: false,
    });
  });

  it("a canceled run never resurrects a step that already succeeded", async () => {
    const controller = new AbortController();
    const deps = gatedDeps({ outcomes: { "sess-a": "succeeded" } });
    const done = runPipeline(
      spec([step({ id: "a" }), step({ id: "b", dependsOn: ["a"] })]),
      deps,
      { signal: controller.signal, pollIntervalMs: 20, maxPollCycles: 50 }
    );
    // Wait until a succeeded AND its dependent b launched, then abort mid-run.
    while (!deps.launched.includes("b")) {
      await new Promise((r) => setTimeout(r, 2));
    }
    controller.abort();
    const run = await done;
    // a keeps its natural success; b (launched, in flight) settles canceled.
    expect(run.steps.a.status).toBe("succeeded");
    expect(run.steps.b.status).toBe("canceled");
    expect(run.status).toBe("canceled");
  });
});
