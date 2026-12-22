# Stoa

**Stoa is a self-hosted cockpit for running AI coding agents in real terminals — from any browser, including your phone.**

Point it at a repo, pick an agent, and Stoa spawns a live terminal session you can watch, steer, and reconnect to from anywhere on your network. It runs **natively on Windows, macOS, and Linux** — no WSL or tmux required on Windows — and your sessions keep running after you close the tab.

The in-app **Guide** (in **Settings & tools**) gives a plain-English tour of every feature.

## Features

- **Live wall** — watch every agent's terminal at once in a read-only WebSocket grid.
- **Agent Monitor** — htop-style view of status, model, context %, tokens, and cost, sorted by who needs attention.
- **Multi-repo workspace** — open many repos as one session with worktrees and a session-scoped Git panel.
- **Fork & search** — branch any conversation; find sessions by what the agent actually said (Claude transcripts today).
- **Fleet coordination** — shared memory, notes, and direct inter-agent messages across sessions.
- **My Stoa** — a persistent assistant with saved conversations that answers questions and proposes actions (sessions, workflow drafts, scheduled tasks) for your confirmation.
- **Tasks** — durable scheduled work — prompts, assistant turns, session creation, workflow starts — with an occurrence history and a missed-run policy.
- **Workflows** — visual DAG builder with generation from a specification file or folder, plus durable server-owned runs.
- **Automation** — GitHub dispatch, custom slash commands, and Best-of-N runs.
- **Unattended ops** — self-healing watchdog, rate-limit auto-resume, spend tracking, and an offline prompt queue.
- **Cross-platform** — native pty backend on Windows, tmux on macOS/Linux; `STOA_BACKEND=tmux|pty` overrides.

## My Stoa, Tasks, and Workflows

The sidebar leads with **My Stoa**, **Tasks**, and **Workflows**, then **Runs** (live fleet work and workflow runs) and **Projects**; your sessions stay grouped by project below them. Everything else — Insight, Dispatch, Verdict Inbox, Fleet Management, Live Wall, Agent Monitor, Activity, Notes, Commands, Sharing, and app settings — lives in the single **Settings & tools** menu. Sessions have no per-session spend cap: cost and pricing stay as plain observability, and session-create requests that still send the removed `budgetUsd` or `playbookId` fields are refused with `400 REMOVED_FIELD`.

### My Stoa

My Stoa is the built-in assistant: one conversation surface for asking questions and handing over work. Conversations and messages are stored in the SQLite database and survive restarts; a conversation does not need a project. Each turn is a single one-shot call to an installed agent CLI — Claude Code, Codex, Hermes, or Prime Agent — so those are the only harnesses that can answer.

My Stoa can propose actions: create a session, create a dispatch task, open a view, list sessions, run a Best-of-N comparison, save or generate a workflow draft (a draft always opens in the designer — nothing runs), start a saved workflow revision, run a read-only inspect, and create, edit, pause, resume, or run scheduled tasks. A proposal renders as a confirmation card with a server-built preview — the target, working directory, harness and model, the pinned revision it is bound to, and what happens if it runs unattended. You edit the card's fields and confirm; execution goes only through the single-use, digest-bound command path, so nothing runs from a chat reply alone. A task My Stoa creates always starts paused — enabling it is its own confirmation.

Attach context to a turn explicitly: a project, a session, a workflow run, a saved workflow, a specification file or folder, a note, or a memory. A request typed into the Search palette (Ctrl/Cmd-K) opens My Stoa with the composer prefilled — nothing is sent from the palette.

### Tasks

Tasks schedule work against your fleet. A task pairs a target — send a prompt to a session, run a turn in a My Stoa conversation, create a session, or start a workflow at a pinned revision (or always its latest) — with a rule: once, every N minutes, daily, or weekly in an IANA timezone. The older hourly/daily/weekly recurrences still work. Every fire is an immutable occurrence with a status: **delivered** means a prompt reached the session's queue (not that the agent finished), **completed** means an assistant turn finished, **succeeded** means the workflow run itself succeeded. While a previous occurrence is still in flight, the next one is skipped and recorded.

Tasks fire only while the Stoa server process is running on the machine (a 30-second tick). If the server was down across a due time, startup applies the task's missed-run policy: **skip** records the occurrence as missed and jumps to the next future time; **catch-up once** re-runs the latest missed time if it is less than 15 minutes old and coalesces anything older into one missed record. Work in flight when the server stopped is marked interrupted, never silently re-run.

From the Tasks view you enable, pause, or run a task now, cancel a single occurrence, archive a task (the default removal — hidden, history kept), or delete it (history removed too).

### Workflows

The Workflows view has two sections: **Build** and **Runs**. Build starts from a blank canvas or **From specifications** — one `specs.md`-style file or one folder, an agent count, and an execution profile — and **Generate** returns a validated, editable draft on the visual canvas. Generation never executes anything; **Start** is a separate review-and-confirm step.

Runs are durable records owned by the server — no conductor session is involved. They survive restarts, can be canceled, and a run that was in flight when the server stopped is marked interrupted on startup, not resumed.

## Installation

> Stoa is not on npm yet. Use one of the methods below; `npm install -g @johnisag/stoa` will not work.

### Quick install (curl)

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

### Manual install

```bash
git clone https://github.com/johnisag/stoa
cd stoa
npm install --include=dev --legacy-peer-deps
npm run build
npm start  # http://localhost:3011
```

### Windows (native)

Requires Node.js 24+ and Git. Install via winget:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Then:

```powershell
git clone https://github.com/johnisag/stoa
cd stoa
npm install --include=dev --legacy-peer-deps
npm run build
npm start
```

Or run the PowerShell installer:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
```

Sessions survive browser disconnects everywhere. The underlying process also survives a server restart: via tmux on macOS/Linux, and via the Tier-2 pty-host daemon on Windows. If the daemon is unavailable, Windows falls back to Tier-1 (in-process), where sessions survive disconnects but not a server restart.

### Prerequisites

- Node.js 24+
- tmux (macOS/Linux only; Windows uses native pty)
- [ripgrep](https://github.com/BurntSushi/ripgrep) (for code search; auto-installed by the installer, or run `stoa update`)
- At least one agent CLI: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Hermes, [Kilo Code](https://github.com/Kilo-Org/kilocode), [Kimi Code](https://github.com/MoonshotAI/kimi-code), Prime Agent, OpenCode, FreeHand, or Qwen Code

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

**Resume**/**Fork** reflect what Stoa manages per session. **Fork** branches a conversation: Claude does it natively (`--fork-session`, full history); other agents use a scrollback fallback — a fresh session seeded with the parent's recent transcript. **Auto-approve** is the flag Stoa passes when you enable "skip permissions". Codex native resume/fork is not currently supported.

**FreeHand connections.** A blank model uses FreeHand's active connection. Prefix a model with `kimi:` or `glm:` to select Stoa's built-in Anthropic-compatible connections instead, such as `kimi:k3.1-pro[1m]` or `glm:glm-5.4[1m]`; Stoa strips the prefix before launching FreeHand. Existing unqualified `glm-*` models keep the original Z.AI OpenAI-compatible coding connection. Save credentials once with `freehand login --key-env KIMI_API_KEY` and `freehand login --key-env GLM_API_KEY`; FreeHand resolves them from its own credential store when those environment variables are unset. Stoa never stores these keys or puts them in argv. FreeHand does not read Claude Code settings files.

**Settings file (Claude Code).** New Session's _Settings file_ field starts a Claude Code session with `claude --settings <file>`. It defaults to `settings.json`, which adds no flag — leave it there if you use the default settings and an Anthropic subscription. To run Claude Code against another provider (Kimi, GLM, Alibaba, …), keep that provider's settings in a file under `~/.claude` whose name contains "settings" or "config" and ends in ".json" (for example `settings-kimi.json` or `configs-kimi.json`), then pick it or type its exact name in the field. The name is a bare file name — no path, and no symlink or junction — and a name that does not match is refused, never swapped for another file. The listed files are clickable and open a preview with every API key replaced by `XXX`. A file other than the default also decides the model, exactly as when you run `claude --settings <file>` yourself, so the Model picker steps aside for it — switch with `/model` inside the session.

A session keeps its file when it is resumed or forked, and every start checks that it is still the same plain file in that folder on the machine Stoa runs on — if it is gone or replaced, the launch stops with an error instead of silently using the default settings. Whatever else the file says applies too: one that sets `bypassPermissions` skips the permission prompts even with Auto-approve off. The file covers that session's own Claude Code only: Fleet workers, Dispatch sessions and the one-off summary that Summarize writes run on the default settings (the fresh session Summarize creates keeps the file), and a session that runs in a container cannot see the file.

## CLI Commands

```bash
stoa run       # Start and open browser
stoa start     # Start in background
stoa stop      # Stop server
stoa restart   # Restart server
stoa status    # Show URLs
stoa logs      # Tail logs
stoa update    # Update to latest
stoa doctor    # Preflight checks (Node, port, build, agents) with fix hints
stoa share     # Share over a token-gated tunnel
stoa uninstall # Remove Stoa after confirmation
```

`stoa doctor` verifies your Node version, port 3011, build, dependencies, and at least one installed agent CLI, exiting non-zero for hard failures.

## Updating

```bash
stoa update
```

Stops the server, pulls latest `main`, reinstalls, rebuilds, and restarts after verifying production artifacts. It refuses to start from an incomplete build.

Track the latest immutable release tag instead of `main`:

```bash
stoa update --channel release
```

Return to `main` with `stoa update --channel main`. The piped installers accept the same opt-in: `STOA_CHANNEL=release curl -fsSL ... | bash`.

## Mobile Access

Use [Tailscale](https://tailscale.com):

1. Install Tailscale on your dev machine and phone
2. Sign in with the same account
3. Open `http://100.x.x.x:3011` from your phone

## Documentation

- [AGENTS.md](AGENTS.md) — architecture, contributor principles, and the documentation gate
- [docs/setup/README.md](docs/setup/README.md) — detailed setup notes
- [docs/api.md](docs/api.md) — session coordination HTTP API
- [docs/v3/README.md](docs/v3/README.md) — current Stoa V3 product, architecture, and behavior specifications

## License

MIT License — see [LICENSE](LICENSE). Stoa is a fork of the original AgentOS project; the upstream copyright is retained in [LICENSE](LICENSE) per the MIT terms.
