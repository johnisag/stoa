import type { QueryKey } from "@tanstack/react-query";
import { assistantKeys } from "../assistant/keys";
import { scheduleKeys } from "../schedules/keys";

/**
 * Which react-query keys one `/ws/events` frame marks stale. The channel
 * carries ids only, never content: an `assistant` invalidation names the
 * conversations whose records changed (V3-07), a `schedule_changed` names one
 * task. The `status` frame is merged elsewhere; an unknown frame marks nothing.
 */
export function staleKeysFor(event: unknown): QueryKey[] | null {
  if (!event || typeof event !== "object") return null;
  const frame = event as Record<string, unknown>;
  if (frame.type === "assistant") {
    const ids = Array.isArray(frame.conversationIds)
      ? frame.conversationIds.filter(
          (id): id is string => typeof id === "string"
        )
      : [];
    return [
      // Prefix: every conversation list, whatever its search.
      [...assistantKeys.all, "list"],
      ...ids.flatMap((id) => [
        assistantKeys.detail(id),
        assistantKeys.messages(id),
      ]),
    ];
  }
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
 * both surfaces once instead of trusting a gap (MY-015). */
export function reconnectKeys(): QueryKey[] {
  return [assistantKeys.all, scheduleKeys.all];
}
