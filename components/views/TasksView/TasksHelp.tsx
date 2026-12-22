"use client";

import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ENABLE_APPROVAL_NOTE,
  MISSED_POLICY_NOTES,
  OVERLAP_NOTE,
  SERVER_REQUIRED_NOTE,
} from "@/lib/schedule-form";

/** A short primer on scheduled tasks (the view's `?` control). */
export function TasksHelp({ onClose }: { onClose: () => void }) {
  return (
    <div
      role="region"
      aria-label="How Tasks works"
      className="flex flex-col gap-4 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-medium">Scheduled tasks</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close help"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <p className="text-muted-foreground text-xs leading-relaxed">
        A task runs work for you on a schedule: it fires a{" "}
        <span className="text-foreground">prompt into a session</span>, a{" "}
        <span className="text-foreground">new agent session</span> in a project,
        or a saved <span className="text-foreground">workflow</span>.{" "}
        {SERVER_REQUIRED_NOTE}
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Retired tasks</span> —
        assistant tasks from the old My Stoa assistant no longer run: they show
        a Retired label, never dispatch, and cannot be edited. Their history
        stays readable; archive or delete them like any other task.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Schedules</span> — once at
        a date and time, every N minutes (5 minutes to 30 days), daily or weekly
        at a time of day. Wall-clock times use the task's IANA timezone, which
        defaults to this browser's zone, so daylight-saving shifts are handled.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Missed runs</span> —{" "}
        {MISSED_POLICY_NOTES.skip} Catch up once:{" "}
        {MISSED_POLICY_NOTES.catchup_once}
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Overlap</span> —{" "}
        {OVERLAP_NOTE}
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">
          What the statuses mean
        </span>{" "}
        — <span className="text-foreground">Delivered</span> means the prompt
        was accepted by its target, not that the agent finished;{" "}
        <span className="text-foreground">Succeeded</span> means the workflow
        run reached its own succeeded state — it never means tests passed.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        {ENABLE_APPROVAL_NOTE}
      </p>
    </div>
  );
}
