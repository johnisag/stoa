# Product and experience guide

**Status:** Implemented — describes current behavior. Last verified: 2026-12-25
against the final code. Tags such as `UI-007` are stable test and
code-comment traceability labels, not configuration options.

Stoa is a self-hosted, cross-platform cockpit for AI coding agents in real
terminals, on desktop or phone: live terminals plus **Tasks**, **Workflows**,
**Runs**, and **Projects**. Deeper contracts: [Workflows](workflows.md),
[Scheduled tasks](assistant-and-scheduled-tasks.md), [Architecture](architecture.md),
and the [API reference](../api.md).

## 1. Shell and navigation

Stoa is one client route with split panes (up to **4**) and tabs: terminal tabs
for sessions and view tabs for other destinations. Pane layout and open tabs
persist in browser localStorage across reloads; a fresh workspace starts with
one blank terminal tab. Sessions keep running on the server (tmux on
macOS/Linux, node-pty on Windows by default) after the browser closes.

### Sidebar

- **Widths and modes:** 240px expanded by default, drag-resizable 220px–520px
  (capped so the main area keeps room), or a 48px icon rail when collapsed
  (**Ctrl/Cmd+B** outside terminal focus), keeping primary destinations reachable.
- **Header and primary rows:** `Stoa` wordmark and collapse button, then
  **Search** (`Ctrl/Cmd+K`), **Tasks**, **Workflows**, **Runs**, **Projects**.
- **New session:** below the primary rows. A sibling `⋯` menu (**Projects and
  sessions**) holds **Open project**, **Clone from GitHub**, and **Kill all
  sessions**. There is no **New project** button or wizard (§2).
- **Session list:** grouped by project with **Unfiled sessions** at the bottom.
  Idle rows cap at **5** per group behind **Show N more** (pinned/active/focused
  rows stay visible).
  Row actions: **Move to project…**, **Unfile and move to home** (filed rows),
  rename, fork, summarize, and delete.
- **Footer:** one **Settings & tools** menu with a total spend line when spend
  is known (cost is observability only — no per-session budgets).

### Primary destinations and Settings & tools

- **Tasks:** scheduled task list and detail (§5).
- **Workflows:** **Build** and **Runs** tabs (§4). The sub-tab and open run
  survive reload; an unsaved canvas does not.
- **Runs:** Fleet attention lanes above a **Workflow runs** section — the same
  run list and detail shown at **Workflows → Runs**.
- **Projects:** project cards, **Open project**, and **Clone from GitHub**.

The single **Settings & tools** menu never duplicates primary destinations:

- **Fleet:** Insight, Dispatch, Verdict Inbox (review-count badge), Fleet
  Management, Live Wall, Agent Monitor, Activity (audit timeline).
- **Workspace:** Notes and Commands (per-provider slash commands).
- **App:** Sharing, Notifications, Theme, Keyboard shortcuts, Guide (“What
  Stoa can do”), Worktrees, and Agents (installed CLI versions and updates).

### Search (Quick Switcher)

**Ctrl/Cmd+K** (or **Search**) opens a deterministic palette — it never sends
text to a model, prefills an assistant, or runs writes. **Tab** cycles modes:

- **Sessions:** fuzzy search over name, path, agent, branch, and group, plus a
  command lane of pre-wired UI actions (New Session, views, dialogs, theme).
  Empty query lists pinned sessions then recents. Arrows + Enter open.
- **Code:** repository code search (when `ripgrep` is available).
- **Output:** cross-session terminal output and transcript search.

There is no conversational assistant front door: one-off instructions go to a
terminal prompt, and repeatable automation lives in **Workflows** or **Tasks**.

### Keyboard shortcuts (`UI-004`)

`mod` is `Ctrl` on Windows/Linux, `Cmd` on macOS. Only `mod+k` fires inside a
focused terminal; other global chords fire from app chrome outside inputs and
the terminal. **Shift+?** opens the shortcuts cheatsheet.

- Navigation: **mod+k** Search, **mod+b** sidebar, **mod+shift+a** next session
  needing attention, **Alt+↑/↓** previous/next session, **mod+shift+z**
  Workflows (Redo inside the focused builder), **mod+shift+l** Runs.
- Fleet views: **mod+shift+u** Insight, **mod+shift+x** Dispatch, **mod+shift+y**
  Verdict Inbox, **mod+shift+m** Live Wall.
- Panes: `mod+\` or Split right / Split down, **mod+shift+e** Files,
  **mod+shift+g** Git, **mod+shift+s** shell drawer.
- Editors: **Ctrl/Cmd+Enter** confirms supported modals; Escape closes the
  topmost surface and restores focus. Builder keys (Undo/Redo, Duplicate,
  Select all, Delete, shortcuts dialog) apply only while it is focused.

## 2. Projects and Unfiled sessions

A **project** is the folder your agents work in — never a record you must
create through a wizard first.

### Folder = project on session create

With New Session's **Project** on **Automatic (from working folder)** (not a
shell or existing-worktree attach), Stoa files the session by working folder:

- It adopts the **deepest registered project** containing the folder (keeping
  its name and defaults), or creates a project named after the folder's basename.
- **Your working directory is unchanged:** starting in `repo/packages/ui` can
  file the session under `repo` while still running in `repo/packages/ui`.
- **Never auto-registered:** home folder itself, volume/drive/UNC roots,
  anything inside `~/.stoa` (or custom `STOA_HOME`), non-existent paths, shells,
  and worktree attaches. Project-less sessions work inside home or a registered
  project folder and appear under **Unfiled sessions**; elsewhere they're refused.
- Choosing an explicit project always wins and bounds cwd inside its root.

### Moving, Open project, and Project Settings

- **Move to project…** requires cwd and worktree inside the target project.
  Changing cwd to a registrable folder also re-files the session there.
  **Unfile and move to home** sets cwd to `~` (unfiled sessions must stay within
  home). Deleting a project stops its running dev servers, removes its dev-server
  settings, and **unfiles** its sessions (never deletes them).
- **Open project** (sidebar `⋯` or Projects view) registers a picked folder
  without launching a session. **Clone from GitHub** clones a URL with progress
  feedback and registers the cloned path.
- **Project Settings** edits name, working directory, **Initial Prompt**
  (prepended to project sessions), **Dev servers** (manual or auto-detected
  from npm/Docker Compose), **Verify Command**, **Startup Commands**, and
  **Repositories** — not agent/model defaults (kept, chosen per session).

## 3. New Session

Fields appear in this order:

1. **Agent:** Claude Code (default), Codex, Hermes Agent, Kilo Code, Kimi Code,
   Prime Agent, OpenCode, FreeHand, or Qwen Code.
2. **Settings file:** Claude Code only (§3.1); a typed value stays in local form
   state if you switch agent.
3. **Model:** dropdown for static catalogs, free text for dynamic-model agents
   (Codex adds CLI suggestions). OpenCode's main TUI hides it (use `/models`
   inside); a non-default Settings file also hides it (§3.1).
4. **Name (optional):** auto-generated if blank.
5. **Working directory:** type or Browse (recents + git detection). Seeds from
   the chosen project on open (else first project, else `~`).
6. **Branch/worktree or multi-repo workspace:** in a git repo, new worktree off
   a base branch or attach an existing worktree. In a multi-repo non-git folder,
   pick sub-repos for one worktree each on one shared branch name (each off its
   own default branch).
7. **Project:** **Automatic (from working folder)** or a registered project.
   A project fills its folder, default agent (retired ids → Claude Code), and
   default model. **Automatic** keeps your folder; editing the folder re-derives
   the match while keeping a manually picked model.
8. **Advanced Settings** (closed by default): only **Auto-approve tool calls**
   (disabled where unsupported; warns that edits and shell commands run without
   asking).

No per-session budget (`SES-005`) or Playbooks (`SES-010`, `SES-011`,
`SES-012`), Initial Prompt box, or Enable orchestration toggle appears here;
dormant budget/playbook rows are never read into prompts. Repeatable recipes
belong in Workflows. Project initial prompt, boundary instructions, startup
commands, and worktree setup still apply (API callers can pass a seed prompt).
Spend is observability; Fleet and Dispatch run budgets are separate.

### 3.1 Claude Code settings file

Runs Claude Code with `claude --settings <file>` from its config folder
(`CLAUDE_CONFIG_DIR` or `~/.claude`), e.g. for another backend (Kimi, GLM).

- **Eligible names:** bare `.json` names (≤64 chars, alphanumeric first char,
  letters/digits/`.`/`_`/`-` only) containing `settings` or `config`
  (case-insensitive) — e.g. `kimi-settings.json`, never `providers.json`. Must
  be a plain file (no links) matching exact case. Blank or `settings.json` =
  default: no flag, normal model selection.
- **Picker and preview:** matching files render as chips or can be typed.
  Selecting one offers **View file (API keys shown as XXX)**, a server-masked
  JSON preview (never raw secrets).
- **Model ownership:** a non-default file decides the model — Stoa omits
  `--model` and passes `--settings` as one clean argv token (use `/model` in
  Claude Code to switch).
- **Failures, forks, containers:** invalid or missing files refuse creation.
  Forks/summarize-forks inherit the parent's file (a native fork can override
  or pass `settings.json` to opt out). Relaunch and summarize-fork re-check
  the file exists and refuse rather than use defaults. Containers get
  `--settings` unchanged, so the path must resolve inside the container.

## 4. Workflows: Build, Generate, and Start

**Workflows** (sidebar or **Ctrl/Cmd+Shift+Z**) has two tabs: **Build**
(default) and **Runs** (active-run badge plus **How Workflows work** help).

Build home lists saved workflows (name, `rev N`, step count, updated time):

- **Blank canvas:** one empty step. Set **Settings** (Project context,
  Worktree, Working directory, **Agents** 1–40, profiles), add nodes/edges,
  and edit steps in the inspector (agent, model, task, upstream
  `{{steps.<id>.output}}` references, dependencies, exit criteria, shared
  worktree).
- **From specifications:** pick a **Project**, **a specs.md file**
  (`.md`/`.markdown`) or **a specification folder** (`.md`/`.markdown`/`.txt`),
  **Agents** (1–40 — exact generated step count and max parallel workers),
  shared profile or separate **Conductor** and **Workers** profiles, and an
  optional summary. Sources must sit inside the project, be link-free, and fit
  file-count and size bounds.

**Generation vs Start:**

- **Generate** (only in the designer) runs a **one-shot, non-interactive
  planner** (the form's “Conductor” profile) returning a validated graph draft:
  **no terminal session, no save, no workers spawned, nothing run**. Manifest
  preview, file opening, Save, and Validate never launch a model.
- **Draft ready → Open draft on canvas** (confirming a dirty canvas) loads an
  **unsaved draft** for editing. Failed or stale generations never touch it.
- **Save** is in overflow `⋯` (**Save**, **Save as new**, **Save a copy**), with
  JSON import/export, **Tidy layout**, **Add note**, and **History** (last 10
  snapshots). Concurrent edits offer **Reload** or **Save as copy**.
- **Start** always runs a **current saved revision**: invalid graphs disable
  it; a dirty/unsaved canvas goes through **Save and review start** first.
  **StartReviewDialog** reviews pinned revision, folder/worktrees, workers,
  max parallel workers, and the auto-approve notice. **Start run** opens run
  detail on **Workflows → Runs**.
- Runs execute on the server via one DAG executor — separate from Fleet and
  **conductor-free**: internal `workflow_worker` sessions owned directly by the
  run, **no interactive conductor session**. Runs pin an immutable spec snapshot,
  survive browser disconnects, can be canceled, and become `interrupted` on
  server restart instead of resuming. Workers can't be attached as generic
  terminals; run detail lists session ids and shows **Open session** only for
  interactive ones.

Interactive MCP conductor orchestration still exists separately (§6): see
[Workflows](workflows.md).

## 5. Tasks

**Tasks** schedules durable work. Click **New task**, or open a row for detail.

- **What it does:**
  - **Prompt to a session:** an interactive session and prompt, queued for idle
    delivery. **Delivered** means queued, not finished; an identical prompt
    already queued coalesces as overlap.
  - **New agent session:** registered **project** (required), agent/model,
    optional name, seed prompt. Models clamp to the static catalog. Sessions
    launch with **auto-approve hard-wired off**, then get the queued prompt.
  - **Start a workflow:** saved workflow with **Pin revision N** or **Follow
    latest**. Only the current revision is executable: Follow latest resolves
    current at dispatch; a pin runs only while still current. **Succeeded**
    requires the linked workflow run to succeed.
- **Schedule and missed runs:** **Once**, **Every N minutes** (5–43,200),
  **Daily**, or **Weekly** in an IANA timezone (legacy rows keep UTC math).
  **Missed runs:** **Skip missed runs** or **Catch up once** (at startup fires
  the latest missed instant under 15 minutes old, coalescing older ones).
- **List, detail, and versions:** `SCH-UI-001` — list shows name, enabled state,
  next local occurrence in task timezone, target, last outcome/error, and
  overlap inline. `SCH-UI-002` — detail pairs definition and immutable ledger
  (version, actor, `(blocks the next run)`, status notes; `completed` and
  `waiting_approval` are legacy-only). `SCH-UI-003` — material edits bump
  `version` with conflict checks; old occurrences keep version/snapshot and
  legacy recurrence rules stay intact.
- **Enable and execution:** fires only while the **Stoa server process is
  running** (30-second tick + startup recovery; no cloud wake). MCP `action`
  tasks start paused behind **Enable (confirm proposal)**. Paused tasks never fire
  on their schedule (Run now still fires them); archived tasks never fire.
  A due tick during an active occurrence records **skipped
  (overlap)**. Preflight pauses a task with bounded `last_error` and no
  occurrence when its target is unavailable.
- **Run now and Cancel (`SCH-UI-004`):** **Enable/Pause**, **Run now**, and
  **Cancel** are distinct. **Run now** fires at the current version without
  changing cadence or `enabled` (works while paused; idempotent retries) and
  refuses overlap with a link to the blocking occurrence. Occurrence **Cancel**
  stops a running `start_workflow` run or pulls a `send_prompt` prompt still
  queued (API also allows `delivered` while queued; typed prompts can't be
  recalled). `create_session`, `dispatching` rows, and retired `assistant_turn`
  rows refuse cancel. Retired tasks are read-only (Archive/Delete only).
- **Pause, Archive, Delete (`SCH-UI-005`):** Pause never kills running work.
  **Archive** (confirmed default) pauses, hides from list, and keeps history.
  **Delete** (separately confirmed) permanently removes task and run history.

Full rules: [Scheduled tasks](assistant-and-scheduled-tasks.md). Web Push fires on
failed, interrupted, and missed occurrences, deep-linking into the task.

## 6. Terminal, workspace, and mobile essentials

- **Desktop contextual bar above a terminal:** tabs + New tab; context meter
  (Claude), auto-approve badge when on, **Files** and **Git** right drawers,
  **Compose prompt**, **Split right**, and `⋯` (**Pane actions**). Drawers default
  to closed for a fresh pane and restore their saved state from localStorage;
  **Back to terminal** exits full-pane views. On a phone, **Git** is a mobile-only
  full-pane view (not a drawer). `⋯` has Shell drawer, **Workers (N)** (MCP
  workers), Snippets, copy/paste, Add selection to agent, Attach file, Copy
  session ID, Detach from tmux, Split down, and Close pane.
- **Prompts, status, forks:** **Compose prompt** pastes straight into the active
  terminal and submits with Enter immediately (bypassing the queue); typed-ahead
  **Queue tasks** prompts enter the prompt queue for idle-boundary delivery
  (viewable in a queue dialog).
  Status reads the **rendered screen** — a finished turn is idle/ready; only a
  prompt, question, or error needs you. Resume/fork use provider-native flags
  where supported; sessions keep and forks inherit their settings file. Git
  diffs, worktrees, dev servers, Notes, and slash **Commands** remain canonical.
- **Interactive MCP conductor orchestration (still supported):** separate from
  conductor-free workflow runs. Session-create API callers can pass
  `enableOrchestration: true` (default off; not in New Session UI) to enable
  MCP `spawn_worker` tools; sessions with spawned workers show **Workers**.
  Over MCP, `run_pipeline` starts raw-spec runs (optional `conductorId`) and
  `schedule_create` with `action` creates paused tasks.
- **Phone navigation:** the sidebar becomes a swipeable drawer; the 48px bar's
  **More** menu holds **View** (**Terminal**, **Files**, the mobile **Git** view,
  and **Workers (N)** for conductors), **Previous session**/**Next session** with
  the context meter, and **Go to** destinations (with review counts). For
  LAN/Tailscale/tunnel access with auth, see [Mobile Access](../../README.md#mobile-access).

Design and responsive contract:

- `UI-001` — Tailwind CSS variables/tokens, Radix `components/ui` wrappers,
  `lucide-react` icons, `next-themes` light/dark/system; no second UI kit.
- `UI-002` — 32px desktop primary rows, 8px spacing increments, subtle borders,
  neutral accents with status color only for state, `0.5rem` radius.
- `UI-003` — compact `text-sm font-medium` titles and progressive disclosure
  over metric tiles or nested cards; default workspace home is a terminal tab.
- `UI-005` — short functional motion only; `prefers-reduced-motion` disables
  animations; no typing effects or pulsing idle status.
- `UI-006` — phone drawer + 48px `MobileTabBar` with at most five 44px controls
  (drawer, session picker, optional shield, **Compose prompt** / **Back to
  terminal**, **More** with **Go to**); detail panels stack full width
  (inspector below canvas, Tasks list then detail) with no horizontal overflow.
- `UI-007` — phone targets ≥44×44px even with 32px desktop rows; layouts fit
  **320px** width and primary actions (**New session** submit, **Start run**,
  task **Enable**) stay reachable.
- `UI-008` — loading skeletons, empty, error-with-Retry, offline, and stale-data
  states stay distinct; cached data shows an offline notice and a failed fetch
  never renders as “no items”.
- `UI-009` — Radix dialogs trap/restore focus, mark background inert, and carry
  accessible names/descriptions; icon buttons have labels and sidebar `⋯`
  triggers show on focus, open state, and coarse pointers.
- `UI-010` — one restrained polite live region per surface; polling updates
  DOM text without spam and terminal bytes never enter `aria-live`. (`UI-004`
  keyboard support is in §1.)
