// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TasksView } from "@/components/views/TasksView";
import { ConfirmProvider } from "@/components/ConfirmProvider";

/**
 * Shared render/fetch helpers for the Tasks view suites (packet V3-10). A
 * plain module — not a test file — so importing it never registers tests.
 */

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function renderTasksView(
  props: Parameters<typeof TasksView>[0] = {},
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
): ReturnType<typeof render> {
  return render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <TasksView {...props} />
      </ConfirmProvider>
    </QueryClientProvider>
  );
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

export function stubTaskFetch(
  handler: (
    path: string,
    url: URL,
    init?: RequestInit
  ) => Response | Promise<Response>,
  calls: RecordedCall[] = []
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      calls.push({
        method: (init?.method ?? "GET").toUpperCase(),
        path: url.pathname + url.search,
        body: parseBody(init?.body),
      });
      return handler(url.pathname, url, init);
    })
  );
}

function parseBody(raw: BodyInit | null | undefined): unknown {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** jsdom does not synthesize the click a browser fires on Enter over a
 * button — dispatch the keydown, then the click exactly as the browser does. */
export function pressEnter(el: Element) {
  fireEvent.keyDown(el, { key: "Enter" });
  fireEvent.click(el);
}
