import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const read = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), "utf8");

const themes = read("styles", "themes.css");
const globals = read("app", "globals.css");

const STATUS_TOKENS = ["status-running", "status-waiting", "status-error"];

// A theme block runs from its selector to the next "}" (blocks hold no nesting).
function block(selector: string) {
  const start = themes.indexOf(selector);
  const end = themes.indexOf("}", start) + 1;
  return { start, end, text: themes.slice(start, end) };
}

const STATUS_DECLARATION = /--status-[a-z-]+\s*:/;

describe("calm tokens", () => {
  it("radius is half a rem", () => {
    expect(globals).toContain("--radius: 0.5rem;");
    expect(globals).not.toContain("--radius: 0.625rem;");
  });

  it("status tokens are mapped", () => {
    for (const t of STATUS_TOKENS) {
      expect(globals).toContain(`--color-${t}: hsl(var(--${t}));`);
    }
  });

  it("light and dark values", () => {
    const root = block(":root {");
    const dark = block(".dark {");
    expect(root.start).toBeGreaterThanOrEqual(0);
    expect(dark.start).toBeGreaterThan(root.end);
    for (const line of [
      "--status-running: 152 74% 25%;",
      "--status-waiting: 36 100% 28%;",
      "--status-error: 3 70% 42%;",
    ]) {
      expect(root.text).toContain(line);
    }
    for (const line of [
      "--status-running: 153 60% 53%;",
      "--status-waiting: 38 90% 61%;",
      "--status-error: 4 100% 69%;",
    ]) {
      expect(dark.text).toContain(line);
    }
  });

  it("variants inherit", () => {
    // The 16 variant blocks sit between the two base blocks and after `.dark`;
    // none may redefine a status colour.
    const root = block(":root {");
    const dark = block(".dark {");
    expect(themes.slice(dark.end)).not.toMatch(STATUS_DECLARATION);
    expect(themes.slice(root.end, dark.start)).not.toMatch(STATUS_DECLARATION);
  });

  it("the dot and the attention bar use state colours only", () => {
    for (const file of [
      ["components", "status-glyph.tsx"],
      ["components", "FleetBar", "FleetBar.tsx"],
    ]) {
      const src = read(...file);
      expect(src).not.toMatch(/\b(amber|yellow|red|blue)-\d/);
      expect(src).not.toContain("animate-");
      expect(src).not.toContain("primary");
    }
  });
});
