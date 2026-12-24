# Stoa

**Stoa is a self-hosted cockpit for running AI coding agents in real terminals — from any browser, including your phone.**

Point it at a folder, pick an agent, and Stoa spawns a live terminal session you can watch, steer, and reconnect to from anywhere on your network. It runs **natively on Windows, macOS, and Linux** — no WSL or tmux required on Windows — and your sessions keep running after you close the tab.

The in-app **Guide** (in **Settings & tools**) gives a plain-English tour of every feature.

## Features

- **Live wall** — watch up to 16 live agent terminals at once in a read-only WebSocket grid (requires the native `pty` backend; on `tmux` it shows a notice to switch backends). Its status dots currently all show idle/grey (see Agent Monitor).
- **Agent Monitor** — htop-style telemetry table of model, context %, tokens, cost, and child processes/ports (Claude usage/cost today, plus a quota gauge fed by `stoa statusline`). Live status is not wired into this view: status dots all render idle/grey and rows sort alphabetically by name, not attention-first.
- **Built-in workspace** — up to 4 split panes with persistent tabs, Git status/diffs/commits/PRs, file explorer, code search (bundled `@vscode/ripgrep`) and Claude transcript search, and per-project dev servers.
- **Multi-repo workspace** — point a session at a folder of repos and pick several: each gets its own worktree on one shared branch, with a Git panel scoped to those worktrees.
- **Fork & search** — branch Claude Code conversations natively (full history via `--fork-session`); find Claude sessions by what the agent said. Non-Claude agent forks currently only open a fresh session: their scrollback seed goes into the broken route prompt queue and is never delivered (plain shells cannot fork).
- **Compose prompt & queue limitations** — **Compose prompt** pastes the text straight into the active terminal (bracketed paste) and submits with Enter immediately; it bypasses the prompt queue and works. Typed-ahead "Queue tasks" prompts and API `/queue` enqueues are **not delivered today**: Next API routes and the `server.ts` status ticker hold separate module-local prompt queues, so items appear in the Queue dialog but the ticker never sees them. Offline browser queueing still replays queued prompt requests to the server on reconnect, but those land in the same undelivered route-side queue.
- **MCP orchestration** — opt-in interactive orchestration via the session-create API (`enableOrchestration: true`, not a New Session field) for Claude Code, Codex, Hermes Agent, Kilo Code, or Kimi Code: MCP `spawn_worker` tools and a Workers drawer, shared memory, notes, direct 1:1 inter-agent messages, plus Fleet and task-scheduling tools (privileged Fleet operations require issued capabilities). Separate from server-owned workflow runs.
- **Tasks** — durable scheduled work (prompts, session creation, workflow starts) with an occurrence history and a missed-run policy.
- **Workflows** — visual DAG builder with draft generation from a specification file or folder, plus durable server-owned runs.
- **Automation** — Dispatch to PRs from GitHub issues (default) or local backlog tasks, with verification, a review gate, a Verdict Inbox, and opt-in per-issue auto-merge (Linear `linear:TEAM` issue intake is also supported; Jira intake is not implemented). Plus custom slash Commands (Claude Code `~/.claude/commands` today) and Fleet Management for budgeted goal-to-plan runs with review and gated landings.
- **Unattended features** — spend tracking is built in and observational; unattended automation is opt-in and off by default via env flags, including stuck-session watchdog alerts (`STOA_AUTO_WATCHDOG=1`), hung Dispatch worker age reaping (`STOA_DISPATCH_WORKER_MAX_AGE_MS`), rate-limit auto-resume (`STOA_AUTO_RESUME=1`), auto-compact, and auto-answer (see `.env.example` and the [Setup guide](docs/setup/README.md)). Watchdog stuck-session alerts never type into or restart the agent.
- **Agent updates** — **Settings & tools > Agents** shows installed agent CLI versions and runs each CLI's own updater on click (never automatically).
- **Cross-platform** — native pty backend on Windows, tmux on macOS/Linux by default; `STOA_BACKEND=tmux|pty` overrides.

## Projects and navigation

The sidebar leads with **Search** (`Ctrl/Cmd+K` or the Search row — a deterministic palette for sessions and pre-wired UI actions, repository code search, and transcript search, never a model chat), **Tasks**, **Workflows** (`Ctrl/Cmd+Shift+Z`), **Runs** (fleet attention lanes plus a Workflow runs section; workflow runs also have their own Runs tab inside Workflows, and `Ctrl/Cmd+Shift+L` opens Runs), and **Projects**. Below them, under **New session**, sessions are grouped by project with **Unfiled sessions** at the bottom (or by session group path when you have no projects). Unpinned idle rows are capped at five per group behind **Show N more**; pinned, active, and focused rows stay visible. The sidebar is 240px by default, resizable or collapsible to a 48px icon rail (`Ctrl/Cmd+B` outside a terminal). Everything else — Insight, Dispatch, Verdict Inbox, Fleet Management, Live Wall, Agent Monitor, Activity, Notes, Commands, Sharing, Notifications, Theme, Keyboard shortcuts, Guide, Worktrees, Agents, and spend — lives in the single **Settings & tools** menu at the bottom of the sidebar.

**A project is the folder your agent works in — there is nothing to create beforehand.** In **New session** pick or type a working folder (or use the `⋯` **Projects and sessions** menu beside **New session** for **Open project**, **Clone from GitHub**, or **Kill all sessions**):

- If you leave the project selector on **Automatic (from working folder)** and the folder matches or is inside a registered project, Stoa files the session under the deepest such project; otherwise Stoa registers the folder itself as a project named after it. The session always runs in the exact folder you asked for.
- Automatic registration applies to agent sessions in an existing folder only — never shell terminals, existing-worktree attaches, non-existent paths, folders inside `~/.stoa` or a custom `STOA_HOME`, your home folder itself, or a volume/drive/UNC root. Project-less sessions still work in folders under your home directory or another root Stoa already knows (such as a registered project folder); other folders are refused. Choosing an explicit project sets Working Directory to that project's folder (pre-filling its stored defaults); a normal session's folder must lie inside it (subfolders allowed, escaping is refused) — agent and model remain editable per session.
- Moving an ordinary non-worktree agent session to another folder re-files it under that folder's project (the same boundary rules apply); the sidebar's **Move to project…** action requires its folder and worktree to be inside the target project.
- **Deleting a project** only removes the grouping and its dev-server settings: its sessions become Unfiled, and sessions and source folders are never deleted.
- Agent and model are chosen per session; a project's settings hold folder-level options such as name, folder, dev servers, startup/verify commands, an initial prompt, and repositories.

Sessions have no per-session spend cap: session cost and pricing are plain observability (Fleet and Dispatch run budgets are separate), and session-create requests that send the removed `budgetUsd` or `playbookId` fields are refused with `400 REMOVED_FIELD`.

## Tasks and Workflows

### Tasks

Tasks schedule work against your fleet. A task pairs one target — **prompt to a session** (queued for idle-boundary delivery on an interactive session on timer fires; see the **Run now** caveat below), **new agent session** (a registered project is required, the model clamps to the static catalog, and it launches with auto-approve hard-wired off before receiving its seed prompt), or **start a workflow** — with a rule: once, every N minutes (5–43,200), daily, or weekly in an IANA timezone (older hourly/daily/weekly UTC recurrences keep their original UTC math). For workflows, **Follow latest** runs whatever revision is current at dispatch, while a pinned revision is executable only while it still equals the current saved revision.

Every fire is an immutable occurrence with a status: **delivered** means a prompt target recorded its prompt as queued (and for **new agent session**, that its session row was created — not that the agent finished its turn), while **succeeded** on a workflow target means the linked workflow run itself succeeded. Prompts fired by the server's own scheduler timer use the server ticker's prompt queue and do deliver at idle; **Run now** fired from the Tasks UI/API enqueues into the route bundle's separate queue and is marked `delivered` even though the prompt never reaches the terminal. Overlaps are recorded as skipped (an identical prompt already queued also coalesces as overlap). Occurrences of the retired `assistant_turn` kind survive only as read-only history (archive/delete only). Tasks can also be created over MCP (`schedule_create` with an `action`) or `/api/schedules`; a task created by an MCP action request always starts paused for a human to enable.

Tasks fire only while the Stoa server process is running on the machine (a 30-second tick); nothing fires while Stoa or the machine is off. Downtime policy applies **at startup only**: **skip** (default) writes one `missed` record (noting coalesced older instants) and jumps to the next future time, while **catch-up once** runs the latest missed instant only if it is at most 15 minutes old and coalesces older ones into one `missed` record (older than 15 minutes behaves as `skip`). Overdue times during ordinary uptime (for example host sleep with the server still running) fire once on the next tick and skip intermediate instants without writing `missed` records.

Unavailable targets, missing/malformed workflows, and outdated pinned revisions fail preflight: the task is disabled with a bounded `lastError` and no new occurrence. Recovery never silently re-runs or marks ambiguous side effects delivered: in-flight `send_prompt` and unfinished `start_workflow` occurrences become `interrupted` (workflow runs still running at startup also become `interrupted`), while an ambiguous `create_session` is marked `failed` (`RECOVERY_BLOCKED`) and pauses the task. Failed and interrupted occurrences are never auto-retried.

From the Tasks view you enable, pause (never kills running work), or run a task now (works while paused without changing cadence/`enabled` and refuses overlap with a link to the blocker — subject to the prompt-delivery limitation above for prompt/session targets), archive a task (the default removal — paused, hidden, history kept), or delete it (history removed too). **Occurrence Cancel is currently unreliable for both kinds it accepts:** it runs only on `delivered` `send_prompt` and `running` `start_workflow` rows (`create_session`, `dispatching`, retired `assistant_turn`, and other statuses are refused). For a `delivered` prompt it searches the route-side queue, so a timer-fired prompt still sitting in the server ticker's queue is refused with "the prompt was already delivered to the terminal" and can still be pasted later. For a running scheduled workflow, cancel calls the route bundle's workflow controller, which has no live executor entry for server-scheduler runs — it marks the occurrence/run records `canceled` while workers keep running and new steps can keep launching, and cancel cannot be repeated once the row is terminal.

### Workflows

The Workflows view (`Ctrl/Cmd+Shift+Z`) has two tabs: **Build** and **Runs**. Build opens the saved-workflow list where you start from a **Blank canvas** or **From specifications** (or import a `BuilderDoc` JSON file). **From specifications** takes a project, one `.md`/`.markdown` file or one specification folder (`.md`/`.markdown`/`.txt` files) inside that project, an **Agents** count (1–40 — the generated step count and max parallel workers), a shared profile or separate **Conductor** and **Workers** harness/model profiles, and an optional summary. **Generate** (in the designer) runs a one-shot, non-interactive planner on the Conductor profile and returns a validated, editable graph draft: it creates no session, saves nothing, and starts nothing. Open the draft on the canvas, edit it, **Save** a revision (`⋯` menu, with optimistic locking), then **Start** — a separate review-and-confirm step that always runs a current saved revision (an unsaved/dirty canvas goes through **Save and review start** first).

Workflow runs execute on the server's DAG executor with no interactive conductor session — they are separate from Fleet and Dispatch. Steps become ready when their dependencies succeed and run in parallel up to the max parallelism, and failed steps skip their dependents. Worktree behavior is configurable: by default (`worktreePolicy: "new"`) each step spawns a `workflow_worker` session in a fresh isolated git worktree (falling back to the run's working directory if worktree creation fails), while shared-worktree steps (`worktreePolicy: "shared"`) reuse one worktree and clamp the run to one step at a time. Per-step status, timings, and evidence stay on the durable run record. Canceling a run started from **Workflows** (whose live executor lives in the route bundle's active-run map) aborts that executor. Runs started by the server's scheduler are started in a separate module copy, so canceling them from run detail or Tasks marks the database records `canceled` without aborting workers or stopping new steps from launching. Any run still nonterminal when the server stops is marked **interrupted** on startup — never resumed (its worktrees are kept). Both **Workflows > Runs** and the sidebar **Runs** destination show workflow runs alongside fleet work.

## Installation

> Stoa is not on npm yet. Use one of the methods below; `npm install -g @johnisag/stoa` will not work.

### Quick install (macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

The installer clones or updates Stoa in `~/.stoa/repo`, checks prerequisites, builds (with a forced native rebuild of `better-sqlite3` and `node-pty`), and links the bash `stoa` wrapper into `~/.local/bin` (add it to `PATH` if needed and open a new terminal). Piping into `bash` is non-interactive: missing OS prerequisites default to yes, AI CLI installation is skipped, and guarded remote helper scripts (Homebrew, Node.js, Claude Code) refuse to download and run unless `STOA_ALLOW_REMOTE_INSTALL=1` is set — see the [Setup guide](docs/setup/README.md) for fresh-machine options.

### Manual install

`node scripts/stoa.js install` runs dependencies (`--include=dev --legacy-peer-deps`), a forced native rebuild (`--ignore-scripts=false`, which overrides a global `ignore-scripts=true`), the production build, and `.next` artifact verification. Plain `npm install` can silently skip native builds when `ignore-scripts` is enabled.

```bash
git clone https://github.com/johnisag/stoa
cd stoa
node scripts/stoa.js install
npm link       # optional: put `stoa` on PATH via the Node CLI
stoa start     # background server (or: node scripts/stoa.js start)
```

For a foreground server instead of background `stoa start`, use `npm start` (or `node scripts/stoa.js run`). For development, run `npm install --include=dev --legacy-peer-deps` and then `npm run dev`, which runs `tsx server.ts` in the foreground on port 3011 with Next.js dev mode (`STOA_PORT` changes the port; restart after changing server code). Running beside an installed copy? Set a distinct `DB_PATH`, `STOA_PORT`, `STOA_PTY_HOST_NAME`, and (for background starts) `STOA_HOME` so the two instances don't share a database, port, or sockets — if you copy `.env.example` to `.env`, note it sets `DB_PATH=./stoa.db` (repo-local), whereas Stoa's default without `DB_PATH` is the shared `$STOA_HOME/stoa.db`.

### Windows (native)

Requires Node.js 24+ and Git. Install via winget, then open a **fresh PowerShell window** so `node` and `git` are on `PATH`:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Then either run the PowerShell installer:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
# If PowerShell refuses to run `stoa` (script execution disabled) or linking didn't land on PATH:
stoa.cmd start
# or: node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" start
```

or install manually:

```powershell
git clone https://github.com/johnisag/stoa
cd stoa
node scripts/stoa.js install
npm link       # optional
node scripts/stoa.js start
```

The Windows installer clones or pulls `%USERPROFILE%\.stoa\repo`, installs dependencies (`npm install --include=dev --legacy-peer-deps`), builds, verifies `.next` artifacts, and runs `npm link` on a best-effort basis (no forced native rebuild). It does not install tmux, ripgrep, or an AI CLI.

Sessions survive browser disconnects everywhere. tmux sessions also survive a server restart. With the `pty` backend, an out-of-process **pty-host daemon (Tier 2)** is on by default and owns terminals across server restarts; set `STOA_PTY_HOST=0` (or `false`/`off`) to opt out. If the daemon is unreachable at startup, Stoa falls back for the whole process to in-process **Tier 1**, where sessions survive browser disconnects but die with the server. **Windows restart caveat:** `stoa stop`, `stoa restart` (and therefore `stoa update`) run `taskkill /T /F` on the server process tree, which can also kill a child pty-host daemon and its sessions — do not rely on those commands preserving `pty` sessions on Windows.

### Prerequisites

- Node.js 24+ and Git
- tmux (default session backend on macOS/Linux and checked by the bash installer; not needed on Windows or with `STOA_BACKEND=pty`)
- [ripgrep](https://github.com/BurntSushi/ripgrep) is bundled automatically via `@vscode/ripgrep` for code search — nothing to install separately (though the macOS/Linux bash installer also checks for system `rg` on `PATH`)
- C++ build tools only if prebuilt binaries for `better-sqlite3`/`node-pty` are unavailable (Xcode Command Line Tools on macOS, `build-essential` on Debian/Ubuntu, or Visual Studio Build Tools with Desktop development with C++ on Windows)
- Optional: [GitHub CLI (`gh`)](https://cli.github.com/) — needed for GitHub issue Dispatch and for PR create/merge. Linear issue intake (`linear:TEAM` repo slug) also needs `LINEAR_API_KEY`.
- At least one agent CLI (or use a plain shell Terminal with none) — install it and **sign in once in a regular terminal** so Stoa opens an authenticated TUI: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Hermes Agent, [Kilo Code](https://github.com/Kilo-Org/kilocode), [Kimi Code](https://github.com/MoonshotAI/kimi-code), Prime Agent, OpenCode, FreeHand, or Qwen Code (see the [Setup guide](docs/setup/README.md) for install commands and binary names — Prime Agent's binary is `prime-agent`). FreeHand's native Windows support is a source-built Preview.

## Supported Agents

| Agent        | Resume | Fork       | Auto-approve flag                            |
| ------------ | ------ | ---------- | -------------------------------------------- |
| Claude Code  | ✅     | ✅ native  | `--dangerously-skip-permissions`             |
| Codex        | ❌     | ⚠️ no seed | `--dangerously-bypass-approvals-and-sandbox` |
| Hermes Agent | ✅     | ⚠️ no seed | `--yolo`                                     |
| Kilo Code    | ❌     | ⚠️ no seed | —                                            |
| Kimi Code    | ✅     | ⚠️ no seed | `--yolo`                                     |
| Prime Agent  | ❌     | ⚠️ no seed | —                                            |
| OpenCode     | ❌     | ⚠️ no seed | `--auto`                                     |
| FreeHand     | ❌     | ⚠️ no seed | —                                            |
| Qwen Code    | ❌     | ⚠️ no seed | `--yolo`                                     |

**Resume**/**Fork** reflect what Stoa manages per session. **Resume** re-attaches a fresh process to the agent's own saved session where Stoa captures its id (Claude Code `--resume`, Hermes Agent `--resume`, Kimi Code `--session`); Hermes resume is best-effort because Hermes flushes session JSON on clean exit, so a hard-killed session may fall back to a fresh start. **Fork** branches a conversation differently by provider: Claude Code (`✅ native`) passes `--resume <id> --fork-session` at launch for a full native branch. For every other agent Stoa builds a scrollback seed (up to 200 lines, capped at 16,000 characters of the parent's rendered output) and enqueues it into the prompt queue from the fork API route — **that route-side queue is never drained by the server ticker today**, so those forks (`⚠️ no seed` above) launch a fresh session with the parent's folder/model/settings but without the conversation context (snapshot forks hit the same prompt-queue bug). **Auto-approve** is the flag Stoa passes when you enable **Auto-approve tool calls** (full bypass); agents with `—` have no bypass flag and the dialog disables that toggle for them.

**Models.** Claude Code uses a static catalog dropdown (default `sonnet`, `--model`), and on resume/fork Stoa omits `--model` so Claude restores the session's own model. Every other agent except OpenCode uses a free-text model field: Hermes Agent defaults to `kimi-k3` (`-m`) and Prime Agent to `kimi-coding/k3.1-pro` (`--model`), while Codex (`--model`, with dynamic `codex debug models` suggestions), Kilo Code (`--model`), Kimi Code (`-m`), FreeHand (`--model`), and Qwen Code (`-m`) default to blank — blank means the CLI's own configured default and no model flag. OpenCode's model is chosen with `/models` inside its TUI (Stoa passes no model flag and hides the model field).

**Launch prompts, Dispatch, and Fleet eligibility.** Only Claude Code and Codex (positional prompt), OpenCode (`--prompt`), and Qwen Code (`--prompt-interactive`) have a launch-prompt flag wired into Stoa's argv builder. Hermes Agent, Kilo Code, Kimi Code, and Prime Agent do not — their timer-fired `create_session` seed prompts are instead delivered through the server ticker's idle prompt queue (manual **Run now** of those tasks hits the route-queue bug above). FreeHand has no launch-prompt flag and sets `supportsInitialPrompt: false`, so Dispatch and Auto mode refuse it and scheduled `create_session` tasks skip its seed prompt. Unattended **Fleet** workers additionally require both an auto-approve flag and a launch model flag: Fleet is open to Claude Code, Codex, Hermes Agent, Kimi Code, and Qwen Code, and excludes Kilo Code, Prime Agent, OpenCode, and FreeHand.

**FreeHand connections.** A blank model uses FreeHand's active connection. Prefix a model with `kimi:`, `glm:` or `ali:` to select Stoa's built-in Anthropic-compatible connections instead, such as `kimi:k3.1-pro[1m]`, `glm:glm-5.4[1m]` or `ali:auto` (the Alibaba gateway picks the model per request); Stoa strips the prefix before launching FreeHand. Existing unqualified `glm-*` models keep the original Z.AI OpenAI-compatible coding connection. Save credentials once with `freehand login --key-env KIMI_API_KEY`, `--key-env GLM_API_KEY` or `--key-env ALI_API_KEY`; FreeHand resolves them from its own credential store when those environment variables are unset. Stoa never stores these keys or puts them in argv. FreeHand does not read Claude Code settings files.

**Settings file (Claude Code).** New Session's _Settings file_ field starts a Claude Code session with `claude --settings <file>`. It defaults to `settings.json` (or blank), which adds no flag — leave it there if you use the default settings and an Anthropic subscription. To run Claude Code against another provider (Kimi, GLM, Alibaba, …), keep that provider's settings in Claude Code's config folder on the Stoa server (`$CLAUDE_CONFIG_DIR` if set, else `~/.claude`) in a plain regular file whose bare name is at most 64 characters, starts with a letter or digit, uses only letters/digits/`.`/`_`/`-`, contains `settings` or `config` (case-insensitive), and ends in `.json` (for example `settings-kimi.json` or `configs-kimi.json`; `providers.json` does not qualify). Match the on-disk filename's exact case. A path, symlink/junction, or non-matching name is refused (`400`) — never swapped for another file. Selecting a listed file offers a preview with API keys/secrets masked as `XXX` (never raw keys). A file other than the default also decides the model, so the Model picker steps aside for it (Stoa omits `--model`) — switch with `/model` inside the session.

A session keeps its file when it is resumed or forked, and every launch re-checks on disk that it is still a plain regular file matching exact case in that folder on the machine Stoa runs on — if it is gone or replaced, launch fails with HTTP `409` instead of silently using the default settings. Whatever else the file says applies too: one that sets `bypassPermissions` skips the permission prompts even with Auto-approve off. The file covers that session's own Claude Code only: workflow and Fleet workers, Dispatch sessions, and the one-off summary that Summarize writes run on the default settings (the fresh session Summarize creates keeps the file).

## CLI Commands

Two `stoa` entry points exist in a standard install: the **Node CLI** (`scripts/stoa.js` — via `npm link`, `stoa`/`stoa.cmd` on Windows, or `node scripts/stoa.js`) and, on macOS/Linux when installed with `install.sh`, the **bash wrapper** at `~/.local/bin/stoa` (which manages `$STOA_HOME/repo`, delegates `doctor`, `share`, and `statusline` to the Node CLI, and differs on a few commands noted below and in the [Setup guide](docs/setup/README.md#cli-commands)).

```bash
stoa install     # Deps (--include=dev --legacy-peer-deps), forced native rebuild, build, .next check (no PATH link)
stoa run         # Start Stoa and open browser (Node CLI: foreground npm start; bash wrapper: detached via start if needed)
stoa start       # Start detached in background (tracked via $STOA_HOME/stoa.pid; Node CLI checks .next)
stoa stop        # Stop server (removes PID file)
stoa restart     # Restart server (stops, then starts even if it was stopped)
stoa status      # Show status from the PID file, port, and URLs
stoa logs        # Tail server logs
stoa update      # Update to latest main or release tag (see --channel and Updating below)
stoa doctor      # Preflight checks (Node, Git, deps/native modules, port, build, agents) with fix hints
stoa statusline  # Install the opt-in Claude rate-limit statusline hook (never overwrites a different one)
stoa share       # Share over a public Tailscale Funnel or cloudflared tunnel (token-gated, with QR; foreground)
stoa uninstall   # Remove Stoa and its data after confirmation (--yes to skip; non-TTY requires --yes)
```

`stoa doctor` hard-fails (exit 1) on Node older than 24, missing Git or `node_modules`, unloadable native binaries (`better-sqlite3`, `node-pty`), or an invalid/foreign-occupied `STOA_PORT` (default 3011, probed on `STOA_HOST` unless Stoa already holds its PID file). It only warns (exit 0) on npm `ignore-scripts=true`, a missing `.next` build, no agent CLIs found, or the Claude statusline hook not being installed (checked when `claude` is present).

`npm start` and `npm run dev` run in the foreground and write **no** PID file, so `stoa status`/`stoa stop` do not track them. Background logs live at `$STOA_HOME/logs/stoa.log` for the Node CLI and `$STOA_HOME/stoa.log` (rotated above 10 MB) for the bash wrapper.

## Updating

```bash
stoa update
```

`stoa update` updates the checkout its entry point belongs to (`$STOA_HOME/repo` for the bash wrapper, its own checkout for the Node CLI), not a separate dev clone you are standing in. Both refuse real uncommitted changes (`next-env.d.ts` build churn is discarded first by the Node CLI), stop the server if running, and **restart only if it was running before**. The **Node CLI** fetches `origin` and tags and tracks `origin/main` or the newest stable `vMAJOR.MINOR.PATCH` tag; the **POSIX bash wrapper** always tracks `origin/main` (fast-forward only) and skips install/build if the commit did not change. On a new commit both run `npm install --include=dev --legacy-peer-deps`, force-rebuild `better-sqlite3 node-pty` with `--ignore-scripts=false`, run `npm run build`, and verify `.next` production artifacts, restoring the previous server on failure if `.next` is still intact and it had been running.

The Node CLI (including Windows) can track the latest immutable release tag instead of `main` with `stoa update --channel release`; return with `stoa update --channel main`. `STOA_UPDATE_CHANNEL` sets its default channel. The POSIX installer wrapper always updates `main` (`--channel release` is rejected with exit 1); to install a release at install time, set the channel on the installer:

```bash
# macOS / Linux (env var goes on `bash`, the right side of the pipe)
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_CHANNEL=release bash
```

```powershell
# Windows PowerShell
$env:STOA_CHANNEL = "release"
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
```

Release checkouts sit on a **detached HEAD**: run `stoa update --channel main` (or `git -C ~/.stoa/repo checkout main`) before re-running a raw installer script. On Windows, `stoa update` stops the server via `taskkill /T /F`, which can also kill the pty-host daemon and its live sessions.

## Mobile Access

For direct LAN or Tailscale access, persist `STOA_HOST=0.0.0.0` (or one interface's IP) in the checkout's `.env` (`~/.stoa/repo/.env` or `%USERPROFILE%\.stoa\repo\.env` for installer checkouts — default bind is loopback `127.0.0.1`) and restart Stoa. Token auth is enabled by default, and only loopback callers are trusted without a token: non-loopback clients must present one, so open `http://<computer-ip>:3011/?token=<your-token>` with the master token from `$STOA_HOME/token` (`~/.stoa/token` by default, or `STOA_TOKEN`). The first visit sets an `HttpOnly` cookie and redirects to the clean URL; later visits need no `?token=`. Never set `STOA_AUTH=off` on a LAN. Alternatively:

- [Tailscale](https://tailscale.com): install Tailscale on your dev machine and phone and sign in with the same account, then open `http://100.x.x.x:3011/?token=<your-token>`. On a tailnet you trust, `STOA_TRUST_TAILSCALE=1` grants token-free admin to Tailscale IP ranges (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`).
- `stoa share`: runs in the foreground until Ctrl+C and exposes Stoa over **Tailscale Funnel** (preferred when `tailscale` is on `PATH`) or a **cloudflared** quick tunnel. Both produce **public internet** URLs (Tailscale Funnel `*.ts.net` URLs are not tailnet-only) — treat the tokenized link as a credential. `stoa share` fails closed unless `STOA_AUTH` is not `off`, a token exists, a live local unauthenticated `HEAD /` probe returns `401` — restart Stoa with `STOA_REQUIRE_AUTH=1` in `.env` so tunnel traffic from localhost is never treated as trusted loopback — and `tailscale` or `cloudflared` is on `PATH`. It prints a tokenized admin link with a QR code and registers the tunnel origin in `$STOA_HOME/shared-origins` (read live for WebSocket origin checks while it runs). For named revocable `admin` or read-only `observer` spectator device links, use **Settings & tools > Sharing** in the app (`observer` allows reads and Live Wall streaming but no mutations or terminal input); `STOA_ALLOWED_ORIGINS` in `.env` allowlists extra WebSocket origins behind a reverse proxy. Keep `STOA_REQUIRE_AUTH=1` set for as long as you share.

## Development and testing

```bash
npm run dev                          # Dev server on http://localhost:3011 (foreground tsx server.ts)
npm run lint                         # eslint .
npm run typecheck                    # tsc --noEmit
npm run test:changed                 # Changed unit tests while iterating (shortcut only)
npm run test:unit -- test/providers.test.ts # One unit/integration test file
npm run test:pty                     # Real-PTY integration tests (sequential files)
npm test                             # Full unit + PTY gate (retries the PTY project up to 3 times locally)
npm run build                        # Production build (next build)
npx prettier --check .               # Format check (matches CI)
```

Before every commit, `npx tsc --noEmit`, `npm test`, and `npm run build` must all be green (the pre-commit hook formats staged files and typechecks, and checks surface pins); `test:changed` and single-file runs are iteration shortcuts only. Changes under `scripts/` or other pinned surfaces must re-pin `security/surface-pins.json` with `node scripts/guard-surfaces.mjs --update` in the same commit.

Tests must pass on Windows, macOS, and Linux without real `tmux` or agent binaries (mock command construction, spawn `node` for pty tests, isolate daemon sockets with `STOA_PTY_HOST_NAME`, use the per-worker temp `DB_PATH` pinned by `test/setup.ts`). CI pins Node `24.18.0` and runs the unit and PTY suites on all three OSes, typecheck and the production build on Linux, plus `surface-guard`, `prettier-check`, and `secret-scan`. CI retries PTY runs only on native worker crash signatures — deterministic failures stop immediately. Documentation-only changes (`docs/**`, `README.md`, `AGENTS.md`, `CLAUDE.md`) keep the required OS check names but skip install, tests, typecheck, and build; `surface-guard`, `prettier-check`, and `secret-scan` still run.

## Documentation

- [AGENTS.md](AGENTS.md) — architecture invariants, cross-platform rules, verification and review gates, and the documentation gate
- [docs/setup/README.md](docs/setup/README.md) — detailed setup notes, CLI entry points, environment variables, tokens/scopes, tunnels, and troubleshooting
- [docs/api.md](docs/api.md) — HTTP and WebSocket API reference (auth/scopes/tokens, session coordination, projects/sessions, workflows, scheduled tasks)
- [docs/v3/README.md](docs/v3/README.md) — living behavior specs of the shipped product (shell/UX, projects and sessions, Workflows, Tasks, architecture; folder name kept for link stability)
- [.env.example](.env.example) — documented environment variables, including opt-in unattended and export flags

## License

MIT License — see [LICENSE](LICENSE). Stoa is a fork of the original AgentOS project; the upstream copyright is retained in [LICENSE](LICENSE) per the MIT terms.
