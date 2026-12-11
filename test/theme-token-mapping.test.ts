import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const read = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), "utf8");

const themes = read("styles", "themes.css");
const globals = read("app", "globals.css");

// The light base `:root { ... }` block declares every color token once.
function baseColorTokens(): string[] {
  const start = themes.indexOf(":root {");
  const block = themes.slice(start, themes.indexOf("}", start));
  return [...block.matchAll(/^\s*--([a-z0-9-]+):/gm)].map((m) => m[1]);
}

describe("theme token → Tailwind color mapping", () => {
  it("maps every base color token in @theme so its utility classes apply", () => {
    const tokens = baseColorTokens();
    expect(tokens.length).toBeGreaterThan(20);
    const unmapped = tokens.filter(
      (t) => !globals.includes(`--color-${t}: hsl(var(--${t}));`)
    );
    // e.g. a missing --color-destructive-foreground silently turns
    // `text-destructive-foreground` (Badge) into a no-op.
    expect(unmapped).toEqual([]);
  });

  it("destructive Button text uses the theme token, not hard-coded white", () => {
    const button = read("components", "ui", "button.tsx");
    expect(button).toContain("bg-destructive text-destructive-foreground");
    expect(button).not.toContain("bg-destructive text-white");
  });
});
