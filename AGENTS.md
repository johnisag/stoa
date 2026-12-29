# AGENTS.md — working principles for Stoa

Guidance for AI agents and humans changing this repository. Read it before
editing code. Keep changes surgical, typed, and cross-platform.

Stoa is a self-hosted, mobile-friendly cockpit for AI coding agents and plain
shell terminals. It runs **natively on Windows, macOS, and Linux** and its product
surface is deliberately small: **Projects, Tasks, Search, Files, Git**, the
**session list**, a split-pane/tab terminal workspace, and worktree-backed
sessions.

## Knowledge base (KB-V5)

- Start at `kb/README.md`. Typed sources live under `kb/`; generated indexes are
  built into ignored `kb/_gen/` and must never be edited or committed.
- Before adding knowledge, run `node tools/kb/bin/kb.mjs find <words>` and update
  the existing canonical home where possible. Keep `covers:` relations accurate,
  register concept homes, and record status with
  `node tools/kb/bin/kb.mjs status add "<headline>"`.
- Keep `covers:` values as YAML block sequences (`  - path` lines): the bounded
  parser rejects the next-line or multiline flow lists Prettier creates when a
  flow list exceeds 80 columns. After editing sources run
  `node tools/kb/bin/kb.mjs gen` and `node tools/kb/bin/kb.mjs check` (plus
  `npx prettier --check` on touched files). The versioned Husky pre-push hook
  (`.husky/pre-push`, sourced from `templates/hooks/pre-push`) and CI `kb-gate`
  run `check --strict`, adding `--since <base>` when a push/PR base commit is
  known. Use the `kb-authoring`, `kb-consolidate`, and `kb-status` skills under
  `.claude/skills/` for their respective workflows.
- Claude SessionStart/Stop hook registration is intentionally disabled under
  the repository's agent-hook guard. Do not add hook entries or local hook
  configuration to work around it. `kb doctor` is informational, not a green
  gate, and is expected to exit 1 here — not only for the 2 missing hook
  registrations, but also for 12 `OUTDATED` byte-owned scaffolding files
  (Prettier-formatted CI/skill files, plus customized
  `kb/runbooks/consolidation.md` and `templates/hooks/pre-push`) and the live
  pre-push check (Git resolves `core.hooksPath` to Husky's generated
  `.husky/_/pre-push` shim, which does not literally contain the `kb.mjs` gate
  command). Until the kit-owned files are committed, doctor also warns that
  they are untracked. Exact list: `kb/runbooks/verification.md`.
- **DO NOT run `node tools/kb/bin/kb.mjs init` or `init --force` in this
  adoption:** they write Claude hook entries into `.claude/settings.json` that
  the agent-hook guard forbids, and `--force` overwrites local sources and hook
  templates with kit defaults (losing `--strict` and Prettier formatting).
  Never disable Prettier, weaken `scripts/guard-surfaces.mjs`, or create/edit
  `security/guard.config.json` to try to make doctor green.

## Product scope and clean-slate rules

- Primary navigation is exactly the five destinations **Projects**, **Tasks**,
  **Search**, **Files**, and **Git** (`PRIMARY_NAV_ITEMS` has no Sessions item);
  New session and the session list live in the sidebar outside primary nav, and
  Worktrees management is a **Settings & tools → Worktrees** dialog, never a
  primary nav destination. Keep the
  sidebar collapsible, resizable on desktop, usable as a phone drawer, and fully
  accessible: accessible names on icon controls, `aria-expanded`/`aria-controls`
  on disclosures, visible focus, logical tab order, and focus return after a
  drawer or dialog closes. Global shortcuts must not hijack terminal input.
- Preserve all nine agent harnesses — Claude Code, Codex, Hermes Agent, Kilo Code,
  Kimi Code, Prime Agent, OpenCode, FreeHand, and Qwen Code — and plain **Terminal**
  sessions (`shell`) on all three OSes.
- Keep the product focused on the destinations above. Do not add background
  multi-agent supervision, graph-based runtimes, issue-to-PR automation, extra
  telemetry dashboards, or public network exposure features.
- **No legacy compatibility or `stoa.db` import.** Fresh state lives in
  `$STOA_HOME/stoa-clean.db` (`DB_PATH` override), `user_version = 1`, with
  **exactly seven tables** including `session_deletion_tombstones` (never
  `session_deletions`) and `auth_tokens` with **no `scope` column** (all tokens
  admin-only). Never migrate, copy, or open historical `stoa.db` files. Do not
  add compatibility shims, importers, route or action aliases, or dual readers
  for retired schemas and field names. Change the schema, contracts, server
  routes, UI, and tests together and delete dead code. Keep living docs and any
  surviving in-app help accurate in the same commit; completed plans and
  resolved issue write-ups do not belong in `docs/`.

## Verification and review gate

- Runtime baseline is **Node.js 25+** (`package.json` `engines.node` is `>=25`;
  `scripts/setup.js` and `scripts/stoa.js` reject major `< 25`). CI `setup-node`
  pins **25.9.0** for `test`, `prettier-check`, and `kb-gate` (`surface-guard`
  uses the runner's Node for the zero-dependency guard; `secret-scan` runs
  gitleaks).
- Package manager: **`npm`**. `npm run dev` runs `tsx server.ts` in the foreground
  on port `3011` (`STOA_PORT` overrides). `npm run build` builds production
  assets; `npm start` runs the foreground production server.
- **Local commits run ONLY tests related to the change — never unrelated suites.**
  Use `npm run test:related` (by default plans for staged + unstaged + untracked
  changes vs HEAD, or explicit paths via `npm run test:related -- <files...>`;
  `scripts/test-related.mjs` maps unit-testable source/test files through a fast
  static dependency + source-text graph to explicit unit test file paths for
  `vitest run --project unit`, never plans PTY or Playwright specs, and exits 0
  without invoking Vitest when no unit-testable files or related tests exist)
  or explicit targeted runs such as
  `vitest run --project unit <test-file...>` from uppercase
  `C:\my-projects\stoa`. Never use `vitest related` (rebuilds the full SSR
  module graph, misses `fs.readFileSync` source-text tests, and treats
  `test/setup.ts`/`package.json` as forceRerunTriggers for the whole suite). **Never trigger unrelated unit, PTY, or Playwright tests
  for a local commit** — do not run `npm test` (or `npm run test:unit`/`test:pty`)
  unscoped, `vitest --changed`, or a bare unfiltered `vitest run`.
- Full `npm test` (unit + PTY projects) and `npm run build` belong in GitHub CI or
  when the user explicitly asks for full verification (for example before pushing
  or at the end of a manual-testing session), never automatically per small
  commit. Stop the local deployment before any explicitly requested Playwright or
  production build because they contend on `.next`, and restart it afterward.
- Keep formatting and lint clean on touched files:
  `npx prettier --check <files>` and `npx eslint <files>`. The pre-commit hook
  already runs the supply-chain surface guard, Prettier on staged files, and
  `tsc --noEmit` on every commit — do not demand a duplicate standalone full
  typecheck on top of pre-commit.
- **Playwright runs only narrow, directly covering specs.** Run only specific
  spec files (`npx playwright test <spec-file>`) that directly exercise the
  changed behavior or when touching `e2e/**`; never run broad Playwright suites
  as a local commit gate.
- The pre-commit hook runs the supply-chain surface guard, formats staged files,
  and runs `tsc --noEmit`. Re-pin pinned surfaces with
  `node scripts/guard-surfaces.mjs --update` and commit
  `security/surface-pins.json` in the same commit whenever a pinned surface
  changes.
- CI runs the unit and PTY suites on **ubuntu, macOS, and Windows**, typecheck and
  production build on Linux, plus `surface-guard`, `kb-gate`, `prettier-check`,
  and `secret-scan`. Documentation-only diffs (`docs/**`, `kb/**`, `README.md`,
  `AGENTS.md`, `CLAUDE.md`, `kb.config.json`) keep required OS check names without
  running install, typecheck, tests, or build. PTY retries in CI happen only on
  native process crash signatures; deterministic failures fail immediately.
- Never claim a check or test passed unless you ran it on the final diff and saw
  it pass. State plainly what you did and did not run.
- **Independent read-only review is not required per small commit.** Run one
  independent read-only review agent only for large or risky changes (touching
  auth, server, PTY, schema, or supply-chain guard surfaces) or when the user
  asks. When used, that reviewer must not edit files and reviews the complete
  diff through four lenses: **correctness/security**,
  **conventions/cross-platform**, **simplicity/UX**, and **adversarial** (edge
  cases, races, hostile input, failure modes). Fix blocker and major findings.

- Conventional commits; end commit messages with the project's `Co-Authored-By`
  trailer. Do not push, open PRs, or merge unless explicitly asked. Never use
  `--no-verify` to bypass hooks. Never point tests at live or historical database
  files (keep unisolated DB paths out of every test run).

## Cross-platform and structured-argv rules

Cross-platform regressions are the #1 source of bugs.

- Never assume POSIX. Use `lib/platform.ts` helpers: `isWindows`, `homeDir()`,
  `stoaHomeDir()`, `tmpDir()`, `expandHome()`, `resolveBinary()`, `isPortInUse()`,
  `defaultInteractiveShell()`, `baseName()`, `claudeProjectDirName()`.
- Never read `process.env.HOME` (unset on Windows), hardcode `/tmp`, `/bin`, or
  `/bin/bash`, or split paths on `"/"`. Use `node:path` and `node:os`.
- Do not shell out to `lsof`, `which`, `sed`, `head`, `grep`, `rm -rf`, or similar
  POSIX tools. Use Node APIs or cross-platform helpers (`killTreeArgs()` for
  process-tree termination via `killTreeArgs()`, which returns `taskkill` argv on
  Windows and `null` where POSIX callers signal the process group).
- **No shell-string `exec` with pipes or redirections.** Run external programs
  with `execFile`/`execFileSync` or `spawn` and an **argv array**, `shell: false`,
  bounded timeouts and output buffers, and `windowsHide` for short-lived Windows
  child processes. Resolve binaries with `resolveBinary()` — npm CLIs are `.cmd`
  shims on Windows and bare names fail under `execFile`. Do parsing in JS.
- Treat user strings as data, never flags or shell syntax. Put `--` option
  terminators before user-controlled pathspecs, queries, and revisions where the
  tool supports them, reject option-shaped refs (leading `-`) that cannot be
  disambiguated, and reject NUL bytes in paths and arguments. Return structured
  errors on non-zero exits; never report success when a child command failed.
- `buildAgentArgs` returns clean, unquoted argv tokens for direct shell-less
  spawn. Never shell-quote those tokens in callers; the tmux backend quotes clean
  tokens at its own boundary. `SessionBackend` callers pass RAW input strings and
  never pre-escape them.
- **Client components must not import server-only modules.** `lib/platform.ts`,
  Git runners, `fs`, `child_process`, and `better-sqlite3` belong on the server.
  Browser path display uses `lib/path-display.ts`. Shared wire contracts imported
  by client code must be pure TypeScript with no Node builtins.

## Session, terminal, and PTY architecture

- **All session and terminal operations go through `getSessionBackend()`** (the
  `SessionBackend` interface in `lib/session-backend/types.ts`, factory in
  `lib/session-backend/index.ts`). Never invoke `tmux` or `node-pty` directly in
  routes, components, or other libraries.
- Backend selection: **tmux on macOS/Linux, native `pty` on Windows**; explicit
  `STOA_BACKEND=tmux|pty` wins. Never require WSL or tmux on Windows. Keep the
  tmux path behavior-locked by `test/tmux-backend.test.ts`.
- **`PtyTransport` is the seam for where a PTY lives**:
  `LocalTransport` (Tier 1, in-process registry) and `HostTransport` (Tier 2,
  out-of-process PTY host daemon over IPC). `getPtyTransport()` must be shared by
  `PtyBackend` and the `server.ts` WebSocket handler so both attach to the same
  transport — no split brain and no duplicate socket handlers.
- Tier 2 is default-on for the `pty` backend (`STOA_PTY_HOST=0|false|off` opts out
  to Tier 1). `server.ts` probes the daemon once before listening and falls back
  for the whole process to Tier 1 if unreachable. Adding a new remote PTY means
  writing a `PtyTransport`, not a second backend or WebSocket protocol.
- **PTY color environment:** `buildEnv(spec.env)` in
  `lib/session-backend/pty/registry.ts` builds the child env for both Tier 1 and
  Tier 2 PTYs (the host daemon calls the same `spawnSession`). It strips
  inherited `NO_COLOR` (case-insensitive) — which a wrapper/CI/agent shell often
  sets for the server's console and which otherwise makes Claude Code, Hermes,
  and other TUIs emit monochrome output — replaces missing, empty, or `dumb`
  `TERM` with `xterm-256color` (matching `pty.spawn`'s `name`), and defaults
  unset/empty `COLORTERM` to `truecolor`. It never sets `FORCE_COLOR` or changes
  terminal themes, and explicit per-spawn `spec.env` entries are overlaid last
  so they still win.
- **Status detection reads the RENDERED screen** (`capture()` from the headless
  VT emulator on the PTY path, or `tmux capture-pane` on tmux), never the raw
  output byte stream. Spinners and status lines overwrite cells in place.
- Interactive `initialPrompt` on providers with `initialPromptFlag` goes in
  first-launch argv only; providers without `initialPromptFlag` and all task
  prompts deliver through the process-wide in-memory prompt queue at an
  **idle terminal boundary** (explicit `idle` status, `prompt == null` with no
  open permission/trust prompt, and no rate-limit state). Never paste over open
  prompts or send Enter to force delivery into a running or prompted terminal.
  Submission pastes via `pasteText(..., { enter: true })` (one bracketed-paste +
  CR write on PTY, buffer paste + `Enter` on tmux), sets the once-per-idle
  guard before pasting, and dequeues only after paste resolves (`expectedText`
  match; failed paste re-arms the guard).
- **Attach streaming is coherent and gap-free:** an attach sends the reset/snapshot
  and buffered bytes followed by live output exactly once, overlapping attaches
  elect one winner and detach the loser's handle, and socket disconnect detaches
  viewers without killing a live session. Size with multi-viewer minimum-size
  policy and dedupe unchanged/invalid resize frames before sending SIGWINCH. Backlog
  buffers stay bounded (4 MiB cap): overflow closes that client socket fail-closed
  (no partial tail or fabricated exit) and recovers via a fresh snapshot attach.
  Deliver process exit once and block input to an exited PTY until a fresh spawn.

### Split panes and tabs invariants

- Layout is a binary split tree capped at `MAX_PANES` (4). Each leaf pane has its
  own `tabs`, `activeTabId`, and focused session — splitting, closing an inactive
  tab, or switching focus in one pane must never clobber another pane's tabs.
- Never close the last pane: `closePane` on the last pane is refused and leaves
  state unchanged, redistributing sizes and collapsing nested one-child splits
  only when a non-last pane closes. `canSplit` is false on phone viewports or at
  `MAX_PANES` (4) and `canClose` is false on phone viewports or with one pane,
  even if a desktop multi-pane layout is persisted.
- Every pane keeps at least one tab, but a pane's last tab is NOT refused when it
  holds a view or session: `closeTab` on a lone view tab or attached session
  terminal tab swaps in a fresh blank command-line terminal tab (dropping that
  tab's `sessionId`/`attachedTmux` without killing the backend session), while
  `closeTab` on a lone already-blank command-line tab leaves state unchanged.
  The tab-bar Close tab `X` (`DesktopTabBar.tsx`) renders whenever `tabs.length >
1` or the tab is a view tab or has `sessionId`/`attachedTmux` — hidden only on
  a lone already-blank command-line tab.
- Detaching a deleted session or reconciling dead session ids clears only the
  matching tab's `sessionId`/`attachedTmux` binding — it does not delete neighbor
  tabs. Keep persisted pane/tab parsing resilient against malformed trees, duplicate
  pane/tab ids, or out-of-range active tab ids (salvage valid subtrees, repair ids,
  and normalize to a valid state without crashing or dropping live session bindings).

### Terminal input, copy/paste, and Android IME invariants

These are hard product requirements with regression and acceptance tests:

- Preserve selection copy (`Ctrl/Cmd+C` copy behavior where configured and
  toolbar copy), clipboard paste with a manual modal fallback when the Clipboard
  API is unavailable, and **xterm bracketed paste** (`term.paste`) for multi-line
  or external text so TUI apps receive one paste block rather than typed lines.
- Native paste events and simulated browser paste insertions must not both fire
  for one user paste; toolbar paste routes once through bracketed paste. Never
  let an image paste also emit its text payload a second time.
- Preserve the Android soft-keyboard normalizer
  (`components/Terminal/hooks/mobile-enter.ts`) on xterm's helper textarea:
  - Never commit preedit text or send `\r` mid-composition.
  - IME Enter during composition defers until commit and produces committed
    text followed by exactly one CR (`\r`), never LF; Enter after composition
    produces an immediate CR. Two genuine Enter presses are two CRs — never
    deduplicate Enters by a wall-clock cooldown.
  - Never fight xterm's deferred composition flush timer or send a synchronous
    CR that races it. Strip only the IME's trailing newline from a commit and
    route multi-line commits through bracketed paste.
  - Handle non-cancelable `beforeinput` events without double-sending paired
    `input` events, and reconcile implicit composition termination (blur,
    external paste, keydown without `compositionend`).
- Crossing the mobile breakpoint (768px) or toggling mobile input settings must
  reuse one xterm instance and one WebSocket with no stacked `beforeinput` or
  composition listeners. Preserve touch scrolling and reconnect snapshots.

## Product invariants

### Projects and the cwd invariant

- **A project is a folder** used for grouping and containment, not a prerequisite
  creation ceremony. With Automatic project choice, `ensureProjectForDirectory`
  files a session under the **deepest containing registered project** (by path
  segment boundaries, never string-prefix match — `site` is not a parent of
  `site-admin`) or registers the requested existing folder itself. Folder keys
  fold separators and drive-letter case on Windows while keeping POSIX case
  significant.
- **Filing never changes cwd.** A session's `working_directory` is the exact
  canonical directory the caller asked for (or its explicitly created/attached
  worktree path), never silently rewritten to a project root or ancestor. For a
  project-bound non-worktree session the directory must be inside the project's
  canonical root.
- Automatic registration is narrow: only an unscoped agent create in an existing,
  registrable folder. Never auto-register plain shell terminals, nonexistent
  paths or regular files, home-directory roots, volume/drive/UNC roots, Stoa's
  own state/worktree tree (`STOA_HOME` / `~/.stoa`), or existing-worktree
  attaches. Project-less sessions stay honestly unfiled (`project_id IS NULL`,
  shown under **Unfiled sessions**) — never a placeholder project row or sentinel
  project id.
- Containment is decided with canonical realpath checks (resolving symlinks and
  Windows junctions), never raw string-prefix comparison. A requested cwd must
  exist and be a directory; traversal or link escapes are refused.
- Removing a project removes grouping only: its sessions and source folders stay
  on disk/in the database, sessions become Unfiled, and worktrees are not deleted
  as a side effect of removing the grouping.

### Worktree-backed sessions (fail-closed)

- Worktree-backed sessions run on their own branch in their own Git worktree and
  the session spawns with that worktree as its cwd. Attach mode validates through
  Git that the path is a live registered worktree belonging to the expected
  repository. External linked worktrees attached from outside Stoa record as
  `owned = 0` and are never removed by worktree reclaim (`409`). Only Stoa-owned
  records (`owned = 1` inside the server worktrees root `~/.stoa/worktrees`)
  qualify for removal.
- **Fail closed, never fall back.** If a worktree is requested or required and
  creation, branch/base resolution, ownership validation, or post-creation
  binding fails, session creation fails with a clear error and cleans up partial
  owned state where safe. **Never fall back to running in the source checkout or
  an unverified directory.** Do not persist a runnable session row pointing at a
  different directory than the worktree it claims.
- Reclaim worktrees only when Stoa owns them (`owned = 1`), with all removal
  prechecks passing (dirty/untracked/ignored, links, nested repos, unmerged HEAD,
  lock/main checks, non-force `git worktree remove`) and explicit confirmation.
  By default removal refuses (`409`) while any session references the worktree
  (via `worktree_id` or `worktree_path`/`working_directory`/`current_directory`
  equal to or inside it). An attached Stoa-owned worktree CAN be removed only
  with explicit `deleteSessions: true` (the confirmed Worktrees dialog lists
  every referencing session): run read-only `precheckWorktreeRemoval` BEFORE
  touching any session so unsafe worktrees refuse with sessions intact, then
  stop and permanently delete each referencing session via the shared
  session-deletion claim → backend kill → tombstone commit flow (clearing its
  prompt queue), then `deleteWorktree` revalidates safety and a final
  zero-session occupancy fence right before non-force `git worktree remove`.
  Partial failures report honestly what was already deleted and never remove the
  worktree after an incomplete session cleanup. Plain session deletion and
  project deletion never delete worktrees. Never delete a source checkout, an
  external `owned = 0` worktree, the main checkout, or the worktrees root.

### Focused Git, Search, and lazy Files

- **Git** is worktree-aware and scoped to the selected session/repository path.
  A linked worktree has its own index, working tree, branch, and HEAD: status,
  diffs, stage/unstage, discard, commit, and history operate on that checkout
  only and never leak main-checkout changes into it. Surface base-checkout drift
  as information without mixing its files into the worktree's lists. Run Git
  through the structured `execFile` seam (`runGit` / `lib/git-status.ts`), parse
  porcelain output safely (including spaces/non-ASCII/newlines in paths), reject
  option-shaped refs, and require authorized scopes and sandboxed roots on
  routes. Destructive operations such as discard must be explicit.
- **Search** is deterministic filename/path and content search scoped to an
  authorized root — never a model chat. Content search uses bundled
  `@vscode/ripgrep` with bounded results and `buildSearchArgs` (which places `--`
  before the query). Validate that requested roots and opened results stay inside
  the caller's allowed roots after realpath resolution, including symlink/junction
  targets and `workspace` vs `workspace-sibling` prefix traps.
- **Files** loads the tree **lazily**: default directory reads return direct
  children only with no preloaded `children` arrays; expanding a directory
  fetches that level. Keep exclusions minimal (dependency/VCS mega-directories
  such as `node_modules`, `.git`, and virtualenv dirs) so dotfiles, `.env` files,
  and build artifacts remain visible. File reads report binary or oversized
  content honestly instead of returning garbled or unbounded data. Reads and
  text writes/creates enforce auth scopes and canonical realpath containment for
  both existing files and new-file write targets.

### Durable Tasks

- Tasks have **exactly two action kinds**:
  - `queue_prompt`: enqueue a prompt for an **existing session** whose DB
    `status !== "dead"` (one `enqueuePrompt` per committed occurrence execution
    into the transient in-memory queue; `delivered` means queue acceptance, not
    terminal delivery or agent success); and
  - `create_session`: persist a session in a registered project with provider,
    model, required `prompt` (trimmed non-blank ≤20,000 chars), and optional
    `name` field on the action (`createTaskSession` currently names the row
    `` `Task ${agentType}` ``). Persist `auto_approve = 0` and
    `approval_mode = 'prompt'` with `task_occurrence_id` provenance — enforced
    on the server **and by `BEFORE INSERT`/`BEFORE UPDATE` SQLite triggers**
    (`trg_sessions_task_approval_insert`/`_update`, not a table `CHECK`) on any
    row with non-null `task_occurrence_id`. The prompt is queued **exactly once
    to that new session** via `enqueuePromptIdempotent(session.id, prompt,
occurrenceId)` into the idle prompt queue — **never via a launch prompt
    flag or launch argv**. Never accept or infer a client flag, profile, or
    settings value that turns bypass on for a task-created session.

  Do not add other action kinds or aliases.

- Schedules have **exactly four rule kinds**: `once`, `interval`, `daily`, and
  `weekly`, with IANA timezones for wall-clock daily/weekly rules. Compute next
  instants with the pure rule helpers (`lib/schedule-rules.ts`), never host-local
  ad-hoc offsets.
- Lifecycle controls are **pause, resume, run now, and delete**, plus immutable
  **occurrence history**. Pause stops future timer fires and never kills a
  running session or in-flight turn. Resume re-arms future cadence without
  replaying a backlog. Run now creates a manual occurrence without changing
  `enabled` or the cadence and refuses overlap with an active occurrence of the
  same task. Delete removes the task and its occurrence history permanently.
- Tasks fire only while the Stoa server process is running. At most one active
  (`dispatching`) occurrence per task runs at a time (partial unique index);
  overlapping timer instants are recorded as `skipped_overlap` rather than
  stacked. `task_occurrences` has no `kind` column (wire `kind` comes from
  joining `tasks.target_kind`) and `session_id` is a soft link (no FK cascade);
  explicit task delete removes its occurrences. Each occurrence records
  version, status, timestamps, resulting session id (when known), failure
  code, and a bounded `error_summary` (`≤200` chars, never a full prompt body
  or secrets). `POST /api/tasks` preflights target availability even when
  `enabled: false` (`404 TARGET_UNAVAILABLE`); timer fires on a missing target
  disable the task without writing a new `dispatching` row.
- **Conservative recovery runs at startup before new fires.** Reconcile leftover
  `dispatching` occurrences by the task's action kind: an unfinished
  `queue_prompt` becomes `interrupted` (`failureCode: "INTERRUPTED"`, prompt
  queue is transient — never blindly re-sent), and an `create_session` without
  proven `sessions.task_occurrence_id` provenance is marked `failed`
  (`RECOVERY_BLOCKED`) **and pauses the task (`enabled = 0`) for human
  inspection**. Proven `create_session` provenance links `session_id` and marks
  `delivered` without re-creating or re-enqueuing the prompt. Settlement is CAS
  on `status = 'dispatching'`, so failed/interrupted occurrences are never
  auto-retried. Missed downtime instants follow `skip` (default: one bounded
  `missed` record, jump to the next future instant) or bounded `catchup_once`
  (latest missed instant only, at most 15 minutes old and within the 200-instant
  probe cap, older ones coalesced into one `missed` record) — never an unbounded
  backlog replay.

## Security and auth boundaries

- Token auth is enabled by default. Loopback callers are trusted unless
  `STOA_REQUIRE_AUTH=1`; non-loopback callers must present a valid token (or
  explicit `STOA_TRUST_TAILSCALE=1` configuration). `STOA_AUTH=off` must never be
  used on a LAN. Keep `HttpOnly` cookie establishment, WebSocket Origin/CSWSH
  checks (always on, even with `STOA_AUTH=off` or trusted loopback), and admin-only
  scope on every HTTP and socket surface. There are no read-only/observer
  credentials and no `scope` column on `auth_tokens`. Do not expose the server to
  public networks.
- Secrets and API keys never go into logs, error summaries, or argv. FreeHand
  connection args pass environment variable NAMES (`--api-key-env`), never key
  values; Stoa does not read or store those key values.
- Opening a hostile repository with an agent can execute repo-local hooks or
  agent configuration. Treat untrusted checkouts as hostile and keep worktrees
  isolated.

## Supply-chain security surface pins

- `scripts/guard-surfaces.mjs` pins EOL-normalized SHA-256 hashes in
  `security/surface-pins.json` of every `package.json` script command and every
  file under `scripts/`, `.husky/`, `.github/`, `.claude/`, `.cursor/`, `.gemini/`,
  `.codex/`, `.agents/`, `security/`, and the root `surfaceFiles`
  (`.cursorrules`, `.windsurfrules`, `.mcp.json`, `.claude.json`, `.prettierrc`,
  `.prettierignore`). `AGENTS.md`, `CLAUDE.md`, and `SECURITY.md` are CODEOWNERS-owned
  but NOT byte-pinned by default. It also scans hook and MCP-server config files
  (`mcpAllowlist` is empty by default), flags `.vscode/tasks.json` (hard violation
  when tracked; advisory warning only when untracked locally), oversized/obfuscated
  blobs, and symlinked surface directories, and runs alongside gitleaks
  `secret-scan` in CI.
- **Re-pin in the same commit whenever a pinned surface changes:**
  `node scripts/guard-surfaces.mjs --update`. Review the pin diff — a trojan plus
  a re-pin passes byte equality, so human CODEOWNERS review of `security/` and
  `scripts/` is the trust root. CI deliberately executes the guard code from the
  base branch so a PR cannot weaken the guard logic and pass its own check.
- `security/guard.config.json` is **optional and currently absent** in Stoa
  (absent → baked `DEFAULTS`). If present, it is fail-closed: it must be a
  **tracked** file (an untracked/gitignored config is ignored and hard-fails as a
  violation), coverage lists are unioned with defaults (`maxFileBytes` can only
  decrease), `skipDirs` and `oversizeAllowlist` are fixed to defaults (not
  user-widenable), and `mcpAllowlist` additions must pass `safeAllowEntry`
  validation. Never disarm the guard to land a change.
- Hook entries or non-allowlisted server entries in agent configuration files
  hard-fail even when untracked or gitignored — do not create local hook configs
  to work around them.

## Adding an agent provider

Keep every existing provider and plain shell working when adding or changing one.

1. **Discover the CLI from `<cli> --help`** — never guess flags. Verify whether a
   flag belongs to the interactive bare TUI or only to a one-shot subcommand, and
   whether a positional argument is a directory rather than a prompt. Confirm
   the exact binary name on every OS (`prime-agent`, not `prime`).
   **Stoa NEVER auto-installs missing agent CLIs.** Binary resolution uses
   `resolveBinary()` (`resolveSpawnCommand` unwraps npm `.cmd` shims on Windows
   or refuses unsupported shims rather than spawning a shell), and a missing
   executable surfaces `Agent CLI "<binary>" was not found — install it or add
it to PATH` (`spawnSession` in `lib/session-backend/pty/registry.ts`) instead
   of installing anything or falling back to a shell/other binary.
2. Wire it in `lib/providers/registry.ts` (`PROVIDER_IDS` and `PROVIDERS`, which
   also drive `getProvider` and `buildAgentArgs` in `lib/providers.ts`) and in
   `components/NewSessionDialog/NewSessionDialog.types.ts` (`AGENT_OPTIONS`).
   Plain shells stay on `shell` with `defaultInteractiveShell()` and no model,
   auto-approve, or prompt flags.
3. Add the agent id to the scheduled-task **`create_session` agent allowlist**
   (`SESSION_AGENT_IDS` or the focused task-target validator that owns it).
   Keep `shell` out of agent-target lists unless task creation of plain shells
   is explicitly implemented and auto-approve semantics are defined for it.
   Verify how prompts are delivered: task `create_session` prompts are always
   enqueued once via `enqueuePromptIdempotent` keyed by `occurrenceId` (never a
   launch prompt flag); interactive `initialPrompt` uses `initialPromptFlag`
   when supported, otherwise the idle-boundary prompt queue.
4. **Models and argv:**
   - `buildAgentArgs` emits clean tokens with no shell quoting. Wire only flags
     verified on the interactive command, and set `autoApproveFlag` only when the
     CLI genuinely has a full permission-bypass flag for that TUI (otherwise
     leave it unset so the UI disables Auto-approve).
   - Static-catalog agents constrain model values through `lib/model-catalog.ts`
     and `isSafeModel`. Free-text/dynamic-model providers join
     `FREE_TEXT_MODEL_AGENTS` in `lib/model-catalog.ts` and fall back to their
     Stoa default for foreign static models (`resolveModelForAgent`). A blank
     model resolves to `DEFAULT_MODEL_BY_AGENT` when defined (`claude` `sonnet`,
     `hermes` `zai:glm-5.4` via `HERMES_DEFAULT_MODEL_TOKEN`, `prime`
     `kimi-coding/k3.1-pro`) and otherwise to empty (`null` stored → no model
     flag for Codex, Kilo, Kimi, Qwen, FreeHand; FreeHand blank uses its active
     connection). `isSafeModel` is a character allowlist with no trailing `:` —
     leading `-` is rejected separately at write boundaries (`resolveStoredModel`).
     Validate non-empty free-text models with `isSafeModel` and leading-`-`
     checks at write boundaries.
   - **Hermes provider + model:** `modelFlag` is `-m` and `providerFlag` is
     `--provider`. New Session (`HermesModelSelector.tsx`) shows two dropdowns —
     Provider and Model — curated by `HERMES_PROVIDER_OPTIONS` in
     `lib/providers/hermes.ts` (Z.AI `zai` default with GLM 5.4 `glm-5.4`, plus
     Kimi/Moonshot, Anthropic, OpenAI Codex, OpenRouter, Nous Portal, DeepSeek).
     The form stores `<providerId>:<model>` (default `zai:glm-5.4`); `hermes`
     stays in `FREE_TEXT_MODEL_AGENTS` so API/schedules may pass free-text tokens
     while New Session renders the dropdowns. In `buildAgentArgs`,
     `resolveHermesLaunch` splits only an exact known provider id before the
     FIRST colon (non-empty model part not starting with `-`) and emits
     `--provider <provider> -m <model>`; tokens without a known provider prefix
     (e.g. legacy `kimi-k3` or `anthropic/x`) emit `-m <model>` with no
     `--provider`. Model tokens are passed on resume too (Hermes
     `restoresModelOnResume` is unset).
   - **FreeHand routing:** FreeHand sets `modelFlag: "--model"` and maps
     connection prefixes (`kimi:`, `glm:`, `ali:`, and legacy bare `glm-*`) via
     `resolveFreehandLaunch` to `--provider`/`--api-base`/`--api-key-env` args
     plus the stripped model token (empty model omits `--model`). New Session
     offers `FREEHAND_MODEL_SUGGESTIONS` datalist hints with free text allowed.
   - A CLI with **no launch model flag** (OpenCode's main TUI switches with
     `/models`) leaves `modelFlag` unset and `picksModelInSession()` hides Stoa's
     model field and records no model.
   - If `--resume` restores the CLI's own model (`restoresModelOnResume`), omit
     `--model` on resume so Stoa does not override the session's real model.
5. **Test coverage:** add/extend `test/providers.test.ts` (its integrity sweep
   checks registry and picker completeness), `buildAgentArgs` unit tests for
   model/resume/auto-approve/prompt token shapes, and `isSafeModel`/catalog tests
   for the model behavior. Never pass secrets or raw user shell strings into
   argv.

## Testing conventions

- **New functionality ships with tests, and bug fixes add a regression test**
  that fails before the fix. This includes backends, transports, providers,
  prompt queueing, schedules and recovery, Git/argv builders, worktrees, sandbox
  containment, platform helpers, and terminal input handling. Purely visual
  styling is exempt where a unit test adds no signal.
- Keep pure, mocked, and jsdom tests in the parallel **`unit`** Vitest project.
  Put ONLY real-`node-pty` integration files in `PTY_TESTS`
  (`vitest.config.ts`), which runs in the `pty` project with
  `fileParallelism: false` so ConPTY never runs two files concurrently. Targeted
  runs: `npm run test:unit -- <file>` and `npm run test:pty -- <file>` (or
  `npx vitest run --project unit <file>`).
- `test/setup.ts` pins a unique temporary `DB_PATH` per test process. **Never
  point tests at a live Stoa database** (including `./stoa-clean.db` in the repo root).
  Close every `better-sqlite3` handle, share schema setup only with explicit
  per-test table cleanup, and close file handles before recursive cleanup on
  Windows. Remove temp directories in `afterEach`/`afterAll` with bounded retries
  for Windows handle release lag.
- Tests must pass on **Windows, macOS, and Linux without real `tmux` or agent
  binaries**:
  - Command and argv construction: unit-test pure builders or mock
    `child_process` (e.g. `test/tmux-backend.test.ts`). For Git containment and
    per-worktree behavior, prefer real `git` in fresh temp repos with an isolated
    `core.hooksPath` pointing at an empty directory so host hooks never run.
  - PTY round trips: spawn `node` with an inline script
    (see `test/pty-backend.test.ts`), never an installed agent CLI.
  - Ports: bind a real `node:net` server on an ephemeral port.
  - Android IME and terminal paste tests: use real xterm via `createTerminal`
    (with renderer loading stubbed and a fake WebSocket) rather than re-implementing
    xterm's composition timers by hand.
- Daemon tests must isolate their IPC endpoint with a unique
  `STOA_PTY_HOST_NAME` (and isolated temp state dirs) so parallel test files and
  a developer's running Stoa instance never share a pipe/socket.
- Pin exact contracts that silently regress: provider and Git argv arrays, `--`
  placement, option-shaped ref rejection, rendered-screen status parsing, tmux
  command strings, cwd preservation after project grouping, fail-closed
  worktree errors (asserting zero source-checkout spawns), task action kind and
  auto-approve-off enforcement, recovery statuses/pause behavior, and accessible
  names/`aria-expanded`/keyboard focus behavior in nav and split-pane controls.
