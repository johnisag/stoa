import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  resolve(process.cwd(), ".github/workflows/test.yml"),
  "utf8"
).replace(/\r\n/g, "\n");
const guard = workflow.split("\n  guard:\n")[1].split("\n  format:\n")[0];
const format = workflow.split("\n  format:\n")[1].split("\n  secrets:\n")[0];
const secrets = workflow.split("\n  secrets:\n")[1].split("\n  test:\n")[0];
const matrix = workflow.split("\n  test:\n")[1];
const matrixSteps = matrix.split("\n      - ").slice(1);

function step(name: string): string {
  const block = matrixSteps.find((candidate) =>
    candidate.startsWith(`name: ${name}\n`)
  );
  expect(block, `missing matrix step: ${name}`).toBeDefined();
  return block!;
}

describe("documentation-only CI", () => {
  it("keeps required check names and gates every heavy matrix step", () => {
    expect(matrix).toContain("name: ${{ matrix.os }}");
    expect(matrix).toContain("needs: guard");
    expect(workflow).not.toContain("\n  changes:\n");
    expect(step("Documentation-only change (tests not applicable)")).toContain(
      "if: needs.guard.outputs.docs_only == 'true'"
    );

    for (const name of [
      "Cache node_modules",
      "Install dependencies",
      "Type check",
      "Unit + integration tests",
      "Production build",
      "PTY integration tests",
    ]) {
      expect(step(name), name).toContain("docs_only != 'true'");
    }

    for (const name of ["Type check", "Production build"]) {
      expect(step(name), name).toContain(
        "if: needs.guard.outputs.docs_only != 'true' && runner.os == 'Linux'"
      );
    }

    for (const block of matrixSteps.filter(
      (candidate) =>
        candidate.startsWith("uses: actions/checkout@") ||
        candidate.startsWith("uses: actions/setup-node@")
    )) {
      expect(block).toContain("docs_only != 'true'");
    }
  });

  it("allowlists documentation paths and fails closed for everything else", () => {
    expect(guard).toContain(
      "docs_only: ${{ steps.classify.outputs.docs_only }}"
    );
    expect(guard).toContain("docs/*|README.md|AGENTS.md|CLAUDE.md) ;;");
    expect(guard).toContain("*) docs_only=false; break ;;");
    expect(guard).toContain('[[ "$base" =~ ^0+$ ]]');
    expect(guard).toContain('[[ "$count" -eq 0 ]]');
  });

  it("keeps formatting and secret scanning independent of classification", () => {
    expect(guard).toContain("name: surface-guard");
    expect(format).toContain("name: prettier-check");
    expect(secrets).toContain("name: secret-scan");
    for (const job of [guard, format, secrets]) {
      expect(job).not.toContain("\n    needs:");
      expect(job).not.toContain("needs.guard.outputs.docs_only");
    }
  });

  it("cancels superseded pull-request runs but lets main runs finish", () => {
    expect(workflow).toContain(
      "group: test-${{ github.workflow }}-${{ github.ref }}"
    );
    expect(workflow).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' }}"
    );
  });
});
