// @vitest-environment jsdom
// /ws/events carries id-only invalidations for My Stoa conversations
// (V3-07) and scheduled tasks (V3-10) next to the status deltas. The client
// stream must mark exactly those queries stale — and nothing for a frame it
// does not know.
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistantKeys } from "@/data/assistant/keys";
import { scheduleKeys } from "@/data/schedules/keys";
import { statusKeys } from "@/data/sessions/keys";
import {
  reconnectKeys,
  staleKeysFor,
} from "@/data/statuses/event-invalidation";
import { useStatusEventStream } from "@/data/statuses/useStatusEventStream";

describe("staleKeysFor (pure)", () => {
  it("an assistant invalidation marks its conversations and the list", () => {
    expect(
      staleKeysFor({ type: "assistant", conversationIds: ["c1", "c2"] })
    ).toEqual([
      [...assistantKeys.all, "list"],
      assistantKeys.detail("c1"),
      assistantKeys.messages("c1"),
      assistantKeys.detail("c2"),
      assistantKeys.messages("c2"),
    ]);
  });

  it("keeps only string conversation ids — a hostile frame names no wider key", () => {
    const keys = staleKeysFor({
      type: "assistant",
      conversationIds: ["c1", 7, null, { id: "x" }, ["c2"]],
    })!;
    // An id is one array element, so it can never widen into another
    // conversation's keys (react-query matches whole key arrays by prefix).
    expect(keys).toEqual([
      [...assistantKeys.all, "list"],
      assistantKeys.detail("c1"),
      assistantKeys.messages("c1"),
    ]);
    expect(keys).not.toContainEqual(assistantKeys.all);
    expect(staleKeysFor({ type: "assistant" })).toEqual([
      [...assistantKeys.all, "list"],
    ]);
  });

  it("a schedule_changed frame marks the list and that task's detail + runs", () => {
    expect(
      staleKeysFor({ type: "schedule_changed", scheduleId: "s1" })
    ).toEqual([
      scheduleKeys.list(),
      scheduleKeys.detail("s1"),
      scheduleKeys.runs("s1"),
    ]);
    expect(staleKeysFor({ type: "schedule_changed" })).toEqual([
      scheduleKeys.list(),
    ]);
  });

  it("marks nothing for a status frame, an unknown type, or a non-object", () => {
    expect(staleKeysFor({ type: "status", deltas: [] })).toBeNull();
    expect(staleKeysFor({ type: "terminal", bytes: "x" })).toBeNull();
    expect(staleKeysFor(null)).toBeNull();
    expect(staleKeysFor("assistant")).toBeNull();
  });

  it("a reconnect refetches both whole surfaces, never the status cache", () => {
    expect(reconnectKeys()).toEqual([assistantKeys.all, scheduleKeys.all]);
    expect(reconnectKeys()).not.toContainEqual(statusKeys.all);
  });
});

describe("useStatusEventStream (hook)", () => {
  const sockets: FakeSocket[] = [];
  let queryClient: QueryClient;

  class FakeSocket {
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) {
      sockets.push(this);
    }
    close() {}
    open() {
      this.onopen?.();
    }
    receive(frame: unknown) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  function render() {
    return renderHook(() => useStatusEventStream(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });
  }

  beforeEach(() => {
    sockets.length = 0;
    queryClient = new QueryClient();
    queryClient.setDefaultOptions({ queries: { retry: false } });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("subscribes to /ws/events and leaves an unknown frame alone", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toMatch(/\/ws\/events$/);

    act(() => sockets[0].receive({ type: "status", deltas: [] }));
    act(() => sockets[0].receive({ type: "terminal", bytes: "x" }));
    act(() => sockets[0].receive("not json"));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("an assistant frame invalidates exactly its own keys", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    act(() =>
      sockets[0].receive({ type: "assistant", conversationIds: ["c1"] })
    );
    expect(invalidate.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      [...assistantKeys.all, "list"],
      assistantKeys.detail("c1"),
      assistantKeys.messages("c1"),
    ]);
  });

  it("a schedule_changed frame invalidates the task's keys", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    act(() =>
      sockets[0].receive({ type: "schedule_changed", scheduleId: "s9" })
    );
    expect(invalidate.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      scheduleKeys.list(),
      scheduleKeys.detail("s9"),
      scheduleKeys.runs("s9"),
    ]);
  });

  it("the first connect refetches nothing; a reconnect refetches both surfaces", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    act(() => sockets[0].open());
    expect(invalidate).not.toHaveBeenCalled();

    // The socket drops and the backoff reconnects it.
    act(() => sockets[0].onclose?.());
    act(() => vi.advanceTimersByTime(60_000));
    expect(sockets).toHaveLength(2);
    act(() => sockets[1].open());
    expect(invalidate.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      assistantKeys.all,
      scheduleKeys.all,
    ]);
  });
});
