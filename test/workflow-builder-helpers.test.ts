/**
 * builder-helpers — pure helper tests.
 *
 * Locks the small I/O-free functions extracted from WorkflowBuilder: the blank
 * canvas a new workflow opens on, worktree labelling, the same-repo worktree
 * filter, and the timestamp formatter's garbage fallback.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  blankCanvasDoc,
  worktreeLabel,
  availableWorktrees,
  formatSnapshotTime,
} from "@/components/views/WorkflowsView/builder-helpers";
import {
  CANVAS,
  serializeBuilderDoc,
  type BuilderDoc,
} from "@/lib/pipeline/builder-model";
import type { StoaWorktree } from "@/data/worktrees/queries";

function wt(over: Partial<StoaWorktree> & { path: string }): StoaWorktree {
  return {
    branch: "",
    projectId: "",
    projectName: "",
    attached: false,
    sessionId: null,
    sessionName: null,
    dirty: false,
    ahead: 0,
    behind: 0,
    ...over,
  };
}

function doc(over: Partial<BuilderDoc> = {}): BuilderDoc {
  return {
    name: "wf",
    workingDirectory: "/repo",
    nodes: [],
    notes: [],
    ...over,
  };
}

describe("blankCanvasDoc", () => {
  it("opens a new workflow on exactly ONE empty agent node", () => {
    // An exact match: no sample role, prompt, edge, model, or output file anywhere.
    expect(blankCanvasDoc()).toEqual({
      name: "My workflow",
      workingDirectory: "~/my-project",
      nodes: [
        {
          step: { id: "step", agent: "claude", task: "" },
          x: CANVAS.PAD,
          y: CANVAS.PAD,
        },
      ],
      notes: [],
    });
  });

  it("is the same canvas every time, so a fresh canvas never reads as dirty", () => {
    expect(serializeBuilderDoc(blankCanvasDoc())).toBe(
      serializeBuilderDoc(blankCanvasDoc())
    );
    // ...but each call is its own doc, never a shared mutable object.
    expect(blankCanvasDoc().nodes[0]).not.toBe(blankCanvasDoc().nodes[0]);
  });
});

describe("builder wiring", () => {
  const squash = (s: string) => s.replace(/\s+/g, "");
  const builder = () =>
    squash(
      readFileSync(
        join(
          process.cwd(),
          "components",
          "views",
          "WorkflowsView",
          "WorkflowBuilder.tsx"
        ),
        "utf8"
      )
    );

  it("opens on the blank canvas and selects its node for editing", () => {
    const src = builder();
    expect(src).toContain("useWorkflowDoc(blank,selection)");
    expect(src).toContain("emptyDoc:blank,");
    expect(src).toContain(
      "setSelectedIds(newSet([blank.nodes[0].step.id]));setPrimaryId(blank.nodes[0].step.id);"
    );
  });

  it('"New workflow" opens a fresh blank canvas with its node selected', () => {
    expect(builder()).toContain(
      "constnext=blankCanvasDoc();loadDoc(next,null);handleSelectNode(next.nodes[0].step.id);"
    );
  });
});

describe("worktreeLabel", () => {
  it("prefers the branch name", () => {
    expect(
      worktreeLabel(wt({ path: "/x/feature-a", branch: "feature-a" }))
    ).toBe("feature-a");
  });

  it("falls back to the path base name when there is no branch", () => {
    expect(worktreeLabel(wt({ path: "/repos/my-app/wt-1" }))).toBe("wt-1");
    // Windows-style separators are handled too.
    expect(worktreeLabel(wt({ path: "C:\\repos\\my-app\\wt-2" }))).toBe("wt-2");
  });

  it('appends " (in use)" for an attached worktree', () => {
    expect(
      worktreeLabel(wt({ path: "/x/b", branch: "b", attached: true }))
    ).toBe("b (in use)");
  });
});

describe("availableWorktrees", () => {
  const trees = [
    wt({ path: "/a", projectId: "/repo-a" }),
    wt({ path: "/b", projectId: "/repo-b" }),
  ];

  it("returns every worktree when no project is selected", () => {
    expect(availableWorktrees(doc(), trees)).toEqual(trees);
  });

  it("filters to the selected project's repo (by projectDir override)", () => {
    const d = doc({ projectId: "p1", workingDirectory: "/repo-a" });
    expect(availableWorktrees(d, trees, "/repo-b")).toEqual([trees[1]]);
  });

  it("filters by the working directory when no projectDir is given", () => {
    const d = doc({ projectId: "p1", workingDirectory: "/repo-a" });
    expect(availableWorktrees(d, trees)).toEqual([trees[0]]);
  });
});

describe("formatSnapshotTime", () => {
  it("formats a valid ISO timestamp (locale-dependent, non-empty)", () => {
    const out = formatSnapshotTime("2026-07-01T12:00:00.000Z");
    expect(out).not.toBe("2026-07-01T12:00:00.000Z");
    expect(out.length).toBeGreaterThan(0);
  });

  it("returns the raw string for un-parseable garbage instead of Invalid Date", () => {
    expect(formatSnapshotTime("not-a-date")).toBe("not-a-date");
  });
});
