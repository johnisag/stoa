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
    expect(["related", "run"]).toContain(cmd[0]);

    const positionals: string[] = [];
    for (let i = 1; i < cmd.length; i++) {
      if (cmd[i] === "--project") {
        expect(cmd[i + 1]).toBe("unit");
        i++;
        continue;
      }
      if (!cmd[i].startsWith("--")) positionals.push(cmd[i]);
    }
    expect(positionals.length).toBeGreaterThan(0);
    for (const p of positionals) {
      expect(p).not.toContain("\\");
      expect(p.startsWith("-")).toBe(false);
      expect(p.startsWith("e2e/")).toBe(false);
    }
  }
}

describe("test-related planner", () => {
  it("plans nothing for docs, json configs, tsconfig, or Playwright e2e specs", () => {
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
      "app/globals.css",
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
    // Non-unit-only explicit args keep the subprocess check independent of
    // other parallel work in the shared working tree.
    expect(dryRun(["tsconfig.json", "README.md"])).toBe("NONE");
  });

  it("plans `related` with --project unit and source paths for source changes", () => {
    const plan = planRelatedTests([
      "lib/session-list-cap.ts",
      "components/views/Sidebar.tsx",
      "scripts/test-related.mjs",
      "lib/session-list-cap.ts",
    ]);
    expect(plan.sourceFiles).toEqual([
      "components/views/Sidebar.tsx",
      "lib/session-list-cap.ts",
      "scripts/test-related.mjs",
    ]);
    expect(plan.testFiles).toEqual([]);
    expect(plan.commands).toEqual([
      [
        "related",
        "--run",
        "--project",
        "unit",
        "--passWithNoTests",
        "components/views/Sidebar.tsx",
        "lib/session-list-cap.ts",
        "scripts/test-related.mjs",
      ],
    ]);
    expectBoundedUnitCommands(plan.commands);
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

  it("combines source-related and direct test-file runs when both change", () => {
    const plan = planRelatedTests([
      "lib/foo.ts",
      "test/foo.test.ts",
      "e2e/foo.spec.ts",
    ]);
    expect(plan.commands).toEqual([
      [
        "related",
        "--run",
        "--project",
        "unit",
        "--passWithNoTests",
        "lib/foo.ts",
      ],
      ["run", "--project", "unit", "--passWithNoTests", "test/foo.test.ts"],
    ]);
    expectBoundedUnitCommands(plan.commands);

    const dry = dryRun(["lib/foo.ts", "test/foo.test.ts"]);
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
    const trickySource = "lib/weird; echo HACK $(touch pwned).ts";
    const trickyTest = "test/space & $() ; name.test.ts";
    const plan = planRelatedTests([trickySource, trickyTest]);
    expect(plan.commands).toHaveLength(2);
    expect(plan.commands[0]).toContain(trickySource);
    expect(plan.commands[1]).toContain(trickyTest);
    // No argv entry was split on whitespace or shell operators.
    expect(
      plan.commands
        .flat()
        .filter((a) => a.includes("HACK") || a.includes("name.test.ts"))
    ).toEqual([trickySource, trickyTest]);
    expectBoundedUnitCommands(plan.commands);

    const dry = dryRun([trickySource, trickyTest]);
    if (Array.isArray(dry)) {
      const allArgs = dry.map((argv) => argv.slice(2)).flat();
      expect(allArgs).toContain(trickySource);
      expect(allArgs).toContain(trickyTest);
      // Ensure no unfiltered `run` command exists in dry-run output.
      for (const argv of dry) {
        const vitestArgs = argv.slice(2);
        expect(vitestArgs).toContain("--project");
        expect(vitestArgs).toContain("unit");
        expect(vitestArgs).not.toContain("--watch");
      }
    } else {
      throw new Error("Expected planned commands in dry-run output");
    }
  });
});
