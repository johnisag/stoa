# Stream `agents-api`: Agents: version probe and updater (server)

**Purpose.** Today nothing in Stoa shows an agent CLI's version or updates one. The only related surfaces are the readiness presence check and `stoa doctor` (agents map fact 1). You build the server half of the Agents panel that sits behind Settings & tools > Agents. It has three parts:

- a pure, client-safe module with the wire types and helpers that contract 3.7 freezes;
- a server module that finds each agent CLI on the server's PATH, starts it once with `--version`, and runs the CLI's own updater when an admin asks;
- two admin-only routes, `GET /api/agents` and `POST /api/agents/update`.

All seven files are new; no existing file changes. Until integration (contract 5.3) nothing imports your modules except your routes and tests. At integration, `data/agents/types.ts` becomes a re-export of your five wire types. Stream agents-ui builds the panel against the same contract at the same time; it only calls your two routes.

**Read first:**

- `contract.md` sections 0 (rules 1, 2, 8, 9, 10, 11), 1 (D27), 3.1 (last row), 3.7, 4 (your row and "Files no stream may touch"), 5.3, 7 (R12, R13, R14, R15) and 8.
- Map `maps/agents.md`:
  - facts 4 to 9;
  - section 4 ("Platform and spawning", "Security", "Sessions");
  - section 7 ("Windows spawning", "What each updater does", "Live sessions and running processes", "Security", "Runtime", "Repo process");
  - section 8 ("Wire contract", the updater table, the same-origin snippet);
  - Appendix A.

Where the map and this spec differ, this spec wins; the differences are listed under "How this spec reads the contract". Optional and not binding: `streams/agents-ui.md` steps 2 and 3b show what the panel does with each of your answers.

**Base and anchors.** Build on `main` at `24ae15a` ("chore(providers): remove Cline (#440)") or later. Every `path:line` below holds on `24ae15a`. The `lib/providers/registry.ts` and `lib/providers.ts` lines were read on `24ae15a`. Every other cited file was read on `386c4bc` with `git show`, and `git diff 386c4bc 24ae15a` is empty for each of them.

## Files you own

| File                                | State |
| ----------------------------------- | ----- |
| `lib/agent-updates.ts`              | new   |
| `lib/agent-updates-server.ts`       | new   |
| `app/api/agents/route.ts`           | new   |
| `app/api/agents/update/route.ts`    | new   |
| `test/agent-updates.test.ts`        | new   |
| `test/agent-updates-server.test.ts` | new   |
| `test/agents-route.test.ts`         | new   |

None of these paths exists on `24ae15a` (checked with `git cat-file -e`). `app/api/agents/` is a new directory; `app/api/subagents/` is unrelated.

## Do not touch

Do not change any existing file. In particular:

- `lib/providers/registry.ts`, `lib/providers.ts` and the rest of `lib/providers/*`. You read them only. A new provider makes your table fail to type-check, and that is intended.
- `lib/platform.ts`, `lib/startup-commands.ts`, `lib/api-security.ts`, `lib/auth.ts` (contract 4: no stream touches them). Do not add a shared `requireSameOrigin`; the origin check stays local to the update route.
- `lib/session-backend/*`, `lib/db/*`, `lib/audit/*`, `lib/path-display.ts`, `server.ts`.
- `lib/readiness.ts`, `lib/readiness-server.ts`, `app/api/readiness/route.ts`, `components/OnboardingChecklist.tsx`. The readiness check stays as it is.
- `lib/api-manifest.ts` and `app/api/route.ts`. They form the public read-only API index; your admin-only routes stay out of it (map section 8, "Do not touch").
- Files owned elsewhere: `data/agents/*` and `components/Agents/*` (stream agents-ui); `components/nav/local-dialogs.tsx` and `components/StoaGuide.tsx` (integration, contract 5.3).
- `components/*` in general, `hooks/*`, `data/*`, `scripts/*` (`scripts/stoa.js` is content-pinned, map fact 11), `scripts/lib/ai-clis.sh`, `security/*`, `.github/*`, `.husky/*`, `package.json`, `package-lock.json`, `README.md`, `docs/*`.
- Every existing test file.
- The shared `node_modules` (contract R12): no install, no build.
- Never run an agent CLI or its updater while you build. The tests fake every agent, and the only real process they start is `process.execPath`.

## Frozen interfaces (contract 3.7, verbatim)

You provide all of the following. You consume nothing from another stream.

```ts
// lib/agent-updates.ts  (new; pure and client-safe: no node builtins)
import type { ProviderId } from "@/lib/providers/registry";
export type AgentId = Exclude<ProviderId, "shell">;
/** argv after the binary that makes the CLI update itself; null = no known updater. */
export const AGENT_UPDATERS: Record<AgentId, readonly string[] | null>;
export interface AgentInfo {
  id: AgentId;
  name: string; // registry display name
  cli: string; // binary name, e.g. "prime-agent"
  installed: boolean;
  version: string | null;
  starts: boolean | null; // false = the version command failed; null = not installed or updating
  versionError: string | null;
  canUpdate: boolean; // AGENT_UPDATERS[id] !== null
  liveSessions: string[]; // names of live Stoa sessions running this agent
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
  liveSessions?: string[]; // present when skipped
  exitCode: number | null;
  error?: string; // one line, for failed and broken
  output: string; // cleaned tail of the updater's output
}
export function isAgentId(value: unknown): value is AgentId;
export function parseAgentVersion(stdout: string): string | null;
export function classifyUpdate(input: {
  beforeVersion: string | null;
  afterVersion: string | null;
  afterStarts: boolean;
  exitOk: boolean;
}): Exclude<AgentUpdateStatus, "skipped">;
// !afterStarts -> "broken"; afterVersion !== null && afterVersion !== beforeVersion -> "updated";
// else exitOk -> "unchanged"; else "failed". (An unreadable version after a good run is "unchanged", never "updated".)
export function formatExitCode(code: number | null): string;
export function cleanOutput(text: string, maxChars?: number): string;
```

> Updaters: `AGENT_UPDATERS` is exactly `{ claude: ["update"], codex: ["update"], hermes: ["update", "--yes"], kilo: ["upgrade"], kimi: ["upgrade"], prime: ["update"], opencode: ["upgrade"], freehand: null }`. Each row is the CLI's own subcommand as read from its `--help` (`maps/agents.md:16`, Appendix A `:529-532`); none was run while planning. Decision: the plan page says "npm for Codex and Kilo; Kimi only once its updater is confirmed", but its own rule is "each CLI's own updater", and Codex (`codex update`) and Kilo (`kilo upgrade`) have one. An npm command is not "argv after the binary", and `npm -g` on a CLI installed another way would create a second install. Kimi's `upgrade` is confirmed by its `--help` ("Upgrade Kimi Code to the latest version"), the same evidence as every other row.

> Results: `exitCode` is the updater's exit code, `null` when it never ran or was killed. `error` holds only the cause, one line, no final full stop (for example `exit 0xC0000005`); the panel builds the sentence around it, and for `broken` that sentence says Stoa does not roll back (R13).

> Live sessions: join the session rows to the backend's live keys with `backendKeyForSession` (`lib/providers/registry.ts:445-458`) first; use the managed-name pattern only for live keys that have no row (a rename sets the key to `sanitizeTmuxName(name)`, `app/api/sessions/[id]/route.ts:96`, `:204`, `:244`). If the live-session lookup rejects (for example the pty-host daemon is down), nothing runs and the result is `failed` with `exitCode: null` and the error `could not check for live sessions, so nothing was run (<reason>)`.

> Routes: `GET /api/agents` returns `AgentsPayload` (403 for a non-admin). `POST /api/agents/update` with `{ "agent": "<AgentId>" }` returns `AgentUpdateResult` with HTTP 200 for every handled outcome including skipped, failed and broken; 400 unknown, not installed or not updatable; 400 `{ "error": "Invalid JSON body" }` when the body does not parse; 403 non-admin or cross-origin; 415 when the media type is not `application/json`; 409 `{ error, running }` while another update runs.

> Error bodies are not always JSON: an observer's POST never reaches the route (`server.ts:248-254` answers 403 with the plain-text body `read-only (observer) token`), and a denied request gets 401 with an HTML page (`server.ts:234-238`). The client parses error bodies defensively.

> `data/agents/types.ts` (agents-ui) holds exactly five names and nothing else. `AgentId` is declared with a type-only import, `import type { ProviderId } from "@/lib/providers/registry"; export type AgentId = Exclude<ProviderId, "shell">;` (the registry imports nothing and client components already import it). `AgentInfo`, `AgentsPayload`, `AgentUpdateStatus`, `AgentUpdateResult` are copied field for field. Anything else the panel needs lives in `data/agents/queries.ts`. `components/Agents/AgentsDialog.tsx` exports `AgentsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void })`.

Contract 3.1, verbatim:

| Seam              | Provider                            | Consumer                                         | How both sides compile alone                       |
| ----------------- | ----------------------------------- | ------------------------------------------------ | -------------------------------------------------- |
| Agents wire types | agents-api (`lib/agent-updates.ts`) | agents-ui mirrors them in `data/agents/types.ts` | mirror now, re-export at integration (section 5.3) |

What follows from this:

- `lib/agent-updates.ts` exports exactly the eleven names above and nothing else. Integration re-exports five of its types into client code (contract 5.3 step 2).
- `lib/agent-updates.ts` stays client-safe. It has exactly two imports, and test U11 checks this:
  - `import type { ProviderId }` from the registry;
  - `formatTerminalTextForAgent` from `lib/path-display.ts`, which itself imports nothing.
- The server module's exports (`listAgents`, `updateAgent`, `liveSessionsByAgent`, `runCommand` and their types) are not frozen. Only your routes and tests use them.

## How this spec reads the contract

Where the map is out of date, build to these readings. The final contract adopted readings 1 to 6 (its baseline is now `24ae15a`, and 3.7 holds the updater table, the live-session join, the lookup failure, `exitCode` and `error`, and 415 against 400, all quoted above), so they are no longer open.

1. **Base.** On the old baseline `386c4bc` the registry still listed `cline` (`lib/providers/registry.ts:16` there). A `Record<AgentId, ...>` would then need a cline row, which no spec may add. The removal merged as `24ae15a`, the contract's baseline; build on it (step 0).
2. **Which sessions are live.** First join the session rows to the backend's live keys with `backendKeyForSession`. Use the managed-name pattern only for live keys that have no row.
   - The map (fact 8) and `designs/fidelity.md` filter every key by the pattern first, and that misses a renamed session.
   - A rename changes the session's key to `sanitizeTmuxName(name)` (`app/api/sessions/[id]/route.ts:96-103`, `:204`, `:243-245`).
3. **415 against 400.**
   - 415 when the request's media type is not `application/json`.
   - 400 `{ "error": "Invalid JSON body" }` when the body does not parse (`lib/api-security.ts:150-166`). Contract 3.7 now lists this case.
4. **Updater table.** Frozen in contract 3.7 (quoted above), each CLI's own subcommand, including `codex update`, `kilo upgrade` and `kimi upgrade`. None of these commands was ever run. Kimi stays `["upgrade"]`.
5. **Live sessions that cannot be listed.** The update answers `failed` with `exitCode: null` and an `error` saying nothing was run, and it runs nothing.
   - This follows `designs/fidelity.md`.
   - `designs/risk.md` said `skipped`, but a `skipped` result names the sessions in use, and here there are none to name.
6. **`exitCode` and `error`.**
   - `exitCode` is the updater's exit code: null when it never ran or was killed.
   - `error` holds only the cause, in one line, such as `exit 0xC0000005` or `exit 1 (Error: EBUSY: resource busy or locked)`. The panel builds the sentence around it (agents-ui step 3b).
   - For `broken`, that sentence includes "Stoa does not roll back". That is how R13's "the message says so" is met without saying it twice.
7. **Refusal texts** have no final full stop. The panel prints them as `The request failed: <error>.` (agents-ui step 2).
8. **The agent being updated** is listed with `installed: true` and with `version`, `starts` and `versionError` all null, and it is not started. Contract 3.7: `starts` null means "not installed or updating".
9. **Map corrections.**
   - Fact 2 is out of date: the readiness probe already looks up the binary name (`lib/readiness-server.ts:55`).
   - Fact 4 counts six `.cmd` shims. Without Cline, five remain: claude, codex, kilo, opencode and prime-agent.
   - The map's `CLINE_NO_AUTO_UPDATE` and its cline updater row went away with Cline.

## Existing code you use

| What                                                                    | Where                                                            | Notes                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveStartupSpawn(binaryPath, args, onWindows)`                      | `lib/startup-commands.ts:48-60`                                  | On Windows a `.cmd` or `.bat` becomes `process.env.ComSpec` (or `cmd.exe`) with `["/c", binaryPath, ...args]`; anything else runs directly. Do not reuse the private `defaultExecFile` (`:73-97`): it rejects, leaves stdin open and keeps the 1 MiB `maxBuffer`. |
| `resolveBinary(name)`                                                   | `lib/platform.ts:142-173`                                        | Synchronous `where` or `which`; never throws; null when absent. On Windows it prefers a PATHEXT match (`:155-167`), so npm CLIs resolve to their `.cmd`.                                                                                                          |
| `isWindows`, `homeDir()`                                                | `lib/platform.ts:17`, `:21-23`                                   |                                                                                                                                                                                                                                                                   |
| `formatTerminalTextForAgent(text)`                                      | `lib/path-display.ts:94-105`                                     | No imports, so client-safe. Turns CRLF and lone CR into LF, removes C0 controls and DEL except tab and LF, and trims.                                                                                                                                             |
| `requireAdmin(request)`                                                 | `lib/api-security.ts:76-79`                                      | 403 `{ error: "admin token required" }` unless `x-stoa-scope` is exactly `admin` (`:64`, `:70-72`; fails closed).                                                                                                                                                 |
| `parseJsonBody(request)`                                                | `lib/api-security.ts:150-166`                                    | 400 `{ error: "Invalid JSON body" }`; never looks at Content-Type.                                                                                                                                                                                                |
| `isOriginAllowed(origin, host, allowed)`                                | `lib/auth.ts:243-265`                                            | No Origin is allowed (`:248`). A malformed Origin, including `null`, is refused (`:250-254`). Same host is allowed (`:255`). After that, the allowlist decides (`:256-263`).                                                                                      |
| `configuredAllowedOrigins()`, `readSharedOrigins()`                     | `lib/auth.ts:102-107`, `:119-130`                                | `STOA_ALLOWED_ORIGINS` is read on each call; `stoa share` tunnel origins are read live from a file. The terminal WebSocket uses the same union (`server.ts:319`).                                                                                                 |
| `PROVIDER_IDS`, `getProviderDefinition(id)`, `isValidProviderId(value)` | `lib/providers/registry.ts:7-17`, `:364-370`, `:382-384`         | `getProviderDefinition` throws for an unknown id. `def.cli` is the binary name (`:31`); Prime's is `prime-agent` (`:248`).                                                                                                                                        |
| `getManagedSessionPattern()`, `getProviderIdFromSessionName(key)`       | `lib/providers/registry.ts:390-396`, `:401-410`                  | `{provider}-{uuid}`, case-insensitive. The second returns null for a name that starts with no provider id.                                                                                                                                                        |
| `backendKeyForSession(row)`                                             | `lib/providers/registry.ts:445-458`                              | `tmux_name`, else `{agent_type}-{id}`. An unknown `agent_type` falls back to claude (`:451-456`), as `getProvider` does (`lib/providers.ts:708-710`).                                                                                                             |
| `getSessionBackend().list()`                                            | `lib/session-backend/index.ts:74-85`                             | tmux: every tmux session on the machine, and errors read as `[]` (`lib/session-backend/tmux-backend.ts:251-263`). pty tier 1: live keys (`lib/session-backend/pty/transport.ts:96-100`). pty tier 2: asks the daemon and can reject (`:189-191`).                 |
| `getDb()`, `queries.getAllSessions(db).all()`, `type Session`           | `lib/db/queries/sessions.ts:22-23`, `lib/db/types.ts:5-6`, `:17` | Used exactly as `app/api/tmux/kill-all/route.ts:21` uses them.                                                                                                                                                                                                    |

## Steps

### 0. Check the base

Before any code, check all three:

- `git merge-base --is-ancestor 24ae15a HEAD` exits 0;
- `git grep -n -i cline -- lib/providers/registry.ts` prints nothing;
- `PROVIDER_IDS` (`lib/providers/registry.ts:7-17`) is claude, codex, hermes, kilo, kimi, prime, opencode, freehand, shell.

If any check fails, stop and report under `asks`. Never add a cline row, `CLINE_NO_AUTO_UPDATE` or any other mention of Cline. None of your seven files contains the word.

### 1. `lib/agent-updates.ts`

```ts
// Wire types and pure helpers of the Agents panel, shared by the server half
// (lib/agent-updates-server.ts, app/api/agents/**) and, after integration, by the panel's
// data/agents/types.ts. Client-safe on purpose: no node builtins, nothing that spawns.
import type { ProviderId } from "@/lib/providers/registry";
import { formatTerminalTextForAgent } from "@/lib/path-display";

export type AgentId = Exclude<ProviderId, "shell">;

// Each CLI's own updater, as read from its --help (agents map, Appendix A); none of them was run
// while planning. Keyed by every non-shell provider id, so a new provider fails the type check
// until someone decides its updater. Static words only: no request input reaches a command line.
/** argv after the binary that makes the CLI update itself; null = no known updater. */
export const AGENT_UPDATERS: Record<AgentId, readonly string[] | null> = {
  claude: ["update"],
  codex: ["update"],
  hermes: ["update", "--yes"], // --yes: never stop at its confirmation prompt
  kilo: ["upgrade"], // no --method: the CLI finds out how it was installed
  kimi: ["upgrade"],
  prime: ["update"], // runs as prime-agent, the registry's cli
  opencode: ["upgrade"], // no --method, as for kilo
  freehand: null, // no updater known: the panel shows its version only
};

export interface AgentInfo {
  id: AgentId;
  name: string; // registry display name
  cli: string; // binary name, e.g. "prime-agent"
  installed: boolean;
  version: string | null;
  starts: boolean | null; // false = the version command failed; null = not installed or updating
  versionError: string | null;
  canUpdate: boolean; // AGENT_UPDATERS[id] !== null
  liveSessions: string[]; // names of live Stoa sessions running this agent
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
  liveSessions?: string[]; // present when skipped
  exitCode: number | null;
  error?: string; // one line, for failed and broken
  output: string; // cleaned tail of the updater's output
}

export function isAgentId(value: unknown): value is AgentId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(AGENT_UPDATERS, value)
  );
}

// Terminal escape sequences. ESC and BEL come from String.fromCharCode, so no control byte and no
// escape sequence is ever typed into this file (contract 0 rule 10). The alternatives, in order:
// CSI (colours, cursor moves); OSC (titles, links), ended by BEL or by ESC and one character;
// a charset selection; any other two-character ESC sequence.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_SEQUENCE = new RegExp(
  `${ESC}[[][0-?]*[ -/]*[@-~]|${ESC}][^${BEL}${ESC}]*(?:${BEL}|${ESC}.)?|${ESC}[()*+][0-9A-Za-z]|${ESC}.`,
  "g"
);

const VERSION = /[0-9]+[.][0-9]+[.][0-9]+(?:[-+][0-9A-Za-z.-]+)?/;

/** The first x.y.z version (with any -pre or +build suffix) in a --version output, or null. */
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

/** An exit code for people: Windows crash codes (0x80000000 and up, which Node can also report
 *  as negative numbers) in hex, such as 0xC0000005; everything else in decimal. */
export function formatExitCode(code: number | null): string {
  if (code === null) return "unknown";
  const unsigned = code >>> 0;
  return unsigned >= 0x80000000
    ? `0x${unsigned.toString(16).toUpperCase().padStart(8, "0")}`
    : String(code);
}

/** Program output made safe to show as text: escape sequences and control characters removed
 *  (tab and newline kept), line endings normalised, trimmed, and only the last maxChars kept. */
export function cleanOutput(text: string, maxChars = 4000): string {
  const clean = formatTerminalTextForAgent(text.replace(ANSI_SEQUENCE, ""));
  const limit = Math.max(0, Math.floor(maxChars));
  return clean.length > limit ? `…${clean.slice(clean.length - limit)}` : clean;
}
```

Notes:

- **The table** is the map's (section 8) without Cline. `hermes update` prompts unless it gets `--yes`. kilo and opencode get no `--method`, so they detect their own install method instead of creating a second install (map 7, "What each updater does").
- **`parseAgentVersion`** takes the first x.y.z anywhere in the output, after the escape sequences are removed.
  - All seven real outputs in Appendix A parse (test U5).
  - Hermes prints a date, `2026.9.24`, after its version on the same line, and the first match wins.
- **`formatExitCode`.** A crash that comes through `cmd.exe /c` arrives as `3221225477` (map fact 6).
  - Run on this PC (Node 24.11.1): `cmd /c exit -1073741819` gives code 3221225477.
  - `>>> 0` folds the negative form into the same number.
- **`cleanOutput`** removes escape sequences first, then reuses `formatTerminalTextForAgent` (`lib/path-display.ts:94-105`), as map 7 "Runtime" recommends; the repo exports no shared ANSI stripper. Every character class in the two regular expressions is written without a backslash on purpose; keep it that way.

### 2. `lib/agent-updates-server.ts`

#### 2a. Imports, constants, types and process-wide state

```ts
// Server half of the Agents panel: finds each agent CLI on this server's PATH, reads its version,
// and runs the CLI's own updater when an admin asks. It spawns processes and reads the session
// database, so only app/api/agents/** and tests import it.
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
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // per stream; the 1 MiB default kills a chatty installer
const MAX_LINE = 200;
const NL = String.fromCharCode(10);

export interface RunResult {
  code: number | null; // exit code; null when the program did not start or was killed
  stdout: string;
  stderr: string;
  failure: string | null; // null = exited 0; else one line, e.g. "exit 1", "timed out after 15 s", "ENOENT"
}
export type RunFn = (
  file: string,
  args: string[],
  timeoutMs: number
) => Promise<RunResult>;
export type LiveSessions = Partial<Record<AgentId, string[]>>;
/** Everything that touches the machine, injectable so the tests run no agent binary. */
export interface AgentUpdateDeps {
  run: RunFn;
  resolve: (cli: string) => string | null;
  onWindows: boolean;
  liveSessions: () => Promise<LiveSessions>;
}
export type AgentUpdateOutcome =
  | { kind: "done"; result: AgentUpdateResult }
  | { kind: "refused"; status: 400 | 409; error: string; running?: AgentId };

// Process-wide state lives on globalThis: route bundles can each hold their own copy of a module,
// and the list route must see the update route's lock (pattern: lib/fleet/recovery-gate.ts).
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
```

`globalThis` follows `lib/fleet/recovery-gate.ts:3-9`. Map 7 "Runtime" explains why: a module-level variable can be duplicated between bundles.

#### 2b. Running one program

```ts
function describeFailure(err: ExecFileException, timeoutMs: number): string {
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return "output too large";
  if (err.killed) return `timed out after ${timeoutMs / 1000} s`;
  if (typeof err.code === "number") return `exit ${formatExitCode(err.code)}`;
  if (err.signal) return `killed by ${err.signal}`;
  if (typeof err.code === "string") return err.code; // ENOENT, EACCES, EINVAL
  return (textLines(err.message || "")[0] ?? "could not run").slice(
    0,
    MAX_LINE
  );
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
        // The home directory, never the Stoa checkout: an npm-based updater then reads only the
        // user's own npm config.
        {
          cwd: homeDir(),
          timeout: timeoutMs,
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
      // End stdin now, so an updater that asks a question reads end of input instead of waiting
      // for the timeout. A child that already exited can raise EPIPE here: ignore it.
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    } catch (err) {
      // execFile can throw synchronously, e.g. EINVAL for a .cmd started without cmd.exe.
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        failure: describeFailure(err as ExecFileException, timeoutMs),
      });
    }
  });
}
```

Why it is written this way:

- **argv array, never a shell** (AGENTS.md "Cross-platform"). The call sites in 2d and 2e route Windows `.cmd` shims through `resolveStartupSpawn` (`lib/startup-commands.ts:48-60`). Run on this PC (Node 24.11.1, Windows 11):
  - `execFile` on a `.cmd` throws `spawn EINVAL` synchronously, hence the `try`/`catch`;
  - a missing binary fails asynchronously with `code: "ENOENT"`.
- **`windowsHide: true` sits inside the call's own options literal.** `test/windows-hide-coverage.test.ts:114-144` searches the call's argument span for it.
- **This file must stay free of three texts:**
  - `execSync` (`:151-162`);
  - `shell:`;
  - the text `execFile(` anywhere except the one real call. Test S28 counts it, comments included.
- **`child.stdin?.end()`.** execFile leaves stdin open, so an updater that asks a question would wait for the timeout (map fact 5).
- **`maxBuffer` of 16 MiB.** At the 1 MiB default, the child is killed (map 7, "Windows spawning").
- **`cwd: homeDir()`** (`lib/platform.ts:21-23`) keeps updaters out of the Stoa checkout.
- **Timeouts kill only the direct child.** Run on this PC: for a `.cmd`, the callback returned after about 325 ms with `{ code: null, killed: true, signal: "SIGTERM" }`, while the real program kept running.
  - There is no tree-kill.
  - Map 7 says: re-probe and report what is true instead of killing an installer halfway (risk A4).

#### 2c. Which agents have live sessions

```ts
/** Live Stoa sessions per agent, by session name. Rejects when the backend cannot list them: a
 *  caller must treat that as unknown, never as "none". */
export async function liveSessionsByAgent(): Promise<LiveSessions> {
  const live = new Set(await getSessionBackend().list());
  const rows = queries.getAllSessions(getDb()).all() as Session[];
  const byAgent: LiveSessions = {};
  const claimed = new Set<string>();
  const add = (agent: string, name: string) => {
    if (isAgentId(agent)) byAgent[agent] = [...(byAgent[agent] ?? []), name];
  };
  // Rows first: a renamed session's key is its sanitized name, which no pattern recognises.
  // No role filter: Fleet and broker sessions run agent CLIs too.
  for (const row of rows) {
    const key = backendKeyForSession(row);
    if (!live.has(key) || claimed.has(key)) continue;
    claimed.add(key);
    // An unknown agent_type launches Claude Code (getProvider's fallback), so count it there.
    add(
      isValidProviderId(row.agent_type) ? row.agent_type : "claude",
      row.name || key
    );
  }
  // A live key without a row counts only in the managed {provider}-{uuid} shape: on tmux, list()
  // returns every session on the machine.
  const managed = getManagedSessionPattern();
  for (const key of live) {
    if (claimed.has(key) || !managed.test(key)) continue;
    const provider = getProviderIdFromSessionName(key);
    if (provider) add(provider, key);
  }
  return byAgent;
}
```

Why it is written this way:

- **Renamed sessions.** The rename route sets the session's backend key to `sanitizeTmuxName(name)` (`app/api/sessions/[id]/route.ts:96-103`, `:204`, `:243-245`). `backendKeyForSession` (`lib/providers/registry.ts:445-458`) is the single source of a row's key.
- **No role filter** (map 7, "Live sessions"). A Fleet supervisor has `session_role` `"fleet_supervisor"` (`lib/fleet/supervisor-broker.ts:12`) and runs an agent CLI. Do not use `isInteractiveSessionRole` (`lib/session-role.ts:8-10`).
- **Orphan keys count only in the managed shape** (`lib/providers/registry.ts:390-396`), the same filter as `app/api/tmux/kill-all/route.ts:35-38`. Shell sessions and foreign tmux sessions drop out because `isAgentId` rejects them.
- **A rejection propagates.** The pty-host daemon can fail to list (`lib/session-backend/pty/transport.ts:189-191`). The list hides that (2d); an update refuses to run (2e). On tmux a failure already reads as an empty list (`lib/session-backend/tmux-backend.ts:260-262`).

#### 2d. The list

```ts
interface Probe {
  version: string | null;
  starts: boolean;
  error: string | null;
}

/** Starts the CLI once with --version: does it start, and which version does it report? */
async function probeVersion(
  binaryPath: string,
  d: AgentUpdateDeps
): Promise<Probe> {
  const command = resolveStartupSpawn(binaryPath, ["--version"], d.onWindows);
  const run = await d.run(command.file, command.args, VERSION_TIMEOUT_MS);
  if (run.failure !== null)
    return { version: null, starts: false, error: run.failure };
  return { version: parseAgentVersion(run.stdout), starts: true, error: null };
}

const DEFAULTS: AgentUpdateDeps = {
  run: runCommand,
  resolve: resolveBinary,
  onWindows: isWindows,
  liveSessions: liveSessionsByAgent,
};

async function collectAgents(d: AgentUpdateDeps): Promise<AgentsPayload> {
  // A failed lookup must not hide the list: an update checks again and fails closed.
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
      // Never start a CLI while its own update runs: a half-written binary would read as broken.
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

/** Every agent CLI in registry order (shell excluded) with its version. Starts each installed CLI
 *  once, in parallel; concurrent calls share one round and its result. */
export function listAgents(
  deps: Partial<AgentUpdateDeps> = {}
): Promise<AgentsPayload> {
  if (!state.__stoaAgentList) {
    state.__stoaAgentList = collectAgents({ ...DEFAULTS, ...deps }).finally(
      () => {
        state.__stoaAgentList = undefined;
      }
    );
  }
  return state.__stoaAgentList;
}
```

Why it is written this way:

- **The agents come from the registry.** `PROVIDER_IDS` without shell, in registry order (`lib/providers/registry.ts:7-17`). Map 7, "Agent lists that already drift", says not to add another list.
- **Look up the binary, not the id.** `def.cli` is the binary name (`:31`): Prime is `prime-agent` (`:248`), and a lookup of `prime` finds nothing (map fact 2).
- **Probes run in parallel.** Run on the mapping PC: eight probes took 3.9 s wall time (map Appendix A). `resolveBinary` is synchronous (risk A8), so the calls happen before each probe's first await.
- **One shared round.** Map 7 "Runtime" asks to share one listing between concurrent requests. The panel can be mounted two or three times at once (agents-ui, "What that means for you").
- **The `running` snapshot is taken after the live-session lookup**, right before any probe starts. A round that is already probing when an update begins is risk A5.

#### 2e. One update

```ts
/** Runs one agent CLI's own updater, then starts the new version once to check it. One update at
 *  a time on this server. Refusals come back as data; the route turns them into 400 and 409. */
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

  // Taken before the first await, so two requests can never both get past the check above.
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
    // Only the cause goes into `error`; the panel adds the words around it, including that Stoa
    // does not roll back (contract R13). Nothing here attempts a rollback.
    if (status === "broken") result.error = after.error ?? "does not start";
    if (status === "failed") {
      const failure = run.failure ?? "the updater failed";
      const last = textLines(output).pop();
      result.error = last ? `${failure} (${last.slice(0, MAX_LINE)})` : failure;
    }
    return { kind: "done", result };
  } finally {
    state.__stoaAgentUpdate = undefined;
  }
}
```

Why it is written this way:

- **Order of refusals:**
  1. no updater (400);
  2. busy (409), checked before `resolveBinary` spawns `where`;
  3. not installed (400).

  All three run before the first `await`, so checking and taking the lock form one synchronous step. The `finally` always releases the lock, even when a runner throws (test S20).

- **The live-session check comes before any probe.** A skipped agent runs nothing, not even `--version` (contract D27: skip on every OS). When the lookup fails, the update fails closed (reading 5).
- **The binary is looked up again before the second probe.** An updater can move or replace it. If it is gone, the result is `broken` with `not found on PATH`.
- **`exitOk` is true only when the updater exited 0 inside the timeout.** A run that changed the version is `updated` even if its exit was not clean, as the frozen rule says.
- **`error`:**
  - `broken`: the second probe's failure (`exit 0xC0000005`, `timed out after 15 s`, `not found on PATH`).
  - `failed`: the updater's failure plus its last output line, at most 200 characters.
  - Neither text ends with a full stop (readings 6 and 7).

### 3. `app/api/agents/route.ts`

```ts
import { NextResponse, type NextRequest } from "next/server";
import { listAgents } from "@/lib/agent-updates-server";
import { requireAdmin } from "@/lib/api-security";

// GET /api/agents - every agent CLI with its version (AgentsPayload).
// Admin only: installed CLIs and versions are reconnaissance on a shared instance, the reason
// /api/readiness is gated too. No localhost gate (contract D27): an admin can already type into
// terminals. Each call starts every installed CLI once, so the panel fetches this only while it
// is open, and concurrent calls share one round.
export async function GET(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  return NextResponse.json(await listAgents());
}
```

Anchors:

- `app/api/readiness/route.ts:10-13` is the recon reasoning. The readiness route also calls `requireLocalhost` (`:18-19`); this route does not (D27).
- `server.ts:248-254` already refuses an observer's non-GET requests.

Export only `GET`. Next type-checks a route module's exports at build time, so helpers stay unexported.

### 4. `app/api/agents/update/route.ts`

```ts
import { NextResponse, type NextRequest } from "next/server";
import { isAgentId } from "@/lib/agent-updates";
import { updateAgent } from "@/lib/agent-updates-server";
import { parseJsonBody, requireAdmin } from "@/lib/api-security";
import {
  configuredAllowedOrigins,
  isOriginAllowed,
  readSharedOrigins,
} from "@/lib/auth";

// POST /api/agents/update {"agent": "<AgentId>"} - runs that agent CLI's own updater. Every
// handled outcome (updated, unchanged, failed, broken, skipped) is a 200 with AgentUpdateResult.
// The server's HTTP gate checks only token and scope, and loopback needs no token, so any page
// open in the local browser could POST here as admin. Three checks close that: admin scope; a
// same-origin Origin, with the same allowlist as the terminal WebSocket; and a JSON content type,
// which a cross-site page cannot send without a CORS preflight that this server never grants.
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const allowedOrigins = [
    ...configuredAllowedOrigins(),
    ...readSharedOrigins(),
  ];
  const origin = request.headers.get("origin");
  if (!isOriginAllowed(origin, request.headers.get("host"), allowedOrigins)) {
    return NextResponse.json(
      { error: "cross-origin request refused" },
      { status: 403 }
    );
  }
  const mediaType = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return NextResponse.json(
      { error: "Content-Type must be application/json" },
      { status: 415 }
    );
  }

  const body = await parseJsonBody<{ agent?: unknown } | null>(request);
  if (!body.ok) return body.response;
  const agent = body.data?.agent;
  if (!isAgentId(agent))
    return NextResponse.json({ error: "unknown agent" }, { status: 400 });

  const outcome = await updateAgent(agent);
  if (outcome.kind === "refused") {
    // JSON drops `running: undefined`, so only a 409 carries it.
    return NextResponse.json(
      { error: outcome.error, running: outcome.running },
      { status: outcome.status }
    );
  }
  return NextResponse.json(outcome.result);
}
```

Anchors:

- The HTTP gate: `server.ts:200-283`. It is skipped entirely when no token is configured (`:223`).
- The WebSocket allowlist this route copies: `server.ts:319`.
- The snippet comes from the map (section 8, "The same-origin check"). A `stoa share` tunnel origin passes, so anything that can open a terminal can also call this route (map 7, "Security").
- `isAgentId` accepts only the table's own keys. The id is the only request input, and it never reaches a command line: the argv is the table's static words.

Export only `POST`.

### 5. Test harnesses

All three files run in the unit project's default node environment (`vitest.config.ts:23`). Do not add an environment comment.

**`test/agent-updates.test.ts`** (no mocks):

```ts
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

// Control characters come from String.fromCharCode (contract 0 rule 10).
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const BS = String.fromCharCode(8);
const CR = String.fromCharCode(13);
const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);
```

**`test/agent-updates-server.test.ts`.** It mocks the session backend and the database, the same way `test/sensitive-read-route-security.test.ts:51-61` mocks `@/lib/db`. `lib/startup-commands.ts` imports `./api-security`, which imports `./db`; the mock covers that relative import too, because both resolve to the same file.

```ts
import { readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<string[]> => []),
  rows: [] as unknown[],
}));
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ list: mocks.list }),
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: { getAllSessions: () => ({ all: () => mocks.rows }) },
}));

import { PROVIDER_IDS, getProviderDefinition } from "@/lib/providers/registry";
import {
  listAgents,
  liveSessionsByAgent,
  runCommand,
  updateAgent,
  type AgentUpdateDeps,
  type RunFn,
  type RunResult,
} from "@/lib/agent-updates-server";

beforeEach(() => {
  mocks.list.mockReset();
  mocks.list.mockResolvedValue([]);
  mocks.rows = [];
});

const ESC = String.fromCharCode(27);
const NL = String.fromCharCode(10);

type Call = { file: string; args: string[]; timeoutMs: number };
function fakeRun(answer: (call: Call) => RunResult | Promise<RunResult>) {
  const calls: Call[] = [];
  const run: RunFn = async (file, args, timeoutMs) => {
    const call = { file, args, timeoutMs };
    calls.push(call);
    return answer(call);
  };
  return { run, calls };
}
const ok = (stdout: string): RunResult => ({
  code: 0,
  stdout,
  stderr: "",
  failure: null,
});
const fail = (
  code: number | null,
  failure: string,
  stdout = "",
  stderr = ""
): RunResult => ({
  code,
  stdout,
  stderr,
  failure,
});
// Version probes answer from `versions` in order; any other call is the updater.
function scripted(
  versions: RunResult[],
  updater: RunResult | (() => Promise<RunResult>)
) {
  const queue = [...versions];
  return fakeRun((call) =>
    call.args.includes("--version")
      ? (queue.shift() ?? ok(""))
      : typeof updater === "function"
        ? updater()
        : updater
  );
}
const deps = (
  over: Partial<AgentUpdateDeps> = {}
): Partial<AgentUpdateDeps> => ({
  run: fakeRun(() => ok("")).run,
  resolve: () => null,
  onWindows: false,
  liveSessions: async () => ({}),
  ...over,
});
// Windows paths are written with forward slashes: resolveStartupSpawn only looks at the extension.
const WIN = {
  claude: "C:/Users/me/AppData/Roaming/npm/claude.cmd",
  kimi: "C:/Users/me/.kimi-code/bin/kimi.exe",
  hermes: "C:/Users/me/AppData/Local/hermes/bin/hermes.exe",
};
// A UUID in the managed {provider}-{uuid} shape.
const U = (n: number) => `${n}0000000-0000-4000-8000-00000000000${n}`;
```

Rules for this file:

- Every fake settles. A gate is always released in a `finally`, so no test leaves the shared list round or the lock behind on `globalThis`.
- Assert a cmd.exe file as `call.file.toLowerCase()` matching `/cmd[.]exe$/`. It is `process.env.ComSpec` on Windows CI and `cmd.exe` elsewhere (as `test/startup-commands.test.ts:27-37` does).

**`test/agents-route.test.ts`** mocks the server module, the database (pulled in by `lib/api-security.ts`) and the shared-origins file. It builds requests the way `test/sensitive-read-route-security.test.ts:71-78` does.

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  updateAgent: vi.fn(),
  sharedOrigins: [] as string[],
}));
vi.mock("@/lib/agent-updates-server", () => ({
  listAgents: mocks.listAgents,
  updateAgent: mocks.updateAgent,
}));
vi.mock("@/lib/db", () => ({ getDb: () => ({}), queries: {} }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  readSharedOrigins: () => mocks.sharedOrigins,
}));

import { GET as getAgents } from "@/app/api/agents/route";
import { POST as postUpdate } from "@/app/api/agents/update/route";

const PAYLOAD = { agents: [], running: null };
const BROKEN = {
  agent: "codex",
  status: "broken",
  before: "0.144.0",
  after: null,
  exitCode: 0,
  error: "exit 0xC0000005",
  output: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listAgents.mockResolvedValue(PAYLOAD);
  mocks.updateAgent.mockResolvedValue({ kind: "done", result: BROKEN });
  mocks.sharedOrigins = [];
  vi.stubEnv("STOA_ALLOWED_ORIGINS", "");
});
afterEach(() => vi.unstubAllEnvs());

function get(scope: "admin" | "observer"): NextRequest {
  return new NextRequest("http://localhost:3011/api/agents", {
    headers: { host: "localhost:3011", "x-stoa-scope": scope },
  });
}
/** A same-origin admin JSON POST; `over` changes headers, and null removes one. */
function post(
  body: string,
  over: Record<string, string | null> = {}
): NextRequest {
  const all: Record<string, string | null> = {
    host: "localhost:3011",
    "x-stoa-scope": "admin",
    origin: "http://localhost:3011",
    "content-type": "application/json",
    ...over,
  };
  const headers = Object.fromEntries(
    Object.entries(all).filter(
      (entry): entry is [string, string] => entry[1] !== null
    )
  );
  return new NextRequest("http://localhost:3011/api/agents/update", {
    method: "POST",
    headers,
    body,
  });
}
const codex = JSON.stringify({ agent: "codex" });
```

A string body with no `content-type` header goes out as `text/plain;charset=UTF-8`. Node's `Request` adds that, which is why test R7 expects 415 when the header is removed.

## Must-keep behaviours

Nothing that exists changes. What the new code must keep (AGENTS.md, contract D27, the map's sections 5 and 7):

| Behaviour                                                                                                          | Where it comes from                                                                       | Test                       |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | -------------------------- |
| Every spawn is `execFile` with an argv array, no shell, and `windowsHide: true` in the call's own options          | AGENTS.md "Cross-platform"; R15; `test/windows-hide-coverage.test.ts:114-144`, `:151-162` | S28, windows-hide-coverage |
| Windows `.cmd` shims go through `cmd.exe /c`; `.exe` and POSIX binaries run directly                               | R15; `lib/startup-commands.ts:48-60`; map fact 4                                          | S3, S12                    |
| An agent is found by its binary name, not its id (Prime is `prime-agent`)                                          | `lib/providers/registry.ts:248`; map fact 2                                               | S2                         |
| The agent list comes from the registry; there is no new agent list                                                 | map 7 "Agent lists that already drift"                                                    | U1, S1                     |
| Observers see no versions and run nothing                                                                          | `app/api/readiness/route.ts:10-13`; `server.ts:248-254`; contract 3.7 routes              | R1, R3                     |
| A cross-site page cannot start an update                                                                           | D27; R14; map fact 7                                                                      | R4, R7                     |
| An agent with a live Stoa session is skipped and nothing runs for it; when sessions cannot be listed, nothing runs | D27; map 7 "Live sessions and running processes"                                          | S9, S10                    |
| One update at a time on the server; the agent being updated is never started by the list                           | map 7 "Live sessions" and "Runtime"                                                       | S19                        |
| Manual only: no timer, no scheduler, no retry, no rollback                                                         | D27; R13                                                                                  | S15, acceptance 7          |
| Updater output is cleaned text; the panel renders it as text                                                       | map 7 "Runtime"                                                                           | U9, S18                    |
| macOS and Linux keep the untouched tmux path; no session or terminal logic outside `getSessionBackend()`           | AGENTS.md                                                                                 | acceptance 4               |

## Tests

Each numbered line below is one `it`.

### `test/agent-updates.test.ts`

- **U1** "has one updater entry per provider except shell". The sorted `Object.keys(AGENT_UPDATERS)` equals the sorted `PROVIDER_IDS` without `"shell"`.
- **U2** "uses each CLI's own updater". `AGENT_UPDATERS` `toEqual`:
  ```ts
  { claude: ["update"], codex: ["update"], hermes: ["update", "--yes"], kilo: ["upgrade"],
    kimi: ["upgrade"], prime: ["update"], opencode: ["upgrade"], freehand: null }
  ```
- **U3** "updater words are plain". Every token of every non-null row matches `/^[a-z-]+$/`, so nothing in them means anything to cmd.exe or a shell.
- **U4** "isAgentId accepts the table's keys and nothing else".
  - True for each key of `AGENT_UPDATERS`.
  - False for `"shell"`, `""`, `"toString"`, `"__proto__"`, `"constructor"`, `"Claude"`, `42`, `null`, `undefined`, `{}`, `["claude"]`.
- **U5** "parseAgentVersion reads the real version lines" (map Appendix A):

  | Input                                                                                                                               | Expected                    |
  | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
  | `"2.1.337 (Claude Code)"`                                                                                                           | `"2.1.337"`                 |
  | `"codex-cli 0.144.0"`                                                                                                               | `"0.144.0"`                 |
  | `["Hermes Agent v0.23.1+1.g8c21e8f.dirty (2026.9.24) · stable · local 8c21e8fb75a3", "Install method: git", "Up to date"].join(NL)` | `"0.23.1+1.g8c21e8f.dirty"` |
  | `"7.3.45"`                                                                                                                          | `"7.3.45"`                  |
  | `"0.14.3"`                                                                                                                          | `"0.14.3"`                  |
  | `"0.10.8" + NL`                                                                                                                     | `"0.10.8"`                  |
  | `"opencode v2.5.1"`                                                                                                                 | `"2.5.1"`                   |
  | `` `${ESC}[1;32m1.2.3${ESC}[0m` ``                                                                                                  | `"1.2.3"`                   |

- **U6** "parseAgentVersion returns null without an x.y.z". The inputs `""`, `"version 1.2"`, `"codex-cli"` and `"Error: spawn EINVAL"` all give `null`.
- **U7** "classifyUpdate follows the contract rule". Each row is (beforeVersion, afterVersion, afterStarts, exitOk) followed by the expected status:

  | before    | after     | starts | exitOk | Status    |
  | --------- | --------- | ------ | ------ | --------- |
  | `"1.0.0"` | `"1.1.0"` | true   | true   | updated   |
  | `"1.0.0"` | `"1.1.0"` | true   | false  | updated   |
  | `"1.0.0"` | `"1.0.0"` | true   | true   | unchanged |
  | `"1.0.0"` | `"1.0.0"` | true   | false  | failed    |
  | `"1.0.0"` | null      | true   | true   | unchanged |
  | `"1.0.0"` | null      | true   | false  | failed    |
  | null      | `"1.0.0"` | true   | true   | updated   |
  | `"1.0.0"` | `"1.1.0"` | false  | true   | broken    |
  | null      | null      | false  | false  | broken    |

- **U8** "formatExitCode prints Windows crash codes in hex":

  | Input         | Expected       |
  | ------------- | -------------- |
  | `1`           | `"1"`          |
  | `0`           | `"0"`          |
  | `255`         | `"255"`        |
  | `3221225477`  | `"0xC0000005"` |
  | `-1073741819` | `"0xC0000005"` |
  | `2147483648`  | `"0x80000000"` |
  | `null`        | `"unknown"`    |

- **U9** "cleanOutput removes escape sequences and control characters":

  | Input                                                                                         | Expected                     |
  | --------------------------------------------------------------------------------------------- | ---------------------------- |
  | `` `${ESC}[32mOK${ESC}[0m done` ``                                                            | `"OK done"`                  |
  | `` `${ESC}]0;title${BEL}text` ``                                                              | `"text"`                     |
  | `` `${ESC}]8;;https://example.com${ESC}${BACKSLASH}link${ESC}]8;;${ESC}${BACKSLASH} after` `` | `"link after"`               |
  | `` `${ESC}(Bplain` ``                                                                         | `"plain"`                    |
  | `` `a${CR}${NL}b${CR}c${BS}d${BEL}e` ``                                                       | `["a", "b", "cde"].join(NL)` |
  | `` `  ${NL}  padded  ${NL}  ` ``                                                              | `"padded"`                   |

- **U10** "cleanOutput keeps the tail".
  - `cleanOutput("abcdefghij", 4)` is `"…ghij"`.
  - `cleanOutput("abc", 3)` is `"abc"`.
  - `cleanOutput("x".repeat(9003))` has length 4001 and starts with `"…"`.
  - `cleanOutput("")` is `""`.
- **U11** "stays client-safe". Read `lib/agent-updates.ts` from `join(process.cwd(), "lib", "agent-updates.ts")`.
  - Its `from "..."` specifiers, collected with `/from "([^"]+)"/g` and sorted, are exactly `["@/lib/path-display", "@/lib/providers/registry"]`.
  - The text contains `import type { ProviderId } from "@/lib/providers/registry";`.

### `test/agent-updates-server.test.ts`

`describe("listAgents")`:

- **S1** "lists every agent except shell, in registry order, and runs nothing when none is installed".
  - With `deps()`, `running` is `null`.
  - The ids equal `PROVIDER_IDS` without `"shell"`, in order.
  - Each entry equals `{ id, name: def.name, cli: def.cli, installed: false, version: null, starts: null, versionError: null, canUpdate: id !== "freehand", liveSessions: [] }`, where `def` is `getProviderDefinition(id)`.
  - The runner was never called.
- **S2** "looks Prime up as prime-agent". `resolve` records its argument and answers only `"prime-agent"`, with `"/home/me/.local/bin/prime-agent"`; the run answers `ok("0.10.8")`.
  - The recorded names include `"prime-agent"` and not `"prime"`.
  - The only call is `{ file: "/home/me/.local/bin/prime-agent", args: ["--version"], timeoutMs: 15000 }`.
  - Prime's entry matches `{ cli: "prime-agent", installed: true, version: "0.10.8", starts: true }`.
- **S3** "routes Windows .cmd shims through cmd.exe and runs .exe and POSIX binaries directly".
  - With `onWindows: true` and `resolve` answering from `WIN` for claude and kimi:
    - claude's call has a cmd.exe file and args `["/c", WIN.claude, "--version"]`;
    - kimi's call is `{ file: WIN.kimi, args: ["--version"] }`;
    - every call's `timeoutMs` is 15000.
  - With `onWindows: false` and claude at `/usr/local/bin/claude`, the only call is `{ file: "/usr/local/bin/claude", args: ["--version"], timeoutMs: 15000 }`.
- **S4** "reports the version, a crash as does-not-start, and unreadable output as starts". Claude, kimi and codex are installed under `/usr/local/bin/`. The run answers by file:
  - claude `ok("2.1.337 (Claude Code)")` matches `{ installed: true, version: "2.1.337", starts: true, versionError: null }`;
  - kimi `fail(3221225477, "exit 0xC0000005")` matches `{ installed: true, version: null, starts: false, versionError: "exit 0xC0000005" }`;
  - codex `ok("codex-cli (unknown build)")` matches `{ installed: true, version: null, starts: true, versionError: null }`.
- **S5** "shows live sessions, and a failing lookup still lists every agent".
  - With `liveSessions: async () => ({ codex: ["api-fix"] })`, codex's `liveSessions` is `["api-fix"]` and every other agent's is `[]`.
  - With a `liveSessions` that rejects with `new Error("pty host unreachable")`, the call still resolves, and every `liveSessions` is `[]`.
- **S6** "concurrent calls share one round". Claude and codex are installed.
  - `const first = listAgents(d); const second = listAgents(d);` gives `second` `toBe` `first`.
  - After `await first` there were 2 calls.
  - A later `await listAgents(d)` makes the count 4 (a new round).

`describe("updateAgent")`:

- **S7** "refuses an agent with no updater". `updateAgent("freehand", deps({ run, resolve: () => "/usr/local/bin/freehand" }))` equals `{ kind: "refused", status: 400, error: "FreeHand has no updater that Stoa knows of" }`. No calls.
- **S8** "refuses an agent that is not installed". `updateAgent("prime", deps({ run }))` equals `{ kind: "refused", status: 400, error: "Prime Agent is not installed: prime-agent is not on Stoa's PATH" }`. No calls.
- **S9** "skips an agent with live sessions and runs nothing".
  - Setup: kimi installed; `liveSessions: async () => ({ kimi: ["api-fix", "docs"] })`.
  - The outcome equals `{ kind: "done", result: { agent: "kimi", status: "skipped", before: null, after: null, liveSessions: ["api-fix", "docs"], exitCode: null, output: "" } }`.
  - Zero calls, not even `--version`.
- **S10** "fails closed when live sessions cannot be listed".
  - Setup: kimi installed; `liveSessions` rejects with `new Error("pty host unreachable")`.
  - The outcome matches `{ kind: "done", result: { agent: "kimi", status: "failed", before: null, after: null, exitCode: null, output: "" } }`.
  - Its `error` is exactly `could not check for live sessions, so nothing was run (pty host unreachable)`.
  - Zero calls.
- **S11** "runs version, updater, version, with the right timeouts". Codex is at `/usr/local/bin/codex`; `scripted([ok("codex-cli 0.144.0"), ok("codex-cli 0.145.0")], ok("installed 0.145.0"))`.
  - The calls' `[args, timeoutMs]` are `[[["--version"], 15000], [["update"], 600000], [["--version"], 15000]]`.
  - The outcome equals `{ kind: "done", result: { agent: "codex", status: "updated", before: "0.144.0", after: "0.145.0", exitCode: 0, output: "installed 0.145.0" } }`, with no `error`.
- **S12** "routes the updater like the probe".
  - Claude at `WIN.claude` with `onWindows: true`: the second call has a cmd.exe file and args `["/c", WIN.claude, "update"]`.
  - Hermes at `WIN.hermes`: the second call is `{ file: WIN.hermes, args: ["update", "--yes"], timeoutMs: 600000 }`.
- **S13** "unchanged when the version stays". Kilo; versions `ok("7.3.45")` twice; the updater `ok("Already up to date")`. The result equals `{ agent: "kilo", status: "unchanged", before: "7.3.45", after: "7.3.45", exitCode: 0, output: "Already up to date" }`.
- **S14** "failed with the exit code and the updater's last line". Kimi; versions `ok("0.14.3")` twice; the updater `fail(1, "exit 1", "Downloading 0.15.0", "Error: EBUSY: resource busy or locked")`. The result equals:
  ```ts
  { agent: "kimi", status: "failed", before: "0.14.3", after: "0.14.3", exitCode: 1,
    error: "exit 1 (Error: EBUSY: resource busy or locked)",
    output: ["Downloading 0.15.0", "Error: EBUSY: resource busy or locked"].join(NL) }
  ```
- **S15** "broken when the new version does not start; nothing more runs". Prime; versions `ok("0.10.8")` then `fail(3221225477, "exit 0xC0000005")`; the updater `ok("installed")`.
  - The result equals `{ agent: "prime", status: "broken", before: "0.10.8", after: null, exitCode: 0, error: "exit 0xC0000005", output: "installed" }`.
  - Exactly 3 calls: no rollback and no retry.
- **S16** "broken when the binary is gone after the update". `resolve` answers `/usr/local/bin/opencode` on its first call and null after that; versions `ok("opencode v2.5.1")`; the updater `ok("")`.
  - The result matches `{ status: "broken", before: "2.5.1", after: null, error: "not found on PATH" }`.
  - Exactly 2 calls.
- **S17** "looks the binary up again before the second probe". `resolve` answers `/old/bin/codex` first and `/new/bin/codex` after that. The third call's file is `/new/bin/codex`.
- **S18** "cleans the updater's output". The updater `ok(`${ESC}[32mdone${ESC}[0m`)` gives `output` `"done"`.
- **S19** "one update at a time, and the list leaves the running one alone".
  - Setup: start `const first = updateAgent("codex", d)`. `d` has codex installed and a `scripted` updater that waits on a gate. Then, inside `try { ... } finally { release(); }`:
    - `await updateAgent("kimi", deps({ resolve: () => "/usr/local/bin/kimi" }))` matches `{ kind: "refused", status: 409, running: "codex" }`, and its `error` contains `already updating`.
    - `await listAgents(...)` with its own fake run and every binary resolvable gives `running: "codex"`. Codex's entry matches `{ installed: true, version: null, starts: null, versionError: null }`, and that fake run never received the codex binary.
  - After the release, `await first` matches `{ kind: "done" }`. A new `updateAgent("kimi", ...)` then matches `{ kind: "done" }`.
- **S20** "a runner that throws still releases the lock". The updater call rejects with `new Error("boom")`. `await expect(updateAgent("codex", d)).rejects.toThrow("boom")`; then `updateAgent("kimi", ...)` resolves to `{ kind: "done", ... }`, not 409.

`describe("liveSessionsByAgent")`:

- **S21** "joins live keys to session rows". It covers renamed sessions, supervisors, unknown agent types and orphan keys:
  ```ts
  mocks.rows = [
    {
      id: U(1),
      name: "api-fix",
      tmux_name: `claude-${U(1)}`,
      agent_type: "claude",
      session_role: null,
    },
    {
      id: U(2),
      name: "Docs Pass",
      tmux_name: "docs-pass",
      agent_type: "codex",
      session_role: null,
    }, // renamed
    {
      id: U(3),
      name: "supervisor",
      tmux_name: null,
      agent_type: "kimi",
      session_role: "fleet_supervisor",
    },
    {
      id: U(4),
      name: "stopped one",
      tmux_name: `hermes-${U(4)}`,
      agent_type: "hermes",
      session_role: null,
    },
    {
      id: U(5),
      name: "a terminal",
      tmux_name: `shell-${U(5)}`,
      agent_type: "shell",
      session_role: null,
    },
    {
      id: U(6),
      name: "old provider",
      tmux_name: `retired-${U(6)}`,
      agent_type: "retired-agent",
      session_role: null,
    },
  ];
  mocks.list.mockResolvedValue([
    `claude-${U(1)}`,
    "docs-pass",
    `kimi-${U(3)}`,
    `shell-${U(5)}`,
    `retired-${U(6)}`,
    `opencode-${U(7)}`,
    "my-own-tmux",
    `shell-${U(8)}`,
  ]);
  ```
  The result equals `{ claude: ["api-fix", "old provider"], codex: ["Docs Pass"], kimi: ["supervisor"], opencode: [`opencode-${U(7)}`] }`. That proves:
  - a renamed key and a key computed from a null `tmux_name` are found;
  - the supervisor counts;
  - an unknown `agent_type` counts under claude;
  - an orphan managed key counts under its key;
  - the dead row, the terminal session, a foreign tmux name and an orphan shell key do not count.
- **S22** "rejects when the backend cannot list". With `mocks.list.mockRejectedValue(new Error("pty host unreachable"))`, `liveSessionsByAgent()` rejects with that message.

`describe("runCommand")`: these tests start real processes, but only `process.execPath`, never an agent.

- **S23** "ends stdin, so a waiting program reads end of input". `runCommand(process.execPath, ["-e", "process.stdin.on('end', () => process.stdout.write('eof')); process.stdin.resume()"], 10000)` matches `{ code: 0, stdout: "eof", failure: null }`.
- **S24** "reports a non-zero exit". `["-e", "process.exit(3)"]` matches `{ code: 3, failure: "exit 3" }`.
- **S25** "reports a timeout". `["-e", "setTimeout(() => {}, 20000)"]` with a 300 ms timeout gives `code` null and `failure` `"timed out after 0.3 s"`.
- **S26** "reports a missing program". `runCommand(join(tmpdir(), "stoa-no-such-program"), [], 10000)` matches `{ code: null, failure: "ENOENT" }`.
- **S27** `it.skipIf(process.platform === "win32")` "reports a signal". `["-e", "process.kill(process.pid, 'SIGKILL')"]` matches `{ code: null, failure: "killed by SIGKILL" }`.

Source:

- **S28** "spawns with an argv array only". Read `lib/agent-updates-server.ts`. Its text:
  - contains `windowsHide: true`;
  - does not contain `shell:` or `execSync`;
  - contains `execFile(` exactly once (`text.split("execFile(").length` is 2).

### `test/agents-route.test.ts`

- **R1** "GET is admin-only and lists nothing for an observer". `getAgents(get("observer"))` gives 403 with body `{ error: "admin token required" }`; `listAgents` was not called.
- **R2** "GET returns the list for an admin". 200, the body equals `PAYLOAD`, and `listAgents` was called once with no arguments.
- **R3** "an observer's POST is refused first". `post(codex, { "x-stoa-scope": "observer", origin: "https://evil.example", "content-type": "text/plain" })` gives 403 `{ error: "admin token required" }`; `updateAgent` was not called.
- **R4** "a cross-site or opaque Origin is refused". `origin: "https://evil.example"` gives 403 `{ error: "cross-origin request refused" }`, and so does `origin: "null"`. `updateAgent` was not called.
- **R5** "a same-origin request, or one with no Origin, runs the update".
  - `post(codex)` gives 200, and `updateAgent` was called once with `"codex"`.
  - `post(codex, { origin: null })` gives 200. Non-browser clients send no Origin; the token gate still covers them.
- **R6** "a stoa share origin and an STOA_ALLOWED_ORIGINS origin are accepted". Each gives 200:
  - `mocks.sharedOrigins = ["https://tunnel.example"]` with that origin;
  - `vi.stubEnv("STOA_ALLOWED_ORIGINS", "https://stoa.example.org")` with that origin.
- **R7** "a body that is not declared JSON gets 415". Each case gives 415 `{ error: "Content-Type must be application/json" }`, and `updateAgent` was not called:
  - `"content-type": "text/plain"`;
  - `"application/x-www-form-urlencoded"`;
  - `"content-type": null` (sent as text/plain).
- **R8** "JSON with parameters or in capitals is accepted". `"application/json; charset=utf-8"` and `"Application/JSON"` each give 200.
- **R9** "a body that does not parse is a 400". `post("{")` gives 400 `{ error: "Invalid JSON body" }`.
- **R10** "an unknown agent is a 400 and runs nothing". Each of these bodies gives 400 `{ error: "unknown agent" }`, and `updateAgent` was never called:
  - `{"agent":"shell"}`, `{"agent":"nope"}`, `{"agent":"__proto__"}`, `{"agent":42}`, `{}`, `null`, `[]` and `"codex"`;
  - each is built with `JSON.stringify`.
- **R11** "every handled outcome is a 200 with the result". The default mock (a `broken` result) gives 200, and the body equals `BROKEN`.
- **R12** "refusals keep their status, and only 409 names the running agent".
  - `{ kind: "refused", status: 409, error: "Codex is already updating", running: "codex" }` gives 409 with body `{ error: "Codex is already updating", running: "codex" }`.
  - `{ kind: "refused", status: 400, error: "FreeHand has no updater that Stoa knows of" }` gives 400. `Object.keys(body)` is `["error"]`.

No existing test file changes. The two suites that walk source directories (`test/windows-hide-coverage.test.ts` and `test/internal-session-worktrees-route.test.ts`) need nothing from you beyond acceptance 6.

## Acceptance

1. Step 0 holds: the base contains `24ae15a` and the registry has no cline.
2. `tsc --noEmit` exits 0 in your worktree. Test files are type-checked too.
3. The three new test files pass, and so does `test/windows-hide-coverage.test.ts`. Then run the whole unit project once (`vitest.cmd run --project unit`, contract 0 rule 8). Run it from PowerShell with an upper-case drive letter: from Git Bash's lower-case `c:/` working directory, vitest fails every suite (map 7, "Repo process").
4. `git diff --stat` against the base shows exactly the seven new files.
   - `git diff --numstat` shows numbers for all seven. A `-` would mean a control byte made git treat the file as binary.
   - Prettier is clean on the seven files. Format only them, never the whole repo.
5. `lib/agent-updates.ts` exports exactly the eleven names of contract 3.7 and imports only `@/lib/providers/registry` (type only) and `@/lib/path-display` (U11).
6. `lib/agent-updates-server.ts`:
   - has one `execFile(` call, with `windowsHide: true` in its options literal;
   - contains no `shell:`, `execSync`, `spawn(`, `setInterval` or `setTimeout`;
   - is imported only by `app/api/agents/route.ts`, `app/api/agents/update/route.ts` and tests. Check with `git grep -n agent-updates-server`.
7. Nothing runs by itself: no timer, no interval, no scheduler, no retry, and no rollback command anywhere in the seven files.
8. The route files export only `GET` and only `POST` respectively. Neither route is added to `lib/api-manifest.ts`.
9. `git grep -n -i cline` over the seven files prints nothing.
10. No agent CLI or updater was started while building; the real processes in the tests are only `process.execPath`.

For the integrator, after contract 5.3. These steps are proposed; the contract's smoke list has no Agents steps:

- a. As admin, `GET /api/agents` lists every agent with versions, and installed CLIs show `starts: true`.
- b. Checks that never start an update. Both run from a terminal on the Stoa machine, where loopback is trusted:
  - `curl -i -X POST -H "Origin: https://example.com" -H "Content-Type: application/json" --data '{"agent":"codex"}' http://localhost:3011/api/agents/update` answers 403;
  - the same command without the Origin header and with `-H "Content-Type: text/plain"` answers 415.

  Never send a valid request from curl unless you mean to update that agent.

- c. One real update, of an agent the user picks.

## Risks

| #   | Risk                                                                                                                                                                                                                                                                                                                                                          | Mitigation                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | The base still has the cline provider, so `AGENT_UPDATERS` cannot type-check.                                                                                                                                                                                                                                                                                 | Step 0: stop and report under `asks`.                                                                                                                                                                                                                                             |
| A2  | No updater was ever run (contract 8, map Appendix B). Four known unknowns: `claude update` on an npm install may only print how to update; kilo and opencode may ask how they were installed; `prime-agent update` downloads and runs an `install.sh` and may need `sh` on Windows; `hermes update` stashes and re-applies local changes in its git checkout. | Every outcome is reported as it is: unchanged, or failed with the last line, and the full output is one click away in the panel. stdin is ended, so nothing waits on a question. Nothing is retried. The first real runs happen at integration smoke step c, one agent at a time. |
| A3  | A process outside Stoa sessions holds the binary: a daemon, VS Code's bundled CLIs, or a CLI started in a plain terminal (map fact 9).                                                                                                                                                                                                                        | The live-session check cannot see these. The updater's own error (EBUSY and the like) becomes the result's `error`.                                                                                                                                                               |
| A4  | After 10 minutes only the direct child is killed. Through `cmd.exe` the real updater keeps running while the lock is already released; for a direct `.exe` (hermes, kimi) the kill can stop an install halfway.                                                                                                                                               | Reported as failed with `timed out after 600 s`. The second probe reports what is true, which may be broken. There is no tree-kill by design (map 7). A second update of the same CLI soon after may collide, and its own error then shows it.                                    |
| A5  | A session can start while an update runs. A list round that began just before an update can probe the same CLI for a few seconds (only with two clients).                                                                                                                                                                                                     | Accepted (map 7). The effect is cosmetic, or an EBUSY failure that is shown as it is.                                                                                                                                                                                             |
| A6  | DNS rebinding: an attacker's domain that resolves to 127.0.0.1 passes both the Origin check and the token-free loopback gate.                                                                                                                                                                                                                                 | This predates the panel and affects every route (map 7, "Security"). Not fixed here.                                                                                                                                                                                              |
| A7  | A tunnel or proxy cuts a POST that is held for minutes.                                                                                                                                                                                                                                                                                                       | The update still finishes on the server. The panel says the connection was lost, and Refresh shows the truth (agents-ui A2).                                                                                                                                                      |
| A8  | `resolveBinary` is synchronous: each list blocks the event loop for up to eight `where` or `which` spawns (not measured), and each update for two.                                                                                                                                                                                                            | It happens only on open, Refresh or Update, never on a poll. Concurrent lists share one round.                                                                                                                                                                                    |
| A9  | `freehand --version` was never observed (not installed on the mapping PC; no native Windows build).                                                                                                                                                                                                                                                           | stdin is closed and the probe stops after 15 s. The row then says it does not start, and why.                                                                                                                                                                                     |
| A10 | The CLIs' own auto-updaters change versions outside Stoa (map 7).                                                                                                                                                                                                                                                                                             | Out of scope. The panel shows what is installed when it reads.                                                                                                                                                                                                                    |
| A11 | A leftover session row whose `agent_type` is no longer a provider counts under Claude Code.                                                                                                                                                                                                                                                                   | At worst a false skip, never a false update. Launches use the same fallback (`lib/providers.ts:708-710`).                                                                                                                                                                         |
| A12 | A cross-site page can make the browser send `GET /api/agents`. It cannot read the answer, but each request starts the installed CLIs once.                                                                                                                                                                                                                    | Rounds are shared, so at most one runs at a time, and `--version` changes nothing. The contract gates GET on admin scope only.                                                                                                                                                    |
| A13 | The runCommand tests depend on real process timing.                                                                                                                                                                                                                                                                                                           | Wide margins: a 300 ms timeout against a 20 s sleeper, and 10 s for everything else. No agent binary is involved.                                                                                                                                                                 |
| A14 | The `lib/providers/registry.ts` line numbers move if the registry changes.                                                                                                                                                                                                                                                                                    | Find the anchors by name (`PROVIDER_IDS`, `backendKeyForSession`, ...).                                                                                                                                                                                                           |
