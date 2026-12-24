import type { Session } from "@/lib/db";

/**
 * The single source of truth for "next/previous session" order, shared by the
 * three switch paths (Alt+arrows, the phone More menu's Previous/Next, pane
 * swipe) so they all agree with what the sidebar shows.
 *
 * Returns the ids of the **switchable** sessions — i.e. excluding conductor
 * workers (`conductor_session_id` set), which are nested rows in the sidebar and
 * never standalone switch targets — in the order they're laid out:
 *
 *  - Project order, then each project's sessions in list order (matching
 *    `ProjectsSection`). Unfiled sessions follow in list order, ignoring the
 *    legacy `group_path`.
 *  - Any switchable session not captured by a project (e.g. an orphan
 *    `project_id` that matches no project, or every session when `projects` is
 *    empty) follows in list order at the end, so every switchable session stays
 *    reachable. Pure + dependency-light for unit testing.
 */
export function getSwitchableSessionOrder(
  sessions: Session[],
  projects: readonly { id: string }[]
): string[] {
  const navigable = sessions.filter(
    (s) =>
      !s.conductor_session_id &&
      (!s.session_role || s.session_role === "interactive")
  );

  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };

  // Projects first in project order, then their sessions in list order.
  for (const project of projects) {
    for (const s of navigable) {
      if (s.project_id === project.id) push(s.id);
    }
  }

  // Safety net: unfiled and orphan-project sessions stay reachable in list order
  // (and are the whole order when there are no projects).
  for (const s of navigable) push(s.id);

  return ids;
}
