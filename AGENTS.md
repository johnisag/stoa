# AGENTS.md — working principles for Stoa

Guidance for any AI agent (or human) working in this repo. Read before changing
code. Keep changes surgical and match surrounding style.

Stoa is a mobile-first web UI for running AI coding agents (Claude Code, Codex,
Hermes, Kilo Code, Kimi Code, Prime Agent, OpenCode, FreeHand, Qwen Code) in
real terminals. It runs **natively on Windows,
macOS, and Linux** — preserving that is a hard requirement, not a nice-to-have.

## Workflow & verification gate

- Package manager: `npm`. Dev: `npm run dev` (port 3011). Build: `npm run build`.
- **Before every commit, all three must be green:** `npx tsc --noEmit`, `npm test`,
  `npm run build`. The pre-commit hook runs prettier + typecheck. During
  iteration use `npm run test:changed` or `npm run test:unit -- <file>`; these
  shortcuts never replace the full gate.
- Changes under `scripts/`, `.github/`, `.husky/`, `package.json` scripts, or
  other pinned execution surfaces must re-pin `security/surface-pins.json` with
  `node scripts/guard-surfaces.mjs --update` in the same commit.
- CI runs the test matrix on **ubuntu + macos + windows** (`.github/workflows/test.yml`)
  plus a `prettier-check` job (`npx prettier --check .`) — the pre-commit hook only
  formats STAGED files, so a prettier version bump must land together with its
  repo-wide `--write` pass. A change isn't done until that matrix is green.
  Documentation-only changes (`docs/**`, `README.md`, `AGENTS.md`, `CLAUDE.md`) keep
  the required OS check names but skip their dependency install, typecheck, tests, and
  build; prettier, secret-scan, and surface-guard still run. Any other changed path,
  including the workflow itself, selects the full matrix. For code changes, unit,
  integration, and PTY tests run on every OS, while typecheck and the production build
  run once on Linux. PTY retries are reserved for native worker crashes;
  deterministic failures stop immediately. Superseded pull-request runs cancel
  automatically.
- **Review before merge — one agent.** Every change (any size — feature, fix,
  refactor, or docs) gets a local review of the PR diff by ONE independent,
  read-only agent. Its brief covers four lenses:
  1. **correctness/security**,
  2. **conventions/cross-platform**,
  3. **simplicity/UX**, and
  4. **adversarial** — try to BREAK the change: edge cases, races,
     malformed/hostile inputs, failure modes, unbounded growth, and any risk path
     the tests don't exercise.

  Fix the blocker/major findings; this gate carries equal weight to green CI.
  Re-run the review until a round is clean. (Merging itself still follows "don't
  push or open PRs unless asked".)

- Conventional commits; end the message with the project's `Co-Authored-By` trailer.
- Don't push or open PRs unless asked.

## Documentation gate

- Keep living docs limited to current behavior and clearly labelled proposals.
  Completed campaign plans and resolved issue write-ups do not stay in `docs/` as
  if they were current guidance.
- Update behavior-affected docs and in-app help in the same PR as the change.
- Before declaring a feature campaign (including V3) complete, a final
  documentation-reconciliation PR MUST review and update `README.md` and every
  surviving file under `docs/` against the final code, fix links, and remove stale
  material. The campaign is not done while any surviving doc describes unshipped
  behavior as shipped or shipped behavior as a plan.

## Cross-platform (the #1 source of regressions)

- **Never assume POSIX.** Use the helpers in `lib/platform.ts`: `isWindows`,
  `homeDir()`, `expandHome()`, `tmpDir()`, `resolveBinary()`, `isPortInUse()`,
  `defaultInteractiveShell()`, `baseName()`, `claudeProjectDirName()`.
- Never read `process.env.HOME` (unset on Windows), hardcode `/tmp` or `/bin`,
  or `split("/")` a path. No `lsof`/`which`/`sed`/`head`/`grep`/`rm -rf`.
- **No shell-string `exec` with pipes/redirects.** Use `execFile`/`execFileSync`
  with an argv array and do parsing in JS. Resolve binaries with `resolveBinary`
  (npm CLIs are `.cmd` shims on Windows; a bare name ENOENTs under `execFile`).
- **Client components must not import server-only modules.** `lib/platform.ts`
  pulls in node builtins — for path display in the browser use `lib/path-display.ts`.

## Session / terminal architecture

- **All session & terminal operations go through `getSessionBackend()`** (the
  `SessionBackend` interface). Do not call `tmux` or `node-pty` directly elsewhere.
- Backend selection (`lib/session-backend/index.ts`): **tmux on macOS/Linux, pty on
  Windows**; `STOA_BACKEND=tmux|pty` overrides. The tmux path must stay
  behavior-identical on POSIX — it's locked by `test/tmux-backend.test.ts`.
- **`PtyTransport`** is the seam for _where_ the pty lives: `LocalTransport`
  (in-process registry, Tier 1) vs `HostTransport` (out-of-process daemon, Tier 2).
  To add a remote pty (e.g. SSH), write a transport — don't add a backend or a
  second WS handler.
- **Status detection reads the RENDERED screen** (`capture()` off the headless VT
  emulator), never the raw byte stream. A spinner overwrites its line in place;
  raw bytes would break the heuristics.
- Tier 2 (pty-host daemon) is **default-on for Windows**; `server.ts` probes it once
  before listening and falls back to Tier 1 if unreachable (no split brain — the
  whole process agrees on one backend).

## Current product boundaries

- **A project is a folder**, not a prerequisite creation ceremony. With New
  Session's Automatic project choice, `ensureProjectForDirectory` files under
  the deepest containing project or registers the working folder itself.
  Filing never changes the session's cwd. Home/volume roots, `~/.stoa`, shell
  terminals, and existing-worktree attaches are not auto-registered; sessions
  without a project appear under **Unfiled sessions**.
- **Workflow generation and execution are separate.** Generate returns an
  editable draft and spawns nothing. Start creates a durable, server-owned run
  with workflow-worker sessions; no interactive conductor session owns it.
- My Stoa and the Command Stoa propose/preview/execute chatbox are removed.
  Interactive MCP orchestration still uses conductor naming; do not confuse it
  with server-owned workflow runs.

## Adding an agent provider

1. **Discover the CLI with `<cli> --help`** — do not guess flags.
2. Wire it in three places: `lib/providers/registry.ts` (`PROVIDER_IDS` + `PROVIDERS`),
   `lib/providers.ts` (provider object + the `providers` map), and
   `components/NewSessionDialog/NewSessionDialog.types.ts` (`AGENT_OPTIONS`). A
   FREE-TEXT / dynamic-model provider needs a FOURTH place too —
   `lib/model-catalog.ts` (`FREE_TEXT_MODEL_AGENTS`). Every provider also gets
   a row in `lib/agent-updates.ts` (`AGENT_UPDATERS`): the CLI's own updater
   argv, read from its `--help`, or `null` when it has none.
3. Add the provider id to `lib/command/actions.ts` (`SESSION_AGENT_IDS`) for
   scheduled `create_session` targets and workflow action validation. Also
   review agent-specific allowlists such as `ASK_PROVIDERS` in
   `lib/ask-provider.ts`, Fleet eligibility, and summarize-fork model clamping.
4. argv comes from `buildAgentArgs` — **clean tokens, no shell quoting** (it runs
   through a direct spawn). Only wire a flag you've verified.
5. **Don't impose a static model list** if the agent's models are dynamic. A
   free-text / dynamic-model provider DOES set `modelFlag` (so its typed model is
   passed) and additionally joins `FREE_TEXT_MODEL_AGENTS` — that makes the UI
   show a free-text model field and drops any foreign static model so it can't
   leak in. This is what Hermes (live-fetches `/v1/models`), Kilo Code, and Kimi
   Code do; an empty model leaves the agent on its own configured default. The
   exception is a CLI with NO launch model flag (OpenCode's main TUI, which
   switches with `/models`): leave `modelFlag` unset and `picksModelInSession()`
   hides Stoa's model fields and records no model (Fleet then excludes it).
6. Add coverage in `test/providers.test.ts` (the integrity sweep already guards
   that every id has a provider object, definition, and picker entry).

## Testing principles

- **New functionality ships with tests.** Any new logic — backends, transports,
  providers, the IPC protocol, platform helpers, parsing/argv construction —
  must come with unit tests in `test/`, and a bug fix should add a regression
  test that fails before the fix. (Purely presentational UI is exempt where a
  unit test adds no real signal.) The verification gate above is not met until
  the new tests are green on the CI matrix.
- Keep pure/mock tests in the parallel `unit` project. Only real-node-pty files
  belong in `PTY_TESTS` (`vitest.config.ts`), whose files stay serialized to
  avoid ConPTY crashes. Use `npm run test:unit -- <file>` or `npm run test:pty --
<file>` for targeted runs.
- `test/setup.ts` pins a unique temp `DB_PATH` per worker; never point tests at
  a live Stoa DB. Close every better-sqlite3 handle, share schema setup only
  with explicit per-test table cleanup, and keep real migration coverage for
  migration-specific tests.
- Tests must pass on **all three OSes** — no real `tmux` or agent binaries.
  - Command construction: mock `child_process.exec` (see `tmux-backend.test.ts`).
  - pty round-trips: spawn `node` with an inline script (see `pty-backend.test.ts`).
  - ports: use a real `net` server (see `platform.test.ts`).
- Daemon tests must isolate their socket via `STOA_PTY_HOST_NAME` so parallel
  test files don't collide on the global pipe/socket.
- Lock anything easy to silently regress: command strings, argv, the tmux path.

## Don't

- Don't break the macOS/Linux experience — it's the untouched tmux path.
- Don't reintroduce POSIX-only shell calls or `process.env.HOME`.
- Don't add session/terminal logic outside the `SessionBackend`/`PtyTransport` seams.
