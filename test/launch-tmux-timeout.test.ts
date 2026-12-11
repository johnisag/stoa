/**
 * launchTmuxSession (lib/client/backend.ts) gives up on a stalled /launch. The
 * page holds the terminal's attach lock while it waits, so a request that never
 * settles would leave every pick parked behind it silent for good.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAUNCH_TIMEOUT_MS, launchTmuxSession } from "@/lib/client/backend";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("launchTmuxSession timeout", () => {
  it("aborts the request after LAUNCH_TIMEOUT_MS", async () => {
    const controller = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    // A server that never answers: the fetch settles only when aborted.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason)
            );
          })
      )
    );

    const launch = launchTmuxSession("s1");
    expect(timeout).toHaveBeenCalledWith(LAUNCH_TIMEOUT_MS);
    controller.abort(new DOMException("timed out", "TimeoutError"));
    await expect(launch).rejects.toThrow("timed out");
  });

  it("still returns the backend key from a prompt answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ sessionName: "stoa-s1" }, { status: 200 })
      )
    );
    await expect(launchTmuxSession("s1")).resolves.toBe("stoa-s1");
  });
});
