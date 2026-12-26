/**
 * The status detector must be one instance per process.
 *
 * `server.ts` (tsx) and the Next-compiled API routes load separate copies of
 * every module, so a module-level singleton was two detectors: the status route
 * called `cleanup()` on its own copy while the long-lived server copy kept every
 * Hermes/Kimi session name it had ever seen, and each tick captured the same
 * screens twice over the Tier 2 IPC link.
 */
import { describe, expect, it, vi } from "vitest";
import { statusDetector } from "@/lib/status-detector";

describe("statusDetector is one instance per process", () => {
  it("is the same object in a second copy of the module", async () => {
    vi.resetModules();
    const other = await import("@/lib/status-detector");

    expect(other.statusDetector).toBe(statusDetector);
  });

  it("survives repeated module reloads as the same instance", async () => {
    // Dev-mode recompiles and test isolation reload the module often; each reload
    // must adopt the existing detector rather than start a parallel one.
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      vi.resetModules();
      const again = await import("@/lib/status-detector");
      seen.push(again.statusDetector);
    }

    expect(seen.every((instance) => instance === statusDetector)).toBe(true);
    expect(new Set(seen).size).toBe(1);
  });
});
