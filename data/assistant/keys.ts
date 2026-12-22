// React-query cache keys for My Stoa conversations. Mirrors data/saved-workflows/keys.ts.
export const assistantKeys = {
  all: ["assistant"] as const,
  list: (search?: string) =>
    [...assistantKeys.all, "list", search ?? ""] as const,
  detail: (id: string) => [...assistantKeys.all, "detail", id] as const,
  messages: (id: string) => [...assistantKeys.all, "messages", id] as const,
};
