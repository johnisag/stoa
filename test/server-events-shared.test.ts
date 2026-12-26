/**
 * Regression: the custom server holds TWO copies of the /ws/events seam.
 *
 * `server.ts` (run through tsx) registers the broadcaster, while the Next-bundled
 * task routes call `broadcastServerEvent`. Each side loads its own copy of
 * `lib/server-events.ts`, so a module-local variable left the routes' copy with
 * no broadcaster: every API-driven `task_changed` was silently dropped and the
 * Tasks view fell back to polling.
 *
 * Reproduced with `vi.resetModules()` + a fresh dynamic import, which yields a
 * second module instance in the same process — the deployed server's shape.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerEventBroadcaster,
  broadcastServerEvent,
} from "@/lib/server-events";

/** Load a SECOND, independent instance of the module in this process. */
async function otherInstance() {
  vi.resetModules();
  return import("@/lib/server-events");
}

afterEach(() => {
  registerEventBroadcaster(null);
  vi.resetModules();
});

describe("server events are shared across duplicate module instances", () => {
  it("delivers a route-copy broadcast to the broadcaster server.ts registered", async () => {
    const seen: unknown[] = [];
    registerEventBroadcaster((event) => seen.push(event));

    const routes = await otherInstance();
    routes.broadcastServerEvent({ type: "task_changed", taskId: "task-1" });

    expect(seen).toEqual([{ type: "task_changed", taskId: "task-1" }]);
  });

  it("delivers a server-copy broadcast to a broadcaster the other copy registered", async () => {
    const seen: unknown[] = [];
    const other = await otherInstance();
    other.registerEventBroadcaster((event) => seen.push(event));

    broadcastServerEvent({ type: "task_changed", taskId: "task-2" });

    expect(seen).toEqual([{ type: "task_changed", taskId: "task-2" }]);
  });

  it("unregistering from either copy stops delivery in both", async () => {
    const seen: unknown[] = [];
    registerEventBroadcaster((event) => seen.push(event));
    const other = await otherInstance();

    other.registerEventBroadcaster(null);
    broadcastServerEvent({ type: "task_changed", taskId: "task-3" });
    other.broadcastServerEvent({ type: "task_changed", taskId: "task-3" });

    expect(seen).toEqual([]);
  });

  it("is a no-op without a broadcaster and contains a throwing one", async () => {
    expect(() => broadcastServerEvent({ type: "task_changed" })).not.toThrow();

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const other = await otherInstance();
    other.registerEventBroadcaster(() => {
      throw new Error("subscriber exploded");
    });

    expect(() => broadcastServerEvent({ type: "task_changed" })).not.toThrow();
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});
