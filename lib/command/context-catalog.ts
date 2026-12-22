/**
 * Command Stoa — the id catalogs the planner context shows the model
 * (MY-005 honesty: it may only reference ids it was actually shown). Server
 * side, read-only, bounded.
 *
 * Import lock (source-lock test in test/command-schedule-actions.test.ts):
 * this module must import NOTHING from lib/assistant/**, lib/schedule-service
 * or lib/schedule-targets — those import the assistant back, which would make
 * an import cycle through the propose path.
 */
import { db, queries, type ScheduleRow } from "@/lib/db";
import { getSchedule } from "@/lib/scheduler";
import { SCHEDULE_LIST_DEFAULT_LIMIT } from "@/lib/schedule-contract";
import { listSavedWorkflows } from "@/lib/saved-workflows";

export interface CatalogWorkflow {
  id: string;
  name: string;
  revision: number;
}

export interface CatalogSchedule {
  id: string;
  name: string;
  enabled: boolean;
  version: number;
  kind: string;
  /** Null while the task is paused. */
  nextRunAt: string | null;
}

/** The saved workflows the planner may start or reference. */
export function workflowCatalog(): CatalogWorkflow[] {
  return listSavedWorkflows().map((wf) => ({
    id: wf.id,
    name: wf.name,
    revision: wf.revision,
  }));
}

/** The non-archived, non-internal tasks (the same hiding the list route
 * uses), bounded to the list default limit. */
export function scheduleCatalog(): CatalogSchedule[] {
  const rows = queries
    .listSchedulesPage(db)
    .all(SCHEDULE_LIST_DEFAULT_LIMIT, 0) as ScheduleRow[];
  const out: CatalogSchedule[] = [];
  for (const row of rows) {
    // getSchedule hides server-owned internal targets, same as the list route.
    if (!getSchedule(row.id)) continue;
    out.push({
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      version: row.version,
      kind: row.action_kind,
      nextRunAt: row.enabled === 1 ? row.next_run_at : null,
    });
  }
  return out;
}
