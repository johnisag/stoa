/**
 * Acceptance spec: `startScheduler` timer wiring (docs/acceptance.md, Scheduler
 * timer wiring box).
 *
 * Drives the real `lib/schedule-lifecycle.ts` `startScheduler` with fake timers
 * and module seams for `recoverSchedulesAtStartup` (a deferred promise the test
 * resolves by hand) and `runSchedulerTick` (a spy, so no DB or session is needed).
 * Proves:
 *  - no tick runs while startup recovery is still pending, even after +30,000 ms;
 *  - stop() before recovery settles means zero ticks forever;
 *  - once recovery resolves: one immediate tick pass, then one pass per 30,000 ms;
 *  - stop() after arming prevents all further ticks.
 *
 * Lives in the parallel `unit` project (pure mocked seams, no real timers/DB).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  recover: vi.fn(),
  runTick: vi.fn(),
}));

vi.mock("@/lib/schedule-recovery", () => ({
  recoverSchedulesAtStartup: seams.recover,
}));

vi.mock("@/lib/schedule-tick", () => ({
  runSchedulerTick: seams.runTick,
}));

import {
  startScheduler,
  SCHEDULER_TICK_INTERVAL_MS,
  type SchedulerHandle,
} from "@/lib/schedule-lifecycle";

interface Deferred {
  promise: Promise<unknown>;
  resolve: (value?: unknown) => void;
  reject: (reason?: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: (value?: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const handles: SchedulerHandle[] = [];

function makeDeps() {
  return {
    enqueuePrompt: vi.fn(),
    isQueued: vi.fn(() => false),
  };
}

/** Flush promise continuations without advancing timer time. */
async function flushMicrotasks(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  seams.recover.mockReset();
  seams.runTick.mockReset();
  seams.runTick.mockImplementation(async () => ({}));
});

afterEach(() => {
  for (const h of handles.splice(0)) h.stop();
  vi.useRealTimers();
});

describe("startScheduler timer wiring (fake timers, deferred recovery seam)", () => {
  it("runs zero ticks while recovery is pending (+30s), then one immediate tick on recovery settle and one per 30s interval, and stops cleanly", async () => {
    expect(SCHEDULER_TICK_INTERVAL_MS).toBe(30_000);

    const rec = deferred();
    seams.recover.mockReturnValue(rec.promise);
    const handle = startScheduler(makeDeps());
    handles.push(handle);

    expect(seams.recover).toHaveBeenCalledTimes(1);
    // Recovery is still pending: advancing a full tick interval must not tick.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seams.runTick).not.toHaveBeenCalled();
    expect(seams.recover).toHaveBeenCalledTimes(1);

    // Recovery resolves -> startScheduler's immediate first pass runs once.
    rec.resolve({ resolved: 0, quarantined: 0, missed: 0, caughtUp: 0 });
    await flushMicrotasks();
    expect(seams.runTick).toHaveBeenCalledTimes(1);

    // Advancing SCHEDULER_TICK_INTERVAL_MS runs exactly one more tick pass.
    await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_INTERVAL_MS);
    expect(seams.runTick).toHaveBeenCalledTimes(2);

    // stop() prevents any further ticks on subsequent 30s advances.
    handle.stop();
    await vi.advanceTimersByTimeAsync(5 * SCHEDULER_TICK_INTERVAL_MS);
    expect(seams.runTick).toHaveBeenCalledTimes(2);
  });

  it("stop() before recovery resolves arms no timer and dispatches zero ticks forever, even after late recovery resolution", async () => {
    const rec = deferred();
    seams.recover.mockReturnValue(rec.promise);
    const handle = startScheduler(makeDeps());
    handles.push(handle);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(seams.runTick).not.toHaveBeenCalled();

    // Stop while startup recovery is still in flight, then let it finish late.
    handle.stop();
    rec.resolve({ resolved: 1, quarantined: 0, missed: 0, caughtUp: 0 });
    await flushMicrotasks();
    expect(seams.runTick).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10 * SCHEDULER_TICK_INTERVAL_MS);
    expect(seams.runTick).not.toHaveBeenCalled();
    expect(seams.recover).toHaveBeenCalledTimes(1);
  });
});
