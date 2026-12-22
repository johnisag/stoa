import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { parseAppAction } from "@/lib/share-intake";

// V3 deep links: `?action=tasks` (with optional schedule/run params, parsed
// by share-intake) opens the Tasks view and hands the ids to lib/tasks-intake.
// HomeContent reads them ONCE on mount, then strips the query — the wiring
// lives inside the big page component, so the dispatch is locked by source
// contract. The removed My Stoa view ("ask") has no handler anymore.
const squash = (code: string) => code.replace(/\s+/g, "");
const page = () =>
  squash(readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8"));

describe("V3 deep links", () => {
  it("share-intake parses the tasks action with its optional ids", () => {
    expect(parseAppAction("?action=tasks&schedule=sch1&run=occ9")).toEqual({
      action: "tasks",
      scheduleId: "sch1",
      occurrenceId: "occ9",
    });
    expect(parseAppAction("?action=tasks")).toEqual({ action: "tasks" });
    // Unsafe ids are dropped, not passed through.
    expect(parseAppAction("?action=tasks&schedule=../etc")).toEqual({
      action: "tasks",
    });
  });

  it("the ask action has no My Stoa handler anymore", () => {
    const src = page();
    expect(src).not.toContain('parsed.action==="ask"');
    expect(src).not.toContain('addViewTab(focusedPaneId,"ask")');
  });

  it("tasks stores the ids and opens Tasks", () => {
    const src = page();
    expect(src).toContain(
      squash(
        "setPendingTasksTarget({ scheduleId: parsed.scheduleId ?? null, occurrenceId: parsed.occurrenceId ?? null, });"
      )
    );
    expect(src.indexOf('parsed.action==="tasks"')).toBeGreaterThan(-1);
    expect(src).toContain('addViewTab(focusedPaneId,"tasks")');
  });

  it("existing deep links are untouched", () => {
    const src = page();
    for (const action of [
      "new-session",
      "board",
      "live-wall",
      "open-session",
    ]) {
      expect(src, action).toContain(
        `parsed.action===${JSON.stringify(action)}`
      );
    }
    // The query is still stripped after dispatch.
    expect(src).toContain("window.history.replaceState");
  });
});
