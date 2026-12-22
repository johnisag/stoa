/**
 * The server-side scheduler lifecycle (SCH-010): exactly ONE server-owned
 * timer. server.ts replaces its inline scheduler block with
 *
 *   const stopScheduler = startScheduler({
 *     enqueuePrompt,
 *     isQueued: (sessionId, prompt) => listQueue(sessionId).includes(prompt),
 *   });
 *
 * and calls stopScheduler() on shutdown. Recovery runs BEFORE the first tick —
 * every tick awaits the boot promise, so a slow recovery can never race a
 * dispatch. Routes and assistant requests never arm another loop.
 */
import { runSchedulerTick, type ScheduleDispatchDeps } from "./schedule-tick";
import {
  expireStaleDispatchLeases,
  recoverSchedulesAtStartup,
} from "./schedule-recovery";

/** Same cadence as the legacy inline block. */
export const SCHEDULER_TICK_INTERVAL_MS = 30_000;

export type { ScheduleDispatchDeps } from "./schedule-tick";

export interface SchedulerHandle {
  stop(): void;
}

/** Arm the scheduler: startup recovery, then one 30s tick loop. Returns a stop
 * function that clears the timer (idempotent). */
export function startScheduler(deps: ScheduleDispatchDeps): SchedulerHandle {
  const boot = recoverSchedulesAtStartup(deps).catch((err) =>
    console.error("scheduler recovery failed:", err)
  );
  const timer = setInterval(() => {
    void boot
      .then(() => {
        expireStaleDispatchLeases(deps.now?.() ?? Date.now(), deps);
        return runSchedulerTick(deps);
      })
      .catch((err) => console.error("scheduler tick failed:", err));
  }, SCHEDULER_TICK_INTERVAL_MS);
  // Don't hold the event loop open on the scheduler's own account (parity with
  // every server timer's .unref(); optional-chained for non-Node hosts).
  timer.unref?.();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
