/**
 * UI-007 — the 44 px phone tap-target floor is a PAIR of classes on the shared
 * primitives: `min-h-11` below `md`, `md:min-h-0` from `md` up, so desktop
 * density is untouched. jsdom has no layout, so the pair is locked at the
 * source: an edit once welded the reset onto another variant
 * (`data-[disabled] md:min-h-0:pointer-events-none`), an invalid class that
 * silently made every desktop menu and select row 44 px tall.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PRIMITIVES = [
  "button.tsx",
  "dropdown-menu.tsx",
  "input.tsx",
  "select.tsx",
] as const;

function source(name: string): string {
  return readFileSync(
    new URL(`../components/ui/${name}`, import.meta.url),
    "utf8"
  );
}

/** Class tokens only — the Tailwind-aware prettier may move one to the end of
 * the string, next to the closing quote. */
function classTokens(text: string): string[] {
  return text.split(/[^a-zA-Z0-9_[\]:/.%-]+/).filter(Boolean);
}

describe("phone tap-target floor (UI-007)", () => {
  for (const name of PRIMITIVES) {
    it(`${name}: every min-h-11 has its own md:min-h-0 reset`, () => {
      const tokens = classTokens(source(name));
      const floor = tokens.filter((token) => token === "min-h-11").length;
      const reset = tokens.filter((token) => token === "md:min-h-0").length;
      expect(floor).toBeGreaterThan(0);
      expect(reset).toBe(floor);
    });
  }

  it("no class welds a variant onto a height (min-h-0:x, min-h-11:x)", () => {
    for (const name of [...PRIMITIVES, "segmented-tabs.tsx"]) {
      expect(source(name)).not.toMatch(/min-h-(?:0|11):[a-z[\-]/);
    }
    for (const file of [
      "components/Terminal/TerminalToolbar.tsx",
      "components/Terminal/SnippetChipBar.tsx",
    ]) {
      expect(
        readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
      ).not.toMatch(/min-h-(?:0|11):[a-z[\-]/);
    }
  });
});
