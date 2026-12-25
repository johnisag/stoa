# Stoa Setup Guide

Stoa is a self-hosted web cockpit for running AI coding agents in real terminals, natively on **Windows, macOS, and Linux** (no WSL or tmux on Windows). Reach it locally, from a phone over LAN/Tailscale, or through a token-gated tunnel. Stoa installs from its GitHub source checkout — `npm install -g @johnisag/stoa` is not supported.

## Quick install (macOS / Linux)

Install **Git** first (`install.sh` requires it). Then:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

The POSIX installer clones `https://github.com/johnisag/stoa.git` into `~/.stoa/repo` (or `git pull --ff-only` there) and runs the bash `scripts/stoa install`, which:

- Checks Node.js 24+, Git, tmux, and system `rg` on `PATH` (offering package-manager installs; code search itself uses the bundled `@vscode/ripgrep` binary).
- Checks for AI coding CLIs; if none are found, offers Claude Code or Codex interactively and skips AI CLI installation by default in non-interactive mode. Then runs `npm install --include=dev --legacy-peer-deps`, forces a native rebuild with `npm rebuild better-sqlite3 node-pty --ignore-scripts=false`, and runs `npm run build` and verifies `.next` artifacts.
- Links `~/.local/bin/stoa` to `~/.stoa/repo/scripts/stoa` and, if needed, adds `~/.local/bin` to `PATH` in your shell rc file (open a new terminal or `export PATH="$HOME/.local/bin:$PATH"` afterward).

### Non-interactive `curl | bash` caveats

Piping into `bash` leaves stdin non-interactive: missing OS prerequisites default to **yes**, and AI CLI installation is **skipped** (the Stoa install continues and succeeds without an agent CLI). Guarded remote-script helpers (Homebrew bootstrap, Node.js, or Claude Code when chosen interactively) still refuse to download and run scripts — failing that install step — unless `STOA_ALLOW_REMOTE_INSTALL=1` is set. On a fresh machine, either install an agent CLI yourself (before or after), download the script and run it interactively to choose one, or explicitly allow remote helpers when prerequisites need them:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_ALLOW_REMOTE_INSTALL=1 bash
```

System packages (apt/dnf/yum/pacman) do not use that guard. To skip the bash installer's tmux/system-`rg` checks (e.g. Linux with `STOA_BACKEND=pty`), use [Manual install](#manual-install) (`scripts/stoa.js` checks neither).

### Release channel at install time

Installers track `main` by default. For the latest stable `vMAJOR.MINOR.PATCH` tag (detached HEAD), pass `release`:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_CHANNEL=release bash
```

For a downloaded script run `bash install.sh --channel release` (flag wins over env). On Windows PowerShell set `$env:STOA_CHANNEL = "release"` before `irm ... | iex` (and `Remove-Item Env:STOA_CHANNEL` after), or download and run `.\install.ps1 -Channel release`.

## Windows (native)

Windows uses the native node-pty (`pty`) backend — no WSL or tmux. Requires **Node.js 24+** and **Git**:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Open a **fresh PowerShell window** (so `node` and `git` are on `PATH`), then:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
```

The PowerShell installer verifies Node 24+, `git`, and `npm` (printing `winget` remediation if missing), clones or pulls `%USERPROFILE%\.stoa\repo`, runs `npm install --include=dev --legacy-peer-deps` and `npm run build`, verifies `.next` artifacts, and runs `npm link` on a best-effort basis. It does not install tmux, ripgrep, or an AI CLI, and does not force-rebuild native modules.

Open `http://localhost:3011`. If PowerShell's execution policy blocks the `stoa` shim or linking did not land on `PATH`, use either fallback:

```powershell
stoa.cmd start
# Or:
node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" start
```

## Manual install

Clone Stoa anywhere (`~/.stoa/repo` / `%USERPROFILE%\.stoa\repo` matches the standard layout). `scripts/stoa.js` is plain CommonJS and runs before `node_modules` exists:

```bash
# macOS / Linux
git clone https://github.com/johnisag/stoa ~/.stoa/repo
cd ~/.stoa/repo
node scripts/stoa.js install   # deps + forced native rebuild + build + artifact check
npm link                       # optional: `stoa` on PATH via Node CLI
node scripts/stoa.js start     # or: stoa start
```

On Windows PowerShell the same steps are `git clone https://github.com/johnisag/stoa "$env:USERPROFILE\.stoa\repo"`, `Set-Location "$env:USERPROFILE\.stoa\repo"`, `node scripts/stoa.js install` (optional `npm link`), and `node scripts/stoa.js start`.

- `npm link` links the Node CLI (`scripts/stoa.js`); it does not remove `~/.local/bin/stoa`. Whichever comes first on `PATH` wins — check with `command -v stoa` or `(Get-Command stoa).Source`.
- `npm start` runs `cross-env NODE_ENV=production tsx server.ts` in the foreground (Ctrl+C stops it) and writes **no** PID file, so `stoa status`/`stop` do not track it.
- Background `stoa.js start` writes `$STOA_HOME/stoa.pid` and appends to `$STOA_HOME/logs/stoa.log`.

### Development setup

For working on Stoa itself in a checkout:

```bash
npm install --include=dev --legacy-peer-deps
npm run dev   # foreground tsx server.ts on http://localhost:3011 (STOA_PORT honored)
```

`npm run setup` (`scripts/setup.js`) is an optional dev bootstrap: checks prerequisites, copies `.env.example` to `.env` if absent, runs plain `npm install`, and prints `npm run dev` — it does not build `.next` or link `stoa`.

Running a dev instance beside an installed copy: `.env.example` sets `DB_PATH=./stoa.db` (repo-local, relative to cwd), whereas the default without `DB_PATH` is shared `$STOA_HOME/stoa.db`. Remove/change that `.env` line to separate databases, and give concurrent instances distinct `STOA_PORT`, `DB_PATH`, and `STOA_PTY_HOST_NAME` (plus distinct `STOA_HOME` for background CLI starts so PID/log files don't collide).

## Prerequisites

| Requirement                   | Details                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js 24+ and npm           | Required on every OS (`engines.node` is `>=24`).                                                                                                                                                                                                                                                            |
| Git                           | Required for clone/update, worktrees, Git panels, and Dispatch.                                                                                                                                                                                                                                             |
| tmux                          | Default session backend on macOS/Linux. Not needed on Windows or with `STOA_BACKEND=pty`. Checked by the bash installer, not the Node CLI.                                                                                                                                                                  |
| ripgrep                       | Runtime search uses the bundled `@vscode/ripgrep` binary; only the bash installer checks for system `rg`.                                                                                                                                                                                                   |
| C++ build tools (conditional) | `better-sqlite3` and `node-pty` usually download prebuilds. If compiling is needed: Xcode Command Line Tools (`xcode-select --install`) on macOS, `build-essential` on Debian/Ubuntu (or distro Development Tools) on Linux, or Visual Studio Build Tools with **Desktop development with C++** on Windows. |
| GitHub CLI (`gh`)             | Optional; needed for GitHub issue Dispatch and PR create/merge.                                                                                                                                                                                                                                             |

### AI coding CLIs

Install at least one CLI below (or use a plain **Terminal** session via the `shell` provider with none) and **sign in once in a regular terminal** so Stoa opens an authenticated TUI.

| Agent       | Provider       | Binary on `PATH` | Example install                                                            |
| ----------- | -------------- | ---------------- | -------------------------------------------------------------------------- |
| Claude Code | Anthropic      | `claude`         | `npm install -g @anthropic-ai/claude-code` (or official native installer)  |
| Codex       | OpenAI         | `codex`          | `npm install -g @openai/codex`                                             |
| Hermes      | Nous Research  | `hermes`         | Hermes install instructions                                                |
| Kilo Code   | Kilo           | `kilo`           | `@kilocode/cli` / Kilo's CLI instructions                                  |
| Kimi Code   | Moonshot AI    | `kimi`           | Moonshot AI's Kimi Code instructions                                       |
| Prime Agent | PrimeIntellect | `prime-agent`    | PrimeIntellect's instructions (not `prime`)                                |
| OpenCode    | Anomaly        | `opencode`       | OpenCode's instructions                                                    |
| FreeHand    | Microsoft      | `freehand`       | FreeHand's instructions (native Windows support is a source-built Preview) |
| Qwen Code   | Alibaba        | `qwen`           | `npm install -g @qwen-code/qwen-code`                                      |

- `stoa doctor` and the first-run checklist look for those exact binary names.
- **Settings & tools > Agents** lists installed CLIs and runs each CLI's own updater on click; Stoa never updates agent CLIs automatically.
- OpenCode picks its model inside its TUI with `/models` (Stoa passes no model flag).

### Session backends and terminal survival

- Default backend: **tmux on macOS/Linux**, **pty on Windows**; override with `STOA_BACKEND=tmux|pty` (case-insensitive). Closing a browser tab never kills a session's terminal process.
- tmux sessions survive a Stoa web-server restart. With `pty`, the out-of-process **pty-host daemon (Tier 2)** is on by default and owns terminals across server restarts; if unreachable at startup Stoa falls back to in-process **Tier 1** (survive browser disconnects, die with the server). Set `STOA_PTY_HOST=0` (or `false`/`off`) to opt out.
- On Windows, `stoa stop`/`restart` run `taskkill /T /F` on the server process tree, which can also kill a pty-host daemon spawned as its child (and its sessions). Do not rely on every Windows restart preserving `pty` sessions; tmux sessions are unaffected.

## After installation: projects, sessions, and workflows

Open `http://localhost:3011` (loopback is trusted by default, no local login). **Settings & tools > Guide** tours the UI; `Ctrl/Cmd+K` (or sidebar **Search**) opens search/commands. A dismissible first-run checklist suggests installing an agent and starting a session — it is not a gate.

### Projects and sessions (folder = project)

A **project is simply the folder your agent works in**; you never have to create one in advance.

- In **New session**, enter a **Working Directory** and pick an **Agent** and **Model**. The **Project** selector defaults to **Automatic (from working folder)** (or an explicit project).
- With **Automatic** (or `projectId` omitted/null), Stoa files the session under the deepest existing project containing that folder, or registers that folder itself as a new project named after the folder. The session runs in the exact folder you named.
- Picking an explicit project sets Working Directory to that project's folder (with its default agent/model); a normal session's folder must lie inside it (subfolders allowed, escaping is refused). Moving an ordinary non-worktree agent session's folder re-files it under the destination folder's project.
- Folders are never auto-registered as projects when they are your home folder itself, volume/drive roots, or `~/.stoa` / `STOA_HOME` (or inside them). Automatic registration also skips shell sessions and existing-worktree attaches, and compares canonical real paths so symlink/case aliases share one project.
- Non-registered sessions appear under **Unfiled sessions** in the sidebar (no placeholder project). A project-less session may only work in a folder under your home directory or another root Stoa already knows (existing projects, dispatch repos, live sessions); other folders are refused.
- The sidebar shows **Search, Tasks, Workflows, Runs, Projects**. Under **New session**, `…` > **Projects and sessions** offers **Open project** (register a folder without starting a session) and **Clone from GitHub** — both optional.
- Deleting a project stops its running dev servers, removes its dev-server settings and grouping, and unfiles its sessions; sessions and source folders are never deleted. Project Settings hold folder defaults (name, folder, initial prompt, dev servers, verify/startup commands, Git repos); agent/model are chosen per session.
- Git worktree sessions live under `~/.stoa/worktrees`. A non-git folder of multiple Git repos can open as a **multi-repo workspace** (one worktree per selected repo on a shared branch). Cost/token figures are observability only (no per-session spend cap).

### Workflows and Tasks

- **Workflows** has **Build** and **Runs** tabs. **From specifications** on Build home (project, Markdown spec file/folder, agent count, profiles) **Generate**s an editable canvas draft — spawning nothing. **Start** is a separate confirm step. Runs launch workers in isolated worktrees (independent steps parallel, failed steps skip dependents) and can be canceled; runs in flight when Stoa restarts are marked **interrupted**, not auto-resumed.
- **Tasks** schedule **send a prompt to a session**, **create a session**, or **start a workflow** (pinned revision or latest). They run on a 30-second timer inside the Stoa server — nothing fires while Stoa or the machine is off. Overlapping due runs record `skipped_overlap`. Missed runs while down follow the task policy: **`skip` (default)** records one `missed` entry and jumps to the next future time; **`catch-up once`** runs the latest missed instant only if within 15 minutes (older ones coalesce into one `missed` record). Keep the machine awake and Stoa running for unattended schedules; manage tasks via enable, pause, run now, archive (keeps history), or delete.

## CLI Commands

Two entry points exist in a standard install:

- **Node CLI (`scripts/stoa.js`)** — used by `npm link`, Windows `stoa`/`stoa.cmd`, and `node <clone>/scripts/stoa.js`. Manages its own checkout directory and `STOA_HOME` state.
- **POSIX bash wrapper (`scripts/stoa`)** — linked at `~/.local/bin/stoa` by the macOS/Linux installer. Manages `$STOA_HOME/repo` (`~/.stoa/repo` by default) and delegates `doctor`, `share`, and `statusline` to `node "$STOA_HOME/repo/scripts/stoa.js"`. Both entry points accept `help`/`--help`/`-h`; run `node ~/.stoa/repo/scripts/stoa.js <cmd>` (or `npm link`) to use the Node CLI on macOS/Linux.

| Command                  | Node CLI                                                                                                             | macOS/Linux bash wrapper                                                                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stoa install`           | Deps (`--include=dev --legacy-peer-deps`), **forced native rebuild**, build, `.next` check. Does not link on `PATH`. | Prereq checks + AI-CLI prompt (non-interactive skips), clone/pull `$STOA_HOME/repo`, deps + **forced native rebuild** + build + `.next` check, links `~/.local/bin/stoa`. |
| `stoa run`               | Starts `npm start` in **foreground**, opens browser after ~1.5s, Ctrl+C stops.                                       | Starts detached via `start` if not running, opens browser, returns to shell.                                                                                              |
| `stoa start`             | Detached background server (checks `.next` first); PID in `stoa.pid`, logs to `$STOA_HOME/logs/stoa.log`.            | `nohup npm start`; rotates `$STOA_HOME/stoa.log` above 10 MB; writes `stoa.pid`; prints Tailscale URL if found.                                                           |
| `stoa stop`              | Windows `taskkill /PID <pid> /T /F`; POSIX SIGTERM then SIGKILL. Removes PID file.                                   | SIGTERM (waits up to 10s) then SIGKILL; removes PID file.                                                                                                                 |
| `stoa restart`           | `stop` then `start` (starts even if stopped).                                                                        | Same (`stop`, 1s sleep, `start`).                                                                                                                                         |
| `stoa status`            | Reports from PID file: state, port, local URL, log path, install path, git ref/channel.                              | Reports from PID file: state, port, local URL, Tailscale URL (if found), log path, install path.                                                                          |
| `stoa logs`              | Last 50 lines and follows `$STOA_HOME/logs/stoa.log`.                                                                | Follows `$STOA_HOME/stoa.log` (`tail -f`).                                                                                                                                |
| `stoa update`            | `--channel main\|release` and `STOA_UPDATE_CHANNEL`; forced native rebuild.                                          | `main` only (`--channel main` accepted; `--channel release`/other options error); forced native rebuild when commit changes. See [Updating](#updating).                   |
| `stoa doctor`            | Preflight checks; exit 1 on hard failure, 0 on warnings only.                                                        | Delegates to Node CLI `doctor`.                                                                                                                                           |
| `stoa statusline`        | Opt-in Claude statusline hook (never overwrites a different one).                                                    | Delegates to Node CLI `statusline`.                                                                                                                                       |
| `stoa share`             | Foreground token-gated tunnel + URL/QR; Ctrl+C closes.                                                               | Delegates via `exec` (Ctrl+C reaches tunnel).                                                                                                                             |
| `stoa uninstall [--yes]` | Fail-closed path checks; removes global link (if matching) + `$STOA_HOME`. Prompts `[y/N]` on TTY.                   | Stops server, cleans legacy service units/symlinks, removes `$STOA_HOME`. Default **No** unless `--yes`.                                                                  |

### `stoa doctor`

Checks Node 24+, Git, `node_modules`, that `better-sqlite3` and `node-pty` native binaries load (exit 1 if not), warns if `npm config get ignore-scripts` is `true`, checks `.next` (advisory) and agent CLIs on `PATH` (advisory), checks Claude statusline hook (advisory when `claude` present), and checks port validity/availability on `STOA_HOST` (non-numeric, out of `1–65535`, or a foreign-occupied port fails).

### `stoa statusline` (Claude quota hook)

Merges a `statusLine` entry into `~/.claude/settings.json` pointing at `scripts/claude-statusline-hook.js` in the checkout, preserving other keys and leaving the file untouched (with a warning or error) if a different statusline or invalid JSON is present. Claude's status bar then shows model, context, and 5-hour/7-day quota windows, and the hook writes `~/.stoa/rate-limits.json` for Stoa's quota gauge (Pro/Max windows appear after the first response; also powers opt-in `STOA_DISPATCH_RATELIMIT_BACKOFF`). The hook file path and `~/.stoa/rate-limits.json` stay under the OS home even when `CLAUDE_CONFIG_DIR` or `STOA_HOME` is customized.

### `stoa share` (public tunnel)

Runs in the **foreground** until Ctrl+C, preferring **Tailscale Funnel** (`tailscale funnel <port>`) if `tailscale` is on `PATH`, else **cloudflared** (`cloudflared tunnel --url http://localhost:<port>`). Tailscale Funnel URLs (`*.ts.net`) are **public internet URLs**, not tailnet-only — treat the tokenized link as a credential.

`stoa share` refuses to start unless: `STOA_AUTH` is not `off`; a live HTTP probe confirms an unauthenticated loopback `HEAD /` gets **401** (normally set `STOA_REQUIRE_AUTH=1` — tunnels reach the server from localhost, so loopback trust would bypass the token); Stoa answers on the configured port; a token exists (`STOA_TOKEN` or `$STOA_HOME/token`); and `tailscale` or `cloudflared` is on `PATH`.

It registers the tunnel origin in `$STOA_HOME/shared-origins` (read live for WebSocket origin checks, newest 20 kept) and removes it on Ctrl+C. A hard-killed tunnel can be orphaned; the next `stoa share` reaps it via `share.pid` and clears stale origins. For named revocable links and read-only spectator (`observer`) links, use **Settings & tools > Sharing** in the app, and keep `STOA_REQUIRE_AUTH=1` set for as long as you share.

## Configuration

Stoa reads `.env` from the repo/server working directory (the CLI also loads `.env` from its repo root). Existing environment variables override `.env`; set `STOA_SKIP_ENV_FILE=1` to skip `.env` loading. Use plain `KEY=value` lines (matching quotes optional, `#` comments/blank lines fine); avoid `export ` prefixes because the server's parser does not strip them. **Restart Stoa** after editing `.env`.

### Environment variables

| Variable                    | Default                                      | Description                                                                                                                                                                               |
| --------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STOA_HOME`                 | `~/.stoa` (`%USERPROFILE%\.stoa` on Windows) | State root (DB, token, PID, logs, shared origins). `~` expands. The bash wrapper also uses `$STOA_HOME/repo` as its checkout, but the one-line installers always clone to `~/.stoa/repo`. |
| `STOA_PORT` / `PORT`        | `3011`                                       | Port (`STOA_PORT` wins over `PORT`). Honored by CLI, server, `doctor`, `share`, and `npm run dev`.                                                                                        |
| `STOA_HOST`                 | `127.0.0.1`                                  | Bind address. Set `0.0.0.0` (or one interface IP) for LAN/Tailscale access — pair with token auth, never `STOA_AUTH=off`.                                                                 |
| `STOA_BACKEND`              | `tmux` (macOS/Linux), `pty` (Windows)        | Backend override (`tmux` or `pty`).                                                                                                                                                       |
| `STOA_PTY_HOST`             | on for `pty`                                 | `0`/`false`/`off` disables the Tier 2 pty-host daemon (in-process Tier 1).                                                                                                                |
| `STOA_PTY_HOST_NAME`        | per-user default                             | Socket/named-pipe base name; give each concurrent Stoa instance a unique value.                                                                                                           |
| `DB_PATH`                   | `$STOA_HOME/stoa.db`                         | SQLite path (`~` expanded; relative paths resolve from server cwd).                                                                                                                       |
| `STOA_AUTH`                 | unset (enabled)                              | `off` disables token auth entirely (unsafe beyond loopback). WebSocket Origin checks still run.                                                                                           |
| `STOA_TOKEN`                | auto-generated                               | Master admin token; when unset, generated and saved to `$STOA_HOME/token` (`0600` on POSIX).                                                                                              |
| `STOA_REQUIRE_AUTH`         | unset (loopback trusted)                     | `1` requires token auth even from localhost. Required by `stoa share`.                                                                                                                    |
| `STOA_TRUST_TAILSCALE`      | unset                                        | `1` grants token-free admin to Tailscale IP ranges (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Only on a tailnet you trust.                                                                 |
| `STOA_ALLOWED_ORIGINS`      | unset                                        | Comma-separated extra allowed WebSocket origins (reverse proxies on other domains). Same-host origins allowed automatically.                                                              |
| `STOA_UPDATE_CHANNEL`       | `main`                                       | Default Node CLI update channel (`main`/`release`); `--channel` wins. Ignored by bash wrapper.                                                                                            |
| `STOA_CHANNEL`              | `main`                                       | Channel for `install.sh` / `install.ps1` at install time only (`--channel` / `-Channel` wins).                                                                                            |
| `STOA_ALLOW_REMOTE_INSTALL` | unset (off)                                  | `1` allows the POSIX installer's guarded remote Homebrew/Node/Claude install scripts.                                                                                                     |

`.env.example` documents further opt-in flags (auto-resume on rate limits, auto-answer, push approve, auto-compact, stuck-loop alerts, watchdog, rate-limit backoff, channel push delivery, cost sampling, OpenTelemetry export). Those unattended features are off unless explicitly enabled; separately, warm `node_modules` worktree snapshots (`STOA_ENV_SNAPSHOTS`) are on by default and disabled with `STOA_ENV_SNAPSHOTS=0`.

Set `STOA_PORT` to an integer in `1–65535`; Stoa never auto-increments an occupied port. Put persistent settings in `~/.stoa/repo/.env` (`STOA_PORT=8080`, `STOA_HOST=...`), or pass them per command (`STOA_PORT=8080 stoa start` in POSIX shells, `$env:STOA_PORT = "8080"` in PowerShell). If you copy `.env.example` to `.env`, adjust its `DB_PATH=./stoa.db` and `STOA_PORT=3011` lines.

### Tokens and access scopes

Tokens have two scopes: **`admin`** (full access; the master token is always admin) and **`observer`** (read-only plus Live Wall streaming; mutating HTTP and terminal input refused). Named revocable device tokens (stored as SHA-256 hashes) are minted in **Settings & tools > Sharing**. There are no per-project scopes. Opening `?token=<valid-token>` sets an `HttpOnly` `SameSite=Lax` cookie (`Secure` behind HTTPS) and redirects to the clean URL so the token leaves browser history.

### FreeHand connections

A blank FreeHand model leaves FreeHand on its active connection. A prefixed model in Stoa selects Stoa's built-in Anthropic-compatible connection (Stoa passes `--provider anthropic`, `--api-base`, `--api-key-env`, and `--model`):

- `kimi:<model>` (e.g. `kimi:k3.1-pro[1m]`) — Kimi coding endpoint, env `KIMI_API_KEY`.
- `glm:<model>` (e.g. `glm:glm-5.4[1m]`) — Z.AI Anthropic-compatible endpoint, env `GLM_API_KEY`.
- `ali:<model>` (e.g. `ali:auto`) — Alibaba token-plan gateway, env `ALI_API_KEY`; `ali:auto` lets the gateway pick the model per request.
- An unqualified `glm-*` name keeps the legacy Z.AI OpenAI-compatible connection; any other model (or blank) passes no Stoa connection flags.

Store keys in FreeHand's own credential store (each command prompts for the key — never paste keys into Stoa or into model strings):

```sh
freehand login --key-env KIMI_API_KEY
freehand login --key-env GLM_API_KEY
freehand login --key-env ALI_API_KEY
```

FreeHand uses its saved credential when the matching environment variable is unset. Stoa never reads, stores, or passes these API keys in argv. Claude Code settings files are not FreeHand configuration.

### Claude Code settings files

In **New Session > Claude Code**, the **Settings file** field runs `claude --settings <file>` for a non-default choice. The default, **`settings.json`**, adds **no** `--settings` flag.

- Discovery folder: `$CLAUDE_CONFIG_DIR` on the Stoa server if set, else `~/.claude`.
- Filename rules: a bare filename (never a path), max **64** characters, starting with a letter or digit, containing `settings` or `config` (case-insensitive), ending `.json` (e.g. `settings-kimi.json` — `providers.json` does not qualify). Type exact on-disk case. It must be a plain regular file directly in that folder (no symlink/junction); invalid names are refused, never substituted.
- Selecting a listed file shows a preview with API keys/secrets masked as `XXX`. A non-default file decides the model (the Model picker steps aside; switch inside Claude with `/model`).
- Resume and fork keep the session's file. Launch re-checks it on disk and fails (HTTP `409`) rather than falling back if the file was deleted, renamed in case, or turned into a directory/symlink.
- Everything in the file applies — including `bypassPermissions` (skips permission prompts even with Stoa's Auto-approve off). It applies only to that session's Claude process: Fleet workers, Dispatch sessions, and Summarize's summary step use default settings (a new session created by Summarize keeps its source's file). Containerized sessions cannot see host files outside their mounts.

## Mobile and remote access

### Tailscale or LAN (private network)

Stoa binds `127.0.0.1` by default. To reach it from a phone or another machine, set `STOA_HOST` in the checkout's `.env` (`~/.stoa/repo/.env` on macOS/Linux, `%USERPROFILE%\.stoa\repo\.env` on Windows) and restart:

```bash
# macOS / Linux
echo 'STOA_HOST=0.0.0.0' >> ~/.stoa/repo/.env
stoa restart
```

In PowerShell, add `STOA_HOST=0.0.0.0` to `$env:USERPROFILE\.stoa\repo\.env` and run `stoa restart`. You can set `STOA_HOST` to a specific LAN or Tailscale IPv4 address instead of `0.0.0.0` if that address exists when Stoa starts.

Non-loopback clients must present a token unless you set `STOA_TRUST_TAILSCALE=1` (do **not** use `STOA_AUTH=off` on a LAN). Find the master token in `$STOA_HOME/token` (or `STOA_TOKEN`) and open on the phone:

```
http://100.x.y.z:3011/?token=<your-token>
```

Replace `100.x.y.z` with `tailscale ip -4` output and `3011` with `STOA_PORT`. The first visit stores the cookie; later visits need no `?token=`.

1. Install Tailscale on both machines ([tailscale.com/download](https://tailscale.com/download); `brew install tailscale` on macOS, `curl -fsSL https://tailscale.com/install.sh | sh` on Linux) and sign in to the same tailnet (`sudo tailscale up` on Linux).
2. Run `tailscale ip -4` on the Stoa machine to get its `100.x` address. Allow the port through the OS firewall for direct LAN access.

On macOS/Linux the **bash** wrapper's `stoa start`/`status` prints a `Tailscale:` URL when available; the Node CLI's `status` shows only the local URL — build the Tailscale URL yourself as above.

## Directory structure

With default `STOA_HOME`:

```text
~/.stoa/                  # %USERPROFILE%\.stoa on Windows
|-- repo/                 # Installer-managed checkout (holds .env and .next build)
|-- stoa.db               # SQLite database (+ -wal/-shm) — outside repo/
|-- token                 # Auto-generated master token (unless STOA_TOKEN set)
|-- stoa.pid              # Background server PID from `stoa start`
|-- stoa.log              # Bash CLI server log (rotates to stoa.log.old)
|-- logs/stoa.log         # Node CLI server log
|-- env-snapshots/        # Warm worktree node_modules caches (on by default; STOA_ENV_SNAPSHOTS=0 disables)
|-- shared-origins        # Active `stoa share` origins (while sharing)
`-- share.pid             # Running share tunnel PID (removed on clean exit)
```

Two paths stay anchored to the OS home even with a custom `STOA_HOME`: Stoa-managed worktrees (`~/.stoa/worktrees`) and the Claude quota file (`~/.stoa/rate-limits.json`). `stoa.db` lives outside `repo/` so re-cloning never wipes history. Remove worktrees via Stoa or `git worktree` commands rather than deleting `~/.stoa/worktrees` blindly.

## Updating

`stoa update` updates the checkout it belongs to (for the bash wrapper, `$STOA_HOME/repo`), not a separate dev clone you are standing in.

### Node CLI (`stoa` on Windows / `npm link` / `node scripts/stoa.js`)

```bash
stoa update                     # default: track origin/main
stoa update --channel release   # pin to latest stable vMAJOR.MINOR.PATCH tag
stoa update --channel main      # return to main
```

Set `STOA_UPDATE_CHANNEL=release` for a persistent default; `--channel` wins and unknown channels error. The Node CLI `update`:

1. Requires a Git checkout and refuses real uncommitted changes (`next-env.d.ts` build churn is discarded first). Never overwrites local edits.
2. Stops the server if running (remembering `wasRunning`), fetches `origin` and tags, checks out/fast-forwards `origin/main` or checks out the newest stable release tag.
3. Runs `npm install --include=dev --legacy-peer-deps`, **unconditionally rebuilds `better-sqlite3 node-pty` with `--ignore-scripts=false`**, runs `npm run build`, and verifies `.next` artifacts.
4. Restarts the server only if it was running before. On failure it reports the failed update and restarts the previous build only if `.next` is still intact.

`release` installs sit on a **detached HEAD** (`stoa update --channel release` re-resolves the newest tag fine). Re-running raw installers on a detached HEAD can fail at their initial `git pull --ff-only`; run `stoa update --channel main` or `git -C ~/.stoa/repo checkout main` first.

### POSIX bash wrapper (`~/.local/bin/stoa`)

Bash `stoa update` **always tracks `main`** (`origin/main`, fast-forward only). It accepts `--channel main` (or `--channel=main`) and **rejects `--channel release`, other channel values, and unknown options** with exit 1 rather than silently dropping them; `STOA_UPDATE_CHANNEL` is still ignored. It refuses dirty trees, stops a running server, skips `npm install`/native rebuild/build if the commit did not change, and restarts only if it had been running. When the commit changes it runs `npm install --include=dev --legacy-peer-deps`, **force-rebuilds `better-sqlite3 node-pty` with `--ignore-scripts=false`**, and runs `npm run build` plus the `.next` check (restarting the previous server if those fail and it had been running). After a Node.js major upgrade that leaves the commit unchanged, run `npm rebuild better-sqlite3 node-pty --ignore-scripts=false` in `~/.stoa/repo` or `node ~/.stoa/repo/scripts/stoa.js update`. To pin a bash-wrapper install to `release`, use the Node CLI (`node ~/.stoa/repo/scripts/stoa.js update --channel release`).

## Troubleshooting

Start with `stoa doctor` and `stoa logs` (or `tail -n 100 ~/.stoa/logs/stoa.log` on macOS/Linux, `Get-Content "$env:USERPROFILE\.stoa\logs\stoa.log" -Tail 100` in PowerShell).

- **`stoa status` says Stopped or server won't start**: `status` reads `$STOA_HOME/stoa.pid` only — foreground `npm start`/`npm run dev` writes none, and a foreign process holding the port is not tracked. Check the port with `stoa doctor`, pick a free integer `STOA_PORT`, verify `node -v` is 24+ in the launching shell (nvm/fnm can resolve differently in non-login shells), and rebuild missing `.next` with `node <repo>/scripts/stoa.js install`.
- **`stoa` command not found or blocked**: on macOS/Linux run `export PATH="$HOME/.local/bin:$PATH"` or invoke `node ~/.stoa/repo/scripts/stoa.js ...` directly. On Windows try `stoa.cmd ...`, `node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" ...`, or check `npm prefix -g` is on `PATH` if `npm link` ran.
- **`stoa update` refuses local changes**: run `git status` in `~/.stoa/repo` and commit, move, or remove your own intentional changes (don't blindly `git reset --hard`).
- **Can't connect from phone/LAN**: verify `STOA_HOST` is not `127.0.0.1` (restart after `.env` edits), `stoa status`/`doctor` pass, `?token=` or Tailscale trust is set, `STOA_ALLOWED_ORIGINS` includes any custom reverse-proxy origin if HTML loads but WebSockets fail, and the OS firewall allows the port.
- **`stoa share` refuses to start**: unset `STOA_AUTH=off` and restart; start Stoa on the configured port; put `STOA_REQUIRE_AUTH=1` in `.env` and **restart** (editing `.env` alone changes nothing); install/login to `tailscale` (with Funnel enabled) or `cloudflared` so one is on `PATH` and can emit a URL.

### Database 500s or terminals fail (`better-sqlite3` / `node-pty`)

If DB routes 500 or terminals fail and `stoa doctor` reports `better-sqlite3 (native)` or `node-pty (native)` failing to load, a native binary is missing or built for another Node ABI — typically from a global `ignore-scripts=true` or a Node version change after install. Force-rebuild in the install checkout (rebuilds even under `ignore-scripts=true`):

```bash
cd ~/.stoa/repo   # Windows PowerShell: Set-Location "$env:USERPROFILE\.stoa\repo"
npm rebuild better-sqlite3 node-pty --ignore-scripts=false
# Or full install + build:
node scripts/stoa.js install
```

If no prebuild exists and compilation fails, install the C++ toolchain from [Prerequisites](#prerequisites) and re-run.

### Clean rebuild (build is broken)

Removes only dependencies and build output — never `stoa.db` or `token`:

```bash
stoa stop
rm -rf ~/.stoa/repo/node_modules ~/.stoa/repo/.next
node ~/.stoa/repo/scripts/stoa.js install
node ~/.stoa/repo/scripts/stoa.js start
```

On Windows PowerShell run `stoa stop`, `Remove-Item -Recurse -Force node_modules, .next -ErrorAction SilentlyContinue` inside `%USERPROFILE%\.stoa\repo`, then `node scripts/stoa.js install` and `node scripts/stoa.js start`.

## Uninstalling

```bash
stoa uninstall          # prompts for confirmation (default No)
stoa uninstall --yes    # skip prompt (required in non-interactive shells)
```

- The **Node CLI** validates before deleting: `STOA_HOME` must be absolute, not your OS home or a volume root, and contain `repo/scripts/stoa.js` or `stoa.db` (refusing to delete its own checkout/ancestors outside the standard `<STOA_HOME>/repo` layout). Without `--yes` it requires an interactive TTY. The **bash wrapper** cancels without confirmation on non-interactive input unless `--yes` is passed. Current installers install **no** auto-start services; uninstallers only clean legacy service units if left over from older versions.
- **Removed:** all of `$STOA_HOME` (checkout `repo/`, database and session history, token, PID/logs, env snapshots, share state), plus the matching global npm link on Windows (only while it points to this checkout) or the `~/.local/bin/stoa` symlink on POSIX.
- **Not removed (clean up manually if unwanted):**
  - Agent CLIs and their config/credential folders (`~/.claude`, `~/.codex`, etc.).
  - The `statusLine` block added by `stoa statusline` in `~/.claude/settings.json` (the entry whose `command` mentions `claude-statusline-hook.js`) — remove it so Claude does not invoke a deleted script.
  - `~/.stoa/rate-limits.json` and `~/.stoa/worktrees` when you uninstalled from a custom `STOA_HOME` outside `~/.stoa`.
  - Your own repositories and project folders outside `$STOA_HOME` (never deleted), external git worktree registrations (run `git worktree prune` in those repos), and Tailscale/cloudflared themselves.
