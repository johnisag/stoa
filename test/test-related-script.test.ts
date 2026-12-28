// @vitest-environment node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyChangedFile,
  planRelatedTests,
} from "../scripts/test-related.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "test-related.mjs");
const VITEST_ENTRY = path.join(
  REPO_ROOT,
  "node_modules",
  "vitest",
  "vitest.mjs"
);

function dryRun(files: string[]): string[][] | "NONE" {
  const out = execFileSync(
    process.execPath,
    [SCRIPT_PATH, "--dry-run", ...files],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 15_000,
    }
  );
  const lines = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 1 && lines[0] === "NONE") return "NONE";
  return lines.map((line) => JSON.parse(line) as string[]);
}

function expectBoundedUnitCommands(commands: string[][]) {
  for (const cmd of commands) {
    expect(cmd).not.toContain("pty");
    expect(cmd).not.toContain("--changed");
    expect(cmd).not.toContain("related");
    expect(cmd[0]).toBe("run");

    const positionals: string[] = [];
    for (let i = 1; i < cmd.length; i++) {
      if (cmd[i] === "--project") {
        expect(cmd[i + 1]).toBe("unit");
        i++;
        continue;
      }
      if (!cmd[i].startsWith("--")) positionals.push(cmd[i]);
    }
    // Never emit an unfiltered `vitest run` with zero test files.
    expect(positionals.length).toBeGreaterThan(0);
    for (const p of positionals) {
      expect(p.startsWith("test/")).toBe(true);
      expect(p).not.toContain("\\");
      expect(p.startsWith("-")).toBe(false);
      expect(p.startsWith("e2e/")).toBe(false);
    }
  }
}

describe("test-related planner", () => {
  it("plans nothing for docs, json configs, tsconfig, CSS-only globals config triggers, or Playwright e2e specs", () => {
    const nonUnit = [
      "README.md",
      "AGENTS.md",
      "docs/product.md",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "kb/_meta/vocab.json",
      "e2e/smoke.spec.ts",
      "e2e/nested/deep.spec.ts",
      "test/example.spec.ts",
      "vitest.config.ts",
      "lib/types.d.ts",
      "",
      "   ",
      "-t",
      "../outside.ts",
      "lib/../../escape.ts",
      "/abs/path.ts",
      "C:/abs/path.ts",
      "lib/bad\0name.ts",
    ];

    const plan = planRelatedTests(nonUnit);
    expect(plan.commands).toEqual([]);
    expect(plan.sourceFiles).toEqual([]);
    expect(plan.testFiles).toEqual([]);
    const nonUnitForSubprocess = nonUnit.filter((p) => !p.includes("\0"));
    expect(dryRun(nonUnitForSubprocess)).toBe("NONE");
  });

  it("plans nothing when changed list is empty (clean tree — never falls back to full suite)", () => {
    expect(planRelatedTests([]).commands).toEqual([]);
    expect(dryRun(["tsconfig.json", "README.md"])).toBe("NONE");
  });

  it("passes only explicit related unit test files to a single `vitest run --project unit` for a source change", () => {
    const plan = planRelatedTests(["lib/session-list-cap.ts"]);
    expect(plan.sourceFiles).toEqual(["lib/session-list-cap.ts"]);
    expect(plan.testFiles).toEqual([]);
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0].slice(0, 4)).toEqual([
      "run",
      "--project",
      "unit",
      "--passWithNoTests",
    ]);
    expect(plan.relatedTestFiles).toContain("test/session-list-cap.test.ts");
    expect(plan.relatedTestFiles).not.toContain("test/pty-backend.test.ts");
    expect(plan.relatedTestFiles.length).toBeLessThan(40);
    expectBoundedUnitCommands(plan.commands);
  });

  it("never routes setupFiles through vitest related forceRerunTriggers (test/setup.ts cannot run all specs)", () => {
    const plan = planRelatedTests(["test/setup.ts"]);
    expectBoundedUnitCommands(plan.commands);
    expect(plan.relatedTestFiles.length).toBeLessThan(10);
  });

  it("catches fs.readFileSync source-text tests that import-graph tools miss", () => {
    expect(
      planRelatedTests(["components/Projects/ProjectCard.tsx"]).relatedTestFiles
    ).toContain("test/a11y-wiring.test.ts");
    expect(planRelatedTests(["app/page.tsx"]).relatedTestFiles).toContain(
      "test/pane-ui-wiring.test.ts"
    );
  });

  it("plans exact test files with `run --project unit` for changed test files only", () => {
    const plan = planRelatedTests([
      "test/test-related-script.test.ts",
      "test/pty-backend.test.ts",
    ]);
    expect(plan.sourceFiles).toEqual([]);
    expect(plan.commands).toEqual([
      [
        "run",
        "--project",
        "unit",
        "--passWithNoTests",
        "test/pty-backend.test.ts",
        "test/test-related-script.test.ts",
      ],
    ]);
    expectBoundedUnitCommands(plan.commands);
  });

  it("merges source-related and direct test-file runs into one bounded run command", () => {
    const plan = planRelatedTests([
      "lib/session-list-cap.ts",
      "test/panes.test.ts",
      "e2e/foo.spec.ts",
    ]);
    expect(plan.commands).toHaveLength(1);
    expect(plan.relatedTestFiles).toContain("test/panes.test.ts");
    expect(plan.relatedTestFiles).toContain("test/session-list-cap.test.ts");
    expectBoundedUnitCommands(plan.commands);

    const dry = dryRun(["lib/session-list-cap.ts", "test/panes.test.ts"]);
    expect(dry).not.toBe("NONE");
    if (Array.isArray(dry)) {
      expect(dry).toEqual(
        plan.commands.map((args) => [process.execPath, VITEST_ENTRY, ...args])
      );
    }
  });

  it("normalizes Windows backslash and ./ paths to forward slashes", () => {
    expect(classifyChangedFile(".\\components\\Side Nav\\Item.tsx")).toEqual({
      kind: "source",
      file: "components/Side Nav/Item.tsx",
    });
    expect(classifyChangedFile(".\\test\\sidebar\\item.test.tsx")).toEqual({
      kind: "test",
      file: "test/sidebar/item.test.tsx",
    });
    expect(classifyChangedFile("test\\pty-host.test.ts")).toEqual({
      kind: "test",
      file: "test/pty-host.test.ts",
    });
  });

  it("passes paths with spaces and shell metacharacters as literal argv entries (no shell injection)", () => {
    const trickyTest = "test/space & $() ; name.test.ts";
    const plan = planRelatedTests([
      "lib/weird; echo HACK $(touch pwned).ts",
      trickyTest,
    ]);
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0]).toContain(trickyTest);
    expect(plan.commands[0].join(" ")).not.toContain("HACK");
    expectBoundedUnitCommands(plan.commands);

    const dry = dryRun([trickyTest]);
    expect(Array.isArray(dry)).toBe(true);
  });
});
