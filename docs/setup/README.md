# Stoa Setup Guide

Stoa is a self-hosted web UI for running AI coding agents and plain shells in real terminals, natively on **Windows, macOS, and Linux** (no WSL required on Windows). Install it from a Git checkout, build it locally, and open it in your browser.

Stoa is installed from source (`https://github.com/johnisag/stoa`). It is **not** published as an installable npm package — `npm install -g @johnisag/stoa` is not supported.

## Prerequisites

| Requirement                   | Details                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js 25+ and npm           | Required on every OS (`engines.node` is `>=25`).                                                                                                                                                                                                                                                                               |
| Git                           | Required to clone/update Stoa and for worktrees, the Git panel, and session branch features.                                                                                                                                                                                                                                   |
| tmux                          | Default session backend on macOS/Linux. Not needed on Windows or when running the `pty` backend (`STOA_BACKEND=pty`). Checked by the POSIX bash installer, not by `scripts/stoa.js`.                                                                                                                                           |
| C++ build tools (conditional) | `better-sqlite3` and `node-pty` usually download prebuilt binaries. If they must compile: Xcode Command Line Tools (`xcode-select --install`) on macOS, `build-essential` on Debian/Ubuntu (or your distro's Development Tools group) on Linux, or Visual Studio Build Tools with **Desktop development with C++** on Windows. |
| Code search                   | Runtime code search uses the ripgrep binary bundled in `@vscode/ripgrep`, not a system `rg`. The POSIX bash installer still checks for system `rg` during its prerequisite step.                                                                                                                                               |

### AI agent CLIs and plain shells

Install any subset of the agent CLIs below, or none at all and use a **Terminal** (plain shell) session. **Sign in to each agent CLI once in a regular terminal** so Stoa launches an already-authenticated TUI.

| Agent        | Provider id | Binary on `PATH` | Example install                                                               |
| ------------ | ----------- | ---------------- | ----------------------------------------------------------------------------- |
| Claude Code  | `claude`    | `claude`         | `npm install -g @anthropic-ai/claude-code` (or the official native installer) |
| Codex        | `codex`     | `codex`          | `npm install -g @openai/codex`                                                |
| Hermes Agent | `hermes`    | `hermes`         | Nous Research's Hermes install instructions                                   |
| Kilo Code    | `kilo`      | `kilo`           | `@kilocode/cli` or Kilo's CLI instructions                                    |
| Kimi Code    | `kimi`      | `kimi`           | Moonshot AI's Kimi Code install instructions                                  |
| Prime Agent  | `prime`     | `prime-agent`    | PrimeIntellect's instructions (binary is `prime-agent`, not `prime`)          |
| OpenCode     | `opencode`  | `opencode`       | OpenCode's install instructions                                               |
| FreeHand     | `freehand`  | `freehand`       | FreeHand's instructions (native Windows build is a source-built Preview)      |
| Qwen Code    | `qwen`      | `qwen`           | `npm install -g @qwen-code/qwen-code`                                         |

- `stoa doctor`, `npm run setup`, and the agent picker look for the exact binary names in the table above (`prime-agent` for Prime Agent).
- **Terminal** (`shell` provider) runs a plain interactive shell: `$SHELL` (falling back to `sh`) on macOS/Linux; on Windows `pwsh` if it is on `PATH`, otherwise `%ComSpec%` (or `powershell.exe`).
- OpenCode switches models inside its own TUI with `/models` — Stoa hides the model field and passes no model flag for OpenCode (`resolveStoredModel` stores `null` for OpenCode and throws `SessionCreateError` `400` if a non-blank model reaches session creation, including `createTaskSession` execution; task plan-time `validateModel` itself checks `isSafeModel` and `≤200` chars rather than `modelFlag`). Claude Code uses a catalog picker (`--model`, default `sonnet`). Hermes in New Session uses two dropdowns — **Provider** (default `zai` / Z.AI; options `zai`, `kimi-coding` / Kimi / Moonshot, `anthropic` / Anthropic, `openai-codex` / OpenAI Codex (ChatGPT), `openrouter` / OpenRouter, `nous` / Nous Portal, `deepseek` / DeepSeek) and **Model** (curated per provider, default `glm-5.4`; changing provider resets to that provider's first model) — that store `<provider>:<model>` and launch `hermes --provider <slug> -m <model>` on both fresh and resume launches. At API/schedule boundaries, Hermes model tokens emit `--provider <slug>` only when the prefix before the first `:` is one of those seven ids with a non-empty model part not starting with `-` (inner colons after the first stay in the model); bare or unknown-prefix tokens launch plain `-m <model>` without `--provider`. Free-text model agents (Codex, Hermes, Kilo Code, Kimi Code, Prime Agent, Qwen Code, FreeHand) accept a free-text model at API/schedule boundaries: a non-blank model passes Stoa's character allowlist (`isSafeModel` — letters, digits, `.` `_` `-` `/` `:` `[` `]`, no trailing `:` — plus no leading `-` at session/task-execution write boundaries), and a blank model resolves to Stoa's default when one is configured — `zai:glm-5.4` for Hermes and `kimi-coding/k3.1-pro` for Prime Agent (so those defaults are passed on fresh launch even if you clear the field) — or to empty for Codex, Kilo Code, Kimi Code, Qwen Code, and FreeHand, where the model flag is omitted so the CLI uses its configured default / active connection.
- Auto-approve (permission bypass) is opt-in per interactive session and only offered for agents that have a verified bypass flag for their interactive TUI (Claude Code `--dangerously-skip-permissions`, Codex `--dangerously-bypass-approvals-and-sandbox`, Hermes/Kimi Code/Qwen Code `--yolo`, OpenCode `--auto`). Kilo Code, Prime Agent, FreeHand, and plain **Terminal** have no bypass toggle.
- Stoa neither installs nor updates missing agent CLIs for you: the installers' optional CLI step only ever offers Claude Code or Codex, never OpenCode, FreeHand, or the others. Install and update each CLI through its own official installer or supported update command (Stoa's setup docs and installers do not vendor official install-channel URLs for OpenCode or FreeHand — use each project's official release channel). When a PTY launch (Tier 1 or Tier 2) cannot find the binary, Stoa raises an actionable error — `Agent CLI "<binary>" was not found — install it or add it to PATH` — rather than auto-installing anything.

#### FreeHand models and credentials

A blank FreeHand model leaves FreeHand on its own active connection (its saved `auth.json`). You can also pass a prefixed model to route FreeHand through an Anthropic-compatible endpoint:

- `kimi:<model>` — Kimi coding endpoint (`https://api.kimi.ai/coding/`), API key env `KIMI_API_KEY`.
- `glm:<model>` — Z.AI Anthropic-compatible endpoint (`https://api.z.ai/api/anthropic`), API key env `GLM_API_KEY`.
- `ali:<model>` (including `ali:auto`, where the gateway picks the model) — Alibaba token-plan gateway (`https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic`), API key env `ALI_API_KEY`.

For a prefixed model Stoa passes `--provider anthropic --api-base <endpoint> --api-key-env <ENV>` and strips the prefix so `--model <model>` receives only the bare model id. Legacy unqualified `glm-*` model tokens (no colon) keep the older Z.AI coding endpoint (`--provider openai-chat --api-base https://api.z.ai/api/coding/paas/v4 --api-key-env GLM_API_KEY`); any other unqualified non-blank model passes `--model <model>` with no connection override.

Store keys in FreeHand's own credential store (each command prompts for the key — never paste keys into Stoa's model field):

```sh
freehand login --key-env KIMI_API_KEY
freehand login --key-env GLM_API_KEY
freehand login --key-env ALI_API_KEY
```

FreeHand falls back to its saved credential when the matching environment variable is unset. Stoa passes only the environment variable **name** in argv, never the key itself.

## Install

### Quick install (macOS / Linux)

Install **Git** first (`install.sh` refuses to run without it). Then:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

`install.sh` clones `https://github.com/johnisag/stoa.git` into `~/.stoa/repo` (or runs `git pull --ff-only` there if it already exists) and executes `scripts/stoa install`, which:

- Checks Node.js 25+, Git, tmux, and system `rg` on `PATH` (offering package-manager installs when missing).
- Checks for the agent CLIs above; if none are found, offers Claude Code or Codex interactively and **skips** AI CLI installation in non-interactive shells.
- Runs `npm install --include=dev --legacy-peer-deps`, forces a native rebuild with `npm rebuild better-sqlite3 node-pty --ignore-scripts=false`, runs `npm run build`, and verifies `.next` production artifacts.
- Links `~/.local/bin/stoa` to `~/.stoa/repo/scripts/stoa` and adds `~/.local/bin` to `PATH` in your shell rc file if needed (open a new terminal or run `export PATH="$HOME/.local/bin:$PATH"` afterward).

#### Non-interactive `curl | bash` and remote install guard

Piping into `bash` leaves stdin non-interactive, so missing OS prerequisites default to **yes** and interactive AI CLI installation is **skipped**. The install still succeeds without an agent CLI (plain Terminal sessions work). Guarded remote-script helpers inside the bash installer (Homebrew bootstrap, Node.js, or Claude Code when chosen interactively) refuse to download and run remote scripts unless `STOA_ALLOW_REMOTE_INSTALL=1` is set. On a fresh machine, either install your agent CLI yourself, download `install.sh` and run it interactively, or explicitly allow remote helpers:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_ALLOW_REMOTE_INSTALL=1 bash
```

To skip the bash installer's tmux and system-`rg` prerequisite checks (for example on Linux when you intend to run `STOA_BACKEND=pty`), use [Manual install](#manual-install) or run `node scripts/stoa.js install` inside a clone.

#### Release channel at install time

Installers track `main` by default. To install the latest stable `vMAJOR.MINOR.PATCH` tag (detached HEAD) instead, pass `release`:

```bash
# macOS / Linux — piped (environment variable):
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | STOA_CHANNEL=release bash
# or a downloaded script (flag wins over STOA_CHANNEL):
bash install.sh --channel release
```

On Windows PowerShell, set `$env:STOA_CHANNEL = "release"` before `irm ... | iex` (and `Remove-Item Env:STOA_CHANNEL` afterward), or download and run `.\install.ps1 -Channel release`. Values other than `main` or `release` are rejected with exit 1.

### Windows (native)

Windows defaults to the native `node-pty` (`pty`) backend using ConPTY — no WSL or tmux required. You need **Node.js 25+** and **Git**:

```powershell
winget install OpenJS.NodeJS --version 25.9.0
winget install Git.Git
```

Open a **fresh PowerShell window** so `node` and `git` are on `PATH`, then run:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
```

The PowerShell installer verifies Node 25+, Git, and npm (printing the `winget` remediation commands if any are missing), clones or pulls `%USERPROFILE%\.stoa\repo`, runs `npm install --include=dev --legacy-peer-deps` and `npm run build`, verifies `.next` artifacts, and runs `npm link` on a best-effort basis. It does not force-rebuild native modules and does not install tmux, ripgrep, or an agent CLI.

Open `http://localhost:3011`. If PowerShell's execution policy blocks the `stoa` shim or `npm link` did not put `stoa` on `PATH`, use either fallback:

```powershell
stoa.cmd start
# Or invoke the Node CLI directly:
node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" start
```

### Manual install (all OSes)

Clone Stoa anywhere (`~/.stoa/repo`, or `%USERPROFILE%\.stoa\repo` on Windows, matches the installers' layout). `scripts/stoa.js` is plain CommonJS and runs before `node_modules` exists:

```bash
git clone https://github.com/johnisag/stoa ~/.stoa/repo
cd ~/.stoa/repo
node scripts/stoa.js install   # npm deps + forced native rebuild + build + .next check
npm link                       # optional: puts the Node `stoa` CLI on PATH
node scripts/stoa.js start     # or: stoa start
```

On Windows PowerShell, replace the `cd` with `Set-Location "$env:USERPROFILE\.stoa\repo"` (or clone into any folder you choose).

- `node scripts/stoa.js install` runs `npm install --include=dev --legacy-peer-deps`, then `npm rebuild better-sqlite3 node-pty --ignore-scripts=false` (`--ignore-scripts=false` overrides a global `ignore-scripts=true` npm config for these two packages without changing your global npm config), then `npm run build` and the `.next` artifact check. It does not link `stoa` onto `PATH` by itself.
- If you use both the POSIX installer (`~/.local/bin/stoa` bash wrapper) and `npm link` (`stoa.js` Node CLI), whichever comes first on `PATH` wins — check with `command -v stoa` (macOS/Linux) or `(Get-Command stoa).Source` (PowerShell). Their subcommand behavior differs slightly (see [CLI commands](#cli-commands)).
- `npm start` runs `cross-env NODE_ENV=production tsx server.ts` in the **foreground** (Ctrl+C stops it) and writes **no** PID file, so `stoa status`/`stoa stop` do not track it. Background `stoa start` via the Node CLI writes `$STOA_HOME/stoa.pid` and appends to `$STOA_HOME/logs/stoa.log`; the POSIX bash wrapper writes `$STOA_HOME/stoa.pid` and appends to `$STOA_HOME/stoa.log` (rotating `stoa.log` to `stoa.log.old` above 10 MB).

## Development and building from source

For working on Stoa itself in a checkout (any OS):

```bash
npm install --include=dev --legacy-peer-deps
npm run dev      # foreground tsx server.ts (Next dev mode) on http://localhost:3011
```

`npm run dev` reads `STOA_PORT` (bridged to `PORT`; `STOA_PORT` wins) and cwd `.env`, and honors `-p <port>` on the command line (`npm run dev -- -p 3012`). `tsx server.ts` does not watch and reload `server.ts` itself — restart the process after changing server startup code.

For a production build and foreground production server:

```bash
npm run build    # next build -> .next
npm start        # cross-env NODE_ENV=production tsx server.ts
```

Local commits run only related tests: `npm run test:related` (or explicit `npm run test:unit -- <test file>` for known related unit files), with ESLint and Prettier on touched files and `tsc --noEmit` from pre-commit. Never run `vitest --changed` / `--related` fallbacks that execute the whole suite, and never run full `npm test` or `npm run build` per local commit — those run in GitHub CI or when full verification is explicitly requested (stop the local deployment before `next build` or Playwright to release the `.next` lock). Run Playwright only on specific spec files that directly cover a browser change. See `AGENTS.md` for repository conventions.

`npm test` is the full unit + PTY script (unit once, then `pty` once, no local retries): it runs in GitHub CI or when explicitly requested, not on every local commit. `npm run test:pty` runs `pty` once. CI (`.github/workflows/test.yml`) pins Node `25.9.0` via `actions/setup-node` in `prettier-check`, `kb-gate`, and the OS test matrix (`surface-guard` runs its builtin-only script on runner Node without setup-node). CI retries the `pty` project (up to three attempts total) only when the attempt log matches a recognized native-crash signature (`worker exited unexpectedly`, `ERR_IPC_CHANNEL_CLOSED`, `FATAL ERROR`, or `SIGSEGV`), and fails immediately otherwise. The CI docs-only skip matches `docs/*`, `kb/*` (bash `case` globs, so nested `docs/...` and `kb/...` paths match too), `README.md`, `AGENTS.md`, `CLAUDE.md`, and `kb.config.json` — it skips only the OS matrix's dependency install, typecheck, unit, PTY, and build steps (`surface-guard`, `prettier-check`, `kb-gate`, and `secret-scan` still run), and it does **not** include `SECURITY.md` or `.env.example`, so edits to those files run the full OS matrix.

`npm run setup` (`scripts/setup.js`) is an optional dev bootstrap: it checks Node 25+ and Git (fails if missing), warns if tmux is absent unless `STOA_BACKEND` is `pty` in the process environment (it does not load `.env`), warns if `jq` is absent (optional), warns if none of the nine agent CLIs are found, copies `.env.example` to `.env` if `.env` does not exist, runs plain `npm install`, and prints `npm run dev`. It does **not** build `.next` or link `stoa`. The template leaves `DB_PATH` unset, so Stoa uses `$STOA_HOME/stoa-clean.db`; set an explicit `DB_PATH` only when you need a different database location. Fresh databases are created at `user_version = 1` with **exactly seven tables** (`projects`, `worktrees`, `sessions`, `tasks`, `task_occurrences`, `auth_tokens`, `session_deletion_tombstones` — never `session_deletions`), `auth_tokens` has **no `scope` column** (all tokens are admin-only), and Stoa never imports or migrates historical `stoa.db` files. Opening a database with a non-matching `user_version` (including `user_version = 0` that already has tables), or missing/extra tables at `user_version = 1`, refuses to open before applying journal-mode (`WAL`) changes.

### Running two Stoa instances on one machine

Give each concurrent instance its own values so they do not collide on ports, databases, terminals, or PID/log files:

- `STOA_PORT` — a free port in `1–65535`. Stoa never auto-increments an occupied port; it fails to bind instead.
- `DB_PATH` — a distinct SQLite file per instance (do not point two instances at different repos that happen to share one `DB_PATH`).
- `STOA_PTY_HOST_NAME` — a unique pipe/socket base name per instance whenever either instance uses the `pty` backend. Without this, two instances share one pty-host daemon and can attach to or disrupt each other's terminals.
- `STOA_HOME` — distinct state roots when using background `stoa start` (which keeps `stoa.pid` and logs under `$STOA_HOME`).

## CLI commands

Two entry points exist:

- **Node CLI (`scripts/stoa.js`)** — used on Windows, after `npm link`, or via `node <checkout>/scripts/stoa.js`. Manages the checkout containing `scripts/stoa.js` and stores state in `$STOA_HOME`.
- **POSIX bash wrapper (`scripts/stoa`)** — linked at `~/.local/bin/stoa` by the macOS/Linux installer. Manages `$STOA_HOME/repo` (default `~/.stoa/repo`), implements its own install/start/stop/status/run/update/uninstall commands, and delegates `doctor` to `node <repo>/scripts/stoa.js doctor`. Both entry points accept `help` / `--help` / `-h` and exit 1 on an unknown command after printing help (bare `scripts/stoa` with no arguments also prints help and exits 1, whereas bare `scripts/stoa.js` prints help and exits 0).

| Command                  | Node CLI (`scripts/stoa.js`)                                                                                                      | POSIX bash wrapper (`scripts/stoa`)                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stoa install`           | Deps (`--include=dev --legacy-peer-deps`), forced native rebuild, `npm run build`, `.next` check. Does not modify `PATH`.         | Prereq checks + agent CLI prompt (non-interactive skips CLI install), clone/pull `$STOA_HOME/repo`, deps + forced native rebuild + build + `.next` check, links `~/.local/bin/stoa`.  |
| `stoa run`               | Foreground `npm start`, opens `http://localhost:<port>` in the default browser after ~1.5s, Ctrl+C stops the server.              | Starts detached via `start` if not already running, opens `http://localhost:<port>`, returns to your shell.                                                                           |
| `stoa start`             | Detached background server (refuses if `.next` is incomplete); writes `$STOA_HOME/stoa.pid`, logs to `$STOA_HOME/logs/stoa.log`.  | `nohup npm start` in background; rotates `$STOA_HOME/stoa.log` above 10 MB; writes `$STOA_HOME/stoa.pid`; prints local URL and Tailscale IP URL if a Tailscale IPv4 address is found. |
| `stoa stop`              | Windows `taskkill /PID <pid> /T /F`; POSIX SIGTERM then SIGKILL. Removes PID file only after process exits.                       | SIGTERM (waits up to 10s) then SIGKILL; removes PID file.                                                                                                                             |
| `stoa restart`           | `stop` then `start` (starts even if Stoa was stopped).                                                                            | `stop`, 1s sleep, `start`.                                                                                                                                                            |
| `stoa status`            | Reads PID file: running state, port, local URL, log path, install path, git ref/branch.                                           | Reads PID file: running state, port, local URL, Tailscale IP URL (if found), log path, install path.                                                                                  |
| `stoa logs`              | Last 50 lines and follows `$STOA_HOME/logs/stoa.log` (via `Get-Content -Tail 50 -Wait` on Windows).                               | Follows `$STOA_HOME/stoa.log` with `tail -f`.                                                                                                                                         |
| `stoa update`            | `--channel main\|release` (or `STOA_UPDATE_CHANNEL`); forced native rebuild + build. See [Updating](#updating).                   | Tracks `origin/main` only; `--channel main` accepted, `--channel release` and unknown options rejected. See [Updating](#updating).                                                    |
| `stoa doctor`            | Preflight environment checks; exit 1 on a hard failure, 0 on warnings only.                                                       | Delegates to the Node CLI's `doctor`.                                                                                                                                                 |
| `stoa uninstall [--yes]` | Fail-closed path checks, removes matching global npm link + `$STOA_HOME`. Prompts `[y/N]` (default No); non-TTY requires `--yes`. | Stops server, removes `~/.local/bin/stoa` symlink and `$STOA_HOME`. Default answer is **No** unless `--yes` is passed.                                                                |

### `stoa doctor`

`doctor` checks: Node.js 25+, Git on `PATH`, `node_modules` present, that `better-sqlite3` and `node-pty` native binaries actually load in the current Node (hard fail if they do not), warns when `npm config get ignore-scripts` is `true` (because future plain `npm install` runs could break native modules again), checks `.next` build presence (advisory warning), and checks which of the nine agent CLIs are on `PATH` (advisory warning if none). For the port (`STOA_PORT` or `PORT` or `3011`), if a live Stoa server already owns `stoa.pid` it reports that Stoa is running; otherwise it validates the port is an integer in `1–65535` and probes that it is free to bind on `STOA_HOST` (an invalid or foreign-occupied port is a hard failure). `doctor` exits 1 on any hard failure and 0 on warnings only.

### Updating

`stoa update` updates the checkout the command belongs to (for the bash wrapper, `$STOA_HOME/repo`), not a separate dev clone you are standing in.

#### Node CLI

```bash
stoa update                      # default channel: main
stoa update --channel release    # pin to latest stable vMAJOR.MINOR.PATCH tag
stoa update --channel main       # return to tracking main
```

Set `STOA_UPDATE_CHANNEL=release` for a persistent default channel; `--channel` wins over the environment variable, and unknown channel names fail rather than falling back silently.

1. Requires a Git checkout and refuses real uncommitted local changes (`next-env.d.ts` build churn is discarded first). It never overwrites your local edits.
2. Stops the server if it was running (remembering `wasRunning`), fetches `origin` and tags, and checks out/fast-forwards `origin/main` or checks out the newest stable release tag (`release` installs sit on a **detached HEAD**; `--channel main` returns to branch tracking).
3. Runs `npm install --include=dev --legacy-peer-deps`, unconditionally rebuilds `better-sqlite3` and `node-pty` with `--ignore-scripts=false`, runs `npm run build`, and verifies `.next` artifacts.
4. Restarts the server only if it was running before. If install/build fails, it reports the failed update and restarts the previous server only if `.next` is still intact.

Re-running `install.sh` / `install.ps1` (which do `git pull --ff-only` before switching channels) while the checkout is on a detached `release` tag HEAD can fail at that initial pull. Run `stoa update --channel main` or `git -C ~/.stoa/repo checkout main` first, then update or re-run the installer.

#### POSIX bash wrapper

Bash `stoa update` **always tracks `origin/main`** (fast-forward only). It accepts `--channel main` (or `--channel=main`) and exits 1 on `--channel release`, other channel values, or unknown flags; it ignores `STOA_UPDATE_CHANNEL`. It refuses non-git directories, discards `next-env.d.ts` churn and refuses any other dirty working tree, stops a running server, skips install/rebuild/build entirely when the commit did not change (and restarts the server only if it had been running), and otherwise runs the deps + forced native rebuild + `npm run build` + `.next` check (restarting the previous server on failure only if it had been running and `.next` survived `cmd_start`'s build completeness check).

If you upgraded Node.js to a new major version and the git commit did not change (so bash `stoa update` skipped the rebuild), run this inside the checkout:

```bash
npm rebuild better-sqlite3 node-pty --ignore-scripts=false
```

To move a bash-wrapper install to a release tag, use the Node CLI: `node ~/.stoa/repo/scripts/stoa.js update --channel release`.

## Configuration

Stoa reads `.env` from the server's working directory (and `scripts/stoa.js` also loads `.env` from its own checkout root; the POSIX bash wrapper loads `$STOA_HOME/repo/.env`). Existing process environment variables always win over `.env` values. Set `STOA_SKIP_ENV_FILE=1` to skip `.env` loading in the server (`lib/load-env.ts`) and Node CLI (`scripts/stoa.js`) — the bash wrapper's `load_stoa_env` does not check `STOA_SKIP_ENV_FILE`.

Use plain `KEY=value` lines: blank lines and `#` comments are skipped and surrounding single/double quotes on values are stripped. Avoid `export ` prefixes — the server's `.env` parser (`lib/load-env.ts`) does not strip them (though the CLIs do). **Restart Stoa** after editing `.env`.

### Environment variables

Only the core configuration variables below are needed for normal operation:

| Variable                    | Default                                      | Description                                                                                                                                                                  |
| --------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STOA_HOME`                 | `~/.stoa` (`%USERPROFILE%\.stoa` on Windows) | State root for token, database, PID, and logs. A leading `~` (`~/...` or `~\...`) expands to the OS home directory.                                                          |
| `STOA_PORT` / `PORT`        | `3011`                                       | HTTP/WebSocket port. `STOA_PORT` wins over `PORT` (`lib/load-env.ts` and the CLI bridge `STOA_PORT` to `PORT`). Must be an integer in `1–65535`.                             |
| `STOA_HOST`                 | `127.0.0.1`                                  | Bind address. Keep the default for local-only use; set an interface IP or `0.0.0.0` only when you intentionally want LAN/private-network access.                             |
| `STOA_BACKEND`              | `tmux` on macOS/Linux, `pty` on Windows      | Session backend (`tmux` or `pty`, case-insensitive).                                                                                                                         |
| `STOA_PTY_HOST`             | on (for `pty` backend)                       | `0`, `false`, or `off` (case-insensitive) opts out of the Tier 2 pty-host daemon into in-process Tier 1 terminals.                                                           |
| `STOA_PTY_HOST_NAME`        | `stoa-pty-host-<per-user hash>`              | Named pipe / Unix socket base name for the pty-host daemon (default token hashes OS uid on POSIX or username on Windows). Give each concurrent Stoa instance a unique value. |
| `DB_PATH`                   | `$STOA_HOME/stoa-clean.db`                   | SQLite database path (`~` expands; relative paths resolve from the server's working directory). Fresh seven-table `user_version = 1` schema; never imports `stoa.db`.        |
| `STOA_AUTH`                 | unset (auth enabled)                         | `off` disables token authentication entirely. Never use `off` with a non-loopback `STOA_HOST`.                                                                               |
| `STOA_TOKEN`                | auto-generated                               | Master access token. When unset, Stoa loads or generates one in `$STOA_HOME/token` (mode `0600` on POSIX).                                                                   |
| `STOA_REQUIRE_AUTH`         | unset (loopback trusted)                     | `1` requires the token even for requests from `127.0.0.1` / `::1`.                                                                                                           |
| `STOA_TRUST_TAILSCALE`      | unset                                        | `1` grants token-free access to Tailscale CGNAT/ULA source addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Only enable on a tailnet you trust.                           |
| `STOA_ALLOWED_ORIGINS`      | unset                                        | Comma-separated additional allowed WebSocket `Origin` values (for example when serving behind a reverse proxy on another domain).                                            |
| `STOA_UPDATE_CHANNEL`       | `main`                                       | Default channel for Node CLI `stoa update` (`main` or `release`); `--channel` wins. Ignored by the bash wrapper.                                                             |
| `STOA_CHANNEL`              | `main`                                       | Channel for `install.sh` / `install.ps1` at install time (`--channel` / `-Channel` wins).                                                                                    |
| `STOA_ALLOW_REMOTE_INSTALL` | unset (off)                                  | `1` lets the POSIX installer's guarded remote Homebrew/Node/Claude helper scripts download and run.                                                                          |

Set persistent settings in the checkout's `.env` (for example `~/.stoa/repo/.env`), or pass them per command (`STOA_PORT=8080 stoa start` in POSIX shells, `$env:STOA_PORT = "8080"` in PowerShell). `.env.example` leaves `DB_PATH` unset; leave it unset for the default clean database or set a distinct absolute path for each concurrent instance.

## Tokens, origin checks, and network access

Stoa uses a **single master token** model (like Jupyter or code-server) plus optional named **admin device tokens**: anyone who authenticates with either gets full control of the Stoa UI and its terminals. All credentials resolve to `admin` scope — there are no observer or read-only tokens. Treat the token and your terminal sessions as equivalent in privilege.

### How tokens work

- **Master-token resolution order:** `STOA_AUTH=off` disables token auth entirely (both master and device tokens are bypassed) → otherwise `STOA_TOKEN` if non-blank after `trim()` → otherwise `$STOA_HOME/token` (trimmed). If no non-empty token file exists, Stoa generates a random 32-byte base64url token and writes it with `mode: 0o600` on creation (on POSIX). The resolved master token is cached for the life of the server process.
- **Admin device tokens (`auth_tokens`):** named, revocable device tokens can be minted and listed via `requireAdmin`-gated `POST /api/tokens` (`{ name }`, `≤64` chars after whitespace normalization; returns `{ id, token, name }` with the plaintext secret **only once**) and `GET /api/tokens`, and revoked via `DELETE /api/tokens/[id]`. Only the SHA-256 hash is stored (`auth_tokens.token_hash`, `UNIQUE`, no `scope` column); `POST /api/tokens` rejects any `scope` field with `400`. Resolution (`resolveTokenScope` in `lib/tokens.ts`) queries live for `revoked_at IS NULL` on each check and updates `last_used_at` best-effort.
- **Unreadable token file:** if `$STOA_HOME/token` exists but cannot be read at startup, Stoa logs the error and uses a random ephemeral in-memory token for that run rather than rotating (and invalidating) a token it could not read. An empty file is replaced with a freshly generated token.
- **Loopback trust:** by default requests from loopback addresses (`127.0.0.0/8`, `::1`, and IPv4-mapped `::ffff:127.*`) do not need the token. Set `STOA_REQUIRE_AUTH=1` to require the token from localhost as well.
- **Presenting the token:**
  - Browser URL: open `http://<host>:<port>/?token=<token>`. From a non-trusted peer a valid master or device token produces a `302` redirect to the local path with `token` removed from the query string (other query parameters are preserved; the token does not linger in browser history or `Referer` headers) and sets a `stoa_token` cookie whose value is URI-encoded and carries `Path=/`, `HttpOnly`, `SameSite=Lax`, `Max-Age=31536000`, plus `Secure` when `x-forwarded-proto` is `https`. Redirect paths must start with a single `/` (never `//` or `/\`; invalid targets fall back to `/`). From a trusted loopback/Tailscale peer trust is checked before token validation, so requests are admitted without a token (`STOA_REQUIRE_AUTH=1` disables loopback trust; client-supplied `x-stoa-remote-addr` and `x-stoa-scope` headers are overwritten with trusted socket/server values).
  - API requests: `Authorization: Bearer <token>` header, `stoa_token` cookie, or `?token=` query parameter (checked in Bearer → cookie → query order after trust checks). The master token is compared with length-guarded `timingSafeEqual` (`safeEqual`); a non-matching token is SHA-256-hashed and checked against non-revoked rows in `auth_tokens` (`scopeOfToken` → `resolveTokenScope`). `lib/server-http.ts` deletes any client-supplied `x-stoa-scope` and stamps `x-stoa-scope: admin` before the auth gate on every HTTP request, and only admitted requests reach Next; routes that also call `requireAdmin` check that header, so forged client scope headers are never trusted.
  - WebSocket connections: cookie (sent automatically on same-origin upgrades), `Authorization: Bearer` header, or `?token=` query parameter, with the same master-or-device-token check after the Origin check. Denied upgrades get an HTTP `401` response and socket close.
- **Rotating the master token:** because the master token is cached at startup, stop Stoa, change `STOA_TOKEN` or edit/delete `$STOA_HOME/token`, and start Stoa again to apply a new master token. Existing browser cookies holding the old master token stop working immediately. Revoke device tokens separately with `DELETE /api/tokens/[id]` — revocation takes effect on the device's very next request (no restart needed), and rotating the master token does not revoke device tokens.

### WebSocket Origin rules (always on)

WebSocket upgrades (`/ws/terminal`, `/ws/events`) run the **Origin allowlist check first, on every connection, even when loopback is trusted or `STOA_AUTH=off`** (cross-site WebSocket hijacking defense):

- Requests with **no** `Origin` header (non-browser CLI clients) pass the Origin check and must still satisfy the token rule above.
- A malformed `Origin` is rejected.
- Same-host origins (`Origin` host matches the request `Host` header, including port) are allowed automatically.
- Additional origins listed in `STOA_ALLOWED_ORIGINS` are matched by exact string equality or by URL host (a bare `host` or `scheme://host` entry in the list allows that host). Any other browser origin is denied and the socket is closed.

### LAN and private-network access

Stoa binds `127.0.0.1` by default. To reach it from a phone or another computer on your LAN (or private tailnet), set `STOA_HOST` in the checkout's `.env` and restart Stoa:

- `STOA_HOST=0.0.0.0` listens on all interfaces. You can also bind a specific LAN or tailnet IPv4 address instead (that address must exist on the machine when Stoa starts).
- Non-loopback clients must present the token unless `STOA_TRUST_TAILSCALE=1` covers their tailnet address. **Never set `STOA_AUTH=off` on a non-loopback bind** — a terminal endpoint without auth gives network neighbors full command execution as your user. Even `STOA_TRUST_TAILSCALE=1` should only be used on a tailnet whose device membership you trust.
- Allow the port (`3011` or your `STOA_PORT`) through the OS firewall only for the networks you trust.
- Find your token in `$STOA_HOME/token` (`cat ~/.stoa/token` on POSIX, `Get-Content "$env:USERPROFILE\.stoa\token"` in PowerShell) and open on the other device:

  ```text
  http://<machine-ip>:<port>/?token=<your-token>
  ```

  The first visit sets the cookie and redirects to the clean URL; later visits on that browser need no `?token=`.

## Session backends and terminal survival

- **Backend selection:** `tmux` by default on macOS and Linux, `pty` (native `node-pty`) by default on Windows. `STOA_BACKEND=tmux|pty` overrides the default (case-insensitive). All session operations go through Stoa's session backend layer.
- **Browser disconnects never kill terminals:** closing a tab, refreshing, or losing network connectivity only detaches browser views. The underlying tmux or PTY process keeps running and can be re-attached later.
- **tmux backend (default on macOS/Linux):** sessions live in tmux and survive a Stoa web-server stop/restart or crash. When Stoa restarts against the same tmux server, existing sessions are re-discovered and re-attached.
- **`pty` backend and the pty-host daemon (Tier 2, default on):** with `pty`, terminals are owned by an out-of-process **pty-host daemon** spawned as a detached Node process (Node's tsx loader running `scripts/pty-host.ts`) over a named pipe (Windows, `\\.\pipe\<name>`) or Unix socket (POSIX, `<tmpdir>/<name>.sock`, falling back to `/tmp/<name>.sock` if the path exceeds 100 chars). The default `<name>` is `stoa-pty-host-<per-user hash>` (override with `STOA_PTY_HOST_NAME`). Because the daemon owns the PTYs rather than the web server, **Tier 2 terminals survive Stoa web-server restarts** — Stoa's startup log reports `pty-host daemon ready (Tier 2: sessions survive server restarts)` when the handshake succeeds. On reconnect, clients re-subscribe and receive a coherent snapshot plus buffered output and live bytes, and the browser re-sends its current viewport dimensions.
- **Windows `stoa stop`/`restart`/`update` caveat:** on Windows, `stoa stop`, `stoa restart`, and `stoa update` use `taskkill /T /F` on the server process tree, which can also kill a pty-host daemon spawned as its child (and its sessions). Do not rely on those specific CLI commands preserving `pty` sessions on Windows.
- **Startup probe and Tier 1 fallback:** Stoa's startup decision runs once before listening (`ensureReady()`): it tries to connect and validate the daemon handshake, spawning the detached daemon on the first failed connect and retrying up to 40 connect attempts (`CONNECT_ATTEMPTS = 40`) at 100 ms intervals (`CONNECT_RETRY_MS = 100`). If the daemon is still unreachable after that startup cycle, Stoa sets `STOA_PTY_HOST=0` in its own environment and falls back for the **whole process** to in-process **Tier 1** terminals — there is never a mix of Tier 1 and Tier 2 sessions inside one server process. Tier 1 sessions survive browser disconnects but **die when the Stoa server process exits**.
- **Incompatible daemon protection:** if a daemon answers on the pipe/socket but fails the version/capability handshake (`PtyHostCompatibilityError`), Stoa **refuses** Tier 1 fallback rather than spawning duplicate terminals alongside a daemon that may still own live sessions. It logs an error asking you to restart the daemon and then Stoa. To recover: stop Stoa, close any remaining terminals attached to the old daemon (or end that pty-host daemon process once you no longer need its sessions), then start Stoa again. When idle (no connected clients and no live sessions) for 5 minutes, a pty-host daemon exits on its own; it never exits while a session is alive.
- **Opting out:** set `STOA_PTY_HOST=0` (or `false`/`off`) to run `pty` in Tier 1 directly.
- **Two instances on one machine:** always give concurrent instances different `STOA_PTY_HOST_NAME` values (and different `STOA_PORT`, `DB_PATH`, and — for background CLI starts — `STOA_HOME`) so they never share a daemon or database.

## Projects, Files, and Search

### Projects (a project is a folder)

A **project is a folder used to group and contain sessions** — there is no prerequisite creation wizard, and a project row holds just an id, a name, and its folder path.

- In **New session**, pick or type a **Working Directory**, **Agent**, and **Model**. The **Project** selector defaults to **Automatic (from working folder)**, or you can choose an explicit registered project (or leave the session Unfiled).
- **Filing never changes your working directory (cwd).** A session runs in the exact canonical directory you asked for (or its explicitly created/attached worktree path). A session started in `repo/packages/ui` runs in `repo/packages/ui`, not `repo`'s root. Grouping, explicit re-filing to another project, un-filing, and editing a project's name/folder never rewrite an existing session's `working_directory`. Moving a session to a different `workingDirectory` re-files it under the new folder's project with the destination folder as its cwd.
- With **Automatic**, Stoa files an unscoped agent session under the **deepest containing registered project** matched by path-segment boundaries (never string-prefix matching — a project at `site` does **not** contain `site-admin`) or, if the requested folder exists and is registrable, registers that requested folder itself and files the session under it. Folder identity folds separators and drive-letter case on Windows while keeping POSIX case significant.
- With an **explicit project**, a normal (non-worktree) session's working folder must resolve via `realpath` **inside that project's canonical folder** (subfolders are allowed; `..` traversal, absolute paths outside it, and symlink/junction escapes are refused with `403`). Worktree sessions run in their validated worktree path.
- Automatic project registration is narrow and applies **only** to an unscoped agent session in an existing, registrable folder. It never auto-registers:
  - plain **Terminal** (`shell`) sessions (a shell session without an explicit project keeps `project_id` NULL even inside a known project folder),
  - non-existent paths or regular files (not directories),
  - your OS home folder itself, or volume/drive/UNC roots (`/`, `C:\`, or a UNC share root),
  - `~/.stoa` or a custom `STOA_HOME` or anything inside either tree (both the lexical and canonical `realpath` spellings are checked, so a symlink or junction pointing into Stoa's state tree is refused too), or
  - existing-worktree attaches (a project-less worktree attach stays unfiled with the worktree as its cwd and does not register source or worktree folders as projects).
- Sessions without a project store `project_id` as SQL `NULL` and appear under **Unfiled sessions** — Stoa never creates a placeholder project row or stores a sentinel project id. A project-less session may only use a working directory that exists, is a directory, and passes `resolveRealSandboxedPath` against **`homeDir()` plus registered `projects.directory` roots** (live session or worktree folders alone do not grant unfiled access unless under home or a registered project). Other folders are refused with `403`. (`projectId` of `""` or `"uncategorized"` is also treated as unfiled, `project_id = NULL`.)
- **Deleting a project** removes only the grouping: Stoa atomically sets `project_id = NULL` on all of its sessions (leaving every session's cwd untouched) and deletes the project row. Deleting a project **never deletes sessions, source folders, or worktrees**. Deleting an unknown project id returns `404` without touching any sessions.

### Approved filesystem roots for Files, Search, and Git APIs

Stoa's HTTP APIs for browsing files, reading/writing file contents, searching code, and running Git operations do **not** accept arbitrary paths. Each request path is checked against a server-computed set of approved roots (`getAllowedPathRoots()` in `lib/api-security.ts`):

Approved roots (`getAllowedPathRoots()`) include only:

- Registered project folders (`projects.directory`).
- Session working directories (`sessions.working_directory`).
- Recorded worktree paths (`worktrees.path`).

The parent `~/.stoa/worktrees` directory is **not** a blanket approved root; each recorded worktree is contained independently.

Protected Stoa state paths are **never** authorized as workspace roots:

- `$STOA_HOME/token`, `$STOA_HOME/stoa-clean.db`, an explicit `DB_PATH`, their SQLite sidecars (`-wal`, `-shm`, `-journal`), and the `<DB_PATH>.init-lock` initialization lock file are refused even when they sit inside a broader project root (checked on both lexical and realpath spellings).
- Under the **default** `~/.stoa` state home only, first-level `~/.stoa/repo` and `~/.stoa/worktrees` entries are exempt from the blanket `$STOA_HOME` state-tree block (a custom `STOA_HOME` gets no such exemption). Stoa's own state tree is still never implicitly authorized merely because it contains a worktree: every non-browse requested path must resolve inside one of the approved roots above.

Path containment is checked on **canonical filesystem identities** (`realpath`), not raw string prefixes (so a sibling named `workspace-sibling` is never treated as inside `workspace`, and a normalized `..` segment that resolves back inside an approved root is fine):

- Existing-path listings, file reads, searches, and Git path checks resolve `realpath` of the target and require it to lie inside a canonical allowed root (`resolveRealSandboxedPath`). A non-existent target or an escaping path returns `403` (`Path is outside the allowed workspace`).
- File writes (`resolveRealSandboxedWritePath`) canonicalize the nearest existing parent directory for new files, apply the same allowed-root and protected-authority checks to the real parent and target, and refuse symlink/junction escapes for both new and existing targets (including overwriting through an escaping file symlink).
- **Folder-picker browse mode** (`GET /api/files?browse=true`) exists so you can navigate to a new project folder. It calls `requireAdmin` (full-access scope, which `server.ts` stamps on authenticated requests), forces shallow (`recursive: false`) listing via `resolveSandboxedPath` with the root-allowlist check relaxed and `isProtectedStoaAuthorityPath` explicitly re-applied by the route on the resolved path (`403` `Path is inside Stoa's own state` on protected Stoa state, including `$STOA_HOME` itself outside exempt `repo`/`worktrees` subtrees — protected state is **not** relaxed), and returns a shallow listing of entry names, paths, and node types — **never file contents**. Browse mode never relaxes file content reads, file writes, or code search.

### Files (lazy tree and bounded text I/O)

- **Lazy tree listing:** `GET /api/files?path=...` returns **direct children only** by default (no preloaded `children` arrays); expanding a folder fetches that one level. Non-browse listings still enforce the approved-root realpath sandbox and refuse missing `path` parameters.
- **Minimal exclusions:** only dependency/virtualenv/VCS mega-directories are skipped in listings — `node_modules`, `.git`, `.venv`, and `venv` (exact names). Dotfiles, `.env` files, build output (`dist`, `.next`), logs, and local databases inside an allowed workspace remain visible and editable.
- **Symlinks, special files, and caps:** directory symlinks/junctions inside a tree are listed as directory nodes **without** recursing into them (so recursion never follows a link out of the root or loops on cycles). Sockets, FIFOs, and devices are skipped. Recursive listings default to depth `2`, clamp `depth` to `1–8`, cap entries per directory at `5,000`, and cap total listed entries at `20,000`. Non-browse listing or reading the requested path requires `realpath` containment first; a nonexistent target (`realpath` `ENOENT`) or an escaping link at the root is refused (`403`) rather than listed/read (a directory deleted in the race after `realpath`, or a browse-mode root `ENOENT`, yields `[]` in `listDirectory`).
- **File reads** (`GET /api/files/content`) require admin scope (`requireAdmin` in-route plus server auth) and read regular files only: a missing `path` parameter returns `400`, an out-of-root or non-canonical path returns `403`, a nonexistent target (in-root or not) fails `realpath` in `resolveRealSandboxedPath` and returns `403`, and a directory, non-regular file, or read failure on an existing contained file throws inside `readFileContent` and returns `500` (`{ error }`, never fake content and never creating parent folders). Text reads are capped at **1 MiB**: files larger than 1 MiB return `200` with `content` set to a size-limit notice (`isBinary: false`), and files containing NUL bytes return `200` with `isBinary: true` plus a size notice rather than raw bytes. Normal text returns exact UTF-8 `content`, byte `size`, and the resolved `path`.
- **File writes** (`POST /api/files/content`, the supported workspace file mutation) sit behind `requireAdmin` in-route (`403` without admin scope) as well as `server.ts` token auth and admin scope header and require `path` plus string `content`: non-object/malformed JSON or non-string `content` returns `400`, and an out-of-root or protected-authority target returns `403` (including the DB `-journal` and `.init-lock` files). UTF-8 content larger than **1 MiB** throws inside `writeFileContent` **before** `writeFileSync` runs, returning `500` with original file bytes unchanged (no partial write). New files can be created inside approved roots when their nearest existing parent canonicalizes inside an allowed root. No file rename, delete, or mkdir route exists (unsupported methods return `405`).

### Search (filename/path and content)

**Search** is deterministic file and text search inside approved roots — not a chat box. The **Search** destination has **Content**, **File names**, **Sessions**, **Projects**, and **Tasks** tabs (`Cmd/Ctrl+K` separately opens the quick switcher with session, code, and Claude output search modes). Content search uses the bundled `@vscode/ripgrep` binary (`@vscode/ripgrep`'s `rg`), so nothing extra needs to be installed for runtime search. Clicking a match opens a preview and calls the `onOpenFile` navigation callback where wired; opening file content in Files enforces full realpath containment.

- **Content search** (`GET /api/code-search`) requires admin scope (`requireAdmin` in-route), a non-empty `query` (maximum **500** characters, no NUL bytes), and a `path` that passes `resolveRealSandboxedPath` against the approved roots (outside roots, lexical `../` escapes, and symlink/junction escapes get `403`).
- **Structured argv, flag-safe queries:** Stoa spawns `rg` synchronously (`spawnSync`, 10 s timeout, 16 MiB `maxBuffer`) with `shell: false` using `buildSearchArgs`, which emits `--json`, `--max-count=<maxResults>` (a **per-file** count bound equal to the full requested result cap, not a fraction), `--context=<n>`, `--max-columns=2000`, `--ignore-case` by default (omitted when `caseSensitive` is `"true"`), `--fixed-strings` (when requested), and `--glob=<pattern>` when `filePattern` is set and not `"*"` (maximum **200** characters) — then **`--` before the query**, followed by `.` (with `cwd` set to the validated root). A query like `-l` or `--files` is treated as a literal pattern, never a ripgrep flag, and shell metacharacters in queries never reach a shell.
- **Bounded results and honest failure codes:** `maxResults` defaults to **100** (clamped to `1–1000`) and `contextLines` defaults to **2** (range `0–10`). Ripgrep runs inside the resolved root with `.` and no `--follow`, so symlinked directories are not descended into; lines with NUL bytes or invalid UTF-8 are skipped. Result paths are filtered by **lexical** containment (`path.resolve` inside the resolved root's `path.resolve` spelling, not per-result `realpath` resolution — opening a result via Files re-checks realpath), and returned `file` values are root-relative via `path.relative`, sliced to `maxResults`. Each `lineText` has control characters stripped and is windowed to at most 600 characters, with `line` 1-based and `column` the 0-based character index within that returned `lineText` window. Exit `0` returns matches and no-match exit `1` returns `200` with `count: 0` (`truncated: false`). Ripgrep errors never return `200` empty: a `rg` timeout, signal, `maxBuffer` overflow, missing binary, or spawn error throws and returns **`500`**, and non-`0`/`1` exits (such as exit `2` from an invalid regex or glob) also throw — classified pattern/glob rejections (`CodeSearchRejectedError`) return **`400`** with a classified message (`Search pattern is not a valid regular expression` or `File glob is not valid`), and unclassified ripgrep errors return **`500`** (`{ error }`). Ripgrep's stderr (which carries in-tree absolute paths) is never echoed. Response `truncated` is `true` when the raw match count reaches `maxResults` (`rawMatches.length >= maxResults`). `GET /api/code-search/available` returns `{ available: boolean }` for the bundled binary. Separately, `GET /api/output-search?q=...` searches recent Claude session transcripts (sessions with `agent_type === "claude"`, non-null `claude_session_id`, and `working_directory`): `q` is trimmed and sliced to 200 chars, queries under 2 chars return empty results, and results are capped (≤5 hits per session, top 50 sessions by total hits, read in batches of 12).

Note: these root checks protect Stoa's HTTP file/search/git APIs. A terminal session itself runs a real shell or agent process as your OS user on the machine — what a command typed or run inside that terminal can reach is governed by your OS user permissions, not by the Files API root list.

## Git worktrees and destructive-change safety

Stoa runs isolated feature work in git worktrees and exposes focused, worktree-aware Git actions (branch and ahead/behind summary, staged/unstaged/untracked status, staged vs. unstaged diffs, stage/unstage, explicit discard, commit, and commit history/detail). Cleanup and Git operations are fail-closed so Stoa never deletes a source checkout or mixes two checkouts' state.

### Worktree-backed sessions (fail closed)

- Stoa-managed worktrees live under **`~/.stoa/worktrees`** (anchored to your OS home directory even when `STOA_HOME` is customized elsewhere), on `feature/<slug>` branches at `<worktreesDir>/<repoName>-<slug>`. A worktree-backed session's persisted `working_directory` (and spawn cwd when launched/attached) is its worktree path.
- **`POST /api/sessions` persists the session row without spawning a process** (in one immediate transaction after validation and worktree setup). The agent/shell process starts later on tmux `POST /api/sessions/[id]/launch` or on a PTY WebSocket `attach` frame carrying client `spawn` parameters.
- **Fail closed, never fall back:** when a worktree is requested, Stoa creates a fresh worktree on a new branch (`createWorktree` must place the target strictly inside `WORKTREES_DIR` at a path that does not yet exist). If `git worktree add` or the `worktrees` row insert inside `createWorktree` fails, `createWorktree` cleans up a partially added Git worktree with **non-force `git worktree remove -- <path>` only** (never recursive `rm`). Session creation returns a non-2xx error — it **never falls back to running in your source checkout** or an unverified directory. Note: if `createWorktree` fully succeeds but a later session-row insert in `createSession` fails, an unreferenced `owned = 1` worktree/checkout can remain on disk and in `worktrees`; it is reclaimable explicitly through the guarded worktree removal path and is never deleted silently.
- **Creation and attach validation:** creation refuses a non-git project folder, an unsafe `baseBranch` (empty, leading `-`, or NUL), a feature name that does not yield a safe non-empty branch/directory slug, an already-existing branch name, or an already-existing worktree path. **Attaching an existing worktree** (`existingWorktreePath`) requires a non-empty path without NUL bytes that exists on disk as a directory (`400` otherwise), checks `getMainRepoPath(candidate) === getMainRepoPath(repositoryRoot)` (same repository Git common dir → otherwise `403`), rejects the main checkout itself (`400`), requires the path in `git worktree list` (live registered linked worktree, not pruned → otherwise `403`), and derives the branch from Git. **External linked worktrees anywhere on disk (outside `~/.stoa/worktrees` too) can attach**: their `worktrees` row is upserted with `owned = 0` (`MAX(owned)` upsert means attaching an existing `owned = 1` worktree never downgrades it to `0`), and the row upsert happens before the session insert transaction. Session insert refuses with `409` if any existing session already references that `worktree_id` or a matching normalized `worktree_path`/`working_directory`. Automatic project registration never runs on existing-worktree attaches (without an explicit `projectId` the session stays unfiled with the worktree as its cwd). On attach refusal no session row is written and your source checkout stays clean and untouched.

### Worktree listing and dialog

- **Settings & tools → Worktrees** (`WorktreesDialog`, also reachable via `GET /api/worktrees` and `DELETE /api/worktrees`) is where worktrees are inspected and explicitly removed. Worktrees is **not** a primary navigation item (primary nav remains Projects, Tasks, Search, Files, Git). Worktree creation and attach live in **New session**.
- `GET /api/worktrees` scans directories inside `getWorktreesDir()` (`~/.stoa/worktrees` on disk) and returns rows `{ path, branch, projectId, projectName, owned, attached, sessionId, sessionName, sessions, dirty, ahead, behind }` sorted unattached (`attached: false`) first, then `projectName`, then `branch` (`localeCompare`). `owned` is a **boolean** (`rec?.owned === 1`); `attached` means at least one session references the worktree; `sessions` is `Array<{ id, name }>` of every referencing session (`sessionId`/`sessionName` are `sessions[0]` or `null`); `dirty` is `staged + unstaged + untracked > 0` (ignores ignored-only files — removal guards below are stricter). `projectId` is the resolved main repository path (or `""`) and `projectName` is its basename, falling back to the directory entry name (`entry.name`) when `getMainRepoPath` returns null. Attached external worktrees located **outside** `~/.stoa/worktrees` are attached and usable by their sessions but do **not** appear in this disk-scanned list.

### Worktree reclaim and deletion guards

Stoa's worktree reclaim endpoint (`DELETE /api/worktrees`) and `deleteWorktree` service enforce a strict refusal matrix on the server. Reclaim is **explicit only** (never triggered by session or project deletion, or by a timer). A worktree is removed **only** when every applicable guard below passes and the request explicitly confirms removal:

1. **Explicit confirmation required (route):** `path` must be a non-empty absolute string (a leading `~` is expanded for the `path.isAbsolute` check) without NUL bytes (`400` otherwise); `confirm` must be literal `true` (`400`); `confirmation` must be a non-empty string strictly equal to the sent `path` (`confirmation === worktreePath`, so case or trailing-separator differences fail with `400`); `deleteBranch` and `deleteSessions`, when present, must be booleans (`400` otherwise; omitted `deleteBranch` defaults to `true` on this route and omitted `deleteSessions` defaults to `false`). `path` must also pass `isStoaWorktree` before route-level DB checks (`400` `Refusing to remove a non-Stoa worktree`). UI flow: **Settings & tools → Worktrees**, click **Remove** on an owned row, type the exact path, optionally toggle **Also delete its branch** (checkbox default checked), and click **Remove worktree**. The UI renders **Remove** whenever `wt.owned !== false` — both unreferenced and session-referenced Stoa-owned worktrees get a Remove button; only unowned rows (`wt.owned === false`, i.e. `owned = 0` or no `worktrees` row) show explanatory text (`not a Stoa-owned worktree (removal unavailable)`) and no Remove button. For a referenced worktree, the confirmation panel lists every referencing session's name and warns that they will be permanently deleted and their terminals stopped only after worktree safety checks pass, and submitting sends `deleteSessions: true` (`hasSessions`) to the route; the API independently enforces `deleteSessions: true` even if called directly.
2. **Strict Stoa path and `owned = 1` ownership boundary:** the target must pass `isStoaWorktree` (strictly inside `~/.stoa/worktrees` on disk — non-Stoa paths outside that root return `400`, including external worktrees attached from elsewhere on disk), and its DB `worktrees` row must exist with **`record.owned === 1`** (`409` `Only Stoa-owned worktrees can be removed` for a missing row or `owned = 0` — checked in the route before session prechecks). The canonical root and target must be non-symlink real directories with separator-boundary containment, `.git` must be a regular non-symlink file whose gitdir lives under `<commonDir>/worktrees` and whose common dir matches `record.repository_path` (and `projectPath` common dir too when a caller passes `projectPath` to the service; the route passes `undefined`). `git worktree list --porcelain` must show **exactly one** matching entry that is not bare, prunable, or locked, and the repository's main worktree must exist and not equal the target. Refused paths include sibling-prefix folders such as `worktrees-evil`, the `worktrees` root itself, `..` traversal out of the root, home/drive roots, symlink/junction escapes at the target or an ancestor, and broken worktrees whose `.git` linkage was lost. `process.cwd()` must not be inside the target (`409`).
3. **Completely clean, merged, non-nested worktree — no data is force-discarded:** removal refuses a worktree that has:
   - any output from `git status --porcelain=v1 -z --untracked-files=all --ignored` — so staged edits, unstaged edits, untracked files, **and ignored-only files/folders such as `.env` or `node_modules`** all refuse removal (`409`),
   - a nested `.git` entry (nested `git init` directory or submodule `.git` file anywhere below the root; only the root's own `.git` gitfile is allowed),
   - more than `100,000` entries in the worktree tree walk (`409` over budget), symlinks/junctions resolving outside the canonical target or back onto the target root itself, or non-file/non-directory special entries,
   - a detached or unborn `HEAD` (requires `git symbolic-ref -q HEAD` returning `refs/heads/<branch>` with non-empty non-`-` branch name and `rev-parse --verify HEAD` matching a 40–64 hex SHA), or
   - `HEAD` **ahead/unmerged** relative to all base refs: Stoa builds candidate base refs `refs/heads/<base>` and `refs/remotes/origin/<base>` from `[getDefaultBranch(mainPath), "main", "master"]` (excluding the worktree's own branch, option-shaped, or NUL names) and requires a non-empty resolved base-SHA set (`409` otherwise). Every `merge-base --is-ancestor <headSha> <baseSha>` check must either prove ancestry (exit `0`) or cleanly report non-ancestry (exit `1` on that base): if `HEAD` is an ancestor of at least one base ref it is merged, while non-ancestry on every base (`exit 1` everywhere) refuses, and **any uncertain result (an exit/error other than `0` or `1` from the ancestry probe — treated as not cleanly merged) refuses** with `409`.

   If reclaim refuses for dirtiness, ancestry, or leftover files, commit or copy out work you want and review/clean leftover artifacts yourself, then retry. Removal never force-discards uncommitted work and never passes `--force` (or `-f`) to `git worktree remove` or `git branch`.

4. **Session references — refused by default (`409`), or explicitly deleted after prechecks with `deleteSessions: true`:** with `deleteSessions` omitted or `false`, reclaim refuses with `409` while **any** session row references the worktree via `worktree_id`, `worktree_path`, `working_directory`, or `current_directory` (route match keys include lexical resolved and realpath spellings of the path itself or a subdirectory inside it, and `deleteWorktree` repeats a zero-reference SQL check right before removal). When `deleteSessions: true` is explicitly passed and sessions reference the worktree:
   - **All worktree safety prechecks run first** (`precheckWorktreeRemoval` — all guards in items 2 and 3), **before any session is touched**. If the worktree is dirty, has untracked/ignored files, unmerged commits, or fails any other precheck, it refuses and **no session is deleted**.
   - **Referencing sessions are then stopped and permanently deleted sequentially** through the shared tombstone flow (`claimSessionDeletion` → `getSessionBackend().kill(backendKeyForSession(session))` → `commitSessionDeletion` + `clearQueue`). If a session fails partway, the worktree is **NOT** removed and the error reports honestly how many of the referencing sessions were already permanently deleted (and which ones): tombstone claim failure → `409`; backend terminal stop failure → `503` (that session's row is kept with its deletion safely claimed for retry); commit failure → `500`.
   - **Removal revalidates safety and zero references afterward.** `deleteWorktree` reruns every guard in items 2–3 plus a final zero-session occupancy check immediately before non-force removal (closing attach races). If that final step fails after sessions were already deleted, the error states that those sessions were already permanently deleted and their terminals stopped and that **the worktree directory was kept** (status `400`/`409` when the underlying refusal used those statuses, otherwise `500`).

5. **Non-force removal, response shape, and optional `feature/` branch deletion:** when all guards pass, Stoa runs `git worktree remove -- <canonicalPath>` (non-force), verifies the target directory is actually gone (`409` if still present), runs best-effort `git worktree prune`, and deletes the `worktrees` row. Branch cleanup is optional: when `deleteBranch` is enabled (`body.deleteBranch !== false` at the route, so omitted defaults to **true**) **and** the branch name starts with `feature/`, Stoa runs non-force `git branch -d -- <branch>` only after removal. Non-`feature/` branches are never deleted by this flow. Response is `200` with `{ success: true, branchDeleted, deletedSessionIds, ...(warning ? { warning } : {}) }` (`deletedSessionIds` is `[]` when no referencing sessions were deleted, or the ids of sessions removed via `deleteSessions: true`): if the worktree was removed but `git branch -d` fails (for example the branch is checked out elsewhere), Stoa still returns `200` with `branchDeleted: false` and a `warning` string rather than pretending the worktree is still present or retrying destructively.

When a clean, owned worktree is confirmed for removal (after any explicitly confirmed `deleteSessions: true` session removal above), sibling worktrees, non-referencing sessions, the worktrees parent directory, and the source checkout with its non-target branches are left untouched.

**Deleting a session is non-destructive to worktrees and folders on disk, and fenced against ghost re-creation:** session deletion (`DELETE /api/sessions/[id]`) claims a deletion tombstone, stops the backend via `getSessionBackend().kill(backendKeyForSession(session))`, commits the tombstone (`session_deletion_tombstones`, with SQLite triggers blocking new `sessions` rows or backend-key updates that reuse a tombstoned session id or tmux/backend key) and deletes the session row, then clears its in-memory prompt queue. If the backend stop fails before commit, the route returns **`503`** and keeps the fence so a retry `DELETE` can finish safely. Deleting a session **never deletes its worktree directory, `worktrees` row, uncommitted files, a shared worktree, an ordinary source folder named by `working_directory`, or a main checkout** — even if a corrupted row's worktree metadata points at them. `queue_prompt` tasks targeting the deleted session are **not** cascade-deleted; a later timer fire finds the target unavailable and disables the task, and manual run returns `404 TARGET_UNAVAILABLE`.

### Git panel safety

- **Checkout isolation:** the Git panel and routes operate on the selected session's checkout — its linked worktree when it has one (`/api/git/root` resolves each checkout's own root), never silently falling back to mixing the main checkout into it. Each linked worktree keeps its own index, branch, HEAD, staged/unstaged sets, and history; uncommitted drift in the base checkout is surfaced only as information and never merged into the worktree's file lists. Staging, unstaging (single files or all), and discarding in one worktree never touch the base checkout's files.
- **Structured argv, no shell:** Git runs via `execFile` (`lib/git.ts` `runGit`, promisified) or `execFileSync` (`lib/git-status.ts`, with `GIT_TERMINAL_PROMPT: "0"` and `windowsHide`) argv arrays with `shell: false`. Pathspecs are passed after a `--` terminator as discrete arguments, so filenames with shell metacharacters (e.g. `semi;$(touch PWNED).txt`) or leading dashes are handled literally and never executed or parsed as git options. Porcelain output parsing handles paths with spaces and non-ASCII characters. Git routes rely on server-wide token authentication (`server.ts` stamps admin scope on every admitted request; `status` also calls `requireAdmin` when `file` is queried, and other routes without in-route `requireAdmin` are still authenticated at the server boundary), check `path` with `resolveRealSandboxedPath` against `getAllowedPathRoots()` (`403` outside roots), and verify `isGitRepo` (`400` non-git directory, never a fake "clean" status). Failed `git` commands throw and return non-200 `{ error }` responses rather than fake success (`push` is included alongside status/diff/stage/unstage/discard/commit/branch/history).
- **Option-injection guards on refs and branches:** branch names and refs starting with `-` are rejected (`isValidBranchName` also rejects `..`, trailing `/` or `.lock`, whitespace, control characters, and `~ ^ : ? * [ \`), and commit/ref resolution (`resolveGitCommit`) rejects option-shaped refs and passes `--end-of-options` so values like `--all` cannot be interpreted as git flags.
- **Explicit stage/unstage and contained discard:** `POST /api/git/stage` and `POST /api/git/unstage` accept `files` omitted (stage-all `git add -A` / unstage-all `git reset HEAD`) or an array of at most 2,000 non-empty strings without NUL bytes (each staged via `git add -- <file>` or `git reset HEAD -- <file>`). The route loops sequentially and throws on the first failing file — **it does not roll back earlier files already staged/unstaged in the loop**, and never returns `success: true` on a failed step. `POST /api/git/discard` requires `path` and `file` (`400` if missing) and `confirm` must be literal `true` (`confirm` omitted, `false`, `"true"`, or any other value → `400` before path resolution or git calls). The repo `path` must pass the approved-root realpath sandbox and git-repo check, and `discardChanges` refuses NUL bytes, trailing slashes, pathspec magic/globs (`*? [`, `:(`, `!:`), directories, and any `file` resolving outside the checkout before any command or unlink runs. For a **tracked** file (`git ls-files --error-unmatch`) it runs `git checkout -- <file>`, which **restores the working-tree file from the index (staged content), not `HEAD`** — unstaged edits revert to the staged version while staged changes stay staged. For an **untracked** file it checks `realpath(dirname(target))` is inside `realpath(root)` and calls `unlinkSync` on that single file. A nonexistent untracked file or failing git step returns an error (`500` with an `error` message), never a false `success`. **Discarding is irreversible** — Stoa keeps no backup of discarded edits, so discard only files whose uncommitted state you deliberately mean to throw away.

## Tasks (durable scheduled work)

**Tasks** pair one schedule rule with **exactly one of two simple actions** and store the task definition and an **immutable occurrence history** durably in Stoa's SQLite database.

### Two targets only

1. **Queue a prompt to an existing session** (`queue_prompt`):
   - Action fields: `sessionId` and `prompt` (`prompt` must be non-blank after `trim()` and at most **20,000** characters in original length; interior control characters in the prompt are not stripped, though only non-blank text passes). Target availability checks the session row in the database (`status !== "dead"`), not live terminal screen state.
   - One committed occurrence execution calls `enqueuePrompt` once into Stoa's **process-wide in-memory prompt queue** (there is no `isQueued` pre-check dedupe at this handler; if `enqueuePrompt` throws, the occurrence settles `interrupted` with `failureCode: "EXECUTOR_FAILED"`).
   - Actual terminal delivery happens later from the status tick's prompt-queue actor, which only pastes when the session's rendered status is explicitly **`idle`** with `ManagedStatus.prompt == null` (no open permission/trust prompt) and no `rateLimit` state (`waiting` with no prompt is acknowledged to promote to idle on a later tick, never pasted directly). It calls `pasteText(name, text, { enter: true })` — one bracketed-paste + CR write on PTY, or tmux buffer paste followed by `Enter` — and dequeues with an `expectedText` match only after the write resolves. Stoa never pastes over an open prompt dialog or sends Enter to force text into a busy terminal.
   - Stoa's in-memory prompt queue is **transient** (it does not survive a server restart). An occurrence marked `delivered` means the target handler succeeded (the prompt was accepted into the queue with `sessionId` recorded) — **not** that it has been pasted into the terminal, that the agent started, or that the turn succeeded.
2. **Create a new agent session** (`create_session`):
   - Action fields: `projectId` (required, registered project whose directory exists on disk), `agentType` from the nine-agent allowlist (`claude`, `codex`, `hermes`, `kilo`, `kimi`, `prime`, `opencode`, `freehand`, `qwen`; `shell` is rejected with `422`), optional `model` (validated by `validateModel`/`isSafeModel`, ≤200 chars, passed through `resolveStoredModel` so blank resolves to Stoa's default model for that provider), optional `name` (sanitized via `sanitizeText(name, 80)`, stripping C0 controls except `\t\n\r` and DEL), and **`prompt` (required**, non-blank after `trim()`, ≤20,000 chars — not an optional seed). Only those action keys (`kind`, `projectId`, `agentType`, `model`, `name`, `prompt`) are allowed.
   - Target preflight (`requireAvailableTarget`) runs on `POST /api/tasks` **even when creating with `enabled: false`** (`404 TARGET_UNAVAILABLE` if `projectId` does not exist or its directory is missing); on `PATCH` it runs when the task will be enabled and (was disabled or changed target action). Timer fires on an unavailable target disable the task and return `"target-gone"` without inserting a new `dispatching` row.
   - `createTaskSession` inserts the `sessions` row directly in one immediate SQLite transaction (adopting an existing session with the same `task_occurrence_id` if one already exists) with **`working_directory = project.directory`** (the project root), no worktree, `task_occurrence_id = occurrenceId`, **`auto_approve = 0` and `approval_mode = 'prompt'`**. Note the session row's `name` is currently set to `` `Task ${agentType}` `` — `createTaskSession` ignores `action.name` for the session row even though `action.name` is validated and stored/hashed on the task's `action` JSON.
   - **Database triggers (not `CHECK` constraints) enforce approval-off on task rows:** `trg_sessions_task_approval_insert` and `trg_sessions_task_approval_update` (`BEFORE INSERT` / `BEFORE UPDATE OF auto_approve, approval_mode, task_occurrence_id`) execute `RAISE(ABORT, ...)` whenever `NEW.task_occurrence_id IS NOT NULL` and `auto_approve <> 0` or `approval_mode <> 'prompt'`. Raw SQL INSERT/UPDATE attempts to enable bypass on task sessions also throw; non-task sessions (`task_occurrence_id IS NULL`) are unaffected.
   - The prompt is queued **exactly once to that new session's idle prompt queue** via `enqueuePromptIdempotent(session.id, input.prompt, input.occurrenceId)` (idempotency key `` `${sessionId}\0${occurrenceId}` `` tracked in an in-memory seen-key set capped at 1,000 FIFO entries) — **never in launch argv or a launch prompt flag**. `createTaskSession` does **not** spawn a terminal process itself; the session process starts when launched/attached, and the prompt then delivers at an idle boundary as described above. Retry/adoption paths call `enqueuePromptIdempotent` with the same `occurrenceId` so an in-process duplicate pass does not enqueue twice (after a process restart the transient queue and seen-key set are empty — recovery handles this conservatively rather than re-enqueueing blindly).
   - `delivered` on a `create_session` occurrence means session provenance is established (`session_id` recorded) and the prompt enqueue call completed — **not** that a process spawned or a turn finished. A deterministic `SessionCreateError` during execution settles `failed` with `failureCode: "EXECUTOR_FAILED"` (no task pause); an error or unexpected throw where session creation cannot be proven safe settles `failed` with `RECOVERY_BLOCKED` and **pauses the task** (`enabled = 0`).

No other action kinds or action aliases are accepted. Prompt bodies are not written into `errorSummary` fields, and error summaries are bounded (`boundedSummary` collapses control characters/whitespace and slices to **200** characters max; `failure_code` is a fixed machine code such as `EXECUTOR_FAILED` or `RECOVERY_BLOCKED`).

### Schedule rules (four kinds)

Schedules support exactly these four rule kinds (`StoaSchedule` in `lib/schedule-rules.ts`, computed with pure wall-clock helpers rather than host-local ad-hoc offsets):

| Kind       | Fields                                            | Behavior                                                                                                                         |
| ---------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `once`     | `runAt` (ISO timestamp or `YYYY-MM-DD` date-only) | Fires once at the specified UTC instant (date-only strings are UTC midnight).                                                    |
| `interval` | `everyMinutes`, `anchorAt`                        | Repeats every N minutes (integer `5`–`43,200` minutes, i.e. 5 minutes to 30 days) from its anchor instant `anchorAt`.            |
| `daily`    | `hour` (0–23), `minute` (0–59)                    | Fires at the given wall-clock time every day in the task's IANA timezone.                                                        |
| `weekly`   | `weekdays` (1–7), `hour`, `minute`                | Fires at the given wall-clock time on the selected ISO weekdays (`1` = Monday through `7` = Sunday) in the task's IANA timezone. |

Daily and weekly rules require a valid **IANA timezone** (for example `Europe/Athens` or `America/New_York`), computed via `Intl.DateTimeFormat` so wall-clock times track daylight-saving changes instead of fixed UTC offsets. Across DST transitions, a spring-forward wall-clock time that does not exist on a given calendar day is skipped for that day (next run advances to the next matching day), and an ambiguous fall-back time that occurs twice resolves to the earlier occurrence.

### When tasks fire, overlaps, and missed downtime

- Tasks run on an **in-server timer** (`startScheduler`) started in `server.ts` before `server.listen`. Startup recovery (`recoverSchedulesAtStartup`) runs first; only in its `.then()` continuation (and even if recovery rejects — that rejection is logged, not fatal) does Stoa kick off the first immediate `tick()` and then a 30-second `setInterval` (`unref`'d). A `running` flag prevents overlapping ticks. Tasks fire **only while the Stoa server process is running** and the machine is awake.
- **Overlap protection:** at most one active `dispatching` occurrence per task can exist (partial unique index `idx_task_occurrences_one_active` on `(task_id) WHERE status = 'dispatching'`). Timer instants that come due while an occurrence of that task is still active are recorded as `skipped_overlap` rather than stacked on top of running work. Idempotency keys for timer occurrences are `scheduledFor` (checked by `(task_id, idempotency_key)` unique constraint first — a duplicate key advances cadence without inserting a second row).
- **Plan-time failure handling:** if stored `target_json` fails action validation at plan time, the occurrence settles `failed` (`INVALID_ACTION`) and **disables the task**; if `target_json` no longer matches the stored `action_hash`, the occurrence settles `failed` (`ACTION_HASH_MISMATCH`) and records `lastError` **without disabling the task** (`enabled` stays 1).
- **Missed downtime policy** (applied at startup recovery, before new fires; bounded — scans up to 500 due tasks and probes at most `SCHEDULE_MISSED_PROBE_CAP = 200` elapsed instants per task; never an unbounded backlog replay):
  - **`skip` (default):** records a single `missed` occurrence at the latest missed instant (older instants coalesced) and advances the cursor to the next future instant.
  - **`catchup_once`:** runs **only the latest** missed instant via `dispatchInstant` and only if `!truncated` (missed instants were not cut off by the 200-instant probe cap) **and** it is **at most 15 minutes old** at startup; older missed instants are coalesced into one `missed` record and the task moves on to the next future time. If the probe cap truncated the missed-instant list, no catch-up run fires and the cadence cursor advances from `now`.

### Lifecycle controls, occurrence history, and conservative recovery

Lifecycle controls in the **Tasks** view (backed by the authenticated `/api/tasks` HTTP routes) are **pause, resume, run now, and delete**:

- **Pause** stops future timer fires (`enabled = 0`) and **never kills** a running session, an in-flight turn, or work already in progress, and does not touch `dispatching` rows. On the API wire `task.nextRunAt` is reported as `null` while `enabled` is `false` (`wireTask` returns `nextRunAt: enabled ? record.nextRunAt : null`), while the stored `next_run_at` column value is retained in SQL until resume/cadence advance overwrites it.
- **Resume** preflights target availability (unavailable target → `404 TARGET_UNAVAILABLE`), re-arms future cadence from the next future instant **without replaying a backlog** of missed runs; resuming a spent `once` task leaves it disabled with wire `nextRunAt: null`.
- **Run now** (`POST /api/tasks/[id]/run`) checks `version` and target availability (`404 TARGET_UNAVAILABLE`), validates `idempotencyKey` (1–128 chars, or auto-generated `manual-<uuid>`), and in one transaction checks **idempotent replay before overlap**: an existing `idempotency_key` returns `200` with `{ occurrence, created: false }` (even if a newer active occurrence now exists), otherwise an active `dispatching` occurrence raises `409 OVERLAP_CONFLICT` (`activeOccurrenceId`). A fresh run inserts a `dispatching` occurrence with `actor: "operator"` and monotonically non-decreasing `scheduledFor` (`max(lastScheduledFor + 1, nowMs)`), updates `last_run_at` without changing `enabled`, `next_run_at`, or `version`, and awaits `executePlanned` (so the response reflects the settled occurrence once execution finishes, `201` with `created: true`).
- **Delete** permanently removes the task and its occurrences (explicitly deleted in one transaction; `task_occurrences.task_id` also has `ON DELETE CASCADE`).

`task_occurrences` has **no `kind` column** — the wire occurrence `kind` is projected from `tasks.target_kind` via a `LEFT JOIN`. Occurrence `session_id` is a soft link (no FK cascade to `sessions`), so deleting a session leaves historical `task_occurrences` rows unchanged, and deleting a session does not delete its `queue_prompt` tasks. Every occurrence stores `version`, `idempotency_key` (NOT NULL), status (`dispatching`, `delivered`, `failed`, `interrupted`, `skipped_overlap`, `missed`), timestamps, `actor` (`scheduler`, `operator`, or `recovery`), `failure_code`, `session_id` when applicable, and bounded `error_summary` (≤200 chars, never a full prompt body).

Conservative **startup recovery runs before new timer fires** and reconciles leftover `dispatching` rows by the task's stored `target_kind`, using CAS settlement on `status = 'dispatching'` so concurrent settles cannot double-write:

- Leftover `queue_prompt` occurrences are marked **`interrupted`** with `failureCode: "INTERRUPTED"` and summary `"server restarted during dispatch; prompt queue is transient"` — `enqueuePrompt` is called **0** times and the prompt is **never blindly re-sent**.
- Leftover `create_session` occurrences with proven provenance (`sessions.task_occurrence_id` already points to a session row for that occurrence id) are marked **`delivered`** linked to that `session_id`, **without re-creating a session and without re-enqueuing the prompt** (conservative against duplicate side effects — note the pre-restart in-memory prompt queue entry itself is gone).
- Ambiguous `create_session` occurrences with no proven session (and any unknown target kind) are marked **`failed`** (`RECOVERY_BLOCKED`) **and pause the task (`enabled = 0`) for human inspection**. Check your session list before resuming or running the task again.

**Failed and interrupted occurrences are never auto-retried.**

## Directory structure

With default `STOA_HOME` (`~/.stoa`, or `%USERPROFILE%\.stoa` on Windows):

```text
~/.stoa/
|-- repo/             # Installer-managed checkout (holds .env and .next build output)
|-- worktrees/        # Stoa-owned git worktrees (owned = 1); OS-home anchored
|-- stoa-clean.db     # Fresh 7-table SQLite database (+ -wal / -shm sidecars)
|-- token             # Auto-generated master token (unless STOA_TOKEN is set)
|-- stoa.pid          # Background server PID written by `stoa start`
|-- stoa.log          # Bash wrapper server log (rotates to stoa.log.old above 10 MB)
`-- logs/
    `-- stoa.log      # Node CLI server log (`stoa logs` follows this file)
```

Stoa-managed git worktrees live in `~/.stoa/worktrees/` (always under the OS home directory's `.stoa`, even when you customize `STOA_HOME` elsewhere). Because `stoa-clean.db` lives outside `repo/`, pulling, re-cloning, or cleaning the checkout's `node_modules`/`.next` never wipes your sessions, projects, or tasks database.

## Troubleshooting

Start with `stoa doctor` and `stoa logs` (or read the log tail directly: `tail -n 100 ~/.stoa/logs/stoa.log` on macOS/Linux for Node CLI starts, `tail -n 100 ~/.stoa/stoa.log` for bash wrapper starts, or `Get-Content "$env:USERPROFILE\.stoa\logs\stoa.log" -Tail 100` in PowerShell).

- **`stoa status` says Stopped, or Stoa won't start:** `status` and `stop` only read `$STOA_HOME/stoa.pid`. Foreground servers (`npm start`, `npm run dev`, Node CLI `stoa run`) do not write that file, and a process holding your port without a Stoa PID file is not tracked. Verify `node -v` is 25+ in the exact shell starting Stoa (nvm/fnm version managers can resolve a different Node), run `stoa doctor` to check port availability on `STOA_HOST`, pick a free integer `STOA_PORT` (Stoa never auto-increments ports), and rebuild missing `.next` output with `node <checkout>/scripts/stoa.js install`.
- **`stoa` not found or blocked on Windows:** on macOS/Linux run `export PATH="$HOME/.local/bin:$PATH"` or call `node ~/.stoa/repo/scripts/stoa.js ...` directly. In PowerShell use `stoa.cmd ...`, `node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" ...`, or check that `npm prefix -g` is on `PATH` if you ran `npm link`.
- **Database 500s or terminals fail to spawn (`better-sqlite3` / `node-pty` native load errors):** usually a missing native binary (e.g. a global `ignore-scripts=true` skipped builds) or a Node ABI change after upgrading Node.js. Force-rebuild in the checkout (works even when `ignore-scripts=true` is set globally):

  ```bash
  cd ~/.stoa/repo   # Windows PowerShell: Set-Location "$env:USERPROFILE\.stoa\repo"
  npm rebuild better-sqlite3 node-pty --ignore-scripts=false
  # Or full dependency install + native rebuild + production build:
  node scripts/stoa.js install
  ```

  If compilation is required and fails, install the C++ build tools from [Prerequisites](#prerequisites) and re-run.

- **Clean rebuild of dependencies and build output:** this deletes only `node_modules` and `.next` — never `stoa-clean.db` or `token`:

  ```bash
  stoa stop
  cd ~/.stoa/repo
  rm -rf node_modules .next
  node scripts/stoa.js install
  node scripts/stoa.js start
  ```

  In PowerShell inside `%USERPROFILE%\.stoa\repo` run `stoa stop`, `Remove-Item -Recurse -Force node_modules, .next -ErrorAction SilentlyContinue`, `node scripts/stoa.js install`, then `node scripts/stoa.js start`.

- **`stoa update` refuses local changes:** run `git status` inside the checkout (`~/.stoa/repo`) and commit, move aside, or deliberately revert your own edits. Do not blindly run `git reset --hard` — that discards uncommitted work.
- **Can't connect from another device on LAN/tailnet:** confirm `STOA_HOST` is not `127.0.0.1` (and restart after editing `.env`), confirm `stoa status`/`doctor` show a free, listening port, use the `?token=` URL (unless loopback/Tailscale trust applies), and if you serve Stoa behind a reverse proxy on a different domain and HTML loads but WebSockets fail, add that origin to `STOA_ALLOWED_ORIGINS`. Check OS firewall rules for the port.
- **Windows `pty` sessions didn't survive a restart or Stoa refuses Tier 1 fallback:** check startup logs for `pty-host daemon unavailable` (Tier 1 fallback was selected — running terminals die with the server for that run) or an incompatible-daemon message (Stoa refused Tier 1 on purpose). Close the old daemon's remaining terminals or let it idle-exit (5 minutes with no sessions and no connected clients), or stop its daemon process when you no longer need its terminals, then restart Stoa. If running more than one Stoa instance, make sure each has a distinct `STOA_PTY_HOST_NAME`.

## Uninstalling

```bash
stoa uninstall          # prompts for confirmation (default No)
stoa uninstall --yes    # skips prompt (required in non-interactive shells)
```

- The **Node CLI** validates `$STOA_HOME` before touching anything: it must be an absolute path, must not be your OS home directory or a filesystem/drive root, must not be the running checkout or an ancestor holding it (outside the standard `<STOA_HOME>/repo` layout), and must contain either `repo/scripts/stoa.js` or `stoa-clean.db`. Without `--yes`, it refuses non-TTY input and prompts `[y/N]` (default No). It stops the background server (and aborts if it cannot), removes the global npm link **only while that link points to this checkout**, and deletes `$STOA_HOME`. If files are still momentarily locked during shutdown, it reports an error and tells you to re-run `stoa uninstall --yes` after a moment rather than forcing past a running server.
- The **POSIX bash wrapper** stops the background server, removes the `~/.local/bin/stoa` symlink, and deletes `$STOA_HOME` (default answer to its confirmation prompt is **No**).
- **Not removed (clean up manually if unwanted):**
  - Agent CLI installations and their configuration/credential folders (`~/.claude`, `~/.codex`, `~/.kimi-code`, etc.).
  - Your own project folders and repositories outside `$STOA_HOME` (Stoa never deletes these).
  - Worktree directories and branch registrations outside `$STOA_HOME` (clean up with `git worktree remove` / `git worktree prune` in the owning repository) and `~/.stoa/worktrees` when you installed under a custom `STOA_HOME` outside `~/.stoa` (uninstalling removes only that custom `$STOA_HOME`).
