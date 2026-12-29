# Stoa

**Stoa is a self-hosted cockpit for running AI coding agents and plain shells in real terminals — natively on Windows, macOS, and Linux, from any browser including your phone.**

Point Stoa at a folder, pick one of nine supported agent CLIs or a plain **Terminal**, and Stoa launches a real terminal session you can watch, steer, split into panes and tabs, and reconnect to later. On Windows it uses native ConPTY with no WSL or tmux required; on macOS and Linux it uses tmux by default.

Stoa is intentionally focused: the product is a project-grouped **session list** plus **Projects, Tasks, Search, Files, Git**, split panes and persistent tabs, and worktree-backed sessions.

## Navigation and workspace

The primary navigation is **Projects**, **Tasks**, **Search**, **Files**, and **Git**, paired with the **Sessions** session list and **New session** action.

- **Collapsible, accessible navigation.** On desktop the sidebar is expanded by default, resizable, and collapses to a narrow labelled icon rail (`Ctrl/Cmd+B` outside terminals and text inputs, or the collapse/expand button); the collapsed state is remembered across reloads. On mobile it opens as a drawer. Every destination and icon control has an accessible label, focus rings are visible, keyboard activation and focus handoff between the collapse and expand toggles work, and disclosures expose `aria-expanded`.
- **Split panes and tabs.** Split the desktop workspace horizontally or vertically (up to four panes; three-pane layouts also work) and keep multiple persistent tabs in each pane, each with its own active session or view. The last pane is never closed away, and closing a tab or pane never wipes a neighboring pane's tabs. Tab bars show a visible close X on session and view tabs even when they are the pane's sole tab; closing a pane's last session or view tab swaps in a fresh blank command-line terminal tab instead of leaving the pane empty. Only a lone already-blank command-line tab has no close X (and closing it is a no-op). Non-terminal view tabs stay mounted while hidden; inactive terminal tabs detach their terminal view without killing the session and repaint from a fresh snapshot when reopened. Closing a browser tab or switching views does not kill the underlying session. Mobile uses a compact tab bar and session switcher.
- **Rendered-terminal status.** Session activity/status dots are computed from the rendered terminal screen, not raw output bytes, so spinners and in-place redraws do not produce false busy/idle flips.
- **Copy, paste, and Android input.** Selection copy, clipboard paste (with a manual paste fallback where the browser blocks clipboard reads), and multi-line bracketed paste work across desktop and mobile. The soft-keyboard input path handles Android IME composition and Enter without leaking preedit text, duplicating pastes, or double-firing CRs.

## Sessions and worktrees

### Supported agents and plain shells

Install at least one agent CLI (or use **Terminal** with none) and **sign in once in a regular terminal** first so Stoa opens an authenticated TUI.

| Agent        | Binary on `PATH` | Managed resume | Model handling                                                                                                          | Auto-approve flag when enabled               |
| ------------ | ---------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Claude Code  | `claude`         | Yes            | Catalog picker (`--model`), omitted on resume                                                                           | `--dangerously-skip-permissions`             |
| Codex        | `codex`          | No             | Free-text `--model` with CLI suggestions                                                                                | `--dangerously-bypass-approvals-and-sandbox` |
| Hermes Agent | `hermes`         | Best-effort¹   | Provider + model dropdowns (`--provider` + `-m`, default `zai` / `glm-5.4`); API/schedules also accept free-text models | `--yolo`                                     |
| Kilo Code    | `kilo`           | No             | Free-text `--model`                                                                                                     | — (bare TUI has no bypass flag)              |
| Kimi Code    | `kimi`           | Yes            | Free-text `-m`                                                                                                          | `--yolo`                                     |
| Prime Agent  | `prime-agent`    | No             | Free-text `--model` (default `kimi-coding/k3.1-pro`)                                                                    | —                                            |
| OpenCode     | `opencode`       | No             | Chosen in TUI with `/models` (no flag)                                                                                  | `--auto`                                     |
| FreeHand     | `freehand`       | No             | Free-text `--model` (blank = active connection)                                                                         | —                                            |
| Qwen Code    | `qwen`           | No             | Free-text `-m`                                                                                                          | `--yolo`                                     |
| Terminal     | —                | —              | Platform default interactive shell (`shell`)                                                                            | —                                            |

¹ Hermes flushes session data on clean exit, so resume after a hard kill can fall back to a fresh start.

- In **New session**, Hermes uses two dropdowns — **Provider** (default `zai` / Z.AI; also Kimi / Moonshot `kimi-coding`, Anthropic `anthropic`, OpenAI Codex (ChatGPT) `openai-codex`, OpenRouter `openrouter`, Nous Portal `nous`, and DeepSeek `deepseek`) and **Model** (curated per provider, default `glm-5.4`) — which store `<provider>:<model>` and launch `hermes --provider <slug> -m <model>` on fresh and resume launches. Model tokens from the API/schedules emit `--provider <slug>` only when the prefix before the first `:` is one of those seven provider ids with a non-empty model part not starting with `-` (inner colons in the model part are preserved); other/bare tokens launch plain `-m <model>` without `--provider`.
- Blank model fields resolve to Stoa's default for that agent (`sonnet` for Claude, `zai:glm-5.4` for Hermes, `kimi-coding/k3.1-pro` for Prime Agent); when Stoa has no default model (Codex, Kilo, Kimi, Qwen, FreeHand) the model flag is omitted so the CLI uses its own default. Free-text non-blank models must pass the `isSafeModel` character allowlist (letters, digits, `.` `_` `-` `/` `:` `[` `]`, with no trailing `:`) and not start with `-` at session write boundaries. Auto-approve is opt-in per interactive session and is disabled for providers with no bypass flag.
- FreeHand model tokens can select a built-in Anthropic-compatible connection (`kimi:<model>`, `glm:<model>`, or `ali:<model>`): Stoa prepends `--provider anthropic --api-base <endpoint> --api-key-env <ENV>` (`KIMI_API_KEY`, `GLM_API_KEY`, or `ALI_API_KEY`) and strips the prefix from `--model <model>`. Legacy unqualified `glm-*` tokens keep Z.AI's `openai-chat` coding endpoint (`GLM_API_KEY`); other unqualified models pass `--model` with no connection override. Stoa passes `--api-key-env` names only — never key values — and keys resolve from FreeHand's own credential store when the environment variable is unset. FreeHand's native Windows build is a source-built Preview.

### Worktree-backed sessions (fail-closed)

Create a session on a fresh isolated Git worktree and branch, or attach to an existing verified worktree, so parallel sessions edit separate checkouts without mixing index or working-tree state. A worktree-backed session runs **with its worktree as its working directory**.

Worktree creation and attachment **fail closed**: if Git worktree creation, base/branch resolution, or repository/worktree ownership validation fails, session creation returns an error — it **never falls back to running in your source checkout**. `POST /api/sessions` persists the session row (with the worktree as its `working_directory`) without spawning a process immediately; the process starts on tmux `/launch` or PTY `attach`/`spawn`. Attaching an existing linked worktree of the same repository works anywhere on disk and records external checkouts as `owned = 0` (never downgrading `owned = 1`). Reclaim is explicit-only — via `DELETE /api/worktrees` or **Settings & tools → Worktrees** (`WorktreesDialog`), never automatic on session/project deletion — and targets only `owned = 1` worktrees under `~/.stoa/worktrees`, never a source checkout. Reclaim refuses (`409`) while any session references the worktree **unless** `deleteSessions: true` is explicitly passed (which confirming an attached row's removal in the Worktrees dialog sends after listing those sessions); with `deleteSessions: true`, Stoa runs all worktree safety prechecks before touching any session, then stops and permanently deletes those referencing sessions and re-validates before non-force worktree removal. Deleting a session on its own never deletes its worktree or files on disk.

## Projects and working directories

**A project is a folder that groups sessions — there is nothing to create beforehand.** In **New session**, pick or type a working folder:

- With **Automatic (from working folder)**, Stoa files the session under the deepest containing registered project (by path segment boundaries) or registers that existing folder as a project itself.
- **Filing never changes your working directory.** A session started in `repo/packages/ui` runs in `repo/packages/ui`, not `repo`'s root. A session's stored `working_directory` is never silently rewritten to a project root by grouping or registration.
- If you pick an explicit project, the working folder must stay inside that project's canonical root (subfolders allowed; `..` and symlink/junction escapes are refused). Worktree sessions run in their validated worktree path.
- Automatic project registration applies only to eligible agent sessions in existing folders — never plain shell terminals, missing paths, home or drive/UNC roots, Stoa's own state/worktree directory, or existing-worktree attaches. Sessions without a project appear honestly under **Unfiled sessions** (`project_id` is null, not a placeholder project).
- Deleting a project removes the grouping only: its sessions become Unfiled, and its sessions, source folders, and worktrees are not deleted.

## Tasks (durable scheduled prompts and sessions)

Tasks pair a schedule with **exactly one of two actions**:

1. **`queue_prompt`** — queue a prompt for an **existing session** whose database `status` is not `"dead"`, delivered through Stoa's in-memory prompt queue at an idle terminal boundary (not pasted over an open permission or trust prompt).
2. **`create_session`** — persist a session in a registered project with the chosen agent, model, and required `prompt` (trimmed non-blank, ≤20,000 chars; the action also accepts an optional `name` ≤80 chars, though the session row is currently named `Task <agentType>`). **Auto-approve is always off** (`auto_approve = 0`, `approval_mode = 'prompt'`, enforced on the server and by SQLite `BEFORE INSERT`/`BEFORE UPDATE` triggers on rows with `task_occurrence_id`). The prompt is queued **exactly once to the new session's idle prompt queue** via `enqueuePromptIdempotent` keyed by `occurrenceId` — **never via a launch prompt flag or launch argv** — and the session process starts on attach/launch. `create_session` also never spawns a process itself.

Schedules support **once** (one UTC instant), **interval** (every N minutes), **daily** (wall-clock time in an IANA timezone), and **weekly** (weekdays and wall-clock time in an IANA timezone).

- **Delivery and history:** `delivered` means the target handler succeeded (`queue_prompt` accepted the prompt into the in-memory queue, or `create_session` persisted the session and enqueued its prompt) — not that the agent finished a turn. **Pause** stops future timer fires (wire `nextRunAt` is `null` while disabled, though the stored `next_run_at` column is retained; never kills running work), **resume** re-arms future cadence after target preflight, **run now** runs immediately without changing the cadence or enabled state and refuses overlap with an active occurrence, and **delete** permanently deletes the task and its occurrence history. Every fire is an immutable occurrence with its status, timestamps, session link when applicable, and bounded failure summary (≤200 chars). Overlaps are recorded as skipped rather than stacked. `POST /api/tasks` checks target availability even when creating a task with `enabled: false`.
- **Runtime and conservative recovery:** tasks fire only while the Stoa server process is running. At startup, before new fires, in-flight `queue_prompt` runs whose delivery cannot be proven become `interrupted` (never blindly re-sent), and ambiguous `create_session` runs become `failed` (`RECOVERY_BLOCKED`) **and pause the task for inspection**. Failed or interrupted occurrences are never auto-retried. On downtime, `skip` (default) writes a bounded `missed` record and jumps to the next future time; `catchup_once` runs only the latest missed instant if it is at most 15 minutes old and coalesces older ones into one `missed` record.

## Search and Files

- **Search** is deterministic repository search, not a chat box: the **Search** destination has **Content**, **File names**, **Sessions**, **Projects**, and **Tasks** tabs. Content search runs the bundled `@vscode/ripgrep` binary (nothing extra to install for runtime search) inside a realpath-verified root with structured argv (`--` before the query) and bounded result counts. Result paths are filtered by lexical containment inside that root (ripgrep runs without `--follow`); opening a match in Files re-checks canonical realpath containment. `Cmd/Ctrl+K` separately opens the quick switcher for sessions, bounded code search, and Claude session-output search (not another nav destination).
- **Files** is a lazy file tree: directories load only their direct children when expanded, so opening a project does not walk your whole checkout. Only pathological dependency/VCS mega-directories (such as `node_modules` and `.git`) are excluded from tree listings, so dotfiles and gitignored files remain visible. Open files in editor tabs to view or edit text; binary and oversized files are reported honestly rather than dumped raw. All reads and writes are confined by canonical realpath checks against authorized roots.

## Git

The **Git** panel works against the selected session's checkout — its linked worktree when it has one, not the main checkout — and keeps branch, index, and HEAD state independent between linked worktrees of the same repository:

- branch and ahead/behind summary, plus staged, unstaged, and untracked changes (and a warning when a linked worktree's base checkout has uncommitted changes);
- staged vs. unstaged file diffs;
- stage/unstage single files or all files, explicit discard, and commit; and
- commit history and commit detail/diffs.

Every Git invocation uses structured `git` argv arrays without a shell, `--` terminators for pathspecs, safe ref/path validation (option-shaped refs are rejected), and canonical workspace root checks. Failed Git commands return errors rather than fake success.

## Session backends and persistence

- Default backend is **tmux** on macOS/Linux and **native `pty`** (ConPTY via `node-pty`) on Windows. Override with `STOA_BACKEND=tmux` or `STOA_BACKEND=pty`.
- All terminals go through Stoa's `SessionBackend` and `PtyTransport` seams. For `pty`, the out-of-process **pty-host daemon (Tier 2)** is on by default and owns terminals across Stoa web-server restarts (`STOA_PTY_HOST=0` opts out). Before listening, Stoa runs one daemon readiness check (`ensureReady()`, spawning the detached daemon on the first failed connect and retrying connects up to 40 attempts, 100 ms apart); if the daemon cannot be reached it falls back for the whole process to in-process **Tier 1** (an incompatible daemon refuses Tier 1 fallback).
- Sessions survive browser disconnects and tab closes everywhere. With tmux they also survive a server restart. With the `pty` daemon (Tier 2) they survive web-server restarts; in Tier 1 they die with the server process.
- **Windows restart caveat:** `stoa stop`, `stoa restart`, and `stoa update` use `taskkill /T /F` on the server process tree, which can also kill a child pty-host daemon and its sessions. Do not rely on those commands preserving `pty` sessions on Windows.

## Installation

> Stoa is not published on npm yet. `npm install -g @johnisag/stoa` does not work; install from a Git checkout as below.

### Prerequisites

- **Node.js 25+** and **Git** on every OS.
- **tmux** for the default macOS/Linux backend (not needed on Windows or with `STOA_BACKEND=pty`).
- **C++ build tools** only if prebuilt `better-sqlite3` / `node-pty` binaries are unavailable for your platform: Xcode Command Line Tools (macOS), `build-essential` (Debian/Ubuntu), or Visual Studio Build Tools with **Desktop development with C++** (Windows).
- Optional: an AI agent CLI from the table above, and **GitHub CLI (`gh`)** if you use GitHub operations in your terminal. Ripgrep is bundled through `@vscode/ripgrep`.

### Quick install (macOS / Linux)

Install Git first, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.sh | bash
stoa start
```

The installer clones or updates `~/.stoa/repo`, checks prerequisites, installs dependencies and rebuilds `better-sqlite3` and `node-pty`, builds and verifies `.next`, and links `~/.local/bin/stoa` (add `~/.local/bin` to `PATH` if needed).

Piping into `bash` is non-interactive: missing OS package prompts default to yes, AI CLI installation is skipped, and guarded remote helper scripts refuse to run unless `STOA_ALLOW_REMOTE_INSTALL=1` is set. To track release tags instead of `main`, pass `STOA_CHANNEL=release` to `bash`. See the [Setup guide](docs/setup/README.md) for interactive options and release pinning.

### Windows (native)

Install Node.js 25+ and Git, then open a **fresh PowerShell window**:

```powershell
winget install OpenJS.NodeJS --version 25.9.0
winget install Git.Git
```

Then run the installer and start Stoa:

```powershell
irm https://raw.githubusercontent.com/johnisag/stoa/main/scripts/install.ps1 | iex
stoa start
# If script execution policy or PATH blocks `stoa`:
stoa.cmd start
# Or: node "$env:USERPROFILE\.stoa\repo\scripts\stoa.js" start
```

The Windows installer clones or updates `%USERPROFILE%\.stoa\repo`, installs dependencies (`npm install --include=dev --legacy-peer-deps`), builds and verifies `.next`, and links the CLI on a best-effort basis. It does not install tmux or an AI CLI and does not force-rebuild native modules.

### Manual install (all OSes)

`node scripts/stoa.js install` runs dependency installation (`--include=dev --legacy-peer-deps`), a forced native rebuild of `better-sqlite3` and `node-pty` (`--ignore-scripts=false`), `npm run build`, and `.next` verification. Plain `npm install` can silently skip native builds when `ignore-scripts=true`.

```bash
git clone https://github.com/johnisag/stoa
cd stoa
node scripts/stoa.js install
npm link           # optional: put `stoa` on PATH
stoa start         # detached background server
# Or foreground production server:
npm start
```

For a development checkout:

```bash
npm install --include=dev --legacy-peer-deps
npm run dev        # http://localhost:3011 (STOA_PORT overrides)
```

Running beside another Stoa instance? Give each instance a distinct `STOA_PORT`, `DB_PATH`, `STOA_PTY_HOST_NAME`, and (for background CLI starts) `STOA_HOME`. `.env.example` leaves `DB_PATH` unset, so the default is `$STOA_HOME/stoa-clean.db` — a fresh `user_version = 1` database with exactly seven tables (including `session_deletion_tombstones`; `auth_tokens` has no `scope` column because every token is admin-only) that never imports or migrates `stoa.db`. Set an explicit path for each concurrent instance.

## CLI and configuration

Two `stoa` entry points exist after a standard install: the Node CLI (`scripts/stoa.js`, used by `npm link` and Windows) and, from the macOS/Linux bash installer, `~/.local/bin/stoa` (which manages `~/.stoa/repo`). Full flag behavior is in the [Setup guide](docs/setup/README.md).

| Command                 | Purpose                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `stoa install`          | Install deps, force native rebuild, build, and verify `.next`                           |
| `stoa run`              | Run Stoa and open the browser (Node CLI runs in the foreground)                         |
| `stoa start`            | Start detached in the background (tracked in `$STOA_HOME/stoa.pid`)                     |
| `stoa stop` / `restart` | Stop or restart the background server (`restart` starts it even if stopped)             |
| `stoa status` / `logs`  | Show PID/port status or tail server logs                                                |
| `stoa doctor`           | Check Node 25+, Git, native modules, port availability, build artifacts, and agent CLIs |
| `stoa update`           | Update the owning checkout, reinstall/rebuild, and restart only if it was running       |
| `stoa uninstall`        | Remove Stoa and its data after confirmation (`--yes` skips the prompt)                  |

`stoa update --channel release` tracks the latest stable `vX.Y.Z` tag (detached HEAD) in the Node CLI; `--channel main` returns to `main`. Both refuse uncommitted source changes (discarding only `next-env.d.ts` build churn in the Node CLI) and leave a previously stopped server stopped. Foreground `npm start` / `npm run dev` write no PID file, so `stoa status`/`stop` do not track them.

Common environment settings (set in `.env` in the checkout or pass per command):

| Variable             | Default                           | Details                                                            |
| -------------------- | --------------------------------- | ------------------------------------------------------------------ |
| `STOA_HOME`          | `~/.stoa`                         | State root (database, token, PID, logs)                            |
| `DB_PATH`            | `$STOA_HOME/stoa-clean.db`        | SQLite database path (`~` expanded)                                |
| `STOA_PORT`          | `3011`                            | Listen port (`STOA_PORT` wins over `PORT`; never auto-increments)  |
| `STOA_HOST`          | `127.0.0.1`                       | Bind address; set a LAN/Tailscale IP or `0.0.0.0` for phone access |
| `STOA_BACKEND`       | `pty` on Windows, `tmux` on POSIX | Explicit backend override (`pty` or `tmux`)                        |
| `STOA_PTY_HOST`      | on for `pty`                      | Set `0`/`false`/`off` to disable the PTY host daemon (Tier 1)      |
| `STOA_PTY_HOST_NAME` | per-user `stoa-pty-host-<hash>`   | Isolate concurrent instances' daemon IPC endpoints                 |
| `STOA_TOKEN`         | auto-generated `$STOA_HOME/token` | Master auth token                                                  |
| `STOA_AUTH`          | token auth enabled                | `STOA_AUTH=off` disables auth — never use on a LAN                 |
| `STOA_REQUIRE_AUTH`  | loopback trusted                  | Set `1` to require a token from loopback clients too               |

### Access from your phone (LAN or Tailscale)

Set `STOA_HOST=0.0.0.0` (or one interface/Tailscale IP) in `.env` and restart Stoa. Keep token auth enabled. Non-loopback devices must present the master token from `$STOA_HOME/token`:

```text
http://<computer-or-tailscale-ip>:3011/?token=<your-token>
```

The first visit sets an `HttpOnly` cookie and redirects to the clean URL; later visits need no `?token=`. Use a private Tailscale tailnet or a trusted LAN, never `STOA_AUTH=off` on a LAN.

## Development and verification

```bash
npm run dev                                # tsx server.ts on port 3011
npm run test:related                       # ONLY unit tests related to changed files (local commit gate)
npm run test:unit -- test/providers.test.ts # explicit related unit test file(s)
npm run test:pty                           # serialized real-PTY integration tests (CI / explicit request only)
npm test                                   # FULL unit + PTY suites (CI / explicit request only)
npm run typecheck                          # tsc --noEmit (also runs in pre-commit)
npm run lint                               # eslint .
npm run build                              # production Next.js build (CI / explicit request only)
npx prettier --check .                     # CI format check
```

**Local commits never run unrelated tests:** run `npm run test:related` (never `vitest --changed`, which runs the whole suite on an empty diff) plus ESLint and Prettier on touched files. The pre-commit hook runs the surface guard, Prettier on staged files, and `tsc --noEmit`. Full `npm test` and `npm run build` run in GitHub CI or when explicitly requested for full verification — and stop/restart any local deployment holding the `.next` dev lock before `next build` or Playwright. Never run Playwright suites for small local commits. Changes to `package.json` scripts, `scripts/`, `.github/`, `.husky/`, agent configuration directories, or other pinned surfaces must also re-pin `security/surface-pins.json` with `node scripts/guard-surfaces.mjs --update` in the same commit and pass CODEOWNERS review.

CI pins Node `25.9.0` via `actions/setup-node` in `prettier-check`, `kb-gate`, and the OS test matrix (`surface-guard` runs its builtin-only script on runner Node without setup-node). CI runs unit and PTY tests on Windows, macOS, and Linux, runs typecheck and the production build on Linux, and runs `surface-guard`, `prettier-check`, `kb-gate`, and `secret-scan` (those four run even on documentation-only changes, which skip only the OS matrix's install/typecheck/unit/PTY/build steps). Locally `npm test` (`vitest run --project unit && vitest run --project pty`) and `npm run test:pty` run the `pty` Vitest project exactly once with no retry; in CI `unit` runs once and `pty` retries (up to three attempts total) only on native crash signatures (`worker exited unexpectedly`, `ERR_IPC_CHANNEL_CLOSED`, `FATAL ERROR`, or `SIGSEGV`), not deterministic assertion failures. Tests never require real `tmux` or installed agent binaries.

## Documentation

- [kb/README.md](kb/README.md) — KB-V5 front door: typed source documents, concept registry, generated indexes, and `node tools/kb/bin/kb.mjs check` gates
- [docs/product.md](docs/product.md) — current product behavior, screens, and user flows
- [docs/architecture.md](docs/architecture.md) — server/backend/PTY seams, storage, tasks, Git/search/files, and security architecture
- [docs/api.md](docs/api.md) — HTTP and WebSocket route contracts, fields, and error codes
- [docs/acceptance.md](docs/acceptance.md) — acceptance criteria and how to verify them
- [docs/setup/README.md](docs/setup/README.md) — detailed installation, CLI, environment variables, tokens, and troubleshooting
- [AGENTS.md](AGENTS.md) — engineering invariants, cross-platform rules, testing conventions, and review gates
- [SECURITY.md](SECURITY.md) — supply-chain surface guard, threat model, and reporting
- [.env.example](.env.example) — documented environment configuration template

## License

MIT License — see [LICENSE](LICENSE). Stoa is a fork of the original AgentOS project; the upstream copyright is retained in `LICENSE` per the MIT terms.
