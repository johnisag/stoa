"use client";

import { useMemo } from "react";
import { flattenTaskPages, useTasksQuery } from "@/data/tasks/queries";
import { SearchView } from "./SearchView";
import { SearchViewQueryBoundary } from "./query-boundary";
import type { SearchViewProps } from "./types";

export type SearchViewContainerProps = Omit<
  SearchViewProps,
  "sessions" | "projects" | "tasks"
> &
  Partial<Pick<SearchViewProps, "sessions" | "projects" | "tasks">>;

/**
 * Connected convenience wrapper: fetches tasks via the existing tasks query
 * hook when `tasks` is not supplied. `sessions` and `projects` come from the
 * caller (`ViewProps.sessions` / `ViewProps.projects`). Callers that already
 * hold tasks can render `<SearchView>` directly.
 */
function SearchViewContainerInner(props: SearchViewContainerProps) {
  const tasksQuery = useTasksQuery();
  const tasks = useMemo(
    () => props.tasks ?? flattenTaskPages(tasksQuery.data),
    [props.tasks, tasksQuery.data]
  );

  return (
    <SearchView
      {...props}
      sessions={props.sessions ?? []}
      projects={props.projects ?? []}
      tasks={tasks}
    />
  );
}

export function SearchViewContainer(props: SearchViewContainerProps) {
  return (
    <SearchViewQueryBoundary>
      <SearchViewContainerInner {...props} />
    </SearchViewQueryBoundary>
  );
}
