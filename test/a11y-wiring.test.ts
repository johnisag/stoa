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
      expect(src).toContain(squash(`aria-pressed={mode === "${mode}"}`));
    }
  });

  it("desktop tabs are keyboard-focusable buttons marking the current tab", () => {
    // The aria-current must sit on a <button> tag (not the clickable div).
    expect(source("components", "Pane", "DesktopTabBar.tsx")).toMatch(
      /<button[^>]*aria-current=\{tab\.id===activeTabId\?"true":undefined\}/
    );
  });

  it("hover-revealed card menus also show on keyboard focus and while open", () => {
    for (const file of [
      ["components", "SessionCard.tsx"],
      ["components", "Projects", "ProjectCard.tsx"],
    ]) {
      const src = source(...file);
      expect(src).toContain("md:focus-visible:opacity-100");
      expect(src).toContain("md:data-[state=open]:opacity-100");
    }
    expect(source("components", "Projects", "ProjectCard.tsx")).toContain(
      squash('aria-label="Project actions"')
    );
  });

  it("a Best-of-N view remounts when its tab shows another run", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash("key={tab.bonRunId}")
    );
  });

  it("only phones reuse a Best-of-N tab (desktop keeps one per run)", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash("addBonRunTab(paneId, runId, isMobile)")
    );
  });

  it("Space-pan is scoped to the canvas scroll wrapper (the pan surface)", () => {
    expect(
      source("components", "views", "WorkflowsView", "PipelineCanvas.tsx")
    ).toContain(squash("useSpacePan(panEnabled, scrollRef)"));
  });

  it("canvas items act once per key press; a Space-drag never unlinks/deletes", () => {
    const canvas = source(
      "components",
      "views",
      "WorkflowsView",
      "PipelineCanvas.tsx"
    );
    for (const id of ["note.id", "n.step.id"]) {
      expect(canvas).toContain(
        squash(
          `if (!e.repeat) { onSelectNode(${id}, selected ? { keepSelection: true } : undefined);`
        )
      );
    }
    // Comments may sit between the guard and the action; lock only the code.
    const strip = (code: string) => code.replace(/\/\/[^\n]*/g, "");
    const code = squash(
      strip(
        readFileSync(
          join(
            process.cwd(),
            "components",
            "views",
            "WorkflowsView",
            "PipelineCanvas.tsx"
          ),
          "utf8"
        )
      )
    );
    for (const guarded of [
      "if (spaceHeld) return; e.stopPropagation(); onDisconnect(depId, n.step.id);",
      "if (spaceHeld) return; e.stopPropagation(); onDeleteItem(n.step.id);",
      "onPointerDown={(e) => { if (!spaceHeld) e.stopPropagation(); }}",
      "if (spaceHeld) { e.preventDefault(); return; }", // node: no long-press menu
    ]) {
      expect(code).toContain(squash(guarded));
    }
    expect(
      source("components", "views", "WorkflowsView", "Minimap.tsx")
    ).toContain(squash("e.preventDefault(); if (e.repeat) return;"));
  });
});
