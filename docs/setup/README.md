# Stoa Setup Guide

This guide covers installing and running Stoa on your machine.

## Quick Install (Recommended)

Run this one-liner to install Stoa:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
```

The installer will:

1. Clone or update Stoa in `~/.stoa/repo`
2. Check for prerequisites (Node.js 24+, git, tmux) and offer to install any missing ones
3. Detect installed AI CLIs or prompt you to install one
4. Install dependencies with development build tools included
5. Build for production and verify the required `.next` artifacts exist
6. Link `stoa` into `~/.local/bin`

### Windows (native)

Stoa runs natively on Windows: no WSL and no tmux. It needs Node.js 24+ and Git:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Then run the PowerShell installer:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
```

It clones or updates Stoa in `%USERPROFILE%\.stoa\repo`, installs the dependencies,
builds for production and links `stoa` on a best-effort basis. If Node.js or Git is
missing it stops and prints the `winget` command to run; if linking fails it prints
the `node ...\scripts\stoa.js start` command to use instead. It installs neither
tmux nor an AI CLI.

Then start it:

```powershell
stoa start

# If PowerShell refuses to run `stoa` (script execution is disabled):
stoa.cmd start
```

## Manual Install

If you prefer to install manually:

```bash
# Clone the repository
git clone https://github.com/johnisag/stoa ~/.stoa/repo
cd ~/.stoa/repo

# Install dependencies
npm install --include=dev --legacy-peer-deps

# Build for production
npm run build

# Start the server
npm start
```

## CLI Commands

After installation, use the `stoa` command to manage the server:

| Command          | Description                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stoa run`       | Start the server and open it in the browser (the Node CLI keeps it in the foreground)                                                                        |
| `stoa start`     | Start the server in background                                                                                                                               |
| `stoa stop`      | Stop the server                                                                                                                                              |
| `stoa restart`   | Restart the server                                                                                                                                           |
| `stoa status`    | Show status, PID, and URLs                                                                                                                                   |
| `stoa logs`      | Tail server logs                                                                                                                                             |
| `stoa update`    | Pull latest version and rebuild                                                                                                                              |
| `stoa doctor`    | Run preflight checks (Node, git, dependencies, build, agent CLIs, port) with fix hints                                                                       |
| `stoa share`     | Share the running server through a token-gated tunnel (Tailscale Funnel or cloudflared) and print the link, with a QR code if `qrcode-terminal` is installed |
| `stoa uninstall` | Remove Stoa completely                                                                                                                                       |

## Prerequisites

The installer can automatically install these on macOS and Linux:

- **Node.js 24+** - JavaScript runtime
- **npm** - Package manager (comes with Node.js)
- **git** - Version control
- **tmux** - Terminal multiplexer for session management

### AI Coding CLIs

You need at least one AI coding CLI installed. Stoa can launch any of these:

| CLI         | Provider       | Binary        | Install Command                            |
| ----------- | -------------- | ------------- | ------------------------------------------ |
| Claude Code | Anthropic      | `claude`      | `npm install -g @anthropic-ai/claude-code` |
| Codex       | OpenAI         | `codex`       | `npm install -g @openai/codex`             |
| Hermes      | Nous Research  | `hermes`      | —                                          |
| Kilo Code   | Kilo           | `kilo`        | —                                          |
| Kimi Code   | Moonshot AI    | `kimi`        | —                                          |
| Prime Agent | PrimeIntellect | `prime-agent` | —                                          |
| OpenCode    | Anomaly        | `opencode`    | —                                          |
| FreeHand    | Microsoft      | `freehand`    | —                                          |
| Qwen Code   | Alibaba        | `qwen`        | `npm install -g @qwen-code/qwen-code`      |

For the agents marked `—`, follow the agent's own install instructions. FreeHand
publishes macOS/Linux packages; native Windows support is a Preview that
currently builds from source (run `install.ps1` from a source checkout in
PowerShell; Git for Windows/Git Bash is required at runtime) — the published
PyPI 0.1.6 release does not include Windows support. Qwen Code runs natively on
Windows, macOS, and Linux (Node.js 22+).

On macOS and Linux, when the installer finds no AI CLI it offers to install Claude
Code or Codex.

## Configuration

### Environment Variables

| Variable                | Default                               | Description                                                                                                                                                                                    |
| ----------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STOA_HOME`             | `~/.stoa`                             | Installation directory                                                                                                                                                                         |
| `STOA_BACKEND`          | `tmux` (macOS/Linux), `pty` (Windows) | Override session backend selection with `tmux` or `pty`.                                                                                                                                       |
| `STOA_PORT`             | `3011`                                | Server port                                                                                                                                                                                    |
| `DB_PATH`               | `~/.stoa/stoa.db`                     | SQLite database path (defaults to `$STOA_HOME/stoa.db`, outside the repo clone)                                                                                                                |
| `STOA_ENV_SNAPSHOTS`    | `1` (on)                              | Warm-cache a worktree's `node_modules` (in `$STOA_HOME/env-snapshots`) so sibling worktrees skip `npm install`. Set `0` to disable.\*                                                          |
| `STOA_TRANSCRIPT_CACHE` | `1` (on)                              | Cache parsed transcript usage (mtime+size-gated) so the cost/monitor ticks don't re-parse the same JSONL each tick. Set `0` to disable (e.g. an NFS/Tailscale home where mtime is unreliable). |
| `STOA_REQUIRE_AUTH`     | unset (localhost trusted)             | Set `1` to require the token even from localhost. Required before `stoa share`: a tunnel reaches the server from localhost, so `stoa share` refuses to start without it.                       |
| `STOA_TOKEN`            | auto-generated                        | The shared access token. When unset, Stoa generates one and stores it in `$STOA_HOME/token`; set it to pin your own.                                                                           |

\* Only `node_modules` is snapshotted. Disable (`STOA_ENV_SNAPSHOTS=0`) if a
project's `postinstall` writes files _outside_ `node_modules` that a copy wouldn't
reproduce. Restores are fail-open — any miss or copy error silently falls back to a
normal install, so this can only speed a launch up, never break one.

### FreeHand connections

A blank FreeHand model in Stoa uses FreeHand's active connection. Use
`kimi:<model>` (for example `kimi:k3.1-pro[1m]`), `glm:<model>` (for example
`glm:glm-5.4[1m]`) or `ali:<model>` (for example `ali:auto`) to select the
built-in Anthropic-compatible Kimi, GLM or Alibaba token-plan connection;
`ali:auto` lets that gateway choose the model per request. Existing
unqualified `glm-*` models retain the original Z.AI OpenAI-compatible coding
connection.

Save each key in FreeHand's credential store (the commands prompt for the key;
do not put it in Stoa):

```sh
freehand login --key-env KIMI_API_KEY
freehand login --key-env GLM_API_KEY
freehand login --key-env ALI_API_KEY
```

FreeHand uses a saved key when the corresponding environment variable is unset.
Claude Code settings files are not FreeHand configuration files.

### Claude Code settings files

Current Stoa releases with per-session settings support show **Settings file** for
Claude Code in New Session. If the field is absent, run `stoa update` and restart the
server; a development checkout does not update the separate `~/.stoa/repo` install.

Discovery reads `$CLAUDE_CONFIG_DIR` (when set) or `~/.claude`. A selectable file is a
bare filename that contains `settings` or `config` and ends in `.json`, such as
`settings-kimi.json` or `configs-kimi.json`; other JSON stores such as `providers.json`
are not settings files. Type the name exactly as it is on disk — no path, no symlink or
junction — and the file must be a plain file directly in that folder. A name that does
not match is refused, never swapped for another file. A custom file also decides the
model, and preview masks API keys with `XXX`. Every start (resume or fork included)
checks the file again and stops with an error if it is gone or replaced.

### Scheduled tasks and server liveness

Scheduled tasks (the Tasks view) fire only while the Stoa server process is
running on this machine — the scheduler is a 30-second tick inside the server,
not cron. Stop the server (or shut the machine down) and nothing fires until it
is back.

On startup the server reconciles every task before dispatching anything new:

- Work that was in flight when the server stopped is marked `interrupted`; it is
  never silently re-run.
- A due time that passed while the server was down follows the task's
  missed-run policy. `skip` (the default) records one `missed` occurrence and
  moves to the next future time — no backlog replay. `catch-up once` re-runs
  the latest missed time, but only if it is less than 15 minutes old; anything
  older is coalesced into a single `missed` record.

Plan unattended schedules accordingly: a nightly task needs the machine on and
Stoa running across its due time.

### Custom Port

```bash
# Start on a different port
STOA_PORT=8080 stoa start

# Or set permanently in the install directory
cd ~/.stoa/repo
cp .env.example .env
# edit .env and set STOA_PORT=8080
```

`STOA_PORT` is honored by `stoa start`, `stoa doctor`, **and** `npm run dev` (it is
bridged to `PORT` on startup; if both are set, `STOA_PORT` wins).

## Mobile Access with Tailscale

Stoa is designed for mobile access. The easiest way to access it from your phone is with [Tailscale](https://tailscale.com):

1. **Install Tailscale on your machine:**

   ```bash
   # macOS
   brew install tailscale

   # Linux
   curl -fsSL https://tailscale.com/install.sh | sh
   ```

2. **Start Tailscale and authenticate:**

   ```bash
   sudo tailscale up
   ```

3. **Get your Tailscale IP:**

   ```bash
   tailscale ip -4
   # Example: 100.64.0.1
   ```

4. **Install Tailscale on your phone** (iOS App Store / Google Play)

5. **Sign in with the same account**

6. **Access Stoa:**
   ```
   http://100.64.0.1:3011
   ```

The `stoa status` command will show your Tailscale URL if Tailscale is installed.

## Directory Structure

```
~/.stoa/
|-- repo/          # Cloned Stoa repository
|-- stoa.db        # SQLite database (sessions/history) — lives OUTSIDE repo/ so a
|                  #   re-clone or reset of repo/ can never destroy it
|-- token          # The shared access token (auto-generated unless STOA_TOKEN is set)
|-- env-snapshots/ # Warm node_modules caches for worktree launches (STOA_ENV_SNAPSHOTS)
|-- stoa.pid       # PID file when running
`-- stoa.log       # Server logs
```

## Updating

```bash
stoa update
```

This will:

1. Stop the server if running
2. Pull the latest changes from git
3. Install any new dependencies
4. Rebuild for production
5. Restart the server if it was running

## Troubleshooting

### Server won't start

Check the logs:

```bash
stoa logs
```

Common issues:

- Port already in use: Change `STOA_PORT`
- Missing dependencies: Run `stoa install` again
- Node.js version: Ensure Node.js 24+ is installed

### Can't connect from phone

1. Ensure both devices are on the same Tailscale network
2. Check `stoa status` for the correct URL
3. Verify the server is running: `stoa status`
4. Check firewall settings if not using Tailscale

### Build fails

Try a clean reinstall:

```bash
stoa stop
rm -rf ~/.stoa/repo/node_modules
rm -rf ~/.stoa/repo/.next
stoa install
```

## Uninstalling

```bash
stoa uninstall
```

It asks before removing anything; `stoa uninstall --yes` skips the question. This
removes:

- The Stoa home directory (`~/.stoa`, or `%USERPROFILE%\.stoa` on Windows), with
  its database and every session
- The `stoa` command the installer created
- Any launchd/systemd configuration created by older installs (macOS and Linux)
