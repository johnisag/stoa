# Stream `agents-ui`: Agents panel

Read first: `contract.md` sections 0 (rules 2, 3, 4, 7, 8, 9, 10, 11), 1 (D21, D27), 2.1, 2.3 (the two paragraphs after R-DEFER, on focus after a dialog closes), 3.1 (last row), 3.5 (`LocalDialogId`, `LOCAL_DIALOGS`, `LocalDialogHost`, the `agents` menu row, the `open-agents` command), 3.7, 4 (your row and "Files no stream may touch"), 5.3, 7 (R3, R12, R13, R14). Map: `maps/agents.md` (facts 1, 7 and 9; section 5; section 7 "Runtime" and "Security"; section 8 "Wire contract"; Appendix A for realistic versions). How the dialog gets mounted: `streams/menu.md` steps 4, 5 and 10.

Today no screen shows an agent CLI's version or updates one (agents map fact 1). You build the panel behind Settings & tools > Agents: one row per installed agent CLI with its version and an Update button; the result of each update in plain words (before and after versions, the error text, and "does not start" when the new build will not run); and Update all, one agent at a time. The server half (stream `agents-api`) runs the updaters and re-runs `--version`; you only call its two routes. All four of your files are new. Nothing imports them until integration registers the dialog with one line (contract 5.3).

## Files you own

| File                                 | State |
| ------------------------------------ | ----- |
| `data/agents/types.ts`               | N     |
| `data/agents/queries.ts`             | N     |
| `components/Agents/AgentsDialog.tsx` | N     |
| `test/agents-dialog.test.tsx`        | N     |

None of these paths exists on `main` (`24ae15a`, the contract's baseline; checked with `git cat-file -e`).

## Do not touch

Every existing file. In particular:

- `components/nav/local-dialogs.tsx`, `components/nav/SettingsMenu.tsx`, `components/nav/settings-menu.ts`, `components/QuickSwitcher.tsx`, `lib/quick-switcher-commands.ts` (stream menu). Integration registers your dialog there (contract 5.3 step 1); the menu item and the palette command then appear by themselves.
- `components/StoaGuide.tsx` (stream calm). The guide line is integration step 5.3/3.
- `lib/agent-updates.ts`, `lib/agent-updates-server.ts`, `app/api/agents/**` (stream agents-api). They do not exist in your worktree. Do not import them; not even `import type`.
- `app/page.tsx`, `components/views/*`, `components/views/types.ts`. No `onShowAgents` prop: the dialog's state lives in the host (contract D21).
- `components/nav/fleet-nav.tsx`. Agents is not a `FLEET_NAV` entry (adding one breaks two tests, agents map fact 12).
- `components/ui/*`, `hooks/*`, `data/*` other than `data/agents/`, `lib/providers/*`, `lib/readiness.ts`, `lib/readiness-server.ts`, `components/OnboardingChecklist.tsx`, `lib/platform.ts`, `lib/api-security.ts`, `scripts/*`, `security/*`, `package.json`, `package-lock.json`.
- The shared `node_modules` (contract R12): no install, no build. Never run an agent CLI or its updater while building this stream: the tests fake `fetch`.

## What you provide (frozen)

Contract 3.7, verbatim:

> `data/agents/types.ts` (agents-ui) holds exactly five names and nothing else. `AgentId` is declared with a type-only import, `import type { ProviderId } from "@/lib/providers/registry"; export type AgentId = Exclude<ProviderId, "shell">;` (the registry imports nothing and client components already import it). `AgentInfo`, `AgentsPayload`, `AgentUpdateStatus`, `AgentUpdateResult` are copied field for field. Anything else the panel needs lives in `data/agents/queries.ts`. `components/Agents/AgentsDialog.tsx` exports `AgentsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void })`.

Contract 3.1, verbatim:

| Seam              | Provider                            | Consumer                                         | How both sides compile alone                       |
| ----------------- | ----------------------------------- | ------------------------------------------------ | -------------------------------------------------- |
| Agents wire types | agents-api (`lib/agent-updates.ts`) | agents-ui mirrors them in `data/agents/types.ts` | mirror now, re-export at integration (section 5.3) |

Two rules follow from contract 5.3 step 2, which replaces the whole body of `data/agents/types.ts` with `export type { AgentId, AgentInfo, AgentsPayload, AgentUpdateStatus, AgentUpdateResult } from "@/lib/agent-updates";`:

1. **Exactly five names in `types.ts`.** Anything else you put there disappears at integration and breaks the build. Client-only types (`UpdateOutcome`) and the cache key (`agentKeys`) go in `queries.ts`.
2. **`AgentId` is the real union from the start.** `types.ts` derives it from `ProviderId` with a type-only import, exactly as `lib/agent-updates.ts` does, so the compiler already checks your code against the type the integration swap keeps (`Exclude<ProviderId, "shell">`, eight literals). `lib/providers/registry.ts` imports nothing, and client components already import it, so the import is client-safe. Consequences the compiler enforces: a full `Record<AgentId, T>` needs every key (use `Partial<Record<AgentId, T>>` for per-agent state), a plain `string` is not an `AgentId`, and test fixtures use real provider ids: `claude`, `codex`, `hermes`, `kilo`, `kimi`, `prime`, `opencode`, `freehand`. Never `shell`; `cline` no longer exists on `24ae15a`.

## What you consume (frozen)

Contract 3.7, verbatim (the server's module; you mirror its five types and call its routes, nothing else):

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

> Results: `exitCode` is the updater's exit code, `null` when it never ran or was killed. `error` holds only the cause, one line, no final full stop (for example `exit 0xC0000005`); the panel builds the sentence around it, and for `broken` that sentence says Stoa does not roll back (R13).

> Routes: `GET /api/agents` returns `AgentsPayload` (403 for a non-admin). `POST /api/agents/update` with `{ "agent": "<AgentId>" }` returns `AgentUpdateResult` with HTTP 200 for every handled outcome including skipped, failed and broken; 400 unknown, not installed or not updatable; 400 `{ "error": "Invalid JSON body" }` when the body does not parse; 403 non-admin or cross-origin; 415 when the media type is not `application/json`; 409 `{ error, running }` while another update runs.

> Error bodies are not always JSON: an observer's POST never reaches the route (`server.ts:248-254` answers 403 with the plain-text body `read-only (observer) token`), and a denied request gets 401 with an HTML page (`server.ts:234-238`). The client parses error bodies defensively.

Two more facts about those answers:

- `requireAdmin` answers 403 with JSON `{ error: "admin token required" }` (`lib/api-security.ts:76-79`). So a 403 can be JSON or plain text, and a 401 is HTML: never assume an error body is JSON.
- `formatExitCode` and `cleanOutput` run on the server; the `error` and `output` fields arrive already formatted and cleaned. You import no value from the server module.

Who mounts you, contract 3.5, verbatim (for understanding only; these files do not exist in your worktree):

```ts
export type LocalDialogId = "theme" | "worktrees" | "agents";
```

```tsx
// components/nav/local-dialogs.tsx  (new)
export const LOCAL_DIALOGS: Partial<
  Record<
    LocalDialogId,
    React.ComponentType<{
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }>
  >
>; // { theme: ThemeDialog, worktrees: WorktreesDialog }
export function hasLocalDialog(id: LocalDialogId): boolean;
/** Renders every registered dialog, each with open={id === its key}, so a closing dialog keeps its exit
 *  animation. Calls onClose when the open one asks to close. The caller decides where focus goes. */
export function LocalDialogHost(props: {
  id: LocalDialogId | null;
  onClose: () => void;
}): React.ReactElement | null;
```

| Group | id       | label  | icon | opens           | chord | review count |
| ----- | -------- | ------ | ---- | --------------- | ----- | ------------ |
| App   | `agents` | Agents | Bot  | dialog `agents` |       |              |

| id            | label             | keywords                              | target   |
| ------------- | ----------------- | ------------------------------------- | -------- |
| `open-agents` | Agent CLI updates | agents, update, version, cli, upgrade | `agents` |

What that means for you:

- **You are always mounted.** `LocalDialogHost` renders every registered dialog all the time with `open={false}` (menu.md step 4). There are two or three hosts at once: the Settings & tools menu (footer on desktop, rail when collapsed, drawer footer on a phone) and the Ctrl/Cmd+K palette, which stays mounted (`components/views/DesktopView.tsx:738-741`). So `AgentsDialog` must do nothing while `open` is false: no fetch, no timer.
- **Each host has its own instance and its own local state.** The server's `running` field and its 409 are what keep instances honest.
- **Focus is the host's job.** From the menu, `closeDialog` returns focus to the Settings & tools row (menu.md step 5); from the palette it lands on `<body>` like every palette command (menu.md step 10.5; contract 2.3). Add no focus code.
- Collapsing the desktop sidebar swaps the footer for the rail (`components/views/DesktopView.tsx:370-404`), which unmounts the footer's instance (contract R3). The phone drawer keeps its children mounted while closed (`components/mobile/SwipeSidebar.tsx:126-130`).

Existing code you use (all on `main`, unchanged): `useQuery`, `useQueryClient` (`@tanstack/react-query` 5.90.16; the whole app sits inside `QueryClientProvider`, `components/Providers.tsx:36-50`); `Dialog`, `DialogContent` (with `sheet`), `DialogHeader`, `DialogTitle`, `DialogDescription` (`components/ui/dialog.tsx:49-142`); `useViewport()` (`hooks/useViewport.ts:9-38`, returns `{ isMobile, isDesktop, isHydrated }`); `cn` (`lib/utils.ts`). The colour utility `text-status-error` comes from stream calm; it compiles to nothing in your worktree, which is expected (contract 2.1), and exists by the time the Agents pull request merges (contract 5.3 runs after the lean UI one).

## Steps

### 1. `data/agents/types.ts`

Type-only, one type-only import, exactly these five names (rules 1 and 2 above). Copy the field comments from contract 3.7.

```ts
// Wire types of the Agents panel (GET /api/agents, POST /api/agents/update): a field-for-field
// copy of lib/agent-updates.ts, so this stream compiles on its own. At integration this whole
// body becomes one re-export of the same five names (contract 5.3), so keep exactly these five.
import type { ProviderId } from "@/lib/providers/registry";

export type AgentId = Exclude<ProviderId, "shell">;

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
```

### 2. `data/agents/queries.ts`

The repo's data convention, with the cache key kept inline as `data/best-of-n/queries.ts:21-28` does (the contract gives you no `keys.ts`). No `"use client"` directive, like `data/worktrees/queries.ts` and `data/skills/queries.ts`. Patterns copied from the code: a fetch helper plus a `useQuery` hook (`data/worktrees/queries.ts:17-30`); an exported plain fetch function that maps one status to `null` (`data/skills/queries.ts:45-56`); reading the error body with `res.json().catch(() => ({}))` and `data.error` (`data/best-of-n/queries.ts:104-106`); `enabled: open` so the server is only hit while the panel is open (`components/Worktrees/WorktreesButton.tsx:104-112`).

There is deliberately no `useMutation`. A run is a sequence of awaited requests with one result per agent, and an update must never be retried; `useMutation` tracks one pending request, so it would add state without removing any. `postAgentUpdate` is a plain function that never throws.

```ts
import { useQuery } from "@tanstack/react-query";
import type {
  AgentId,
  AgentsPayload,
  AgentUpdateResult,
  AgentUpdateStatus,
} from "./types";

// ── cache keys ──

export const agentKeys = {
  all: ["agents"] as const,
};

// ── fetch helpers ──

/** What one update request came back with. The server answers 200 for every outcome it handled
 *  (updated, unchanged, failed, broken, skipped); anything else is a refusal or a lost connection,
 *  put into words here so the panel never shows a bare status code. */
export type UpdateOutcome =
  | { ok: true; result: AgentUpdateResult }
  | { ok: false; status: number | null; error: string };

const STATUSES: readonly AgentUpdateStatus[] = [
  "updated",
  "unchanged",
  "failed",
  "broken",
  "skipped",
];
const UNEXPECTED = "Stoa sent an answer this page does not understand.";

// Error bodies are not always JSON: server.ts answers an observer's POST in plain text and a
// denied request with an HTML page. Use the server's `error` only when it is there.
function errorText(status: number, data: { error?: unknown }): string {
  const said = typeof data.error === "string" && data.error ? data.error : null;
  if (status === 409)
    return "Another update is running. Try again when it is done.";
  if (status === 403)
    return `Not allowed: ${said ?? "agent updates are admin-only"}.`;
  return `The request failed: ${said ?? `HTTP ${status}`}.`;
}

/** The agent list, or null when this device is not an admin (403): the panel then explains
 *  instead of offering buttons the server would refuse. */
export async function fetchAgents(): Promise<AgentsPayload | null> {
  const res = await fetch("/api/agents");
  if (res.status === 403) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorText(res.status, data));
  if (!Array.isArray(data.agents)) throw new Error(UNEXPECTED);
  return data as AgentsPayload;
}

/** Runs one agent's updater on the server and waits for it (it can take minutes).
 *  Never throws and never retries: one click is one update. */
export async function postAgentUpdate(agent: AgentId): Promise<UpdateOutcome> {
  let res: Response;
  try {
    res = await fetch("/api/agents/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent }),
    });
  } catch {
    return {
      ok: false,
      status: null,
      error:
        "Lost the connection to Stoa. The update may still finish; press Refresh to check.",
    };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    return {
      ok: false,
      status: res.status,
      error: errorText(res.status, data),
    };
  if (!STATUSES.includes(data.status))
    return { ok: false, status: res.status, error: UNEXPECTED };
  return { ok: true, result: data as AgentUpdateResult };
}

// ── hooks ──

/** The list for the panel. Each fetch starts every installed agent CLI once (`--version`, a few
 *  seconds in total), so: only while the panel is open, never polled, never retried (the app
 *  default of 2 retries would turn a 403 into three rounds of probes), reused for a minute. */
export function useAgents(open: boolean) {
  return useQuery({
    queryKey: agentKeys.all,
    queryFn: fetchAgents,
    enabled: open,
    retry: false,
    staleTime: 60000,
  });
}
```

Why these values: the app defaults are `retry: 2`, `staleTime: 10000`, `refetchOnWindowFocus: false` (`lib/query-client.ts:7-9`); the probe cost is about 4 s for eight CLIs (agents map section 7, "Runtime"); `null` is valid query data, `undefined` is not (`@tanstack/query-core` `build/modern/query.js:275-278`). An invalidation refetches only a query whose observer is enabled (`query.js:86-90`, `queryClient.js:154-160`), so invalidating while every instance is closed costs nothing until the next open. No code in `app`, `components`, `hooks`, `data` or `lib` invalidates every query without a key (searched), so nothing else re-probes the CLIs behind your back.

### 3. `components/Agents/AgentsDialog.tsx`

`"use client"`. Imports: `useState` from react; `useQueryClient`; the five dialog parts from `@/components/ui/dialog`; `agentKeys`, `postAgentUpdate`, `useAgents`, `type UpdateOutcome` from `@/data/agents/queries`; `type AgentId, AgentInfo` from `@/data/agents/types`; `useViewport`; `cn`. Nothing else: no lucide icons, no tooltip or dropdown-menu module, no `Button`, no toast.

Why plain `<button>`s: `Button`'s default variant is `bg-primary` and its `outline` variant adds `shadow-xs` (`components/ui/button.tsx:12`, `:16`), and size `sm` is 32 px on every screen (`:25`), which misses the 44 px touch rule.

#### 3a. Class constants (module level, one literal each)

```ts
// 44 px on phones, 32 px from md up. aria-disabled, never `disabled`: a focused button that turns
// disabled drops focus to <body> (the HTML focus fixup rule), which strands a keyboard user outside
// the modal. Every handler checks the same condition and does nothing.
const BUTTON =
  "border-border hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 aria-disabled:pointer-events-none aria-disabled:opacity-50 inline-flex h-11 shrink-0 items-center justify-center rounded-md border px-3 text-sm outline-none transition-colors focus-visible:ring-2 md:h-8";
// The two disclosure toggles: 44 px tall on phones (16 px line + 2 x 14 px padding).
const SUMMARY =
  "hover:text-foreground focus-visible:ring-ring/60 cursor-pointer rounded-sm py-3.5 outline-none select-none focus-visible:ring-2 md:py-1";
const OUTPUT =
  "bg-muted text-muted-foreground mt-1 max-h-48 overflow-auto rounded-md p-2 font-mono text-[11px] whitespace-pre-wrap break-words";
```

`aria-disabled:` is a built-in Tailwind 4.1.18 variant (its ARIA list in `node_modules/tailwindcss/dist/lib.js` is busy, checked, disabled, expanded, hidden, pressed, readonly, required, selected; contract R6). No `primary`, no raw palette class, no `shadow-*`, no `animate-*` anywhere in the file (contract 0 rule 4; nothing spins, the text says "Checking…" instead).

#### 3b. Words (exported, pure; the tests pin these strings)

```ts
const orUnknown = (version: string | null) => version ?? "an unknown version";

/** One update's result in plain words; `danger` marks the ones that need the user. */
export function describeOutcome(outcome: UpdateOutcome): {
  text: string;
  danger: boolean;
} {
  if (!outcome.ok) return { text: outcome.error, danger: true };
  const { status, before, after, error, liveSessions } = outcome.result;
  switch (status) {
    case "updated":
      return {
        text: `Updated from ${orUnknown(before)} to ${orUnknown(after)}.`,
        danger: false,
      };
    case "unchanged":
      return {
        text: `No new version: still ${orUnknown(after ?? before)}.`,
        danger: false,
      };
    case "skipped": {
      const names = liveSessions ?? [];
      if (names.length === 0)
        return { text: "Skipped: the agent is in use.", danger: false };
      const them = names.length === 1 ? "that session" : "those sessions";
      return {
        text: `Skipped: in use by ${names.join(", ")}. Stop ${them}, then update.`,
        danger: false,
      };
    }
    case "failed":
      return {
        text: `Update failed${error ? `: ${error}` : ""}. Still ${orUnknown(after ?? before)}.`,
        danger: true,
      };
    case "broken":
      return {
        text: `The new version does not start${error ? ` (${error})` : ""}. It was ${orUnknown(before)} before. Stoa does not roll back; reinstall a working version by hand.`,
        danger: true,
      };
  }
}

const RUN_GROUPS = [
  ["updated", "Updated"],
  ["unchanged", "No new version"],
  ["skipped", "Skipped (in use)"],
  ["failed", "Failed"],
  ["broken", "Does not start"],
] as const;

/** After Update all: every agent named under what happened to it, so one broken update is never
 *  hidden in a count. A refused or lost request counts as failed. */
export function summarizeRun(
  entries: readonly { name: string; outcome: UpdateOutcome }[]
): string {
  return RUN_GROUPS.flatMap(([status, label]) => {
    const names = entries
      .filter(
        ({ outcome }) =>
          (outcome.ok ? outcome.result.status : "failed") === status
      )
      .map(({ name }) => name);
    return names.length > 0 ? [`${label}: ${names.join(", ")}.`] : [];
  }).join(" ");
}
```

"No new version" rather than "Already up to date": `claude update` on a package-manager install may only print instructions (agents map Appendix A, unverified), and the output toggle shows what the updater said. The switch is exhaustive over `AgentUpdateStatus` and needs no `default`: `queries.ts` turns any other status into an `UNEXPECTED` outcome.

#### 3c. State and the run

```tsx
export function AgentsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { isMobile } = useViewport();
  const queryClient = useQueryClient();
  const { data, isPending, isFetching, isError, error, refetch } =
    useAgents(open);
  // The agent this panel is updating now. The run is a plain loop in this component: closing the
  // dialog does not stop it, and the server's single-flight lock (409) refuses a second run.
  const [busy, setBusy] = useState<AgentId | null>(null);
  // Partial: AgentId is a union of provider ids, and a full Record would need every key.
  const [outcomes, setOutcomes] = useState<
    Partial<Record<AgentId, UpdateOutcome>>
  >({});
  const [message, setMessage] = useState("");

  const agents = data?.agents ?? [];
  const installed = agents.filter((agent) => agent.installed);
  const missing = agents.filter((agent) => !agent.installed);
  const targets = installed.filter((agent) => agent.canUpdate);
  const serverRunning = data?.running ?? null;
  const locked = busy !== null || serverRunning !== null;
  const statusLine =
    busy === null && serverRunning !== null
      ? `${agents.find((agent) => agent.id === serverRunning)?.name ?? serverRunning} is updating. Press Refresh to see when it is done.`
      : message;

  async function run(list: readonly AgentInfo[]) {
    if (locked || list.length === 0) return;
    setOutcomes((prev) => {
      const next = { ...prev };
      for (const agent of list) delete next[agent.id];
      return next;
    });
    const done: { name: string; outcome: UpdateOutcome }[] = [];
    let stopped: string | null = null;
    for (let i = 0; i < list.length; i++) {
      const agent = list[i];
      setBusy(agent.id);
      setMessage(
        `Updating ${agent.name}${list.length > 1 ? ` (${i + 1} of ${list.length})` : ""}… This can take a few minutes.`
      );
      const outcome = await postAgentUpdate(agent.id); // one request at a time, never two in flight
      setOutcomes((prev) => ({ ...prev, [agent.id]: outcome }));
      // Not an admin, or another update holds the server's lock: every later agent would be refused the same way.
      if (!outcome.ok && (outcome.status === 403 || outcome.status === 409)) {
        stopped = outcome.error;
        break;
      }
      done.push({ name: agent.name, outcome });
    }
    setBusy(null);
    setMessage(
      list.length === 1
        ? `${list[0].name}: ${stopped ?? describeOutcome(done[0].outcome).text}`
        : stopped
          ? `Update all stopped. ${stopped}${done.length > 0 ? ` ${summarizeRun(done)}` : ""}`
          : `Update all finished. ${summarizeRun(done)}`
    );
    // One re-read per run, not per agent: each read starts every CLI once.
    void queryClient.invalidateQueries({ queryKey: agentKeys.all });
  }
  // ...render, 3d
}
```

Rules this code encodes, so a reviewer can check them:

- **Update all** posts every installed agent that has an updater, in the server's list order, including agents that show live sessions: the server is the authority at the moment of the update and answers `skipped` with their names (contract D27; both source designs, `designs/parallel.md:1745`). That is how the panel "says which were skipped". A failure on one agent does not stop the others; only 403 and 409 stop the run, because they would repeat for every agent.
- **The run starts with a click and ends by itself.** No timer, no polling, no scheduler, no retry, no rollback.
- **If the instance unmounts mid-run** (the sidebar collapses, R3), the loop still finishes: the remaining requests are plain `fetch` calls, and React ignores state updates on an unmounted component. The new instance sees `running` from the server. A page reload stops the loop after the agent in flight; that agent's update still finishes on the server.

#### 3d. Layout

```tsx
return (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      sheet={isMobile}
      className="flex max-h-[85vh] flex-col gap-4 overflow-hidden sm:max-w-lg"
    >
      <DialogHeader>
        <DialogTitle>Agents</DialogTitle>
        <DialogDescription>
          Versions of the agent CLIs on Stoa&apos;s PATH. Update runs the
          CLI&apos;s own updater, then starts the new version once to check that
          it works. Stoa never updates them on its own.
        </DialogDescription>
      </DialogHeader>

      {data === null ? (
        <p className="text-muted-foreground rounded-md border px-3 py-2 text-sm">
          This is a read-only link. Agent versions and updates are admin-only.
        </p>
      ) : (
        <>
          {/* Refresh comes first: Radix focuses the first button when the dialog opens, and Enter must not start updates. */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={BUTTON}
              aria-disabled={isFetching || undefined}
              onClick={() => {
                if (!isFetching) void refetch();
              }}
            >
              {isFetching ? "Checking…" : "Refresh"}
            </button>
            <button
              type="button"
              className={BUTTON}
              aria-disabled={locked || targets.length === 0 || undefined}
              onClick={() => void run(targets)}
            >
              Update all
            </button>
          </div>
          <p
            role="status"
            className="text-muted-foreground min-h-4 text-xs break-words"
          >
            {statusLine}
          </p>
          {isError ? (
            <p className="text-status-error text-sm break-words">{`Could not list the agent CLIs. ${error?.message ?? ""}`}</p>
          ) : null}
          {isPending ? (
            <p className="text-muted-foreground py-6 text-sm">
              Checking versions…
            </p>
          ) : data && installed.length === 0 ? (
            <p className="text-muted-foreground py-6 text-sm">
              No agent CLIs found on Stoa&apos;s PATH.
            </p>
          ) : data ? (
            <ul
              aria-label="Agent CLIs"
              className="-mx-2 min-h-0 flex-1 divide-y overflow-y-auto px-2"
            >
              {/* one row per installed agent, 3e */}
            </ul>
          ) : null}
          {missing.length > 0 ? (
            <p className="text-muted-foreground text-xs">{`Not found on Stoa's PATH: ${missing.map((agent) => agent.name).join(", ")}.`}</p>
          ) : null}
        </>
      )}

      <details className="text-muted-foreground shrink-0 text-xs">
        <summary className={SUMMARY}>How updates work</summary>
        <ul className="mt-1 list-disc space-y-1 pl-4">
          <li>
            Update runs the CLI&apos;s own updater, then starts the new version
            once to check that it works.
          </li>
          <li>
            An agent with a live Stoa session is skipped, so a running session
            never loses its program. Stop its sessions first.
          </li>
          <li>
            Update all goes one agent at a time. Closing this window does not
            stop it.
          </li>
          <li>
            Stoa never updates on its own and does not roll back. Some CLIs
            update themselves; that happens outside Stoa.
          </li>
        </ul>
      </details>
    </DialogContent>
  </Dialog>
);
```

Notes:

- `DialogContent` class and `sheet={isMobile}`: the same shape as `components/Sharing/SharingDialog.tsx:133` and `components/Notes/NotesDialog.tsx:43`, `:139-140`. On a phone the sheet's own `max-h-[90vh] overflow-y-auto` (`components/ui/dialog.tsx:73`) is overridden by this class through `cn` (the caller's class comes last, `:75`), so the header, buttons and help stay put and only the list scrolls. The primitive keeps its own `shadow-lg` and close button (`:71`, `:80-89`); contract 0 rule 4 lets a dialog keep its primitive's shadow.
- The 403 notice mirrors `SharingDialog.tsx:46-56` and `:147-152`, without that file's raw `amber` classes (`:148`): observers get an explanation, not buttons the server would refuse.
- Every sentence that carries a value is one template literal, so it is one text node (tests match whole sentences). In JSX text write apostrophes as `&apos;`, as `SharingDialog.tsx:141` does; inside a JS string a plain `'` is fine. Type `…` as the character itself (contract 0 rule 10; the repo already does, `components/Worktrees/WorktreesButton.tsx:170`).
- Help ships in the panel (approved item 6): the description plus the "How updates work" toggle, a native `<details>` in place of the `?` region pattern of `components/views/DispatchView/DispatchHelp.tsx:17-28`. The guide line is integration's (contract 5.3 step 3).

#### 3e. One row per installed agent

```tsx
{
  installed.map((agent) => {
    const inUse = agent.liveSessions.length > 0;
    const outcome = outcomes[agent.id];
    return (
      <li key={agent.id} className="space-y-1 py-2">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="flex items-baseline gap-2 text-sm">
              <span className="min-w-0 truncate font-medium">{agent.name}</span>
              <span
                className={cn(
                  "shrink-0 text-xs tabular-nums",
                  agent.starts === false
                    ? "text-status-error"
                    : "text-muted-foreground"
                )}
              >
                {agent.starts === null
                  ? "updating…"
                  : agent.starts === false
                    ? "does not start"
                    : (agent.version ?? "version unknown")}
              </span>
            </p>
            <p className="text-muted-foreground truncate font-mono text-xs">
              {agent.cli}
            </p>
          </div>
          {agent.canUpdate ? (
            <button
              type="button"
              className={BUTTON}
              aria-disabled={locked || inUse || undefined}
              onClick={() => {
                if (!inUse) void run([agent]);
              }}
            >
              {busy === agent.id ? "Updating…" : "Update"}
              <span className="sr-only">{` ${agent.name}`}</span>
            </button>
          ) : null}
        </div>
        {agent.starts === false ? (
          <p className="text-status-error text-xs break-words">{`${agent.cli} --version failed${agent.versionError ? `: ${agent.versionError}` : ""}.`}</p>
        ) : null}
        {inUse ? (
          <p className="text-muted-foreground text-xs break-words">{`In use by ${agent.liveSessions.join(", ")}. Stop ${agent.liveSessions.length === 1 ? "that session" : "those sessions"} to update it.`}</p>
        ) : null}
        {!agent.canUpdate ? (
          <p className="text-muted-foreground text-xs">
            No known updater; update it outside Stoa.
          </p>
        ) : null}
        {outcome ? <ResultLine outcome={outcome} /> : null}
      </li>
    );
  });
}
```

and the local (not exported) component:

```tsx
function ResultLine({ outcome }: { outcome: UpdateOutcome }) {
  const { text, danger } = describeOutcome(outcome);
  const output = outcome.ok ? outcome.result.output : "";
  return (
    <div>
      <p
        className={cn(
          "text-xs break-words",
          danger ? "text-status-error" : "text-foreground"
        )}
      >
        {text}
      </p>
      {output ? (
        <details className="text-muted-foreground text-xs">
          <summary className={SUMMARY}>Updater output</summary>
          <pre className={OUTPUT}>{output}</pre>
        </details>
      ) : null}
    </div>
  );
}
```

Row rules:

- For an installed agent, `starts === null` means "updating" (contract 3.7: null = not installed or updating; uninstalled agents are not rows).
- The row's own Update is unavailable while the list shows live sessions, and the reason is visible text on the row, not a tooltip. Update all still sends that agent (3c).
- The button's accessible name is "Update Claude Code" (visible "Update" plus the hidden name), so the visible label is part of the name. While it runs: "Updating… Claude Code".
- Updater output is third-party text: render it as a React text child in `<pre>` (escaped), never as HTML. The server cleans control sequences (`cleanOutput`); add nothing on the client.
- Do not copy `WorktreesButton.tsx`'s `animate-spin` loader (`:170`) or its `text-red-500` errors (`:174`, `:185`).

#### 3f. What not to add

No `onKeyDown` or `onEscapeKeyDown` (Radix owns Escape, PR #434). No `onOpenAutoFocus` or `onCloseAutoFocus` (the host returns focus; the first-button autofocus lands on Refresh by DOM order). No `disabled` attribute on any of the panel's buttons. No `dangerouslySetInnerHTML`. No `setInterval`, `refetchInterval` or `setTimeout`. No confirm dialog: the approved direction asks for one click per Update and for Update all; Refresh takes the opening focus so a stray Enter cannot start updates. If review wants a confirm before Update all, `useConfirm()` (`components/ConfirmProvider.tsx:40`, mounted app-wide, `components/Providers.tsx:46`) is the tool; it is not part of this spec.

### 4. `test/agents-dialog.test.tsx` (harness)

Conventions from the repo: `// @vitest-environment jsdom` on line 1 (contract 0 rule 7); a fresh `QueryClient` per render inside `QueryClientProvider` (`test/fleet-create-query.test.tsx:8-18`); a fake `fetch` through `vi.stubGlobal` that returns plain `{ ok, status, json }` objects cast to `Response` and `vi.unstubAllGlobals()` after each test (`:21`, `:24-31`); `act`, `waitFor` and `cleanup` from `@testing-library/react`, as `test/confirm-focus-return.test.tsx:9-19` does with the same `Dialog` primitive. That file renders the dialog with no `ResizeObserver` stub: the stub in `test/mobile-tab-bar.test.tsx:16-26` is for Radix Popper (menus), which this panel does not use. No `jest-dom` matchers exist in this repo (`test/setup.ts`); assert with `getAttribute`, `textContent` and `className.split(" ")`. No test mocks `useViewport` today; mock it here with a hoisted object (as menu.md does for its panel test).

```tsx
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AgentsDialog,
  describeOutcome,
  summarizeRun,
} from "@/components/Agents/AgentsDialog";
import {
  fetchAgents,
  postAgentUpdate,
  type UpdateOutcome,
} from "@/data/agents/queries";
import type {
  AgentInfo,
  AgentsPayload,
  AgentUpdateResult,
} from "@/data/agents/types";

const vp = vi.hoisted(() => ({ isMobile: false }));
vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({
    isMobile: vp.isMobile,
    isDesktop: !vp.isMobile,
    isHydrated: true,
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vp.isMobile = false;
});

const answer = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;
// server.ts:248-254 answers an observer's POST in plain text: json() throws.
const textAnswer = (status: number) =>
  ({
    ok: false,
    status,
    json: async () => {
      throw new SyntaxError("not JSON");
    },
  }) as unknown as Response;

/** GET answers at once; each POST waits until the test calls reply(), so the test sees what is in flight. */
function fakeServer(list: AgentsPayload | (() => Response)) {
  const posts: { agent: string; reply: (res: Response) => void }[] = [];
  const fetchMock = vi.fn(
    (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "/api/agents")
        return Promise.resolve(
          typeof list === "function" ? list() : answer(200, list)
        );
      if (url === "/api/agents/update")
        return new Promise<Response>((resolve) =>
          posts.push({
            agent: JSON.parse(String(init?.body)).agent,
            reply: resolve,
          })
        );
      return Promise.reject(new Error(`unexpected ${url}`));
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    posts,
    gets: () =>
      fetchMock.mock.calls.filter(([url]) => url === "/api/agents").length,
  };
}

function renderDialog(open = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onOpenChange = vi.fn();
  const ui = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <AgentsDialog open={isOpen} onOpenChange={onOpenChange} />
    </QueryClientProvider>
  );
  const view = render(ui(open));
  return {
    onOpenChange,
    setOpen: (isOpen: boolean) => view.rerender(ui(isOpen)),
  };
}

// Real provider ids only (rule 2 of "What you provide"): AgentId is a union of provider ids.
function agent(
  over: Partial<AgentInfo> & Pick<AgentInfo, "id" | "name" | "cli">
): AgentInfo {
  return {
    installed: true,
    version: "1.0.0",
    starts: true,
    versionError: null,
    canUpdate: true,
    liveSessions: [],
    ...over,
  };
}
function result(
  over: Partial<AgentUpdateResult> & Pick<AgentUpdateResult, "agent" | "status">
): AgentUpdateResult {
  return { before: null, after: null, exitCode: 0, output: "", ...over };
}
const payload = (
  agents: AgentInfo[],
  running: AgentsPayload["running"] = null
): AgentsPayload => ({ agents, running });

// Versions as found on the mapping PC (agents map Appendix A).
const CLAUDE = agent({
  id: "claude",
  name: "Claude Code",
  cli: "claude",
  version: "2.1.337",
});
const CODEX = agent({
  id: "codex",
  name: "Codex",
  cli: "codex",
  version: "0.144.0",
});
const KIMI = agent({
  id: "kimi",
  name: "Kimi Code",
  cli: "kimi",
  version: "0.14.3",
});
const PRIME = agent({
  id: "prime",
  name: "Prime Agent",
  cli: "prime-agent",
  version: "0.10.8",
});
const FREEHAND = agent({
  id: "freehand",
  name: "FreeHand",
  cli: "freehand",
  canUpdate: false,
});
const HERMES = agent({
  id: "hermes",
  name: "Hermes Agent",
  cli: "hermes",
  installed: false,
  version: null,
  starts: null,
});

const row = (name: string) =>
  within(screen.getByRole("list", { name: "Agent CLIs" }))
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name))!;
```

Resolve a waiting POST inside `act`: `await act(async () => posts[0].reply(answer(200, result({ ... }))))`. Wait for rendered text with `await screen.findByText(...)` or `await waitFor(...)`.

## Must-keep behaviours

Contract section 6 has no Agents row: 6.6 only says "Agents is new", and nothing existing moves. What must hold instead (agents map section 5 and the recent accessibility PRs):

| Behaviour                                                                                                 | Where it comes from                                                                                                                               | Test                         |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| The list is fetched only while the panel is open, reused for a minute, never polled, never retried        | Readiness rule: probes spawn processes, fetched once and never polled (agents map section 5); `enabled: open` precedent `WorktreesButton.tsx:111` | 6                            |
| Radix owns Escape; the panel adds no key handler                                                          | PR #434                                                                                                                                           | 15                           |
| No focus code in the panel; the host returns focus (menu: to the Settings & tools row; palette: `<body>`) | Contract 2.3; menu.md steps 5 and 10.5                                                                                                            | 10 (focus kept during a run) |
| Observers get an explanation and no buttons                                                               | `SharingDialog.tsx:46-56`, `:147-152`; agents map section 5                                                                                       | 13                           |
| Every control has an accessible name; 44 px targets on phones; bottom sheet on phones                     | PR #427; `NotesDialog.tsx:43`, `:139-140`                                                                                                         | 9, 17                        |
| Error text uses the status token, no raw palette, no `primary`                                            | PR #426; contract 0 rule 4 and 2.1                                                                                                                | 18                           |
| Manual only: nothing is posted without a click, nothing runs on a timer                                   | Approved item 7                                                                                                                                   | 6, 12                        |
| One panel never has two update requests in flight                                                         | Approved "Update all (sequential)"                                                                                                                | 11                           |

## Tests

All in `test/agents-dialog.test.tsx`. Each line is one `it`.

Data layer (`describe("data/agents/queries")`):

1. "fetchAgents returns the list, null on 403, and the server's words otherwise": 200 with a payload resolves to it; 403 `{ error: "admin token required" }` resolves to `null`; 500 `{ error: "boom" }` rejects with message `The request failed: boom.`; 200 `{}` rejects with `Stoa sent an answer this page does not understand.`
2. "postAgentUpdate sends one JSON request and returns every handled outcome": `fetch` called once with exactly `("/api/agents/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agent: "codex" }) })`; a 200 `updated` result and a 200 `skipped` result each come back as `{ ok: true, result }`.
3. "postAgentUpdate puts refusals into words and never throws": 409 `{ error: "busy", running: "kimi" }` gives `{ ok: false, status: 409, error: "Another update is running. Try again when it is done." }`; 403 `textAnswer` gives `Not allowed: agent updates are admin-only.`; 403 `{ error: "cross-origin request refused" }` gives `Not allowed: cross-origin request refused.`; 400 `{ error: "agent is not installed" }` gives `The request failed: agent is not installed.`; 200 `{ status: "done" }` gives the `UNEXPECTED` sentence; a rejected `fetch` resolves (does not throw) to `status: null` and an error containing `press Refresh to check`.

Words (`describe("describeOutcome and summarizeRun")`): 4. "describeOutcome says what happened, with before and after": `updated` 0.144.0 to 0.145.0 gives `Updated from 0.144.0 to 0.145.0.`; `unchanged` with before 2.1.337 and after null gives `No new version: still 2.1.337.`; `skipped` with `["api-fix", "docs"]` gives `Skipped: in use by api-fix, docs. Stop those sessions, then update.` and with `["api-fix"]` says `Stop that session`; `failed` with error `exit 1` and before 0.14.3 gives `Update failed: exit 1. Still 0.14.3.`; `broken` with error `exit 0xC0000005` and before 0.14.3 gives `The new version does not start (exit 0xC0000005). It was 0.14.3 before. Stoa does not roll back; reinstall a working version by hand.`; an `{ ok: false, ... }` outcome gives its `error`. `danger` is true exactly for failed, broken and `ok: false`. 5. "summarizeRun names every agent under what happened to it": Codex updated, Claude Code unchanged, Kimi Code skipped, Prime Agent failed, OpenCode `{ ok: false }`, Hermes Agent broken give exactly `Updated: Codex. No new version: Claude Code. Skipped (in use): Kimi Code. Failed: Prime Agent, OpenCode. Does not start: Hermes Agent.`; a run with only one updated agent gives `Updated: Codex.` (empty groups are left out).

Panel (`describe("AgentsDialog")`): 6. "fetches nothing while closed, and once per open within a minute": rendered with `open={false}`, `fetch` is never called and there is no `dialog` role; after `setOpen(true)` one GET and the versions show; after `setOpen(false)` and `setOpen(true)` still one GET (cached, nothing polls). After 50 ms of real time, still one GET. 7. "lists installed agents with binary and version, and names the missing ones": with `[CLAUDE, CODEX, FREEHAND, HERMES]`: `row("Claude Code")` contains `2.1.337` and `claude`; there is no row for Hermes Agent; the text `Not found on Stoa's PATH: Hermes Agent.` is shown; FreeHand's row has no button named `Update FreeHand` and says `No known updater; update it outside Stoa.` 8. "explains a row that cannot update now": `KIMI` with `liveSessions: ["api-fix", "docs"]` says `In use by api-fix, docs. Stop those sessions to update it.` and its `Update Kimi Code` button has `aria-disabled="true"`; clicking it sends no POST. `PRIME` with `starts: false, version: null, versionError: "exit 0xC0000005"` shows `does not start` on an element whose class tokens include `text-status-error`, and the line `prime-agent --version failed: exit 0xC0000005.` 9. "Update posts that agent once and shows before and after": with `[CODEX]`, click `Update Codex`: one POST for `codex`; while it waits the status region reads `Updating Codex… This can take a few minutes.` and the button is named `Updating… Codex`; reply `updated` 0.144.0 to 0.145.0 with `output: "installed 0.145.0"`: the row shows `Updated from 0.144.0 to 0.145.0.` in an element with `text-foreground`, the status region reads `Codex: Updated from 0.144.0 to 0.145.0.`, and the list was fetched exactly once more (two GETs). `installed 0.145.0` sits inside a `details` whose summary is `Updater output`. 10. "a running update locks every button without taking focus away": focus `Update Codex`, click it; while the POST waits, that button and `Update all` have `aria-disabled="true"`, neither has a `disabled` attribute, and `document.activeElement` is still the clicked button. Clicking `Update all` now sends no second POST. 11. "Update all goes one agent at a time, in list order, and keeps going after a failure": list `[CLAUDE, CODEX, KIMI (liveSessions ["api-fix"]), PRIME, FREEHAND, HERMES]`; click `Update all`; exactly one POST is in flight after each step (`posts` length 1, then 2 only after replying to the first, and so on); the posted agents are `["claude", "codex", "kimi", "prime"]` (Kimi is sent although its row is locked; FreeHand and Hermes never are). Replies: Claude `updated` 2.1.337 to 2.1.340; Codex `answer(500, { error: "boom" })`; Kimi `skipped` with `["api-fix"]`; Prime `broken` with error `exit 0xC0000005` and before 0.10.8. The status region then reads exactly `Update all finished. Updated: Claude Code. Skipped (in use): Kimi Code. Failed: Codex. Does not start: Prime Agent.`; Codex's row shows `The request failed: boom.` and Prime's row the broken sentence, both with `text-status-error`; Kimi's row says `Skipped: in use by api-fix. Stop that session, then update.`; GETs total two. 12. "Update all stops when another update holds the lock": with `[CLAUDE, CODEX]`, the first POST replies `answer(409, { error: "busy", running: "kimi" })`; no second POST is ever sent; the status region reads `Update all stopped. Another update is running. Try again when it is done.` 13. "an update running elsewhere locks the panel and says so": `payload([CLAUDE, { ...KIMI, starts: null, version: null }], "kimi")`: Kimi's row shows `updating…`; the status region reads `Kimi Code is updating. Press Refresh to see when it is done.`; `Update all` and `Update Claude Code` have `aria-disabled="true"` and clicking them sends nothing; clicking `Refresh` makes a second GET. 14. "observers get an explanation, not buttons": GET 403 shows `This is a read-only link. Agent versions and updates are admin-only.` and no button named `Refresh`, `Update all` or starting with `Update `. 15. "a failed list says why and keeps Refresh": GET 500 `{ error: "boom" }` shows `Could not list the agent CLIs. The request failed: boom.`; the `Refresh` button is there and a click makes a second GET. 16. "Escape is Radix's": `fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })` calls `onOpenChange` with `false`. 17. "closing the dialog does not stop Update all": with `[CLAUDE, CODEX]`, click `Update all`, then `setOpen(false)`; reply to the first POST; a second POST for `codex` follows (`await waitFor`). 18. "phones get the bottom sheet and 44 px targets": `vp.isMobile = true`; the `[data-slot="dialog-content"]` element has the class token `rounded-t-xl`; `Update all` and `Refresh` have the class tokens `h-11` and `md:h-8`. 19. "calm colours and help in the panel": after rendering the list of test 8, `document.body.innerHTML` matches none of `/(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/` and does not contain `primary`; the summary `How updates work` exists and its list contains `is skipped`, `one agent at a time` and `does not roll back`.

Nothing in this stream is source-pinned by an existing test: the only suites that walk directories scan `lib`, `app`, `scripts`, `mcp` and `server.ts` (`test/windows-hide-coverage.test.ts:23`) or mock a route's own `readdirSync` (`test/internal-session-worktrees-route.test.ts`). No existing test file changes.

## Acceptance

1. `tsc --noEmit` exits 0 in your worktree (test files are type-checked too: `tsconfig.json:25-31`).
2. `data/agents/types.ts` declares `AgentId` as `Exclude<ProviderId, "shell">` with `import type { ProviderId } from "@/lib/providers/registry";` (contract 3.7). No union trial is needed: the type is already the one integration keeps.
3. `test/agents-dialog.test.tsx` passes, and so does the whole unit project (`vitest.cmd run --project unit`, contract 0 rule 8; the `unit` project includes `test/**/*.test.{ts,tsx}`, `vitest.config.ts:33-40`). Run it from PowerShell with an upper-case drive letter: vitest fails every suite from Git Bash's lower-case `c:/` working directory (agents map section 7, "Repo process").
4. `git diff --stat` against the base shows exactly the four new files. Prettier is clean on them.
5. `data/agents/types.ts` exports exactly `AgentId`, `AgentInfo`, `AgentsPayload`, `AgentUpdateStatus`, `AgentUpdateResult`, has exactly one import (the type-only `ProviderId` import of item 2) and no runtime code.
6. The four files import nothing from `@/lib/agent-updates*`, `@/lib/platform`, `@/components/nav/*`, `@/components/ui/tooltip`, `@/components/ui/dropdown-menu` or `@/components/ui/button`.
7. `AgentsDialog.tsx` contains no `primary`, no raw palette class (`amber-`, `yellow-`, `blue-`, `green-`, `emerald-`, `violet-`, `purple-`, `red-`, `rose-`), no `shadow-`, no `animate-`, no `disabled=` (only `aria-disabled`), no `dangerouslySetInnerHTML`, no `onKeyDown`, `onEscapeKeyDown`, `onOpenAutoFocus` or `onCloseAutoFocus`, no `setInterval` or `setTimeout`. `queries.ts` has no `refetchInterval` and sets `retry: false`.
8. With `open={false}` nothing is fetched (test 6).

For the integrator, after contract 5.3: these are contract 5.4 steps A-a to A-g. Real browser, light and dark, at 1440, 720 and 390 px as the plan page asks for screenshots:

- a. Settings & tools > Agents opens the panel; Ctrl/Cmd+K, typing "update", finds "Agent CLI updates" and opens the same panel.
- b. "Checking…" then one row per installed CLI with its version; the CLIs not on PATH in one line.
- c. With a live session of some agent, that row says "In use by …" and its Update does nothing.
- d. Escape closes; from the menu, focus is back on the Settings & tools row.
- e. At 390 px: a bottom sheet, every button 44 px tall, nothing wider than the screen.
- f. An observer link shows the admin-only notice and no buttons.
- g. A real update only for an agent the user picks: it changes the machine (the Cline 3.0.76 incident is why per-agent control exists).

## Risks

| #   | Risk                                                                                                                                                                                         | Mitigation                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | A mirror that differs from the server's types breaks at the integration swap.                                                                                                                | `AgentId` comes from the same `ProviderId` through a type-only import (rule 2), the other four types are copied field for field, and `types.ts` holds exactly the five names (rule 1); integration step 5.3/2 then changes nothing the compiler has not already checked. |
| A2  | A minutes-long POST dropped by a tunnel, a sleeping phone or a proxy.                                                                                                                        | The client says "Lost the connection to Stoa. The update may still finish; press Refresh to check." The server finishes regardless; in Update all the next agent gets 409 and the run stops and says so; Refresh shows the true versions.                                |
| A3  | Two or three instances (menu footer or rail, phone drawer, palette) keep separate local state.                                                                                               | The server's `running` locks every instance's buttons and says who is updating; the server's 409 is the backstop. Result lines live only in the instance that ran them.                                                                                                  |
| A4  | Collapsing the sidebar mid-run unmounts the footer's instance (contract R3): the loop finishes unseen and its result lines are lost. A page reload stops the loop after the agent in flight. | Accepted, not engineered around. The help says closing the window does not stop a run; the next open re-reads versions and shows `running`.                                                                                                                              |
| A5  | A stray Enter on open starts updates.                                                                                                                                                        | Refresh is the first button, so Radix's opening focus lands there. No confirm dialog by design (3f).                                                                                                                                                                     |
| A6  | A focused button that becomes `disabled` drops focus to `<body>`, outside the modal.                                                                                                         | `aria-disabled` plus a guard in every handler (test 10). The focus fixup rule is the HTML standard's; it was not observed in a browser in this pass.                                                                                                                     |
| A7  | A stale `running` (cached list) keeps buttons locked after the other update ended.                                                                                                           | The status line says to press Refresh. No polling, by design (each read starts every CLI).                                                                                                                                                                               |
| A8  | Updater output is third-party text, possibly long, with odd characters.                                                                                                                      | Text child in `<pre>` (escaped), `max-h-48` scroll, wrap; the server keeps only a cleaned tail.                                                                                                                                                                          |
| A9  | `claude update` on a package-manager install may only print instructions (unverified, agents map Appendix A).                                                                                | Shown as "No new version: still X." with the updater's output one click away.                                                                                                                                                                                            |
| A10 | `text-status-error` compiles to nothing in this worktree.                                                                                                                                    | Expected (contract 2.1); stream calm adds it, and the Agents pull request merges after the lean UI one (contract 5.3). Tests assert the class token only.                                                                                                                |
| A11 | A CLI updates itself outside Stoa (some have their own auto-updaters).                                                                                                                       | Out of scope; the panel shows what is installed when it reads, and its help says self-updates happen outside Stoa.                                                                                                                                                       |
