/**
 * server.ts arms exactly ONE scheduler loop (SCH-010) and clears it on
 * shutdown: the lifecycle runs Tasks startup recovery before the first tick,
 * so every scheduled dispatch goes through the occurrence transaction.
 */
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const lifecycleSource = readFileSync(
  new URL("../lib/schedule-lifecycle.ts", import.meta.url),
  "utf8"
);

function count(pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

describe("server.ts scheduler wiring", () => {
  it("starts the scheduler exactly once through the lifecycle", () => {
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

describe("server.ts startup scheduling order", () => {
  it("no longer runs removed workflow or assistant-turn startup reconcilers", () => {
    expect(source).not.toContain("reconcileWorkflowRunsAtStartup");
    expect(source).not.toContain("reconcileAssistantTurnsAtStartup");
    expect(source).not.toMatch(/lib\/assistant/);
  });

  it("arms the scheduler before listening on the HTTP server", () => {
    const startAt = source.indexOf("const scheduler = startScheduler({");
    const listenAt = source.indexOf("server.listen(");
    expect(startAt).toBeGreaterThan(0);
    expect(listenAt).toBeGreaterThan(startAt);
  });

  it("runs Tasks startup recovery before the first tick inside startScheduler", () => {
    const recoverAt = lifecycleSource.indexOf(
      "recoverSchedulesAtStartup(deps)"
    );
    const tickAt = lifecycleSource.indexOf("void tick();", recoverAt);
    const intervalAt = lifecycleSource.indexOf("setInterval(", tickAt);
    expect(recoverAt).toBeGreaterThan(0);
    expect(tickAt).toBeGreaterThan(recoverAt);
    expect(intervalAt).toBeGreaterThan(tickAt);
  });
});
