import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  AGENT_UPDATERS,
  classifyUpdate,
  cleanOutput,
  formatExitCode,
  isAgentId,
  parseAgentVersion,
} from "@/lib/agent-updates";
import { PROVIDER_IDS } from "@/lib/providers/registry";

// Control characters come from String.fromCharCode, so no control byte and no
// escape sequence is ever typed into this file.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const BS = String.fromCharCode(8);
const CR = String.fromCharCode(13);
const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

describe("AGENT_UPDATERS", () => {
  it("has one updater entry per provider except shell", () => {
    expect(Object.keys(AGENT_UPDATERS).sort()).toEqual(
      PROVIDER_IDS.filter((id) => id !== "shell").sort()
    );
  });

  it("uses each CLI's own updater", () => {
    expect(AGENT_UPDATERS).toEqual({
      claude: ["update"],
      codex: ["update"],
      hermes: ["update", "--yes"],
      kilo: ["upgrade"],
      kimi: ["upgrade"],
      prime: ["update"],
      opencode: ["upgrade"],
      freehand: ["update"], // verified on FreeHand 0.1.6
      qwen: ["update"], // verified on Qwen Code 0.31.0
    });
  });

  it("updater words are plain", () => {
    // Nothing in them means anything to cmd.exe or a shell.
    for (const argv of Object.values(AGENT_UPDATERS)) {
      for (const token of argv ?? []) expect(token).toMatch(/^[a-z-]+$/);
    }
  });
});

describe("isAgentId", () => {
  it("isAgentId accepts the table's keys and nothing else", () => {
    for (const id of Object.keys(AGENT_UPDATERS)) {
      expect(isAgentId(id)).toBe(true);
    }
    const others: unknown[] = [
      "shell",
      "",
      "toString",
      "__proto__",
      "constructor",
      "Claude",
      42,
      null,
      undefined,
      {},
      ["claude"],
    ];
    for (const value of others) expect(isAgentId(value)).toBe(false);
  });
});

describe("parseAgentVersion", () => {
  it("parseAgentVersion reads the real version lines", () => {
    const hermes = [
      "Hermes Agent v0.23.1+1.g8c21e8f.dirty (2026.9.24) · stable · local 8c21e8fb75a3",
      "Install method: git",
      "Up to date",
    ].join(NL);
    const cases: [string, string][] = [
      ["2.1.337 (Claude Code)", "2.1.337"],
      ["codex-cli 0.144.0", "0.144.0"],
      [hermes, "0.23.1+1.g8c21e8f.dirty"],
      ["7.3.45", "7.3.45"],
      ["0.14.3", "0.14.3"],
      ["0.10.8" + NL, "0.10.8"],
      ["opencode v2.5.1", "2.5.1"],
      [`${ESC}[1;32m1.2.3${ESC}[0m`, "1.2.3"],
    ];
    for (const [input, expected] of cases) {
      expect(parseAgentVersion(input)).toBe(expected);
    }
  });

  it("parseAgentVersion returns null without an x.y.z", () => {
    for (const input of [
      "",
      "version 1.2",
      "codex-cli",
      "Error: spawn EINVAL",
    ]) {
      expect(parseAgentVersion(input)).toBeNull();
    }
  });
});

describe("classifyUpdate", () => {
  it("classifyUpdate follows the contract rule", () => {
    const rows: [string | null, string | null, boolean, boolean, string][] = [
      ["1.0.0", "1.1.0", true, true, "updated"],
      ["1.0.0", "1.1.0", true, false, "updated"],
      ["1.0.0", "1.0.0", true, true, "unchanged"],
      ["1.0.0", "1.0.0", true, false, "failed"],
      ["1.0.0", null, true, true, "unchanged"],
      ["1.0.0", null, true, false, "failed"],
      [null, "1.0.0", true, true, "updated"],
      ["1.0.0", "1.1.0", false, true, "broken"],
      [null, null, false, false, "broken"],
    ];
    for (const [
      beforeVersion,
      afterVersion,
      afterStarts,
      exitOk,
      status,
    ] of rows) {
      expect(
        classifyUpdate({ beforeVersion, afterVersion, afterStarts, exitOk })
      ).toBe(status);
    }
  });
});

describe("formatExitCode", () => {
  it("formatExitCode prints Windows crash codes in hex", () => {
    const cases: [number | null, string][] = [
      [1, "1"],
      [0, "0"],
      [255, "255"],
      [3221225477, "0xC0000005"],
      [-1073741819, "0xC0000005"],
      [2147483648, "0x80000000"],
      [null, "unknown"],
    ];
    for (const [code, expected] of cases) {
      expect(formatExitCode(code)).toBe(expected);
    }
  });
});

describe("cleanOutput", () => {
  it("cleanOutput removes escape sequences and control characters", () => {
    const cases: [string, string][] = [
      [`${ESC}[32mOK${ESC}[0m done`, "OK done"],
      [`${ESC}]0;title${BEL}text`, "text"],
      [
        `${ESC}]8;;https://example.com${ESC}${BACKSLASH}link${ESC}]8;;${ESC}${BACKSLASH} after`,
        "link after",
      ],
      [`${ESC}(Bplain`, "plain"],
      [`a${CR}${NL}b${CR}c${BS}d${BEL}e`, ["a", "b", "cde"].join(NL)],
      [`  ${NL}  padded  ${NL}  `, "padded"],
    ];
    for (const [input, expected] of cases) {
      expect(cleanOutput(input)).toBe(expected);
    }
  });

  it("cleanOutput keeps the tail", () => {
    expect(cleanOutput("abcdefghij", 4)).toBe("…ghij");
    expect(cleanOutput("abc", 3)).toBe("abc");
    const long = cleanOutput("x".repeat(9003));
    expect(long).toHaveLength(4001);
    expect(long.startsWith("…")).toBe(true);
    expect(cleanOutput("")).toBe("");
  });

  it("cleanOutput is quick on a huge output and keeps its tail", () => {
    // A long blank run between two lines made the trim quadratic: seconds of
    // blocked event loop. Only a bounded tail of the output is cleaned now.
    const huge = `first line${NL.repeat(60000)}${"y".repeat(5000)}`;
    const started = Date.now();
    const clean = cleanOutput(huge);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(clean).toBe(`…${"y".repeat(4000)}`);
  });

  it("cleanOutput sees past a long tail of redraw codes and blank lines", () => {
    // A progress bar's last frames: clear-line, cursor-home, 20,000 chars.
    const redraws = `${ESC}[2K${ESC}[1G`.repeat(2500);
    expect(cleanOutput(`updated to 1.2.3${NL}${redraws}`)).toBe(
      "updated to 1.2.3"
    );
    expect(cleanOutput(`updated to 1.2.3${NL.repeat(20000)}`)).toBe(
      "updated to 1.2.3"
    );
  });
});

describe("lib/agent-updates.ts", () => {
  it("stays client-safe", () => {
    const text = readFileSync(
      join(process.cwd(), "lib", "agent-updates.ts"),
      "utf8"
    );
    const specifiers = [...text.matchAll(/from "([^"]+)"/g)]
      .map((match) => match[1])
      .sort();
    expect(specifiers).toEqual([
      "@/lib/path-display",
      "@/lib/providers/registry",
    ]);
    expect(text).toContain(
      'import type { ProviderId } from "@/lib/providers/registry";'
    );
  });
});
