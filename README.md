# Stoa

**Stoa is a self-hosted cockpit for running AI coding agents in real terminals — from any browser, including your phone.**

Point it at a folder, pick an agent, and Stoa spawns a live terminal session you can watch, steer, and reconnect to from anywhere on your network. It runs **natively on Windows, macOS, and Linux** — no WSL or tmux required on Windows — and your sessions keep running after you close the tab.

The in-app **Guide** (in **Settings & tools**) gives a plain-English tour of every feature.

## Features

- **Live wall** — watch every agent's terminal at once in a read-only WebSocket grid (uses the native `pty` backend).
- **Agent Monitor** — htop-style view of status, model, context %, tokens, cost, and child processes/ports, sorted by who needs attention.
- **Built-in workspace** — split panes, Git status/diffs/commits/PRs, file explorer, code and transcript search, and per-project dev servers.
- **Multi-repo workspace** — point a session at a folder of repos and pick several: each gets its own worktree on one shared branch, with a Git panel scoped to those worktrees.
- **Fork & search** — branch any agent conversation (native on Claude Code, scrollback-seeded on others); find Claude sessions by what the agent said.
- **Fleet coordination & MCP orchestration** — shared memory, notes, direct inter-agent messages, and scoped MCP tools for coordinating agents.
- **Tasks** — durable scheduled work (prompts, session creation, workflow starts) with an occurrence history and a missed-run policy.
- **Workflows** — visual DAG builder with draft generation from a specification file or folder, plus durable server-owned runs.
- **Automation** — GitHub issue Dispatch to PRs with a review gate and Verdict Inbox, custom slash commands, Best-of-N runs, and Fleet Management for goal-to-task plans.
- **Unattended ops** — self-healing watchdog, rate-limit auto-resume, spend tracking, and an offline prompt queue that replays on reconnect.
- **Agent updates** — **Settings & tools > Agents** shows installed agent CLI versions and runs each CLI's own updater on demand.
- **Cross-platform** — native pty backend on Windows, tmux on macOS/Linux by default; `STOA_BACKEND=tmux|pty` overrides.

## Projects and navigation

The sidebar leads with **Tasks**, **Workflows**, **Runs** (fleet attention lanes plus a Workflow runs section; workflow runs also have their own Runs tab inside Workflows), and **Projects**. Below them your sessions are grouped by project — sessions with no project sit in **Unfiled sessions** — with idle/stopped rows capped at five per project behind **Show N more**. Search and commands are in **Ctrl/Cmd+K** (or the Search row). Everything else — Insight, Dispatch, Verdict Inbox, Fleet Management, Live Wall, Agent Monitor, Activity, Notes, Commands, Sharing, Notifications, Theme, Keyboard shortcuts, Guide, Worktrees, Agents, and spend — lives in the single **Settings & tools** menu at the bottom of the sidebar.

**A project is the folder your agent works in — there is nothing to create beforehand.** In **New session** pick or type a working folder (or use the `…` menu beside New session for **Open project** or **Clone from GitHub**):

- If you leave the project selector on **Automatic (from working folder)** and the folder is inside an existing project, Stoa files the session under that project; otherwise Stoa registers the folder itself as a project named after it. The session always runs in the exact folder you asked for.
- Automatic registration applies to agent sessions in an existing folder only — never shell terminals, existing-worktree attaches, folders inside `~/.stoa` (where Stoa's worktrees live), your home folder itself, or a volume/drive root. Those still work when their folder is inside your home folder or an already-registered project.
- Moving a session to another folder re-files it under that folder's project (the same boundary rules apply).
- Agent and model are chosen per session; a project's settings hold folder-level options such as dev servers, startup/verify commands, an initial prompt, and repositories.

Sessions have no per-session spend cap: cost and pricing are plain observability, and session-create requests that send the removed `budgetUsd` or `playbookId` fields are refused with `400 REMOVED_FIELD`.

## Tasks and Workflows

### Tasks

Tasks schedule work against your fleet. A task pairs a target — send a prompt to a session, create a session, or start a workflow at a pinned revision (or always its latest) — with a rule: once, every N minutes, daily, or weekly in an IANA timezone (older hourly/daily/weekly recurrences still run on their original UTC math). Every fire is an immutable occurrence with a status: **delivered** means a prompt reached the session's queue (not that the agent finished), **succeeded** means the workflow run itself succeeded. Occurrences of the retired assistant-turn kind survive only as read-only history. While a previous occurrence is still in flight, the next one is skipped and recorded.

Tasks fire only while the Stoa server process is running on the machine (a 30-second tick). If the server was down across a due time, startup applies the task's missed-run policy: **skip** records the occurrence as missed and jumps to the next future time; **catch-up once** re-runs the latest missed time if it is less than 15 minutes old and coalesces anything older into one missed record. Work in flight when the server stopped is marked interrupted, never silently re-run.

From the Tasks view you enable, pause, or run a task now, cancel a single occurrence, archive a task (the default removal — hidden, history kept), or delete it (history removed too). Tasks can also be created over MCP or `/api/schedules`; one created by an advanced MCP action request always starts paused.

### Workflows

The Workflows view (`Ctrl/Cmd+Shift+Z`) has two tabs: **Build** and **Runs**. Build opens the saved-workflow list where you start from a **Blank canvas** or **From specifications**. **From specifications** takes a project, one `specs.md`-style file or one specification folder, an agent count, and harness/model profiles, and **Generate** returns a validated, editable draft on the visual canvas. Generation spawns no workflow sessions and runs nothing; **Start** is a separate review-and-confirm step.

Starting a run launches worker sessions in isolated worktrees — independent steps in parallel, failed steps skipping their dependents — and keeps per-step evidence on the run record. Runs are durable records owned by the server: they survive restarts, can be canceled, and a run that was in flight when the server stopped is marked interrupted on startup, not resumed. Both **Workflows > Runs** and the sidebar **Runs** destination show workflow runs alongside fleet work.

## Installation

> Stoa is not on npm yet. Use one of the methods below; `npm install -g @johnisag/stoa` will not work.

### Quick install (macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

The installer clones or updates Stoa in `~/.stoa/repo`, checks prerequisites, builds, and links `stoa` into `~/.local/bin`.

### Manual install

```bash
git clone https://github.com/johnisag/stoa
cd stoa
npm install --include=dev --legacy-peer-deps
npm run build
npm start  # http://localhost:3011
```

For development, `npm run dev` runs the server on port 3011 with hot reload (`STOA_PORT` changes the port).

### Windows (native)

Requires Node.js 24+ and Git. Install via winget:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Then either run the PowerShell installer:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
# If PowerShell refuses to run `stoa` (script execution disabled): stoa.cmd start
```

or install manually:

```powershell
git clone https://github.com/johnisag/stoa
cd stoa
npm install --include=dev --legacy-peer-deps
npm run build
npm start
```

The Windows installer clones or updates Stoa in `%USERPROFILE%\.stoa\repo`, installs dependencies, builds, and links `stoa` on a best-effort basis; it does not install tmux or an AI CLI.

Sessions survive browser disconnects everywhere. The underlying process also survives a server restart: via tmux on macOS/Linux, and via the Tier-2 pty-host daemon on Windows (default on Windows). If the daemon is unavailable, Windows falls back to Tier-1 (in-process), where sessions survive disconnects but not a server restart.

### Prerequisites

- Node.js 24+ and Git
- tmux (macOS/Linux default backend; not needed if you set `STOA_BACKEND=pty` — Windows uses native pty and does not need tmux)
- [ripgrep](https://github.com/BurntSushi/ripgrep) is bundled automatically via `@vscode/ripgrep` — nothing to install separately
- At least one agent CLI (or use a plain shell terminal): [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Hermes, [Kilo Code](https://github.com/Kilo-Org/kilocode), [Kimi Code](https://github.com/MoonshotAI/kimi-code), Prime Agent, OpenCode, FreeHand, or Qwen Code

## Supported Agents

| Agent       | Resume | Fork          | Auto-approve flag                            |
| ----------- | ------ | ------------- | -------------------------------------------- |
| Claude Code | ✅     | ✅ native     | `--dangerously-skip-permissions`             |
| Codex       | ❌     | ✅ scrollback | `--dangerously-bypass-approvals-and-sandbox` |
| Hermes      | ✅     | ✅ scrollback | `--yolo`                                     |
| Kilo Code   | ❌     | ✅ scrollback | —                                            |
| Kimi Code   | ✅     | ✅ scrollback | `--yolo`                                     |
| Prime Agent | ❌     | ✅ scrollback | —                                            |
| OpenCode    | ❌     | ✅ scrollback | `--auto`                                     |
| FreeHand    | ❌     | ✅ scrollback | —                                            |
| Qwen Code   | ❌     | ✅ scrollback | `--yolo`                                     |

**Resume**/**Fork** reflect what Stoa manages per session. **Fork** branches a conversation: Claude Code does it natively (`--fork-session`, full history); every other agent uses a scrollback fallback — a fresh session seeded with the parent's recent terminal output. **Auto-approve** is the flag Stoa passes when you enable "skip permissions". FreeHand also has no launch-prompt field, so initial prompts are typed inside its TUI; OpenCode's model is chosen with `/models` inside the session (Stoa passes no model flag for it).

**FreeHand connections.** A blank model uses FreeHand's active connection. Prefix a model with `kimi:`, `glm:` or `ali:` to select Stoa's built-in Anthropic-compatible connections instead, such as `kimi:k3.1-pro[1m]`, `glm:glm-5.4[1m]` or `ali:auto` (the Alibaba gateway picks the model per request); Stoa strips the prefix before launching FreeHand. Existing unqualified `glm-*` models keep the original Z.AI OpenAI-compatible coding connection. Save credentials once with `freehand login --key-env KIMI_API_KEY`, `--key-env GLM_API_KEY` or `--key-env ALI_API_KEY`; FreeHand resolves them from its own credential store when those environment variables are unset. Stoa never stores these keys or puts them in argv. FreeHand does not read Claude Code settings files.

**Settings file (Claude Code).** New Session's _Settings file_ field starts a Claude Code session with `claude --settings <file>`. It defaults to `settings.json`, which adds no flag — leave it there if you use the default settings and an Anthropic subscription. To run Claude Code against another provider (Kimi, GLM, Alibaba, …), keep that provider's settings in Claude Code's config folder (`$CLAUDE_CONFIG_DIR` if set, else `~/.claude`) in a file whose bare name starts with a letter/number, contains "settings" or "config", and ends in ".json" (for example `settings-kimi.json` or `configs-kimi.json`, 64 characters max), then pick it or type its exact name in the field. A path, symlink/junction, or non-matching name is refused — never swapped for another file. The listed files are clickable and open a preview with every API key replaced by `XXX`. A file other than the default also decides the model, so the Model picker steps aside for it — switch with `/model` inside the session.

A session keeps its file when it is resumed or forked, and every start checks that it is still the same plain file in that folder on the machine Stoa runs on — if it is gone or replaced, the launch stops with an error instead of silently using the default settings. Whatever else the file says applies too: one that sets `bypassPermissions` skips the permission prompts even with Auto-approve off. The file covers that session's own Claude Code only: Fleet workers, Dispatch sessions and the one-off summary that Summarize writes run on the default settings (the fresh session Summarize creates keeps the file).

## CLI Commands

```bash
stoa run         # Start Stoa and open the browser
stoa start       # Start in background
stoa stop        # Stop server
stoa restart     # Restart server
stoa status      # Show server status and URLs
stoa logs        # Tail server logs
stoa update      # Update to latest (see --channel below)
stoa doctor      # Preflight checks (Node, native modules, port, build, agents) with fix hints
stoa statusline  # Install the Claude rate-limit statusline hook (Agent Monitor quota)
stoa share       # Share securely over a Tailscale/cloudflared tunnel (token-gated, with QR)
stoa uninstall   # Remove Stoa and its data after confirmation (--yes to skip)
```

`stoa doctor` verifies your Node version, native modules (`better-sqlite3`, `node-pty`), npm `ignore-scripts` settings, port 3011, build artifacts, and installed agent CLIs, exiting non-zero for hard failures.

## Updating

```bash
stoa update
```

Stops the server, pulls latest `main`, reinstalls, rebuilds, and restarts after verifying production artifacts. It refuses to start from an incomplete build.

The Node CLI (including Windows) can track the latest immutable release tag instead of `main` with `stoa update --channel release`; return with `stoa update --channel main`. `STOA_UPDATE_CHANNEL` sets its default channel. The POSIX installer wrapper always updates `main`; to install a release there, set the channel at install time:

```bash
# macOS / Linux (env var goes on `bash`, the right side of the pipe)
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_CHANNEL=release bash
```

```powershell
# Windows PowerShell
$env:STOA_CHANNEL = "release"
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
```

## Mobile Access

For direct LAN or Tailscale access, set `STOA_HOST=0.0.0.0` (the default is loopback-only), restart Stoa, and open `http://<computer-ip>:3011`. Enable Stoa auth before exposing it beyond your machine. Alternatively:

- [Tailscale](https://tailscale.com): install Tailscale on your dev machine and phone, sign in with the same account, and open `http://100.x.x.x:3011`.
- `stoa share`: exposes Stoa over a Tailscale or cloudflared tunnel with token-gated links and a QR code. It fails closed unless auth is enabled and a local unauthenticated `HEAD /` returns `401` — restart Stoa with `STOA_REQUIRE_AUTH=1` so tunnel traffic is never treated as trusted loopback. Links can also grant read-only spectator access. (See **Settings & tools > Sharing** to manage links and origins.)

## Development and testing

```bash
npm run dev                          # Dev server on http://localhost:3011
npm run typecheck                    # tsc --noEmit
npm run test:changed                 # Changed unit tests while iterating
npm run test:unit -- test/providers.test.ts # One unit/integration test file
npm run test:pty                     # Real-PTY integration tests (sequential files)
npm test                             # Full unit + PTY gate (PTY crash retries)
npm run build                        # Production build
npx prettier --check .               # Format check (matches CI)
```

Tests must pass on Windows, macOS, and Linux without real `tmux` or agent binaries (mock command construction, spawn `node` for pty tests, isolate daemon sockets with `STOA_PTY_HOST_NAME`). CI runs the unit and PTY suites on all three OSes, typecheck and the production build on Linux, plus `surface-guard`, `prettier-check`, and `secret-scan`. Documentation-only changes (`docs/**`, `README.md`, `AGENTS.md`, `CLAUDE.md`) keep the required OS check names but skip install, tests, typecheck, and build.

## Documentation

- [AGENTS.md](AGENTS.md) — architecture, contributor principles, and the documentation gate
- [docs/setup/README.md](docs/setup/README.md) — detailed setup notes
- [docs/api.md](docs/api.md) — session coordination HTTP API
- [docs/v3/README.md](docs/v3/README.md) — detailed behavior specifications for Workflows, Tasks, and sessions

## License

MIT License — see [LICENSE](LICENSE). Stoa is a fork of the original AgentOS project; the upstream copyright is retained in [LICENSE](LICENSE) per the MIT terms.
