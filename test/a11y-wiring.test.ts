import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Source contracts for keyboard / screen-reader affordances inside large
// components with no mounted harness. Whitespace-free so prettier reflow can't
// break them.
const squash = (code: string) => code.replace(/\s+/g, "");
const source = (...parts: string[]) =>
  squash(readFileSync(join(process.cwd(), ...parts), "utf8"));

describe("a11y wiring", () => {
  it("FleetBar marks the active session chip as current", () => {
    expect(source("components", "FleetBar", "FleetBar.tsx")).toContain(
      squash('aria-current={isActive ? "true" : undefined}')
    );
  });

  it("QuickSwitcher mode toggles are buttons exposing their pressed state", () => {
    const src = source("components", "QuickSwitcher.tsx");
    for (const mode of ["sessions", "code", "output"]) {
      expect(src).toContain(
        squash(
          `type="button" aria-pressed={mode === "${mode}"} onClick={() => setMode("${mode}")}`
        )
      );
    }
  });

  it("desktop tabs are keyboard-focusable buttons marking the current tab", () => {
    expect(source("components", "Pane", "DesktopTabBar.tsx")).toContain(
      squash(
        '<button type="button" aria-current={tab.id === activeTabId ? "true" : undefined}'
      )
    );
  });

  it("hover-revealed card menus also show on keyboard focus and while open", () => {
    const reveal = squash(
      "md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100"
    );
    expect(source("components", "SessionCard.tsx")).toContain(reveal);
    const project = source("components", "Projects", "ProjectCard.tsx");
    expect(project).toContain(reveal);
    expect(project).toContain(squash('aria-label="Project actions"'));
  });

  it("a reused Best-of-N tab remounts its view for a new run", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash("<BestOfNView key={tab.bonRunId} runId={tab.bonRunId}")
    );
  });
});
