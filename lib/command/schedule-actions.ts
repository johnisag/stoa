/**
 * Command Stoa — the scheduled-task executors behind /api/command/execute
 * (MY-020/MY-021/MY-024). Creation is ALWAYS stored paused (actor
 * "assistant_proposal"); resume is the separate human enable, bound to the
 * exact definition version it confirmed; run-now dispatches one manual
 * occurrence. The schedule services stay authoritative: their typed 4xx/409
 * refusals are mapped to the same bodies the /api/schedules routes return,
 * and anything else rethrows (the route audits command_failed).
 */
import {
  createScheduledTask,
  getScheduleTask,
  updateScheduledTask,
} from "@/lib/schedule-service";
import { realScheduleDeps, runScheduledTaskNow } from "@/lib/schedule-manual";
import {
  ScheduleConflictError,
  ScheduleValidationError,
} from "@/lib/schedule-errors";
import type {
  CreateScheduleParams,
  EditScheduleParams,
  RunScheduleNowParams,
  ScheduleRefParams,
} from "./actions";

/** What one scheduled-task action produced — the execute route's own
 * ActionOutcome shape, so its branch returns it directly. */
export type ScheduleActionOutcome =
  | {
      ok: true;
      payload: Record<string, unknown>;
      record: Record<string, unknown>;
    }
  | { ok: false; status: number; body: Record<string, unknown>; error: string };

/** The five scheduled-task proposals, narrowed from the allowlist union. */
export type ScheduleCommandProposal =
  | { action: "create_schedule"; params: CreateScheduleParams }
  | { action: "edit_schedule"; params: EditScheduleParams }
  | { action: "pause_schedule"; params: ScheduleRefParams }
  | { action: "resume_schedule"; params: ScheduleRefParams }
  | { action: "run_schedule_now"; params: RunScheduleNowParams };

/** Map the services' typed refusals to their route bodies; anything else is
 * an unexpected fault and rethrows. */
function refused(error: unknown): ScheduleActionOutcome {
  if (error instanceof ScheduleValidationError) {
    return {
      ok: false,
      status: error.status,
      body: {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      },
      error: error.message,
    };
  }
  if (error instanceof ScheduleConflictError) {
    return {
      ok: false,
      status: 409,
      body: {
        error: error.message,
        code: "REVISION_CONFLICT",
        current: { version: error.currentVersion, updatedAt: error.updatedAt },
      },
      error: error.message,
    };
  }
  throw error;
}

/** Dispatch one validated scheduled-task proposal to its service call. */
export async function executeScheduleAction(
  proposal: ScheduleCommandProposal
): Promise<ScheduleActionOutcome> {
  switch (proposal.action) {
    // MY-024: the task is stored paused whatever the proposal carried —
    // enabling it later is resume_schedule's separate human confirmation.
    case "create_schedule": {
      try {
        const task = createScheduledTask(proposal.params, Date.now(), {
          actor: "assistant_proposal",
        });
        return {
          ok: true,
          payload: {
            ok: true,
            scheduleId: task.id,
            name: task.name,
            version: task.version,
            enabled: false,
          },
          record: { scheduleId: task.id, name: task.name },
        };
      } catch (err) {
        return refused(err);
      }
    }
    // An edit never changes the enabled state: the patch carries no `enabled`.
    case "edit_schedule": {
      try {
        const task = updateScheduledTask(
          proposal.params.scheduleId,
          {
            ...proposal.params.patch,
            version: proposal.params.expectedVersion,
          },
          Date.now()
        );
        return {
          ok: true,
          payload: {
            ok: true,
            scheduleId: task.id,
            version: task.version,
            name: task.name,
            enabled: task.enabled === 1,
          },
          record: { scheduleId: task.id, version: task.version },
        };
      } catch (err) {
        return refused(err);
      }
    }
    case "pause_schedule": {
      try {
        const task = updateScheduledTask(
          proposal.params.scheduleId,
          { enabled: false, version: proposal.params.expectedVersion },
          Date.now()
        );
        return {
          ok: true,
          payload: {
            ok: true,
            scheduleId: task.id,
            version: task.version,
            enabled: false,
          },
          record: { scheduleId: task.id, version: task.version },
        };
      } catch (err) {
        return refused(err);
      }
    }
    // The version-bound enable is the MY-024 confirmation itself.
    case "resume_schedule": {
      try {
        const task = updateScheduledTask(
          proposal.params.scheduleId,
          { enabled: true, version: proposal.params.expectedVersion },
          Date.now()
        );
        return {
          ok: true,
          payload: {
            ok: true,
            scheduleId: task.id,
            version: task.version,
            enabled: true,
            nextRunAt: task.nextRunAt,
          },
          record: { scheduleId: task.id, version: task.version },
        };
      } catch (err) {
        return refused(err);
      }
    }
    case "run_schedule_now": {
      try {
        const task = getScheduleTask(proposal.params.scheduleId);
        if (!task) {
          return {
            ok: false,
            status: 404,
            body: { error: "not found", code: "NOT_FOUND" },
            error: "not found",
          };
        }
        if (task.version !== proposal.params.expectedVersion) {
          return {
            ok: false,
            status: 409,
            body: {
              error: "stale revision",
              code: "REVISION_CONFLICT",
              current: { version: task.version, updatedAt: task.updatedAt },
            },
            error: "stale revision",
          };
        }
        const { created, occurrence } = await runScheduledTaskNow(
          proposal.params.scheduleId,
          {
            idempotencyKey: proposal.params.idempotencyKey,
            deps: realScheduleDeps(),
          }
        );
        return {
          ok: true,
          payload: {
            ok: true,
            occurrenceId: occurrence.id,
            status: occurrence.status,
            created,
          },
          record: { scheduleId: task.id, occurrenceId: occurrence.id },
        };
      } catch (err) {
        return refused(err);
      }
    }
  }
}
