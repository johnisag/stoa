import { readFileSync } from "fs";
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
});
