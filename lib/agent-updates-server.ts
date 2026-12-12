// Server half of the Agents panel: finds each agent CLI on this server's PATH,
// reads its version, and runs the CLI's own updater when an admin asks. It
// spawns processes and reads the session database, so only app/api/agents/**
// and tests import it.
import { execFile, type ExecFileException } from "child_process";
import {
  AGENT_UPDATERS,
  classifyUpdate,
  cleanOutput,
  formatExitCode,
  isAgentId,
  parseAgentVersion,
  type AgentId,
  type AgentInfo,
  type AgentsPayload,
  type AgentUpdateResult,
} from "@/lib/agent-updates";
import { getDb, queries, type Session } from "@/lib/db";
import { formatTerminalTextForAgent } from "@/lib/path-display";
import { homeDir, isWindows, resolveBinary } from "@/lib/platform";
import {
  PROVIDER_IDS,
  backendKeyForSession,
  getManagedSessionPattern,
  getProviderDefinition,
  getProviderIdFromSessionName,
  isValidProviderId,
} from "@/lib/providers/registry";
import { getSessionBackend } from "@/lib/session-backend";
import { resolveStartupSpawn } from "@/lib/startup-commands";

const VERSION_TIMEOUT_MS = 15 * 1000; // hermes --version alone takes 3 to 4.5 s
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
// Per stream; the 1 MiB default kills a chatty installer.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_LINE = 200;
const NL = String.fromCharCode(10);

export interface RunResult {
  /** Exit code; null when the program did not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** null = exited 0; else one line, e.g. "exit 1", "timed out after 15 s",
   *  "ENOENT". */
  failure: string | null;
}
export type RunFn = (
  file: string,
  args: string[],
  timeoutMs: number
) => Promise<RunResult>;
export type LiveSessions = Partial<Record<AgentId, string[]>>;
/** Everything that touches the machine, injectable so the tests run no agent
 *  binary. */
export interface AgentUpdateDeps {
  run: RunFn;
  resolve: (cli: string) => string | null;
  onWindows: boolean;
  liveSessions: () => Promise<LiveSessions>;
}
export type AgentUpdateOutcome =
  | { kind: "done"; result: AgentUpdateResult }
  | { kind: "refused"; status: 400 | 409; error: string; running?: AgentId };

// Process-wide state lives on globalThis: route bundles can each hold their own
// copy of a module, and the list route must see the update route's lock
// (pattern: lib/fleet/recovery-gate.ts).
const state = globalThis as typeof globalThis & {
  __stoaAgentUpdate?: AgentId; // whose update is running now
  __stoaAgentList?: Promise<AgentsPayload>; // the list round in flight
};

/** The non-empty lines of program text, control characters removed. */
function textLines(text: string): string[] {
  return formatTerminalTextForAgent(text)
    .split(NL)
    .map((line) => line.trim())
    .filter(Boolean);
}

function describeFailure(err: ExecFileException, timeoutMs: number): string {
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return "output too large";
  if (err.killed) return `timed out after ${timeoutMs / 1000} s`;
  if (typeof err.code === "number") return `exit ${formatExitCode(err.code)}`;
  if (err.signal) return `killed by ${err.signal}`;
  if (typeof err.code === "string") return err.code; // ENOENT, EACCES, EINVAL
  const firstLine = textLines(err.message || "")[0] ?? "could not run";
  return firstLine.slice(0, MAX_LINE);
}

/** Runs one program with an argv array and no shell, and never rejects. */
export function runCommand(
  file: string,
  args: string[],
  timeoutMs: number
): Promise<RunResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        file,
        args,
        // The home directory, never the Stoa checkout: an npm-based updater
        // then reads only the user's own npm config.
        {
          cwd: homeDir(),
          timeout: timeoutMs,
          // execFile sends this once and settles only when the child exits, so
          // a child that ignored SIGTERM would hang the run (and the update
          // lock). Windows always terminates the process.
          killSignal: "SIGKILL",
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
        },
        (err, stdout, stderr) =>
          resolve({
            code: err ? (typeof err.code === "number" ? err.code : null) : 0,
            stdout,
            stderr,
            failure: err ? describeFailure(err, timeoutMs) : null,
          })
      );
      // End stdin now, so an updater that asks a question reads end of input
      // instead of waiting for the timeout. A child that already exited can
      // raise EPIPE here: ignore it.
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    } catch (err) {
      // execFile can throw synchronously, e.g. EINVAL for a .cmd started
      // without cmd.exe.
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        failure: describeFailure(err as ExecFileException, timeoutMs),
      });
    }
  });
}

/** Live Stoa sessions per agent, by session name. Rejects when the backend
 *  cannot list them: a caller must treat that as unknown, never as "none". */
export async function liveSessionsByAgent(): Promise<LiveSessions> {
  const live = new Set(await getSessionBackend().list());
  const rows = queries.getAllSessions(getDb()).all() as Session[];
  const byAgent: LiveSessions = {};
  const claimed = new Set<string>();
  const add = (agent: string, name: string) => {
    if (isAgentId(agent)) byAgent[agent] = [...(byAgent[agent] ?? []), name];
  };
  // Rows first: a renamed session's key is its sanitized name, which no
  // pattern recognises. No role filter: Fleet and broker sessions run agent
  // CLIs too.
  for (const row of rows) {
    const key = backendKeyForSession(row);
    if (!live.has(key) || claimed.has(key)) continue;
    claimed.add(key);
    // An unknown agent_type launches Claude Code (getProvider's fallback), so
    // count it there.
    add(
      isValidProviderId(row.agent_type) ? row.agent_type : "claude",
      row.name || key
    );
  }
  // A live key without a row counts only in the managed {provider}-{uuid}
  // shape: on tmux, list() returns every session on the machine.
  const managed = getManagedSessionPattern();
  for (const key of live) {
    if (claimed.has(key) || !managed.test(key)) continue;
    const provider = getProviderIdFromSessionName(key);
    if (provider) add(provider, key);
  }
  return byAgent;
}

interface Probe {
  version: string | null;
  starts: boolean;
  error: string | null;
}

/** Starts the CLI once with --version: does it start, and which version does
 *  it report? */
async function probeVersion(
  binaryPath: string,
  d: AgentUpdateDeps
): Promise<Probe> {
  const command = resolveStartupSpawn(binaryPath, ["--version"], d.onWindows);
  const run = await d.run(command.file, command.args, VERSION_TIMEOUT_MS);
  if (run.failure !== null) {
    return { version: null, starts: false, error: run.failure };
  }
  return { version: parseAgentVersion(run.stdout), starts: true, error: null };
}

const DEFAULTS: AgentUpdateDeps = {
  run: runCommand,
  resolve: resolveBinary,
  onWindows: isWindows,
  liveSessions: liveSessionsByAgent,
};

async function collectAgents(d: AgentUpdateDeps): Promise<AgentsPayload> {
  // A failed lookup must not hide the list: an update checks again and fails
  // closed.
  const live = await d.liveSessions().catch((): LiveSessions => ({}));
  const running = state.__stoaAgentUpdate ?? null;
  const ids = PROVIDER_IDS.filter((id): id is AgentId => isAgentId(id));
  const agents = await Promise.all(
    ids.map(async (id): Promise<AgentInfo> => {
      const def = getProviderDefinition(id);
      const known = {
        id,
        name: def.name,
        cli: def.cli,
        canUpdate: AGENT_UPDATERS[id] !== null,
        liveSessions: live[id] ?? [],
      };
      // Never start a CLI while its own update runs: a half-written binary
      // would read as broken.
      if (id === running) {
        return {
          ...known,
          installed: true,
          version: null,
          starts: null,
          versionError: null,
        };
      }
      const binary = d.resolve(def.cli);
      if (!binary) {
        return {
          ...known,
          installed: false,
          version: null,
          starts: null,
          versionError: null,
        };
      }
      const probe = await probeVersion(binary, d);
      return {
        ...known,
        installed: true,
        version: probe.version,
        starts: probe.starts,
        versionError: probe.error,
      };
    })
  );
  return { agents, running };
}

/** Every agent CLI in registry order (shell excluded) with its version. Starts
 *  each installed CLI once, in parallel; concurrent calls share one round and
 *  its result. */
export function listAgents(
  deps: Partial<AgentUpdateDeps> = {}
): Promise<AgentsPayload> {
  if (!state.__stoaAgentList) {
    const round: Promise<AgentsPayload> = collectAgents({
      ...DEFAULTS,
      ...deps,
    }).finally(() => {
      // An update that ended meanwhile has let a newer round start: keep it.
      if (state.__stoaAgentList === round) state.__stoaAgentList = undefined;
    });
    state.__stoaAgentList = round;
  }
  return state.__stoaAgentList;
}

/** Runs one agent CLI's own updater, then starts the new version once to check
 *  it. One update at a time on this server. Refusals come back as data; the
 *  route turns them into 400 and 409. */
export async function updateAgent(
  id: AgentId,
  deps: Partial<AgentUpdateDeps> = {}
): Promise<AgentUpdateOutcome> {
  const d: AgentUpdateDeps = { ...DEFAULTS, ...deps };
  const def = getProviderDefinition(id);
  const updater = AGENT_UPDATERS[id];
  if (!updater) {
    return {
      kind: "refused",
      status: 400,
      error: `${def.name} has no updater that Stoa knows of`,
    };
  }
  const running = state.__stoaAgentUpdate;
  if (running) {
    const error = `${getProviderDefinition(running).name} is already updating`;
    return { kind: "refused", status: 409, error, running };
  }
  const binary = d.resolve(def.cli);
  if (!binary) {
    const error = `${def.name} is not installed: ${def.cli} is not on Stoa's PATH`;
    return { kind: "refused", status: 400, error };
  }

  // Taken before the first await, so two requests can never both get past the
  // check above.
  state.__stoaAgentUpdate = id;
  try {
    let live: LiveSessions;
    try {
      live = await d.liveSessions();
    } catch (err) {
      // Unknown is not "none": run nothing (fail closed).
      const reason =
        textLines(err instanceof Error ? err.message : String(err))[0] ??
        "unknown error";
      return {
        kind: "done",
        result: {
          agent: id,
          status: "failed",
          before: null,
          after: null,
          exitCode: null,
          error: `could not check for live sessions, so nothing was run (${reason.slice(0, MAX_LINE)})`,
          output: "",
        },
      };
    }
    const inUse = live[id] ?? [];
    if (inUse.length > 0) {
      // Skipped before anything runs, not even --version.
      return {
        kind: "done",
        result: {
          agent: id,
          status: "skipped",
          before: null,
          after: null,
          liveSessions: inUse,
          exitCode: null,
          output: "",
        },
      };
    }

    const before = await probeVersion(binary, d);
    const update = resolveStartupSpawn(binary, [...updater], d.onWindows);
    const run = await d.run(update.file, update.args, UPDATE_TIMEOUT_MS);
    const output = cleanOutput(
      [run.stdout, run.stderr].filter(Boolean).join(NL)
    );
    // Look the binary up again: an updater can move or replace it.
    const binaryAfter = d.resolve(def.cli);
    const after: Probe = binaryAfter
      ? await probeVersion(binaryAfter, d)
      : { version: null, starts: false, error: "not found on PATH" };

    const status = classifyUpdate({
      beforeVersion: before.version,
      afterVersion: after.version,
      afterStarts: after.starts,
      exitOk: run.failure === null,
    });
    const result: AgentUpdateResult = {
      agent: id,
      status,
      before: before.version,
      after: after.version,
      exitCode: run.code,
      output,
    };
    // Only the cause goes into `error`; the panel adds the words around it,
    // including that Stoa does not roll back (contract R13). Nothing here
    // attempts a rollback.
    if (status === "broken") result.error = after.error ?? "does not start";
    if (status === "failed") {
      const failure = run.failure ?? "the updater failed";
      const last = textLines(output).pop();
      result.error = last ? `${failure} (${last.slice(0, MAX_LINE)})` : failure;
    }
    return { kind: "done", result };
  } finally {
    state.__stoaAgentUpdate = undefined;
    // A list round still in flight describes the CLI as it was during this
    // update (still running): the next request starts a fresh round instead.
    state.__stoaAgentList = undefined;
  }
}
