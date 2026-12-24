// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActivityView } from "@/components/views/ActivityView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ActivityView", () => {
  it("keeps one query for the default 7d window instead of refetching every render", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        ok: true,
        json: async () => ({
          events: [
            {
              id: 1,
              session_key: "k",
              session_name: "Alpha",
              event_type: "input_enter",
              payload: null,
              created_at: Date.now(),
            },
          ],
          total: 1,
          limit: 200,
          offset: 0,
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <ActivityView />
      </QueryClientProvider>
    );

    expect(await screen.findByText("Alpha")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
