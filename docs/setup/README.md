# Stoa Setup Guide

Stoa is a self-hosted web UI for running AI coding agents and plain shells in real terminals, natively on **Windows, macOS, and Linux** (no WSL required on Windows). Install it from a Git checkout, build it locally, and open it in your browser.

Stoa is installed from source (`https://github.com/johnisag/stoa`). It is **not** published as an installable npm package — `npm install -g @johnisag/stoa` is not supported.

## Prerequisites

| Requirement                   | Details                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js 24+ and npm           | Required on every OS (`engines.node` is `>=24`).                                                                                                                                                                                                                                                                               |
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
- OpenCode switches models inside its own TUI with `/models` — Stoa hides the model field and passes no model flag for OpenCode. Claude Code uses a catalog picker (`--model`, default `sonnet`). Free-text model agents (Codex, Hermes, Kilo Code, Kimi Code, Prime Agent, Qwen Code, FreeHand) accept a free-text model: a blank model omits the model flag so the CLI uses its own configured default (Stoa pre-fills defaults `kimi-k3` for Hermes and `kimi-coding/k3.1-pro` for Prime Agent; leaving them blank or editing them passes what you chose).
- Auto-approve (permission bypass) is opt-in per interactive session and only offered for agents that have a verified bypass flag for their interactive TUI (Claude Code `--dangerously-skip-permissions`, Codex `--dangerously-bypass-approvals-and-sandbox`, Hermes/Kimi Code/Qwen Code `--yolo`, OpenCode `--auto`). Kilo Code, Prime Agent, FreeHand, and plain **Terminal** have no bypass toggle.
- Stoa does not update agent CLIs. Update each CLI through its own supported installer or update command.

#### FreeHand models and credentials

A blank FreeHand model leaves FreeHand on its own active connection (its saved `auth.json`). You can also pass a prefixed model to route FreeHand through an Anthropic-compatible endpoint:

- `kimi:<model>` — Kimi coding endpoint, API key env `KIMI_API_KEY`.
- `glm:<model>` — Z.AI Anthropic-compatible endpoint, API key env `GLM_API_KEY`.
- `ali:<model>` (including `ali:auto`, where the gateway picks the model) — Alibaba token-plan gateway, API key env `ALI_API_KEY`.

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

- Checks Node.js 24+, Git, tmux, and system `rg` on `PATH` (offering package-manager installs when missing).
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

Windows defaults to the native `node-pty` (`pty`) backend using ConPTY — no WSL or tmux required. You need **Node.js 24+** and **Git**:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Open a **fresh PowerShell window** so `node` and `git` are on `PATH`, then run:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
```

The PowerShell installer verifies Node 24+, Git, and npm (printing the `winget` remediation commands if any are missing), clones or pulls `%USERPROFILE%\.stoa\repo`, runs `npm install --include=dev --legacy-peer-deps` and `npm run build`, verifies `.next` artifacts, and runs `npm link` on a best-effort basis. It does not force-rebuild native modules and does not install tmux, ripgrep, or an agent CLI.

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

Before submitting code changes, run the full verification gate: `npm run typecheck` (`npx tsc --noEmit`), `npm test` (full unit and PTY suites), and `npm run build`, and keep `npm run lint` and `npx prettier --check .` clean. During iteration `npm run test:unit -- <file>` or `npm run test:changed` are faster shortcuts, never replacements for the full gate. See `AGENTS.md` for repository conventions.

`npm run setup` (`scripts/setup.js`) is an optional dev bootstrap: it checks Node 24+ and Git (fails if missing), warns if tmux is absent unless `STOA_BACKEND=pty`, warns if none of the nine agent CLIs are found, copies `.env.example` to `.env` if `.env` does not exist, runs plain `npm install`, and prints `npm run dev`. It does **not** build `.next` or link `stoa`. The template leaves `DB_PATH` unset, so Stoa uses `$STOA_HOME/stoa-clean.db`; set an explicit `DB_PATH` only when you need a different database location.

### Running two Stoa instances on one machine

Give each concurrent instance its own values so they do not collide on ports, databases, terminals, or PID/log files:

- `STOA_PORT` — a free port in `1–65535`. Stoa never auto-increments an occupied port; it fails to bind instead.
- `DB_PATH` — a distinct SQLite file per instance (do not point two instances at different repos that happen to share one `DB_PATH`).
- `STOA_PTY_HOST_NAME` — a unique pipe/socket base name per instance whenever either instance uses the `pty` backend. Without this, two instances share one pty-host daemon and can attach to or disrupt each other's terminals.
- `STOA_HOME` — distinct state roots when using background `stoa start` (which keeps `stoa.pid` and logs under `$STOA_HOME`).

## CLI commands

Two entry points exist:

- **Node CLI (`scripts/stoa.js`)** — used on Windows, after `npm link`, or via `node <checkout>/scripts/stoa.js`. Manages the checkout containing `scripts/stoa.js` and stores state in `$STOA_HOME`.
- **POSIX bash wrapper (`scripts/stoa`)** — linked at `~/.local/bin/stoa` by the macOS/Linux installer. Manages `$STOA_HOME/repo` (default `~/.stoa/repo`), implements its own install/start/stop/status/run/update/uninstall commands, and delegates `doctor` to `node <repo>/scripts/stoa.js doctor`. Both entry points accept `help` / `--help` / `-h` (the bash wrapper exits 1 on an unknown command after printing help).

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

`doctor` checks: Node.js 24+, Git on `PATH`, `node_modules` present, that `better-sqlite3` and `node-pty` native binaries actually load in the current Node (hard fail if they do not), warns when `npm config get ignore-scripts` is `true` (because future plain `npm install` runs could break native modules again), checks `.next` build presence (advisory warning), and checks which of the nine agent CLIs are on `PATH` (advisory warning if none). For the port (`STOA_PORT` or `PORT` or `3011`), if a live Stoa server already owns `stoa.pid` it reports that Stoa is running; otherwise it validates the port is an integer in `1–65535` and probes that it is free to bind on `STOA_HOST` (an invalid or foreign-occupied port is a hard failure). `doctor` exits 1 on any hard failure and 0 on warnings only.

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

Bash `stoa update` **always tracks `origin/main`** (fast-forward only). It accepts `--channel main` (or `--channel=main`) and exits 1 on `--channel release`, other channel values, or unknown flags; it ignores `STOA_UPDATE_CHANNEL`. It refuses dirty working trees, stops a running server, skips install/rebuild/build entirely when the commit did not change (and restarts the server only if it had been running), and otherwise runs the deps + forced native rebuild + `npm run build` + `.next` check (restarting the previous server on failure only if it had been running and `.next` survived).

If you upgraded Node.js to a new major version and the git commit did not change (so bash `stoa update` skipped the rebuild), run this inside the checkout:

```bash
npm rebuild better-sqlite3 node-pty --ignore-scripts=false
```

To move a bash-wrapper install to a release tag, use the Node CLI: `node ~/.stoa/repo/scripts/stoa.js update --channel release`.

## Configuration

Stoa reads `.env` from the server's working directory (and `scripts/stoa.js` also loads `.env` from its own checkout root). Existing process environment variables always win over `.env` values. Set `STOA_SKIP_ENV_FILE=1` to skip `.env` loading.

Use plain `KEY=value` lines: blank lines and `#` comments are skipped and surrounding single/double quotes on values are stripped. Avoid `export ` prefixes — the server's `.env` parser (`lib/load-env.ts`) does not strip them (though the CLIs do). **Restart Stoa** after editing `.env`.

### Environment variables

Only the core configuration variables below are needed for normal operation:

| Variable                    | Default                                      | Description                                                                                                                                        |
| --------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STOA_HOME`                 | `~/.stoa` (`%USERPROFILE%\.stoa` on Windows) | State root for token, database, PID, and logs. A leading `~` (`~/...` or `~\...`) expands to the OS home directory.                                |
| `STOA_PORT` / `PORT`        | `3011`                                       | HTTP/WebSocket port. `STOA_PORT` wins over `PORT` (`lib/load-env.ts` and the CLI bridge `STOA_PORT` to `PORT`). Must be an integer in `1–65535`.   |
| `STOA_HOST`                 | `127.0.0.1`                                  | Bind address. Keep the default for local-only use; set an interface IP or `0.0.0.0` only when you intentionally want LAN/private-network access.   |
| `STOA_BACKEND`              | `tmux` on macOS/Linux, `pty` on Windows      | Session backend (`tmux` or `pty`, case-insensitive).                                                                                               |
| `STOA_PTY_HOST`             | on (for `pty` backend)                       | `0`, `false`, or `off` (case-insensitive) opts out of the Tier 2 pty-host daemon into in-process Tier 1 terminals.                                 |
| `STOA_PTY_HOST_NAME`        | per-user default                             | Named pipe / Unix socket base name for the pty-host daemon. Give each concurrent Stoa instance a unique value.                                     |
| `DB_PATH`                   | `$STOA_HOME/stoa-clean.db`                   | SQLite database path (`~` expands; relative paths resolve from the server's working directory).                                                    |
| `STOA_AUTH`                 | unset (auth enabled)                         | `off` disables token authentication entirely. Never use `off` with a non-loopback `STOA_HOST`.                                                     |
| `STOA_TOKEN`                | auto-generated                               | Master access token. When unset, Stoa loads or generates one in `$STOA_HOME/token` (mode `0600` on POSIX).                                         |
| `STOA_REQUIRE_AUTH`         | unset (loopback trusted)                     | `1` requires the token even for requests from `127.0.0.1` / `::1`.                                                                                 |
| `STOA_TRUST_TAILSCALE`      | unset                                        | `1` grants token-free access to Tailscale CGNAT/ULA source addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Only enable on a tailnet you trust. |
| `STOA_ALLOWED_ORIGINS`      | unset                                        | Comma-separated additional allowed WebSocket `Origin` values (for example when serving behind a reverse proxy on another domain).                  |
| `STOA_UPDATE_CHANNEL`       | `main`                                       | Default channel for Node CLI `stoa update` (`main` or `release`); `--channel` wins. Ignored by the bash wrapper.                                   |
| `STOA_CHANNEL`              | `main`                                       | Channel for `install.sh` / `install.ps1` at install time (`--channel` / `-Channel` wins).                                                          |
| `STOA_ALLOW_REMOTE_INSTALL` | unset (off)                                  | `1` lets the POSIX installer's guarded remote Homebrew/Node/Claude helper scripts download and run.                                                |

Set persistent settings in the checkout's `.env` (for example `~/.stoa/repo/.env`), or pass them per command (`STOA_PORT=8080 stoa start` in POSIX shells, `$env:STOA_PORT = "8080"` in PowerShell). `.env.example` leaves `DB_PATH` unset; leave it unset for the default clean database or set a distinct absolute path for each concurrent instance.

## Tokens, origin checks, and network access

Stoa uses a **single master token** model (like Jupyter or code-server): anyone who authenticates with it gets full control of the Stoa UI and its terminals. Treat the token and your terminal sessions as equivalent in privilege.

### How tokens work

- **Resolution order:** `STOA_AUTH=off` disables token auth → otherwise `STOA_TOKEN` if non-empty → otherwise `$STOA_HOME/token` (trimmed). If no non-empty token file exists, Stoa generates a random 32-byte base64url token and saves it with `0600` permissions on POSIX. The resolved token is cached for the life of the server process.
- **Unreadable token file:** if `$STOA_HOME/token` exists but cannot be read at startup, Stoa logs the error and uses a random ephemeral in-memory token for that run rather than rotating (and invalidating) a token it could not read. An empty/corrupt file is replaced with a freshly generated token.
- **Loopback trust:** by default requests from loopback addresses (`127.0.0.0/8`, `::1`) do not need the token. Set `STOA_REQUIRE_AUTH=1` to require the token from localhost as well.
- **Presenting the token:**
  - Browser URL: open `http://<host>:<port>/?token=<token>`. A valid token produces a `302` redirect to the clean local path (with `?token=` removed so it does not linger in browser history or `Referer` headers) and sets a `stoa_token` cookie with `Path=/`, `HttpOnly`, `SameSite=Lax`, `Max-Age=31536000`, plus `Secure` when `x-forwarded-proto` is `https`. Redirect targets are restricted to local paths starting with a single `/` (never `//` or `/\`).
  - API requests: `Authorization: Bearer <token>` header or the `stoa_token` cookie. Token comparison uses length-guarded `timingSafeEqual`.
  - WebSocket connections: cookie (sent automatically on same-origin upgrades), `Authorization: Bearer` header, or `?token=` query parameter.
- **Rotating the token:** because the token is cached at startup, stop Stoa, change `STOA_TOKEN` or edit/delete `$STOA_HOME/token`, and start Stoa again to apply a new token. Existing browser cookies holding the old token stop working immediately.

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
- **`pty` backend and the pty-host daemon (Tier 2, default on):** with `pty`, terminals are owned by an out-of-process **pty-host daemon** spawned as a detached Node process (`scripts/pty-host.ts`) over a per-user named pipe (Windows) or Unix socket (POSIX). Because the daemon owns the PTYs rather than the web server, **Tier 2 terminals survive Stoa web-server restarts** — Stoa's startup log reports `pty-host daemon ready (Tier 2: sessions survive server restarts)` when the handshake succeeds. On reconnect, clients re-subscribe and receive a coherent snapshot plus buffered output and live bytes, and the browser re-sends its current viewport dimensions.
- **Windows `stoa stop`/`restart`/`update` caveat:** on Windows, `stoa stop`, `stoa restart`, and `stoa update` use `taskkill /T /F` on the server process tree, which can also kill a pty-host daemon spawned as its child (and its sessions). Do not rely on those specific CLI commands preserving `pty` sessions on Windows.
- **Startup probe and Tier 1 fallback:** Stoa probes the pty-host daemon once before listening (spawning it detached if needed). If the daemon is unreachable, Stoa sets `STOA_PTY_HOST=0` in its own environment and falls back for the **whole process** to in-process **Tier 1** terminals — there is never a mix of Tier 1 and Tier 2 sessions inside one server process. Tier 1 sessions survive browser disconnects but **die when the Stoa server process exits**.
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
- Sessions without a project store `project_id` as SQL `NULL` and appear under **Unfiled sessions** — Stoa never creates a placeholder project row or stores a sentinel project id. A project-less session may only use a working directory that exists, is a directory, and resolves (`realpath`) to a folder **under your home directory** or **under an already-approved root** (such as an existing registered project folder or live session folder). Other folders are refused with `403`.
- **Deleting a project** removes only the grouping: Stoa atomically sets `project_id = NULL` on all of its sessions (leaving every session's cwd untouched) and deletes the project row. Deleting a project **never deletes sessions, source folders, or worktrees**. Deleting an unknown project id returns `404` without touching any sessions.

### Approved filesystem roots for Files, Search, and Git APIs

Stoa's HTTP APIs for browsing files, reading/writing file contents, searching code, and running Git operations do **not** accept arbitrary paths. Each request path is checked against a server-computed set of approved roots (`getAllowedPathRoots()` in `lib/api-security.ts`):

Approved roots (`getAllowedPathRoots()`) include only:

- Registered project folders (`projects.directory`).
- Session working directories (`sessions.working_directory`).
- Recorded worktree paths (`worktrees.path`).

The parent `~/.stoa/worktrees` directory is **not** a blanket approved root; each recorded worktree is contained independently.

Protected Stoa state paths are **never** authorized as workspace roots:

- `$STOA_HOME/token`, `$STOA_HOME/stoa-clean.db`, their SQLite sidecars, and an explicit `DB_PATH` are refused even when they sit inside a broader project root.
- Stoa's own state tree is never implicitly authorized merely because it contains a worktree. Every requested path must still resolve inside one of the approved roots above.

Path containment is checked on **canonical filesystem identities** (`realpath`), not raw string prefixes (so a sibling named `workspace-sibling` is never treated as inside `workspace`, and a normalized `..` segment that resolves back inside an approved root is fine):

- Existing-path listings, file reads, searches, and Git path checks resolve `realpath` of the target and require it to lie inside a canonical allowed root (`resolveRealSandboxedPath`). A non-existent target or an escaping path returns `403` (`Path is outside the allowed workspace`).
- File writes (`resolveRealSandboxedWritePath`) canonicalize the nearest existing parent directory for new files, apply the same allowed-root and protected-authority checks to the real parent and target, and refuse symlink/junction escapes for both new and existing targets (including overwriting through an escaping file symlink).
- **Folder-picker browse mode** (`GET /api/files?browse=true`) exists so you can navigate to a new project folder. It is gated behind full-access authentication (`requireAdmin`), forces shallow (non-recursive) listing, and returns **only directory entry names and paths for navigation — never file contents**. Browse mode never relaxes file content reads, file writes, or code search.

### Files (lazy tree and bounded text I/O)

- **Lazy tree listing:** `GET /api/files?path=...` returns **direct children only** by default (no preloaded `children` arrays); expanding a folder fetches that one level. Non-browse listings still enforce the approved-root realpath sandbox and refuse missing `path` parameters.
- **Minimal exclusions:** only dependency/virtualenv/VCS mega-directories are skipped in listings — `node_modules`, `.git`, `.venv`, and `venv` (exact names). Dotfiles, `.env` files, build output (`dist`, `.next`), logs, and local databases inside an allowed workspace remain visible and editable.
- **Symlinks, special files, and caps:** directory symlinks/junctions inside a tree are listed as directory nodes **without** recursing into them (so recursion never follows a link out of the root or loops on cycles). Sockets, FIFOs, and devices are skipped. Recursive listings default to depth `2`, clamp `depth` to `1–8`, cap entries per directory at `5,000`, and cap total listed entries at `20,000`. Listing or reading the requested root itself requires `realpath` containment first; an escaping link at the root is refused (`403`) rather than listed.
- **File reads** (`GET /api/files/content`) require full-access auth and return regular text files only (reading a directory or non-regular file fails with an error; a missing target fails and never creates parent folders). Reads are capped at **1 MiB** (`MAX_TEXT_FILE_BYTES`): files larger than 1 MiB return an honest size message instead of partial text, and files containing NUL bytes are reported as binary (`isBinary: true` plus a size notice) rather than returned as garbled bytes. Normal text returns exact UTF-8 `content`, byte `size`, and the canonical resolved `path`.
- **File writes** (`POST /api/files/content`, the supported workspace file mutation) require full-access auth and `path` + string `content` (malformed or missing bodies are refused). Content larger than **1 MiB** in UTF-8 bytes is refused before writing so an oversized request never leaves a partially written file. New files can be created inside approved roots when their nearest existing parent canonicalizes inside an allowed root.

### Search (filename/path and content)

**Search** is deterministic file and text search inside approved roots — not a chat box. It finds files by name/path and searches file **contents** with the bundled `@vscode/ripgrep` binary (`@vscode/ripgrep`'s `rg`), so nothing extra needs to be installed for runtime search. Results open directly in **Files**.

- **Content search** (`GET /api/code-search`) requires full-access auth, a non-empty `query` (maximum **500** characters, no NUL bytes), and a `path` that passes `resolveRealSandboxedPath` against the approved roots (outside roots, lexical `../` escapes, and symlink/junction escapes get `403`).
- **Structured argv, flag-safe queries:** Stoa spawns `rg` with `shell: false` using `buildSearchArgs`, which emits `--json`, `--max-count=<n>`, `--context=<n>`, `--max-columns=2000`, optional `--ignore-case` (when `caseSensitive` is not `"true"`), `--fixed-strings` (when requested), and `--glob=<pattern>` for an optional `filePattern` (maximum **200** characters) — then **`--` before the query**, followed by `.` (the validated root cwd). A query like `-l` or `--files` is treated as a literal pattern, never a ripgrep flag, and shell metacharacters in queries never reach a shell.
- **Bounded, non-escaping results:** `maxResults` defaults to **100** (clamped to `1–1000`) and `contextLines` defaults to **2** (range `0–10`). Ripgrep runs inside the resolved root with `.` and no `--follow`, so descendant symlinks/junctions are not followed outside it; binary/non-UTF-8 lines are skipped. Before returning, Stoa re-resolves every result path and keeps only paths strictly inside the canonical root (`path.relative` containment), returning root-relative `file` paths and slicing to `maxResults`.

Note: these root checks protect Stoa's HTTP file/search/git APIs. A terminal session itself runs a real shell or agent process as your OS user on the machine — what a command typed or run inside that terminal can reach is governed by your OS user permissions, not by the Files API root list.

## Git worktrees and destructive-change safety

Stoa runs isolated feature work in git worktrees and exposes focused, worktree-aware Git actions (branch and ahead/behind summary, staged/unstaged/untracked status, staged vs. unstaged diffs, stage/unstage, explicit discard, commit, and commit history/detail). Cleanup and Git operations are fail-closed so Stoa never deletes a source checkout or mixes two checkouts' state.

### Worktree-backed sessions (fail closed)

- Stoa-managed worktrees live under **`~/.stoa/worktrees`** (anchored to your OS home directory even when `STOA_HOME` is customized elsewhere), on `feature/<feature-slug>` branches. A worktree-backed session runs **with its worktree as its working directory**.
- **Fail closed, never fall back:** when a worktree is requested, Stoa creates a fresh worktree on a new branch (base refs try `origin/<base>` then `refs/heads/<base>` then `<base>`, preferring the remote-tracking base over a stale local branch). If creation, branch/base resolution, repository/worktree ownership validation, or post-creation binding fails, **session creation fails with a clear error and cleans up partial owned state where safe** — it **never falls back to running in your source checkout** or an unverified directory, and never persists a runnable session row pointing at a different directory than the worktree it claims.
- **Creation and attach validation:** creation refuses a non-git project folder, a feature name that does not yield a safe non-empty branch/directory slug, an already-existing branch name, or an already-existing worktree path. **Attaching an existing worktree** (`existingWorktreePath`) validates through Git that the canonical path is a live registered linked worktree belonging to the **expected repository**, rejects the main checkout, and derives the branch from Git. External worktrees are recorded as `owned = 0`; attaching another repository's worktree is refused with `403`. On failure no session row is written and your source checkout stays clean and untouched.

### Worktree reclaim and deletion guards

Stoa's worktree reclaim endpoint (`DELETE /api/worktrees`) and `deleteWorktree` service enforce a strict refusal matrix on the server. A worktree is removed **only** when every guard below passes:

1. **Explicit confirmation required (route):** reclaim refuses requests with missing confirmation fields or `confirm: false`. Pass `confirm: true` together with `confirmation` confirming the target worktree path. Malformed paths (missing, blank, non-string, or containing NUL bytes) are refused without deleting anything.
2. **Strict Stoa path boundary:** the candidate must be a real linked worktree **strictly inside** `~/.stoa/worktrees` (separator-boundary containment, case-folded on Windows, with `realpath` checks on the target and its ancestors). Refused paths include:
   - sibling-prefix folders such as `worktrees-evil` and the `worktrees` root directory itself,
   - `..` traversal out of the root, your home folder, or filesystem/volume roots,
   - non-Stoa/external worktrees and the main source checkout itself,
   - symlinks/junctions under the Stoa root pointing to external folders or checkouts, paths whose symlinked/junctioned ancestor escapes the root, and broken worktrees whose `.git` linkage was lost, and
   - unowned plain directories merely placed inside `~/.stoa/worktrees`.
3. **Completely clean worktree only — no data is force-discarded:** removal refuses a worktree that contains:
   - unstaged or staged tracked modifications,
   - untracked files, **or**
   - ignored-only files and folders such as `.env` or `node_modules` (ordinary `git status --porcelain` hides ignored files, so Stoa checks for leftover content rather than trusting porcelain alone), or
   - a nested git repository inside the worktree.

   If reclaim refuses for dirtiness or leftover files, commit or copy out work you want and review/clean leftover artifacts yourself, then retry. Removal never blows away uncommitted work around those checks.

4. **No remaining session references:** reclaim refuses while any session uses the worktree — including a session still associated via its recorded `worktree_path` even if that session's cwd moved elsewhere, a session whose working directory is the worktree, and a live session working in a **subdirectory** of the worktree. Close or delete the owning sessions first.
5. **Repository ownership verified:** `deleteWorktree` checks that the worktree belongs to the repository it is being removed under. Given a mismatched `projectPath` (for example another repo that happens to have a same-named branch), it refuses and never runs branch or worktree deletions in the wrong repository.

When a clean, owned, unreferenced worktree is confirmed for removal, Stoa removes **only that target worktree checkout** and cleans up its git worktree registration (so it is gone from `git worktree list` too) — sibling worktrees, their uncommitted files, the worktrees parent directory, and the source checkout with its branches are left untouched. Prefer removing worktrees through Stoa (or `git worktree remove` / `git worktree prune` by hand on clean worktrees) rather than deleting directories out from under git.

**Deleting a session is non-destructive to folders other sessions or you own:** session deletion removes the session row, never deletes another session's worktree or uncommitted files, never deletes a worktree folder shared with another remaining session (for example a "Fresh start" session sharing the same cwd), and never deletes an ordinary source folder named by a session's `working_directory` or a main checkout — even if a corrupted row's worktree metadata points at them.

### Git panel safety

- **Checkout isolation:** the Git panel and routes operate on the selected session's checkout — its linked worktree when it has one (`/api/git/root` resolves each checkout's own root), never silently falling back to mixing the main checkout into it. Each linked worktree keeps its own index, branch, HEAD, staged/unstaged sets, and history; uncommitted drift in the base checkout is surfaced only as information and never merged into the worktree's file lists. Staging, unstaging (single files or all), and discarding in one worktree never touch the base checkout's files.
- **Structured argv, no shell:** Git runs via `execFile`/`execFileSync` argv arrays with no shell (`lib/git.ts`, `lib/git-status.ts`). Pathspecs are passed after a `--` terminator as discrete arguments, so filenames with shell metacharacters (e.g. `semi;$(touch PWNED).txt`) or leading dashes are handled literally and never executed or parsed as git options. Porcelain output parsing handles paths with spaces and non-ASCII characters.
- **Approved roots and auth scope:** Git routes require full-access auth scope and check `path` with `resolveRealSandboxedPath` against `getAllowedPathRoots()`, plus verify the target is a git repository. Non-git directories return a clean `400` rather than a fake "clean" status. Failed `git` commands return structured non-200 errors rather than fake success.
- **Option-injection guards on refs and branches:** branch names and refs starting with `-` are rejected (`isValidBranchName` also rejects `..`, trailing `/` or `.lock`, whitespace, control characters, and `~ ^ : ? * [ \`), and commit/ref resolution (`resolveGitCommit`) rejects option-shaped refs and passes `--end-of-options` so values like `--all` cannot be interpreted as git flags.
- **Explicit, contained discard:** `POST /api/git/discard` requires both `path` and `file` (`400` if missing). The repo `path` must pass the approved-root realpath sandbox and git-repo check, and `discardChanges` verifies that `file` resolves strictly **inside** that checkout directory before any command or unlink runs — `../` traversal, absolute outside paths, and sibling-prefix paths (`checkout-sibling/...`) are all rejected with no files changed anywhere. For a tracked file it restores via `git checkout -- <file>`; for an untracked file it unlinks that single file by literal path inside the checkout. A nonexistent file or failing git step returns an error (`500` with an `error` message), never a false `success`. **Discarding is irreversible** — Stoa keeps no backup of discarded edits, so discard only files whose uncommitted state you deliberately mean to throw away.

## Tasks (durable scheduled work)

**Tasks** pair one schedule rule with **exactly one of two simple actions** and store the task definition and an **immutable occurrence history** durably in Stoa's SQLite database.

### Two targets only

1. **Queue a prompt to an existing session** (`queue_prompt`):
   - Targets an **existing session** by id with a non-empty prompt.
   - Delivers through Stoa's **process-wide prompt queue at an idle terminal boundary with no open permission or trust prompt** — Stoa never pastes a scheduled prompt over an open prompt dialog and never synthesizes raw Enter keystrokes to force it in.
   - Stoa's in-memory prompt queue is **transient** (it drains as the agent settles and does not survive a server restart). An occurrence marked delivered means Stoa's queue accepted the prompt — **not** that the agent started, finished, or succeeded at the task.
2. **Create a new agent session** (`create_session`):
   - Creates a session in a **registered project** (`projectId` required; preflight requires the project to still exist) with the chosen provider, model, optional name, and optional seed prompt. `agentType` must come from the scheduled agent allowlist of the nine agent CLIs (`claude`, `codex`, `hermes`, `kilo`, `kimi`, `prime`, `opencode`, `freehand`, `qwen`); plain `shell` is not a task-creation target. Non-empty free-text model strings must pass `isSafeModel`'s restricted character allowlist before reaching launch arguments.
   - **Auto-approve is hard-wired off on the server** for task-created sessions: Stoa never accepts, infers, or honors any request flag, profile, or settings value that turns permission bypass on. The seed prompt is delivered exactly once through the idle-boundary prompt queue, never duplicated in launch argv.
   - Creation (not the agent's turn) is what an occurrence tracks: a resulting session id is recorded on the occurrence when a session is created.

No other action kinds or action aliases are accepted. Prompt bodies and secrets are **never** written into logs, error summaries, or occurrence failure summaries — error summaries stay bounded and safe.

### Schedule rules (four kinds)

Schedules support exactly these four rule kinds (`StoaSchedule` in `lib/schedule-rules.ts`, computed with pure wall-clock helpers rather than host-local ad-hoc offsets):

| Kind       | Fields                             | Behavior                                                                                                                         |
| ---------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `once`     | `runAt` (ISO timestamp)            | Fires once at the specified UTC instant.                                                                                         |
| `interval` | `everyMinutes`, `anchorAt`         | Repeats every N minutes (integer `5`–`43,200` minutes, i.e. 5 minutes to 30 days) from its anchor instant `anchorAt`.            |
| `daily`    | `hour` (0–23), `minute` (0–59)     | Fires at the given wall-clock time every day in the task's IANA timezone.                                                        |
| `weekly`   | `weekdays` (1–7), `hour`, `minute` | Fires at the given wall-clock time on the selected ISO weekdays (`1` = Monday through `7` = Sunday) in the task's IANA timezone. |

Daily and weekly rules require a valid **IANA timezone** (for example `Europe/Athens` or `America/New_York`), computed via `Intl.DateTimeFormat` so wall-clock times track daylight-saving changes instead of fixed UTC offsets. Across DST transitions, a spring-forward wall-clock time that does not exist on a given calendar day is skipped for that day (next run advances to the next matching day), and an ambiguous fall-back time that occurs twice resolves to the earlier occurrence.

### When tasks fire, overlaps, and missed downtime

- Tasks run on an **in-server timer** and fire **only while the Stoa server process is running** and the machine is awake. Nothing fires while Stoa is stopped or the machine is powered off or suspended — keep Stoa running on an awake machine for schedules you depend on.
- **Overlap protection:** at most one active occurrence per task runs at a time. Timer instants that come due while an occurrence of that task is still active are recorded as **skipped overlap** rather than stacked on top of running work.
- **Missed downtime policy** (applied at startup recovery, before new fires; never an unbounded backlog replay):
  - **`skip` (default):** writes one bounded `missed` record (coalescing older missed instants into the count) and jumps `nextRunAt` to the next future instant.
  - **`catchup_once`:** runs **only the latest** missed instant and only if it is **at most 15 minutes old** at startup; older missed instants are coalesced into one `missed` record and the task moves on to the next future time.

### Lifecycle controls, occurrence history, and conservative recovery

Lifecycle controls in the **Tasks** view (backed by the authenticated `/api/tasks` HTTP routes) are **pause, resume, run now, and delete**:

- **Pause** stops future timer fires and **never kills** a running session, an in-flight turn, or work already in progress.
- **Resume** re-arms future cadence from the next future instant **without replaying a backlog** of missed runs.
- **Run now** creates one manual occurrence immediately without changing `enabled` or the task's cadence; it refuses overlap with an already-active occurrence of the same task.
- **Delete** permanently removes the task and its occurrence history.

Every fire or recorded skip appends an **immutable occurrence** row storing the action kind/version, status, timestamps, resulting session id (when applicable), and a bounded safe error summary on failure. Conservative **startup recovery runs before new timer fires** and reconciles in-flight occurrences by target kind:

- An unfinished `queue_prompt` occurrence whose queue delivery **cannot be proven** is marked **`interrupted`** — it is **never blindly re-sent** (the prompt may or may not have entered the terminal before the restart).
- An ambiguous `create_session` occurrence whose session identity cannot be established is marked **`failed`** (`RECOVERY_BLOCKED`) **and pauses the task for human inspection**. Check your session list for whether a session was created before resuming or running the task again.

**Failed and interrupted occurrences are never auto-retried.**

## Directory structure

With default `STOA_HOME` (`~/.stoa`, or `%USERPROFILE%\.stoa` on Windows):

```text
~/.stoa/
|-- repo/             # Installer-managed checkout (holds .env and .next build output)
|-- stoa-clean.db           # SQLite database (+ stoa-clean.db-wal / stoa-clean.db-shm) — outside repo/
|-- token             # Auto-generated master token (unless STOA_TOKEN is set)
|-- stoa.pid          # Background server PID written by `stoa start`
|-- stoa.log          # Bash wrapper server log (rotates to stoa.log.old above 10 MB)
`-- logs/
    `-- stoa.log      # Node CLI server log (`stoa logs` follows this file)
```

Stoa-managed git worktrees live in `~/.stoa/worktrees/` (always under the OS home directory's `.stoa`, even when you customize `STOA_HOME` elsewhere). Because `stoa-clean.db` lives outside `repo/`, pulling, re-cloning, or cleaning the checkout's `node_modules`/`.next` never wipes your sessions, projects, or tasks database.

## Troubleshooting

Start with `stoa doctor` and `stoa logs` (or read the log tail directly: `tail -n 100 ~/.stoa/logs/stoa.log` on macOS/Linux for Node CLI starts, `tail -n 100 ~/.stoa/stoa.log` for bash wrapper starts, or `Get-Content "$env:USERPROFILE\.stoa\logs\stoa.log" -Tail 100` in PowerShell).

- **`stoa status` says Stopped, or Stoa won't start:** `status` and `stop` only read `$STOA_HOME/stoa.pid`. Foreground servers (`npm start`, `npm run dev`, Node CLI `stoa run`) do not write that file, and a process holding your port without a Stoa PID file is not tracked. Verify `node -v` is 24+ in the exact shell starting Stoa (nvm/fnm version managers can resolve a different Node), run `stoa doctor` to check port availability on `STOA_HOST`, pick a free integer `STOA_PORT` (Stoa never auto-increments ports), and rebuild missing `.next` output with `node <checkout>/scripts/stoa.js install`.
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
