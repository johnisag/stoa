// Wire types and pure helpers of the Agents panel, shared by the server half
// (lib/agent-updates-server.ts, app/api/agents/**) and, after integration, by
// the panel's data/agents/types.ts. Client-safe on purpose: no node builtins,
// nothing that spawns.
import type { ProviderId } from "@/lib/providers/registry";
import { formatTerminalTextForAgent } from "@/lib/path-display";

export type AgentId = Exclude<ProviderId, "shell">;

// Each CLI's own updater, as read from its --help (agents map, Appendix A);
// none of them was run while planning. Keyed by every non-shell provider id,
// so a new provider fails the type check until someone decides its updater.
// Static words only: no request input reaches a command line.
/** argv after the binary that makes the CLI update itself; null = no known
 *  updater. */
export const AGENT_UPDATERS: Record<AgentId, readonly string[] | null> = {
  claude: ["update"],
  codex: ["update"],
  hermes: ["update", "--yes"], // --yes: never stop at its confirmation prompt
  kilo: ["upgrade"], // no --method: the CLI finds out how it was installed
  kimi: ["upgrade"],
  prime: ["update"], // runs as prime-agent, the registry's cli
  opencode: ["upgrade"], // no --method, as for kilo
  freehand: ["update"], // verified on FreeHand 0.1.6 (`freehand update`)
  qwen: ["update"], // verified on Qwen Code 0.31.0 (`qwen update`)
};

export interface AgentInfo {
  id: AgentId;
  /** Registry display name. */
  name: string;
  /** Binary name, e.g. "prime-agent". */
  cli: string;
  installed: boolean;
  version: string | null;
  /** false = the version command failed; null = not installed or updating. */
  starts: boolean | null;
  versionError: string | null;
  /** AGENT_UPDATERS[id] !== null */
  canUpdate: boolean;
  /** Names of live Stoa sessions running this agent. */
  liveSessions: string[];
}

export interface AgentsPayload {
  agents: AgentInfo[];
  running: AgentId | null;
}

export type AgentUpdateStatus =
  "updated" | "unchanged" | "failed" | "broken" | "skipped";

export interface AgentUpdateResult {
  agent: AgentId;
  status: AgentUpdateStatus;
  before: string | null;
  after: string | null;
  /** Present when skipped. */
  liveSessions?: string[];
  exitCode: number | null;
  /** One line, for failed and broken. */
  error?: string;
  /** Cleaned tail of the updater's output. */
  output: string;
}

export function isAgentId(value: unknown): value is AgentId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(AGENT_UPDATERS, value)
  );
}

// Terminal escape sequences. ESC and BEL come from String.fromCharCode, so no
// control byte and no escape sequence is ever typed into this file. The
// alternatives, in order: CSI (colours, cursor moves); OSC (titles, links),
// ended by BEL or by ESC and one character; a charset selection; any other
// two-character ESC sequence. No character class here needs a backslash.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_SEQUENCE = new RegExp(
  `${ESC}[[][0-?]*[ -/]*[@-~]|${ESC}][^${BEL}${ESC}]*(?:${BEL}|${ESC}.)?|${ESC}[()*+][0-9A-Za-z]|${ESC}.`,
  "g"
);

const VERSION = /[0-9]+[.][0-9]+[.][0-9]+(?:[-+][0-9A-Za-z.-]+)?/;

// How much of an updater's output tail cleanOutput strips escape codes from.
const CLEAN_WINDOW = 65536;

/** The first x.y.z version (with any -pre or +build suffix) in a --version
 *  output, or null. */
export function parseAgentVersion(stdout: string): string | null {
  return VERSION.exec(stdout.replace(ANSI_SEQUENCE, ""))?.[0] ?? null;
}

export function classifyUpdate(input: {
  beforeVersion: string | null;
  afterVersion: string | null;
  afterStarts: boolean;
  exitOk: boolean;
}): Exclude<AgentUpdateStatus, "skipped"> {
  if (!input.afterStarts) return "broken";
  if (input.afterVersion !== null && input.afterVersion !== input.beforeVersion)
    return "updated";
  // An unreadable version after a good run is "unchanged", never "updated".
  return input.exitOk ? "unchanged" : "failed";
}

/** An exit code for people: Windows crash codes (0x80000000 and up, which Node
 *  can also report as negative numbers) in hex, such as 0xC0000005; everything
 *  else in decimal. */
export function formatExitCode(code: number | null): string {
  if (code === null) return "unknown";
  const unsigned = code >>> 0;
  return unsigned >= 0x80000000
    ? `0x${unsigned.toString(16).toUpperCase().padStart(8, "0")}`
    : String(code);
}

/** Program output made safe to show as text: escape sequences and control
 *  characters removed (tab and newline kept), line endings normalised, trimmed,
 *  and only the last maxChars kept. */
export function cleanOutput(text: string, maxChars = 4000): string {
  const limit = Math.max(0, Math.floor(maxChars));
  // Escape sequences and trailing blanks go first, over a wider window, so a
  // tail of progress-bar redraws cannot hide the lines printed before it.
  const window = Math.max(CLEAN_WINDOW, limit * 2);
  const stripped = (
    text.length > window ? text.slice(text.length - window) : text
  )
    .replace(ANSI_SEQUENCE, "")
    .trimEnd();
  // Only a bounded tail is cleaned further: the trim in
  // formatTerminalTextForAgent is quadratic in a long inner run of whitespace,
  // and an updater may print megabytes. Twice the limit leaves room for what
  // the cleaning removes.
  const raw =
    stripped.length > limit * 2
      ? stripped.slice(stripped.length - limit * 2)
      : stripped;
  const clean = formatTerminalTextForAgent(raw);
  return clean.length > limit ? `…${clean.slice(clean.length - limit)}` : clean;
}
