import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// app/sw.ts runs only inside a service worker, so this reads its source, as
// test/next-config.test.ts does for next.config.ts.
describe("service worker", () => {
  it("never answers API or WebSocket HTTP routes from its cache", () => {
    const src = readFileSync(join(process.cwd(), "app", "sw.ts"), "utf8");
    const rule = src.indexOf('url.pathname.startsWith("/api/")');
    const wsRule = src.indexOf('url.pathname.startsWith("/ws/")');
    const defaults = src.indexOf("...defaultCache");
    expect(rule).toBeGreaterThan(-1);
    expect(wsRule).toBeGreaterThan(-1);
    // First match wins, so the NetworkOnly rule must come before defaultCache.
    expect(defaults).toBeGreaterThan(rule);
    expect(src.slice(rule, defaults)).toContain("handler: new NetworkOnly()");
    expect(src).not.toContain("runtimeCaching: defaultCache");
  });
});
