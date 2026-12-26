/** React Query cache keys for Durable Tasks (/api/tasks only). */
export const taskKeys = {
  all: ["tasks"] as const,
  list: () => [...taskKeys.all, "list"] as const,
  detail: (id: string) => [...taskKeys.all, "detail", id] as const,
  occurrences: (id: string) => [...taskKeys.all, "occurrences", id] as const,
};
