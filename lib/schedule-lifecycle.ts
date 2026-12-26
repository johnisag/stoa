import { runSchedulerTick, type ScheduleDispatchDeps } from "./schedule-tick";
import { recoverSchedulesAtStartup } from "./schedule-recovery";

export const SCHEDULER_TICK_INTERVAL_MS = 30_000;

export type { ScheduleDispatchDeps } from "./schedule-tick";

export interface SchedulerHandle {
  stop(): void;
}

/**
 * Start the single-process Tasks timer. Startup recovery runs once to
 * completion before the first tick so in-flight rows from a previous process
 * are never re-fired or double-counted.
 */
export function startScheduler(deps: ScheduleDispatchDeps): SchedulerHandle {
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await runSchedulerTick(deps);
    } catch (err) {
      console.error("scheduler tick failed", err);
    } finally {
      running = false;
    }
  };

  const boot = recoverSchedulesAtStartup(deps)
    .catch((err) => {
      console.error("scheduler startup recovery failed", err);
    })
    .then(() => {
      if (stopped) return;
      void tick();
      timer = setInterval(() => void tick(), SCHEDULER_TICK_INTERVAL_MS);
      if (typeof timer.unref === "function") timer.unref();
    });

  void boot;

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
