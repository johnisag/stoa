"use client";

import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AUTO_APPROVE_OFF_NOTE,
  MISSED_POLICY_NOTES,
  OVERLAP_NOTE,
  SERVER_REQUIRED_NOTE,
} from "@/lib/schedule-form";

/** Short, plain-language help for Durable Tasks (two targets, four rules). */
export function TasksHelp({ onClose }: { onClose: () => void }) {
  return (
    <div
      role="region"
      aria-label="How Tasks works"
      className="flex flex-col gap-3 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-medium">Tasks</h3>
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
        A task runs one of{" "}
        <span className="text-foreground font-medium">two targets</span> on a
        schedule: <span className="text-foreground">Queue prompt</span> sends a
        prompt through Stoa&apos;s idle-boundary prompt queue into an existing
        session; <span className="text-foreground">Create session</span> creates
        a new agent session in a registered project and queues its first prompt
        once.
        {SERVER_REQUIRED_NOTE}
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Schedules</span> — once at
        a future time, every N minutes (5 to 43,200), daily, or weekly at a
        wall-clock time in the task&apos;s IANA timezone. Daylight-saving gaps
        skip that local time; an ambiguous fall-back time runs at its earlier
        instant.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">Controls</span> — Pause
        stops future timer fires and never kills a running session or turn.
        Resume re-arms the next future time without replaying missed runs. Run
        now runs once immediately (even while paused) without moving the
        schedule and refuses to overlap an active run. Delete permanently
        removes the task and all its occurrence history.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">
          Missed runs &amp; overlap
        </span>{" "}
        — {MISSED_POLICY_NOTES.skip} {MISSED_POLICY_NOTES.catchup_once}{" "}
        {OVERLAP_NOTE}
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        <span className="text-foreground font-medium">
          Statuses &amp; recovery
        </span>{" "}
        — <span className="text-foreground">Delivered</span> means the prompt
        entered Stoa&apos;s queue (or the new session was created and its prompt
        queued), never that the agent finished. After a restart, an unfinished
        queued prompt becomes{" "}
        <span className="text-foreground">Interrupted</span> and is never
        blindly re-sent; an ambiguous session creation is marked{" "}
        <span className="text-foreground">Failed (RECOVERY_BLOCKED)</span> and
        pauses the task for your inspection. Failed and interrupted runs are
        never retried automatically.
      </p>

      <p className="text-muted-foreground text-xs leading-relaxed">
        {AUTO_APPROVE_OFF_NOTE}
      </p>
    </div>
  );
}
