import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { PROVIDERS } from "@/lib/providers/registry";

/**
 * The two installers link different `stoa` commands: the Windows one the Node
 * CLI (scripts/stoa.js), the macOS and Linux one the bash wrapper
 * (scripts/stoa). This suite never runs the wrapper, so its contract is read
 * as text: the help promises exactly what the dispatcher runs, the commands
 * that live only in the Node CLI are handed to it, and the installer offers
 * only agents Stoa can launch.
 */

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);

const read = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), "utf8")
    .split(CR)
    .join("");

const linesOf = (source: string) =>
  source.split(LF).map((line) => line.trimEnd());

/** The lines inside a top-level `name() { … }` bash or JS function. */
function functionLines(source: string, name: string): string[] {
  const lines = linesOf(source);
  const start = lines.findIndex((line) => line === `${name}() {`);
  if (start < 0) throw new Error(`${name}() is not defined`);
  return lines.slice(start + 1, lines.indexOf("}", start + 1));
}

const wrapper = read("scripts", "stoa");
const commands = read("scripts", "lib", "commands.sh");
const aiClis = read("scripts", "lib", "ai-clis.sh");

/** Each `  name        description` row of the bash help's command list. */
const helpCommands = functionLines(commands, "cmd_help")
  .map((line) => line.match(/^ {4}echo "  ([a-z-]+) {2,}(.+)"$/))
  .filter((match): match is RegExpMatchArray => match !== null)
  .map((match) => ({ name: match[1] ?? "", description: match[2] ?? "" }));

/** Each `name|alias) body ;;` arm of the wrapper's dispatcher. */
const dispatcherArms = linesOf(wrapper)
  .map((line) => line.match(/^ {4}([a-z|-]+)[)] (.+) ;;$/))
  .filter((match): match is RegExpMatchArray => match !== null)
  .map((match) => ({
    names: (match[1] ?? "").split("|"),
    body: (match[2] ?? "").trimStart(),
  }));

/** Commands that live only in the Node CLI; the wrapper hands them over. */
const NODE_ONLY = ["doctor", "share", "statusline"];

describe("bash stoa wrapper", () => {
  it("dispatches every command its help lists, and documents the rest", () => {
    const dispatched = new Set(dispatcherArms.flatMap((arm) => arm.names));
    for (const { name } of helpCommands) {
      expect(dispatched, `the help lists "stoa ${name}"`).toContain(name);
    }

    // `help` also answers to --help and -h; start-foreground and statusline
    // are unlisted.
    const unlisted = ["help", "--help", "-h", "start-foreground", "statusline"];
    const documented = new Set(helpCommands.map((command) => command.name));
    for (const name of dispatched) {
      if (unlisted.includes(name)) continue;
      expect(documented, `"stoa ${name}" is dispatched`).toContain(name);
    }

    expect([...documented].sort()).toEqual([
      "doctor",
      "install",
      "logs",
      "restart",
      "run",
      "share",
      "start",
      "status",
      "stop",
      "uninstall",
      "update",
    ]);
  });

  it("hands doctor and share to the Node CLI", () => {
    for (const command of NODE_ONLY) {
      const arm = dispatcherArms.find((candidate) =>
        candidate.names.includes(command)
      );
      expect(arm?.body, `"stoa ${command}" is dispatched`).toBe(
        `shift; cmd_node_cli ${command} "$@"`
      );
    }

    const delegate = functionLines(commands, "cmd_node_cli");
    const run = delegate.findIndex((line) =>
      line.includes('"$REPO_DIR/scripts/stoa.js" "$@"')
    );
    expect(run, "cmd_node_cli runs $REPO_DIR/scripts/stoa.js").toBeGreaterThan(
      0
    );
    expect(delegate[run]).toMatch(/^ {4}(exec )?node /);
    // A missing install is reported before anything is started.
    expect(delegate.slice(0, run).join(LF)).toContain("Stoa is not installed");
  });

  it("describes doctor, share and uninstall exactly as the Node CLI does", () => {
    const nodeHelp = read("scripts", "stoa.js").replace(/ {2,}/g, " ");
    for (const command of ["doctor", "share", "uninstall"]) {
      const description = helpCommands.find(
        (entry) => entry.name === command
      )?.description;
      expect(description, `the help lists "stoa ${command}"`).toBeDefined();
      expect(nodeHelp).toContain(`" ${command} ${description}"`);
    }
  });

  it("lets uninstall --yes skip the question in both installers", () => {
    const arm = dispatcherArms.find((candidate) =>
      candidate.names.includes("uninstall")
    );
    expect(arm?.body, "stoa uninstall passes its options on").toBe(
      `shift; cmd_uninstall "$@"`
    );
    const uninstall = functionLines(commands, "cmd_uninstall").join(LF);
    expect(uninstall).toMatch(/--yes\) local assume_yes=true ;;/);
    expect(uninstall).toContain(
      'if [[ "${assume_yes:-}" != "true" ]] && ! prompt_yn'
    );
    expect(read("scripts", "stoa.js")).toContain(
      "Usage: stoa uninstall [--yes]"
    );
  });

  it("forwards update options so --channel is never silently dropped", () => {
    const arm = dispatcherArms.find((candidate) =>
      candidate.names.includes("update")
    );
    expect(arm?.body, "stoa update passes its options on").toBe(
      `shift; cmd_update "$@"`
    );

    const update = functionLines(commands, "cmd_update").join(LF);
    // Options are read and refused rather than ignored by an unparameterized body.
    expect(update).toContain("while [[ $# -gt 0 ]]; do");
    expect(update).toMatch(/--channel=\*\)/);
    expect(update).toContain('[[ "$channel" != "main" ]]');
    expect(update).toContain('(got: $channel)."');
    expect(update).toContain("Option --channel requires a value (main).");
    expect(update).toMatch(/Unknown option: \$1[\s\S]*?exit 1/);
  });

  it("force-rebuilds native modules after dependency install on install and update", () => {
    const rebuild =
      "npm rebuild better-sqlite3 node-pty --ignore-scripts=false";
    for (const name of ["cmd_install", "cmd_update"]) {
      const lines = functionLines(commands, name);
      const installIdx = lines.findIndex((line) =>
        line.includes("npm install --include=dev --legacy-peer-deps")
      );
      const rebuildIdx = lines.findIndex((line) => line.includes(rebuild));
      const buildIdx = lines.findIndex((line) =>
        line.includes("npm run build")
      );
      expect(installIdx, `${name} installs dependencies`).toBeGreaterThan(0);
      expect(
        rebuildIdx,
        `${name} force-rebuilds native modules`
      ).toBeGreaterThan(installIdx);
      expect(buildIdx, `${name} builds after the rebuild`).toBeGreaterThan(
        rebuildIdx
      );
    }

    // Update rebuilds inside the failure-guarded block that restarts on failure.
    const update = functionLines(commands, "cmd_update").join(LF);
    expect(update.replace(/\\/g, " ").replace(/\s+/g, " ")).toContain(
      `npm install --include=dev --legacy-peer-deps && ${rebuild} && npm run build`
    );

    // Same modules and flag as the Node CLI's nativeRebuildArgs().
    const nodeCli = read("scripts", "stoa.js");
    expect(nodeCli).toContain(
      'const NATIVE_MODULES = ["better-sqlite3", "node-pty"];'
    );
    expect(nodeCli).toContain('"--ignore-scripts=false"');
  });
});

describe("macOS and Linux installer", () => {
  it("offers only agents Stoa has a provider for", () => {
    expect(aiClis).not.toMatch(/aider/i);
    expect(aiClis).not.toMatch(/gemini/i);
  });

  it("detects every CLI Stoa can launch, and nothing else", () => {
    const detected = [
      ...functionLines(aiClis, "detect_ai_clis")
        .join(LF)
        .matchAll(/command -v ([a-z0-9-]+) &>/g),
    ].map((match) => match[1]);
    const launchable = PROVIDERS.map((provider) => provider.cli).filter(
      (cli) => cli !== ""
    );
    expect(detected.sort()).toEqual(launchable.sort());
  });

  it("numbers its menu consecutively, and every number has an action", () => {
    const menu = [...aiClis.matchAll(/^ {4}echo "  ([0-9]+)[)] /gm)].map(
      (match) => Number(match[1])
    );
    expect(menu.length).toBeGreaterThan(0);
    expect(menu).toEqual(menu.map((_, index) => index + 1));

    const actions = [...aiClis.matchAll(/^ {8}([0-9]+)[)]( |$)/gm)].map(
      (match) => Number(match[1])
    );
    expect(actions).toEqual(menu);
    expect(aiClis).toContain(`[1-${menu.length}, default: 1]`);
  });

  it("skips AI CLI installation with success when non-interactive, keeping the remote guard fail-closed", () => {
    const prompt = functionLines(aiClis, "prompt_ai_cli_install");
    const start = prompt.findIndex(
      (line) => line.trim() === "if ! is_interactive; then"
    );
    expect(start, "non-interactive branch exists").toBeGreaterThan(0);
    const end = prompt.findIndex(
      (line, index) => index > start && line.trim() === "fi"
    );
    const nonInteractive = prompt.slice(start + 1, end).join(LF);
    expect(nonInteractive).not.toContain("install_claude_code");
    expect(nonInteractive).toContain("skip_ai_cli_install");
    expect(nonInteractive.trimEnd().endsWith("return 0")).toBe(true);

    // Menu option 3 shares the skip path and it is also the interactive default
    // prompt text, so a non-interactive skip and menu Skip behave the same.
    expect(prompt.join(LF)).toContain("3) skip_ai_cli_install ;;");
    const skip = functionLines(aiClis, "skip_ai_cli_install").join(LF);
    expect(skip).not.toContain("curl");
    expect(skip).not.toMatch(/^ *(npm|curl)\b/m);

    // Explicit Claude Code installs still refuse without STOA_ALLOW_REMOTE_INSTALL.
    expect(functionLines(aiClis, "install_claude_code").join(LF)).toContain(
      'remote_install_guard "Claude Code" || return 1'
    );
    const common = read("scripts", "lib", "common.sh");
    const guard = functionLines(common, "remote_install_guard").join(LF);
    expect(guard).toContain('"${STOA_ALLOW_REMOTE_INSTALL:-}" == "1"');
    expect(guard.trimEnd().endsWith("return 1")).toBe(true);
  });
});

describe("dev setup script", () => {
  it("has no dead setup.sh duplicate or references to it", () => {
    expect(existsSync(join(process.cwd(), "scripts", "setup.sh"))).toBe(false);
    expect(read("scripts", "setup.js")).not.toContain("setup.sh");
    expect(read("docs", "setup", "README.md")).not.toContain("setup.sh");
  });
});
