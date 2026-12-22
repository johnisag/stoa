import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// app/sw.ts runs only inside a service worker, so this reads its source, as
// test/next-config.test.ts does for next.config.ts.
describe("service worker", () => {
  it("never answers the agent list from its cache", () => {
    const src = readFileSync(join(process.cwd(), "app", "sw.ts"), "utf8");
    const rule = src.indexOf('url.pathname === "/api/agents"');
    const defaults = src.indexOf("...defaultCache");
    expect(rule).toBeGreaterThan(-1);
    // First match wins, so the rule must come before defaultCache's /api/ rule.
    expect(defaults).toBeGreaterThan(rule);
    expect(src.slice(rule, defaults)).toContain("handler: new NetworkOnly()");
    expect(src).not.toContain("runtimeCaching: defaultCache");
  });

  it("a schedule push can never reach /respond (V3-10)", () => {
    const src = readFileSync(join(process.cwd(), "app", "sw.ts"), "utf8");
    // The schedule branch stores ONLY the deep link — no session binding, so
    // a tap can only open the occurrence.
    expect(src).toContain('payload.kind === "schedule"');
    expect(src).toContain('{ url: payload.url || "/" }');
    // The click handler still requires a session id before it can POST /respond.
    expect(swClickGuard(src)).toBe(true);
    // The payload builder structurally cannot attach buttons or a session
    // binding — the whole module is free of both concepts.
    const builder = readFileSync(
      join(process.cwd(), "lib", "schedule-notifications.ts"),
      "utf8"
    );
    expect(builder).not.toContain("sessionId");
    expect(builder).not.toContain("actions");
  });
});

/** The notificationclick POST path is guarded by a non-empty action AND a session id. */
function swClickGuard(src: string): boolean {
  const at = src.indexOf("fetch(`/api/sessions/");
  return at > -1 && src.slice(0, at).includes("if (action && data.sessionId)");
}
