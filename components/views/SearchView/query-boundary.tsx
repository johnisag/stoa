"use client";

import { useContext, useRef, type ReactNode } from "react";
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
} from "@tanstack/react-query";

/**
 * Uses the shell's existing QueryClientProvider when one is present (cache
 * shared with Sessions/Projects/Tasks), and otherwise supplies an isolated
 * local QueryClient so `<SearchView>` can also render standalone in tests or
 * an embedded surface without a provider ancestor.
 */
export function SearchViewQueryBoundary({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  const fallbackRef = useRef<QueryClient | null>(null);

  if (existing) return <>{children}</>;

  if (!fallbackRef.current) {
    fallbackRef.current = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
  }
  return (
    <QueryClientProvider client={fallbackRef.current}>
      {children}
    </QueryClientProvider>
  );
}
