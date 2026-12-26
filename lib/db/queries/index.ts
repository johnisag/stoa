import { sessionsQueries } from "./sessions";
import { projectsQueries } from "./projects";
import { tokensQueries } from "./tokens";
import { worktreeQueries } from "./worktrees";
import { createTaskQueries } from "./tasks";

/**
 * Prepared-statement builders for retained domains only, composed from
 * per-domain modules. Callers invoke `queries.<name>(db).get/.all/.run(...)`.
 * No legacy domain spreads (fleet/dispatch/audit/channels/workflows/etc.).
 */
export const queries = {
  ...sessionsQueries,
  ...projectsQueries,
  ...tokensQueries,
  ...worktreeQueries,
  ...createTaskQueries(),
};
