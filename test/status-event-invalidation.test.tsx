// @vitest-environment jsdom
// /ws/events carries id-only invalidations for Durable Tasks next to the status
// deltas. The client stream marks `task_changed` queries stale — and nothing for
// a frame it does not know.
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskKeys } from "@/data/tasks/keys";
import { statusKeys } from "@/data/sessions/keys";
import {
  reconnectKeys,
  staleKeysFor,
} from "@/data/statuses/event-invalidation";
import { useStatusEventStream } from "@/data/statuses/useStatusEventStream";

describe("staleKeysFor (pure)", () => {
  it("a task_changed frame marks the list and that task's detail + occurrences", () => {
    expect(staleKeysFor({ type: "task_changed", taskId: "t1" })).toEqual([
      taskKeys.list(),
      taskKeys.detail("t1"),
      taskKeys.occurrences("t1"),
    ]);
    expect(staleKeysFor({ type: "task_changed" })).toEqual([taskKeys.list()]);
  });

  it("marks nothing for legacy schedule_changed, status, terminal, or non-object frames", () => {
    expect(staleKeysFor({ type: "status", deltas: [] })).toBeNull();
    expect(
      staleKeysFor({ type: "schedule_changed", scheduleId: "s1" })
    ).toBeNull();
    expect(staleKeysFor({ type: "terminal", bytes: "x" })).toBeNull();
    expect(staleKeysFor(null)).toBeNull();
    expect(staleKeysFor("task")).toBeNull();
  });

  it("a reconnect refetches the tasks surface, never the status cache", () => {
    expect(reconnectKeys()).toEqual([taskKeys.all]);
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

  it("a task_changed frame invalidates the task's list, detail and occurrences keys", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    act(() => sockets[0].receive({ type: "task_changed", taskId: "t9" }));
    expect(invalidate.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      taskKeys.list(),
      taskKeys.detail("t9"),
      taskKeys.occurrences("t9"),
    ]);
  });

  it("the first connect refetches nothing; a reconnect refetches the tasks surface", () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    render();
    act(() => sockets[0].open());
    expect(invalidate).not.toHaveBeenCalled();

    act(() => sockets[0].onclose?.());
    act(() => vi.advanceTimersByTime(60_000));
    expect(sockets).toHaveLength(2);
    act(() => sockets[1].open());
    expect(invalidate.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      taskKeys.all,
    ]);
  });
});
