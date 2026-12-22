// React-query cache keys for scheduled tasks. Mirrors data/saved-workflows/keys.ts.
export const scheduleKeys = {
  all: ["schedules"] as const,
  list: () => [...scheduleKeys.all, "list"] as const,
  detail: (id: string) => [...scheduleKeys.all, "detail", id] as const,
  runs: (id: string) => [...scheduleKeys.all, "runs", id] as const,
};
