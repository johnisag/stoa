import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { parseRightDrawer, RIGHT_DRAWER_KEY_PREFIX } from "@/lib/pane-drawer";

// Whitespace-free source, so prettier reflow cannot break the pins.
const squash = (code: string) =>
  [...code].filter((c) => c.trim() !== "").join("");
const paneSource = () =>
  readFileSync(join(process.cwd(), "components", "Pane", "index.tsx"), "utf8");

describe("pane right drawer (contract D8, D9)", () => {
  it("keeps an open Git or Files drawer", () => {
    expect(parseRightDrawer("git")).toBe("git");
    expect(parseRightDrawer("files")).toBe("files");
  });

  it("reads everything else as closed", () => {
    for (const stored of [
      null,
      undefined,
      "",
      "none",
      "Git",
      " git",
      "true",
      "false",
    ]) {
      expect(parseRightDrawer(stored), String(stored)).toBeNull();
    }
  });

  it("uses the versioned key", () => {
    expect(RIGHT_DRAWER_KEY_PREFIX).toBe("rightDrawer.v2:");
  });

  it("the pane reads and writes only the versioned key", () => {
    const src = squash(paneSource());
    expect(src).toContain(
      squash(
        "parseRightDrawer(localStorage.getItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`))"
      )
    );
    expect(src).toContain(
      squash(
        'localStorage.setItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`, rightDrawer ?? "none")'
      )
    );
    // The old per-pane key (a template on "rightDrawer:") and the old global
    // migration key are gone, so Git starts closed on every pane once.
    expect(src).not.toContain("rightDrawer:${");
    expect(src).not.toContain("gitDrawerOpen");
  });

  it("the pane is flat (D8)", () => {
    const src = paneSource();
    expect(src).not.toContain("shadow-lg");
    expect(src).not.toContain("rounded-lg");
  });
});
