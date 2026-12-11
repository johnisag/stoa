/**
 * "Ask Stoa" — the read-only Q&A backend.
 *
 * A user asks a natural-language question about their Stoa fleet; we gather a
 * compact, server-side CONTEXT from Stoa's own data (analytics rollup, the live
 * "needs me" set, the session roster), build a single grounded prompt, and hand
 * it to the user-SELECTED agent CLI in NON-INTERACTIVE mode, capturing the reply.
 *
 * READ-ONLY by construction: we never pass a `--dangerously-*`/bypass flag, never
 * fork or mutate a session, and the prompt instructs the agent to answer from the
 * context without running tools. The spawn shape mirrors the cross-platform-safe
 * one in app/api/sessions/[id]/summarize/route.ts (resolveBinary for the Windows
 * .cmd shim, stdin prompt transport, sanitizeDigest the reply) plus a hard
 * timeout that KILLS the child so a hung/interactive process can't wedge the
 * request.
 *
 * The route (app/api/ask/route.ts) owns the HTTP surface; this file owns the
 * argv construction (pure), the context gathering (DB + live capture), the prompt
 * text (pure), and the spawn.
 */

import { spawn, type ChildProcess } from "child_process";
import { existsSync, readFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";
import { resolveBinary, isWindows, killTreeArgs } from "./platform";
import { sanitizeDigest } from "./summarize";
import { getAnalyticsReport } from "./analytics/queries";
import { computeManagedStatuses } from "./session-status";
import { getDb, queries, type Session } from "./db";
import type { AgentType } from "./providers";
import { isInteractiveSessionRole } from "./session-role";
import type { AskProvider } from "./ask-provider";

export { ASK_PROVIDERS, type AskProvider } from "./ask-provider";

/** One prior conversation turn (the optional multi-turn history). */
export interface AskHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

/** A resolved spawn plan. Every provider reads the fleet prompt from stdin so
 * private context never appears in process arguments. */
export interface AskSpawn {
  binary: string;
  args: string[];
  input: string;
  shell: boolean;
}

const HERMES_NO_TOOLS = "__stoa_no_tools__";
const HERMES_ASK_SCRIPT = [
  "import contextlib, logging, os, sys",
  "from inspect import signature",
  "import run_agent",
  "from hermes_cli.oneshot import _run_agent",
  "required = {'toolsets', 'use_config_toolsets'}",
  "if not required.issubset(signature(_run_agent).parameters) or not callable(getattr(run_agent, 'get_tool_definitions', None)):",
  "    raise RuntimeError('Installed Hermes is not compatible with Ask Stoa')",
  "run_agent.get_tool_definitions = lambda *args, **kwargs: []",
  "logging.disable(logging.CRITICAL)",
  "with open(os.devnull, 'w', encoding='utf-8') as sink:",
  "    with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):",
  `        response, _ = _run_agent(sys.stdin.read(), model=sys.argv[1], toolsets=['${HERMES_NO_TOOLS}'], use_config_toolsets=False)`,
  "sys.stdout.write(response)",
].join("\n");

export function parseHermesLauncherPython(launcher: string): string | null {
  const execMatch = launcher.match(
    /^exec\s+"([^"]*\/python(?:3(?:\.\d+)?)?)"\s/m
  );
  const shebangMatch = launcher.match(
    /^#!\s*(\/\S*\/python(?:3(?:\.\d+)?)?)(?:\s|$)/
  );
  const interpreter = execMatch?.[1] || shebangMatch?.[1];
  return interpreter && isAbsolute(interpreter) ? interpreter : null;
}

function resolveHermesPython(): string {
  const hermes = resolveBinary("hermes") || "hermes";
  if (isWindows) {
    const sibling = join(dirname(hermes), "python.exe");
    if (existsSync(sibling)) return sibling;
  } else {
    try {
      const interpreter = parseHermesLauncherPython(
        readFileSync(hermes, "utf8")
      );
      if (interpreter && existsSync(interpreter)) return interpreter;
    } catch {
      // Fall through to the actionable compatibility error below.
    }
  }
  throw new Error(
    "Could not locate the Python interpreter owned by the Hermes installation"
  );
}

/**
 * Per-provider NON-INTERACTIVE invocation. Flags are VERIFIED from `<cli> --help`:
 *   - claude: `claude -p [--model <m>]`   → prompt on STDIN.
 *   - codex:  `codex exec [-c model=<m>]` → prompt on STDIN (exec reads stdin
 *                             when no prompt arg — "Run Codex non-interactively").
 * `model` is an optional CATALOG value (e.g. "opus" for claude, "gpt-5.4" for
 * codex) — it's a fixed token from the Ask model list, never user free-text, so it's
 * not an injection vector even though it rides in argv. Omitted → the agent's own
 * default. Hermes' public one-shot CLI only accepts its prompt in argv, so Ask
 * invokes the installed Hermes interpreter and its one-shot runner directly:
 * the prompt stays on stdin and the runner's tool-schema seam is pinned to an
 * empty list before agent construction. No `--dangerously-*`/bypass flag is
 * ever added.
 * Pure → unit-tested as the cross-platform argv regression guard.
 */
export function buildAskArgs(
  provider: AskProvider,
  prompt: string,
  model?: string
): AskSpawn {
  switch (provider) {
    case "claude":
      return {
        binary: resolveBinary("claude") || "claude",
        args: model ? ["-p", "--model", model] : ["-p"],
        input: prompt,
        shell: isWindows,
      };
    case "codex":
      return {
        binary: resolveBinary("codex") || "codex",
        args: model ? ["exec", "-c", `model=${model}`] : ["exec"],
        input: prompt,
        shell: isWindows,
      };
    case "hermes":
      return {
        binary: resolveHermesPython(),
        args: ["-c", HERMES_ASK_SCRIPT, model || "kimi-k3"],
        input: prompt,
        shell: false,
      };
    case "prime":
      // Prime Agent's --print mode reads the prompt from stdin (merging piped
      // input into the initial prompt) and prints the response — same safe
      // shape as Codex exec. No --autonomous flag (read-only Q&A). The model
      // is a trusted Ask catalog token ("zai/glm-5.2"), never user free-text.
      return {
        binary: resolveBinary("prime-agent") || "prime-agent",
        args: model ? ["-p", "--model", model] : ["-p"],
        input: prompt,
        shell: isWindows,
      };
    case "opencode":
      return {
        binary: resolveBinary("opencode") || "opencode",
        args: model ? ["run", "-m", model] : ["run"],
        input: prompt,
        shell: isWindows,
      };
    default:
      throw new Error(`Unknown Ask provider: ${provider}`);
  }
}

/** Inputs to the grounded prompt: the serialized context, the prior turns, and
 * the new question. */
export interface AskPromptInput {
  context: string;
  history?: AskHistoryTurn[];
  question: string;
}

const ASK_PREAMBLE = [
  "You are Stoa's built-in assistant. Answer the user's question about their",
  "Stoa fleet using ONLY the CONTEXT below. Be concise and concrete. If the",
  "context doesn't contain the answer, say so plainly. Do not run commands or",
  "use tools — answer from the context.",
].join(" ");

/**
 * Assemble the single prompt handed to the agent: an instruction preamble, the
 * serialized CONTEXT, the prior history turns (if any), then the user's QUESTION.
 * Pure → unit-tested. The history is rendered as plain "User:/Assistant:" turns
 * (sanitized) so a stray control byte can't ride back into the prompt.
 */
export function buildAskPrompt({
  context,
  history,
  question,
}: AskPromptInput): string {
  const parts: string[] = [ASK_PREAMBLE, "", "=== CONTEXT ===", context];

  if (history && history.length > 0) {
    parts.push("", "=== CONVERSATION SO FAR ===");
    for (const turn of history) {
      const label = turn.role === "assistant" ? "Assistant" : "User";
      parts.push(`${label}: ${sanitizeDigest(turn.content)}`);
    }
  }

  parts.push("", "=== QUESTION ===", sanitizeDigest(question));
  return parts.join("\n");
}

/**
 * Gather a COMPACT, read-only snapshot of the fleet for grounding. Reuses the
 * existing rollups so nothing here is bespoke:
 *   - getAnalyticsReport(windowDays) — already a narrowed, serializable summary
 *     of what the fleet did (sessions, dispatch outcomes, event mix, cost,
 *     detected issues). No raw transcripts.
 *   - computeManagedStatuses() — live per-session {status,lastLine,prompt}; the
 *     "needs me / stuck" set is status==="waiting" && prompt != null. (This does
 *     live screen captures — a bit heavy, but fine for an on-demand call.)
 *   - getAllSessions() — the roster, trimmed to the fields a question is likely
 *     about (name, agent, status, directory).
 * Returns a bounded, readable text block (JSON, so the agent can parse it). We
 * never dump full transcripts — the analytics report is already narrowed.
 */
export async function gatherStoaContext(windowDays = 1): Promise<string> {
  const [report, statuses] = await Promise.all([
    getAnalyticsReport(windowDays).catch(() => null),
    computeManagedStatuses().catch(() => []),
  ]);

  // Roster: trim to the human-meaningful fields (no internal ids/blobs). Also
  // keep an id→name map so the live statuses below read out HUMAN session names,
  // not the managed backend key ("claude-<uuid>") computeManagedStatuses returns.
  let roster: Array<{
    name: string;
    agent: AgentType;
    status: string;
    directory: string;
  }> = [];
  const nameById = new Map<string, string>();
  const genericSessionIds = new Set<string>();
  try {
    const sessions = (
      queries.getAllSessions(getDb()).all() as Session[]
    ).filter(isInteractiveSessionRole);
    for (const s of sessions) {
      nameById.set(s.id, s.name);
      genericSessionIds.add(s.id);
    }
    roster = sessions.map((s) => ({
      name: s.name,
      agent: s.agent_type,
      status: s.status,
      directory: s.working_directory,
    }));
  } catch {
    // DB unavailable — the analytics report + live statuses still ground a useful
    // answer; an empty roster is acceptable.
  }

  // Live sessions: status + last line under the HUMAN name (fall back to the
  // managed key if the row is gone); flag the ones that need the operator
  // (waiting AT an actual prompt) so a "what needs me?" question is answerable.
  const live = statuses
    .filter((s) => genericSessionIds.has(s.id))
    .map((s) => ({
      name: nameById.get(s.id) ?? s.name,
      status: s.status,
      lastLine: s.lastLine,
      needsMe: s.status === "waiting" && s.prompt != null,
    }));
  const needsMe = live.filter((s) => s.needsMe).map((s) => s.name);

  const context = {
    generatedAt: new Date().toISOString(),
    windowDays,
    // The analytics rollup is already compact + serializable; pass it through.
    analytics: report,
    liveSessions: live,
    needsMe,
    roster,
  };

  return JSON.stringify(context, null, 2);
}

export interface RunAskOptions {
  /** Optional catalog model (e.g. "opus"); omitted → the agent's own default. */
  model?: string;
  /** Hard wall-clock cap; the child is KILLED past it so a hung/interactive
   * process can't wedge the request. */
  timeoutMs?: number;
  /** Process seam for deterministic stream-failure tests. */
  spawnChild?: typeof spawn;
}

const DEFAULT_ASK_TIMEOUT_MS = 60_000;

/** Kill a spawned ask child — its whole tree on Windows, else child.kill(). */
function killChildTree(child: ChildProcess): void {
  const argv = child.pid ? killTreeArgs(child.pid, isWindows) : null;
  if (!argv) {
    child.kill();
    return;
  }
  try {
    const killer = spawn(argv[0], argv.slice(1), {
      stdio: "ignore",
      windowsHide: true,
    });
    // spawn reports a launch failure (e.g. taskkill not on PATH) via an ASYNC
    // 'error' event, NOT a sync throw — and an unhandled 'error' on a ChildProcess
    // crashes the process. Listen so we degrade to the parent-only kill instead.
    killer.on("error", () => child.kill());
    killer.unref(); // best-effort + short-lived; don't pin the event loop
  } catch {
    child.kill(); // synchronous spawn failure
  }
}

/**
 * Spawn the selected agent per buildAskArgs, write `input` to stdin (when
 * non-null) then end stdin, accumulate stdout (+ stderr for errors), and resolve
 * sanitizeDigest(stdout) on a clean exit. Rejects on a non-zero exit, a spawn
 * error, or the timeout (killing the child). Mirrors the summarize route's
 * Promise-wrapped spawn, including `shell: isWindows` + `windowsHide: isWindows`.
 */
export function runAsk(
  provider: AskProvider,
  prompt: string,
  {
    model,
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    spawnChild = spawn,
  }: RunAskOptions = {}
): Promise<string> {
  const { binary, args, input, shell } = buildAskArgs(provider, prompt, model);

  return new Promise((resolve, reject) => {
    const child = spawnChild(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell,
      windowsHide: isWindows,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildTree(child);
      reject(error);
    };

    // Hard timeout: kill the child so a hung or unexpectedly-interactive agent
    // can't hold the HTTP request open forever.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChildTree(child);
      reject(new Error(`Ask timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(sanitizeDigest(stdout));
      } else {
        console.error(`Ask (${provider}) CLI failed:`, stderr);
        reject(new Error(`${provider} agent exited with code ${code}`));
      }
    });

    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.on("error", fail);

    try {
      child.stdin.write(input);
      child.stdin.end();
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Ask stdin failed"));
    }
  });
}
