/**
 * server.ts arms exactly ONE scheduler loop (SCH-010) and clears it on
 * shutdown: the v2 lifecycle replaces the old inline due-query tick, so every
 * scheduled dispatch goes through the occurrence transaction and startup
 * recovery runs before the first tick.
 */
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../server.ts", import.meta.url), "utf8");

function count(pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

describe("server.ts scheduler wiring", () => {
  it("starts the scheduler exactly once through the v2 lifecycle", () => {
    expect(count(/\bstartScheduler\(/g)).toBe(1);
    expect(source).toMatch(/from "\.\/lib\/schedule-lifecycle"/);
  });

  it("no longer runs the legacy inline due-query tick", () => {
    expect(source).not.toMatch(/\bdueSchedules\(/);
    expect(source).not.toMatch(/\bfireSchedule\(/);
  });

  it("stops the scheduler when the HTTP server closes", () => {
    expect(source).toMatch(
      /server\.once\("close", \(\) => scheduler\.stop\(\)\)/
    );
  });

  it("feeds the scheduler the real prompt queue behind the status ticker", () => {
    expect(source).toMatch(/enqueuePrompt\(sessionId, prompt\)/);
    expect(source).toMatch(/listQueue\(sessionId\)\.includes\(prompt\)/);
  });

  it("publishes server events through the single broadcast seam", () => {
    expect(count(/\bregisterEventBroadcaster\(/g)).toBe(1);
  });
});

describe("server.ts startup reconciliation", () => {
  it("settles interrupted assistant turns before the server listens", () => {
    const reconcileAt = source.indexOf(
      "await reconcileAssistantTurnsAtStartup();"
    );
    const listenAt = source.indexOf("server.listen(");
    expect(reconcileAt).toBeGreaterThan(0);
    expect(listenAt).toBeGreaterThan(reconcileAt);
    // The workflow-run reconciliation stays ahead of it (WF-055).
    const runsAt = source.indexOf("await reconcileWorkflowRunsAtStartup();");
    expect(reconcileAt).toBeGreaterThan(runsAt);
  });

  it("arms the scheduler only after both reconcilers, still before listening", () => {
    // A catch-up dispatch must never run before interrupted runs and turns
    // have been settled (SCH-030).
    const startAt = source.indexOf("const scheduler = startScheduler({");
    const assistantAt = source.indexOf(
      "await reconcileAssistantTurnsAtStartup();"
    );
    const runsAt = source.indexOf("await reconcileWorkflowRunsAtStartup();");
    expect(startAt).toBeGreaterThan(assistantAt);
    expect(assistantAt).toBeGreaterThan(runsAt);
    expect(source.indexOf("server.listen(")).toBeGreaterThan(startAt);
  });
});
