// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("useHomePath", () => {
  it("gets homeDir from /api/sessions and never lists /api/files?path=~", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/sessions") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              sessions: [],
              groups: [],
              homeDir: "C:\\Users\\john",
              isWindows: true,
            }),
        });
      }
      // The file sandbox refuses listing the home directory itself.
      return Promise.resolve({
        ok: false,
        status: 403,
        json: () => Promise.resolve({ error: "Forbidden" }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { useHomePath } = await import("@/hooks/useHomePath");
    const { result } = renderHook(() => useHomePath());

    await waitFor(() =>
      expect(result.current.homePath).toBe("C:\\Users\\john")
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions");
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/files"))
    ).toBe(false);
    expect(result.current.toTildePath("C:\\Users\\john\\proj")).toBe("~\\proj");
  });

  it("keeps homePath null and does not throw when /api/sessions fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("network down"))
    );

    const { useHomePath } = await import("@/hooks/useHomePath");
    const { result } = renderHook(() => useHomePath());

    // Flush pending microtasks from the effect.
    await new Promise((r) => setTimeout(r, 20));
    expect(result.current.homePath).toBeNull();
    expect(result.current.toTildePath("/home/john/a")).toBe("/home/john/a");
  });
});
