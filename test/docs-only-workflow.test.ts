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
    expect(guard).toContain(
      "docs/*|kb/*|README.md|AGENTS.md|CLAUDE.md|kb.config.json) ;;"
    );
    expect(guard).toContain("*) docs_only=false; break ;;");
    expect(guard).toContain('[[ "$base" =~ ^0+$ ]]');
    expect(guard).toContain('[[ "$count" -eq 0 ]]');
  });

  it("runs the same strict KB gate in CI and both pre-push hooks", () => {
    const kb = workflow.split("\n  kb:\n")[1].split("\n  secrets:\n")[0];
    expect(kb).toContain("name: kb-gate");
    expect(kb).toContain('[[ -z "$base" || "$base" =~ ^0+$ ]]');
    expect(kb).toContain("node tools/kb/bin/kb.mjs check --strict\n");
    expect(kb).toContain(
      'node tools/kb/bin/kb.mjs check --strict --since "$base"'
    );

    const huskyHook = readFileSync(
      resolve(process.cwd(), ".husky/pre-push"),
      "utf8"
    ).replace(/\r\n/g, "\n");
    const templateHook = readFileSync(
      resolve(process.cwd(), "templates/hooks/pre-push"),
      "utf8"
    ).replace(/\r\n/g, "\n");
    expect(huskyHook).toBe(templateHook);
    expect(huskyHook).toContain(
      'if [ -n "$since" ] && [ -z "$fallback" ]; then set -- --strict --since "$since"; else set -- --strict; fi'
    );
    expect(huskyHook).toContain("git merge-base origin/main");
    expect(huskyHook).toContain('"$zero") continue ;; esac');
    expect(huskyHook).toContain('node tools/kb/bin/kb.mjs check "$@"');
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

  it("retries PTY runs only for native crash signatures, never deterministic failures", () => {
    const pty = step("PTY integration tests");
    expect(pty).toContain("shell: bash");
    expect(pty).toContain("set -euo pipefail");
    expect(pty).not.toContain("--project unit");
    expect(pty).toContain("for attempt in 1 2 3; do");
    expect(pty).toContain('log="$RUNNER_TEMP/pty-tests-attempt-$attempt.log"');
    expect(pty).toContain(
      'if npx vitest run --project pty 2>&1 | tee "$log"; then'
    );

    const pattern = pty.match(/grep -Eiq '([^']+)'/)?.[1];
    expect(pattern).toBeDefined();
    expect(pattern!.split("|")).toEqual([
      "worker exited unexpectedly",
      "ERR_IPC_CHANNEL_CLOSED",
      "FATAL ERROR",
      "SIGSEGV",
    ]);

    const lines = pty.split("\n").map((line) => line.trim());
    const guardIdx = lines.indexOf(`if ! grep -Eiq '${pattern}' "$log"; then`);
    expect(guardIdx).toBeGreaterThan(-1);
    // A non-crash failure exits 1 inside the guard branch, before any retry/sleep.
    const guardFi = lines.indexOf("fi", guardIdx);
    expect(lines.slice(guardIdx + 1, guardFi)).toEqual([
      expect.stringContaining("not retrying"),
      "exit 1",
    ]);
    expect(lines[guardFi + 2]).toContain("sleep 5");
    expect(lines.filter(Boolean).slice(-2)).toEqual([
      expect.stringContaining("failed after 3 attempts"),
      "exit 1",
    ]);
  });

  it("runs the builtin-only guard on runner Node and skips duplicate npm cache", () => {
    expect(guard).not.toContain("actions/setup-node@");
    expect(format).not.toContain("cache: npm");
    expect(matrix).not.toContain("cache: npm");
    for (const block of [format, matrix]) {
      expect(block).toContain("id: setup-node");
      expect(block).toContain("path: node_modules");
      expect(block).toContain(
        "key: ${{ runner.os }}-node${{ steps.setup-node.outputs.node-version }}-modules-${{ hashFiles('package-lock.json') }}"
      );
    }
  });

  it("exposes split vitest scripts while keeping the full sequential CI test script", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(process.cwd(), "package.json"), "utf8")
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["test:unit"]).toBe("vitest run --project unit");
    expect(pkg.scripts["test:pty"]).toBe("vitest run --project pty");
    expect(pkg.scripts["test:related"]).toBe("node scripts/test-related.mjs");
    expect(pkg.scripts["test:changed"]).toBe("node scripts/test-related.mjs");
    const [unitPart, ptyPart, ...rest] = pkg.scripts.test.split("&&");
    expect(unitPart.trim()).toBe("vitest run --project unit");
    expect(ptyPart.trim()).toBe("vitest run --project pty");
    expect(rest).toEqual([]);
  });
});
