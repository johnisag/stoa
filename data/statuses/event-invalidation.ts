import type { QueryKey } from "@tanstack/react-query";
import { scheduleKeys } from "../schedules/keys";

/**
 * Which react-query keys one `/ws/events` frame marks stale. The channel
 * carries ids only, never content: a `schedule_changed` names one task. The
 * `status` frame is merged elsewhere; an unknown frame marks nothing.
 */
export function staleKeysFor(event: unknown): QueryKey[] | null {
  if (!event || typeof event !== "object") return null;
  const frame = event as Record<string, unknown>;
  if (frame.type === "schedule_changed") {
    const id = frame.scheduleId;
    return [
      scheduleKeys.list(),
      ...(typeof id === "string" && id
        ? [scheduleKeys.detail(id), scheduleKeys.runs(id)]
        : []),
    ];
  }
  return null;
}

/** A dropped socket loses every frame sent meanwhile, so a RECONNECT refetches
 * the id-invalidated surface once instead of trusting a gap. */
export function reconnectKeys(): QueryKey[] {
  return [scheduleKeys.all];
}
