/**
 * Locks the session banner to "Stoa", guards against rebrand drift, and locks
 * the exec line to POSIX-escaped clean argv tokens. Pure string assertions (plus
 * a temp-file read), so this runs on the ubuntu/macos/windows CI matrix without
 * bash or tmux.
 */
import { describe, it, expect, afterEach } from "vitest";
import { readFileSync, existsSync, rmSync } from "fs";
import {
  generateInitScript,
  writeInitScript,
  wrapWithBanner,
} from "@/lib/banner";

// Distinctive fragments of each figlet (in the rendered script string):
//  - Stoa "standard" art line 2 has a double pipe: `/ ___|| |_ ___`
//  - the old AgentOS art has `__, |` (the descender of its 'g'), which the
//    Stoa art never produces (Stoa ends `\__,_|`, no `, |`).
const STOA_ART = "/ ___|| |_ ___";
const AGENTOS_ART = "__, |";

function execLineOf(script: string): string {
  const line = script.split("\n").find((l) => l.startsWith("exec "));
  if (!line) throw new Error("script has no exec line");
  return line;
}

/**
 * Minimal POSIX word parser for non-interactive shells (single quotes, double
 * quotes with \ " $ ` escapes, backslash escapes outside quotes). Used to prove
 * a bash script's exec line parses back to the EXACT clean argv that went in.
 */
function parsePosixWords(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " " || ch === "\t" || ch === "\n") {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
      i++;
    } else if (ch === "'") {
      inWord = true;
      const end = line.indexOf("'", i + 1);
      if (end === -1) throw new Error("unterminated single quote");
      cur += line.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      inWord = true;
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) {
          const next = line[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            cur += next;
            i += 2;
            continue;
          }
        }
        cur += line[i++];
      }
      if (line[i] !== '"') throw new Error("unterminated double quote");
      i++;
    } else if (ch === "\\") {
      inWord = true;
      cur += line[i + 1];
      i += 2;
    } else {
      inWord = true;
      cur += ch;
      i++;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

describe("session banner (lib/banner.ts) — single source of truth", () => {
  const written: string[] = [];
  afterEach(() => {
    for (const p of written.splice(0)) {
      if (existsSync(p)) rmSync(p, { force: true });
    }
  });

  it("generateInitScript renders the Stoa figlet, never AgentOS", () => {
    const script = generateInitScript({
      binary: "claude",
      args: ["--resume", "abc"],
    });
    expect(script).toContain(STOA_ART);
    expect(script).not.toContain(AGENTOS_ART);
    expect(script.toLowerCase()).not.toContain("agentos");
  });

  it("keeps the banner, tmux status bar, PATH export, and IS_SANDBOX root guard", () => {
    const script = generateInitScript({ binary: "hermes", args: ["--yolo"] });
    expect(script).toContain("#[fg=#cba6f7,bold] Stoa #"); // tmux status-left
    expect(script).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(script).toContain('if [ "$(id -u)" = "0" ]; then');
    expect(script).toContain("  export IS_SANDBOX=1");
    expect(execLineOf(script)).toBe("exec hermes --yolo");
  });

  it("emits the exec line from clean argv with exact POSIX single-quote escaping", () => {
    const script = generateInitScript({
      binary: "codex",
      args: ["-c", "mcp_servers.stoa.command='npx'"],
    });
    expect(execLineOf(script)).toBe(
      "exec codex -c 'mcp_servers.stoa.command='\"'\"'npx'\"'\"''"
    );
  });

  it("round-trips spaces, single quotes, $, backticks, TOML =, and empty tokens", () => {
    const spawn = {
      binary: "codex",
      args: [
        "--dangerously-bypass-approvals-and-sandbox",
        "-c",
        "mcp_servers.stoa.args=['tsx', '/home/Jane Doe/x.ts']",
        "mcp_servers.stoa.command='npx'",
        'evil\'; touch /tmp/pwned; $HOME `whoami` $(id) "q" \\ end',
        "kimi:k3.1-pro[1m]",
        "",
      ],
    };
    const line = execLineOf(generateInitScript(spawn));
    expect(parsePosixWords(line.slice("exec ".length))).toEqual([
      spawn.binary,
      ...spawn.args,
    ]);
    // None of the metacharacters leak outside single quotes on the exec line:
    // the payload only appears inside the single-quoted encoding.
    expect(line).toContain(
      "'evil'\"'\"'; touch /tmp/pwned; $HOME `whoami` $(id) \"q\" \\ end'"
    );
  });

  it("writeInitScript writes a runnable bash script with the same Stoa banner and exec line", () => {
    const { scriptPath, command } = writeInitScript({
      binary: "codex",
      args: [],
    });
    written.push(scriptPath);
    expect(command).toBe(`bash ${scriptPath}`);
    const onDisk = readFileSync(scriptPath, "utf-8");
    expect(onDisk).toContain(STOA_ART);
    expect(onDisk).not.toContain(AGENTOS_ART);
    expect(onDisk).toBe(generateInitScript({ binary: "codex", args: [] }));
    expect(execLineOf(onDisk)).toBe("exec codex");
  });

  it("wrapWithBanner writes the script and returns bash <path>", () => {
    const command = wrapWithBanner({
      binary: "claude",
      args: ["--model", "opus"],
    });
    expect(command.startsWith("bash ")).toBe(true);
    const scriptPath = command.slice("bash ".length);
    written.push(scriptPath);
    expect(execLineOf(readFileSync(scriptPath, "utf-8"))).toBe(
      "exec claude --model opus"
    );
  });
});
