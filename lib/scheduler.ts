/**
 * Durable Tasks public server-side facade (clean `tasks` / `task_occurrences`
 * model). Routes import the focused modules directly; this module gathers the
 * task service, lifecycle timer and shared error types under one clean entry.
 *
 * There are NO legacy recurrence helpers, NO `send_prompt`/`assistant_turn`/
 * `start_workflow` actions and NO aliases for old action shapes.
 */
export {
  createTask,
  getTask,
  listTasks,
  updateTask,
  pauseTask,
  resumeTask,
  deleteTask,
  deleteTasksForSession,
  isTargetAvailable,
  targetUnavailableSummary,
} from "./schedule-service";
export {
  startScheduler,
  SCHEDULER_TICK_INTERVAL_MS,
} from "./schedule-lifecycle";
export type { SchedulerHandle } from "./schedule-lifecycle";
export {
  ScheduleValidationError,
  ScheduleConflictError,
  ScheduleOverlapError,
  scheduleErrorResponse,
} from "./schedule-errors";
