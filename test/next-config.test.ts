import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

describe("next.config.ts", () => {
  it("builds without Turbopack's persistent build cache", () => {
    // With it on (Next 16.4.6's default), a build over an older cache kept the
    // old app/globals.css: the old --radius and no status-* utilities, so every
    // status dot was invisible after `stoa update`. Each build starts clean.
    const src = readFileSync(join(process.cwd(), "next.config.ts"), "utf8");
    expect(src).toMatch(/turbopackFileSystemCacheForBuild:\s*false/);
  });

  it("allows the browser harness to isolate Next's dev-server lock", () => {
    const src = readFileSync(join(process.cwd(), "next.config.ts"), "utf8");
    const playwright = readFileSync(
      join(process.cwd(), "playwright.config.ts"),
      "utf8"
    );
    expect(src).toContain('distDir: process.env.STOA_DIST_DIR || ".next"');
    expect(playwright).toContain(
      "STOA_DIST_DIR: path.relative(__dirname, DIST_DIR)"
    );
    expect(playwright).toContain("process.env.STOA_E2E_DIST_DIR = DIST_DIR");
  });
});
