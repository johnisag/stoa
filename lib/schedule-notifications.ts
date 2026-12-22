import { sendPushToAll } from "./push";
import type { PushPayload, ScheduleAttentionStatus } from "./push-types";
import { buildScheduleNotificationText } from "./notification-text";
import { scheduleNotificationTag } from "./notification-policy";

/**
 * Scheduled-task push plumbing (V3-10). The scheduler service (a later packet)
 * calls notifyScheduleOccurrence when an occurrence lands in one of the four
 * attention statuses; everything else must stay quiet (the scheduled-tasks attention spec §8).
 * The payload is attention-only BY CONSTRUCTION: no approve/stop buttons and no
 * session binding — a tap can only deep-link to the exact occurrence in the
 * Tasks view, so /respond is unreachable from it. The prompt never enters this
 * module, so the log below structurally cannot leak it.
 */

/** The §8 statuses that push; every other status updates the task list silently. */
export const SCHEDULE_ATTENTION_STATUSES: readonly ScheduleAttentionStatus[] = [
  "waiting_approval",
  "failed",
  "interrupted",
  "missed",
];

export interface ScheduleOccurrenceInput {
  scheduleId: string;
  scheduleName: string;
  occurrenceId: string;
  status: string;
}

/**
 * Build the push for an occurrence status. Null for every status that is NOT
 * attention (scheduled, dispatching, running, delivered, completed, succeeded,
 * skipped_overlap, canceled) — the caller sends nothing in that case. Pure.
 */
export function buildSchedulePush(
  input: ScheduleOccurrenceInput
): PushPayload | null {
  const status = input.status as ScheduleAttentionStatus;
  if (!SCHEDULE_ATTENTION_STATUSES.includes(status)) return null;
  return {
    ...buildScheduleNotificationText({
      scheduleName: input.scheduleName,
      status,
    }),
    // Stable per occurrence: the OS replaces THIS occurrence's older banner,
    // never another task's.
    tag: scheduleNotificationTag(input.occurrenceId),
    url: `/?action=tasks&schedule=${encodeURIComponent(
      input.scheduleId
    )}&run=${encodeURIComponent(input.occurrenceId)}`,
    kind: "schedule",
  };
}

/**
 * Send the push for an attention status (exactly one sendPushToAll call);
 * resolves false — and sends nothing — for any other status.
 */
export async function notifyScheduleOccurrence(
  input: ScheduleOccurrenceInput
): Promise<boolean> {
  const payload = buildSchedulePush(input);
  if (!payload) return false;
  await sendPushToAll(payload);
  console.log(
    `schedule push: occurrence=${input.occurrenceId} status=${input.status}`
  );
  return true;
}
