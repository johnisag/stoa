/**
 * Shared fixtures + fakes for the My Stoa view tests (jsdom, mocked fetch —
 * no network, no provider CLI, no database). Not a test file.
 */
import { createElement, type ReactNode } from "react";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AssistantConversation,
  AssistantMessage,
  AssistantMessagePage,
} from "@/lib/assistant/contract";
import type { ProposalPreview } from "@/lib/assistant/contract";

// ── Fixtures ──────────────────────────────────────────────────────────────────

export function conversation(
  over: Partial<AssistantConversation> = {}
): AssistantConversation {
  return {
    id: "c1",
    title: "Ship the release",
    projectId: null,
    defaultProvider: "claude",
    defaultModel: "opus",
    attachments: [],
    activeTurnId: null,
    status: "active",
    revision: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastMessageAt: new Date().toISOString(),
    ...over,
  };
}

export function msg(
  over: Partial<AssistantMessage> & { id: string; sequence: number }
): AssistantMessage {
  return {
    conversationId: "c1",
    turnId: over.id.startsWith("u") ? "t1" : "t1",
    role: "assistant",
    kind: "text",
    body: { text: "Here is the answer." },
    provider: "claude",
    model: "opus",
    idempotencyKey: null,
    actionId: null,
    createdAt: new Date().toISOString(),
    ...over,
  };
}

export function userText(
  text: string,
  sequence: number,
  id = "u1"
): AssistantMessage {
  return msg({
    id,
    sequence,
    role: "user",
    kind: "text",
    turnId: `turn-${id}`,
    body: {
      text,
      context: {
        attachments: [],
        historyMessages: 4,
        historyBytes: 1024,
        olderMessagesOmitted: 2,
      },
    },
  });
}

export const TURN_CONTEXT = {
  attachments: [],
  historyMessages: 4,
  historyBytes: 1024,
  olderMessagesOmitted: 2,
};

export function preview(over: Partial<ProposalPreview> = {}): ProposalPreview {
  return {
    action: "create_session",
    summary: "Creates a Claude session in Demo.",
    target: "Demo",
    workingDirectory: "C:\\code\\demo",
    provider: "claude",
    model: "opus",
    revision: null,
    unattended: [
      "The session starts with auto-approve off — permission prompts wait for you.",
    ],
    ...over,
  };
}

export function page(messages: AssistantMessage[]): AssistantMessagePage {
  return {
    messages,
    hasMore: false,
    nextBefore: null,
  };
}

// ── The fetch fake ────────────────────────────────────────────────────────────

export type FetchCall = { url: string; method: string; body: unknown };

export type RouteTable = Record<
  string,
  | { status?: number; body: unknown }
  | ((body: unknown) => { status?: number; body: unknown })
>;

/**
 * A route-table fetch fake: routes map to status+body (or a function receiving
 * the parsed body). Every call is recorded with its parsed JSON body. The
 * returned `routes` table is live — tests can add/change routes mid-test (the
 * next request resolves against the new table).
 */
export function fakeServer(initialRoutes: RouteTable) {
  const calls: FetchCall[] = [];
  const routes: RouteTable = { ...initialRoutes };
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as unknown)
        : null;
      calls.push({ url, method, body });
      const key = `${method} ${url}`;
      const baseKey = `${method} ${url.split("?")[0]}`;
      // Exact URL first (query strings matter for paging), then the bare path.
      const route = routes[key] ?? routes[baseKey];
      if (!route) {
        throw new Error(`unexpected request: ${key}`);
      }
      const resolved = typeof route === "function" ? route(body) : route;
      return answer(resolved.status ?? 200, resolved.body);
    }
  ) as unknown as typeof fetch;
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    fetchMock,
    routes,
    /** Add/replace a route mid-test (the next request resolves against it). */
    set(key: string, route: RouteTable[string]) {
      routes[key] = route;
    },
  };
}

function answer(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

/** The app's query client, but with retries off so error states render fast. */
export function testQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

export function renderWithClient(ui: ReactNode): {
  client: QueryClient;
  rerender: (ui: ReactNode) => void;
  unmount: () => void;
} {
  const client = testQueryClient();
  const view = render(createElement(QueryClientProvider, { client }, ui));
  return {
    client,
    rerender: (next: ReactNode) =>
      view.rerender(createElement(QueryClientProvider, { client }, next)),
    unmount: () => view.unmount(),
  };
}
