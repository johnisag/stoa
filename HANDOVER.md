# Stoa clean-slate rewrite — session handover

Date: 2026-12-27

## Purpose

Continuation point for the clean-slate rewrite of Stoa into a focused development
cockpit. Not a compatibility refactor: no external consumers, legacy aliases,
importers, orchestration branches, or migrations from the historical database.
The historical `stoa.db` is ignored, never imported, copied, or migrated.

The user requested frequent, focused commits on the branch. **No push has been
performed.** Do not push without explicit approval.

## Branch and commits

Branch: `clean-slate-rewrite`. Working tree clean at `e9484af6`.

Commits created during this session, oldest first (the rewrite checkpoint and
earlier documentation commits are in `git log` before these):

1. `a4eac8e1` — remove multi-repo workspace discovery from the git check route
2. `24774725` — share the pty registry across duplicate module instances
3. `0394437e` — remove verified orphan modules from the deleted products
4. `f8c46055` — delete the empty fleet-nav descriptor module
5. `590fa3b5` — prune dead code from retained modules
6. `fb33c0af` — drop comments naming modules that no longer exist
7. `dc51db98` — correct acceptance scenarios that contradicted the source
8. `074e847c` — share the `/ws/events` broadcaster across duplicate module instances
9. `f551a9dd` — keep the prompt-bearing launch script private and unpredictable
10. `971ad1a3` — correct comments that named deleted modules or false callers
11. `7b540194` — document the local-vs-CI PTY retry difference and CI skip list
12. `e9484af6` — resolve all 10 npm audit advisories without weakening overrides

## What this session completed

### Multi-repo Git and orphan removal (priorities 1)

- `POST /api/git/check` no longer scans sibling repositories or returns
  `subRepos`; `lib/repo-scan.ts` and its test are gone.
- Every orphan cluster from the prior audit was re-verified by import search
  (alias and relative forms) before deletion: watchdog, auto-compact,
  compact-memory, workflows-view-state, telemetry/otel, web-fetch,
  process-tree, listening-ports, rate-limit-window(+source), transcript-cache,
  context-window, sqlite-time, and their dedicated tests. Zero dangling
  references remain anywhere in the tree.
- `components/nav/fleet-nav.tsx` deleted; its two nav assertions could only pass
  vacuously over an empty array and were removed. Retained navigation tests kept.
- Retained-code prunes: `lib/summarize.ts` keeps only `extractTranscriptEntries`
  (its one production consumer is `lib/output-search.ts`); GitDrawer's ignored
  multi-repo props, `SessionStatus` verify fields, `DevServerSkeleton`, and the
  dead `isWorkspace` branch are gone. `SessionBackend.getPid` was KEPT
  deliberately: removing it would leave a dead op in the Tier 2 host protocol.
- The windowsHide guard's call-site floor was an incidental count, not an
  invariant; it now asserts the scan found anything at all. The real invariant
  (`violations` empty) is unchanged.

### Tier 1 PTY registry split-brain (priority 2) — reproduced and fixed

`server.ts` runs through tsx while Next compiles `app/api/**` into its own module
graph, so each side loaded its own copy of `lib/session-backend/pty/registry.ts`.
A module-level Map was therefore two Maps: a PTY spawned by the terminal
WebSocket attach was invisible to `POST /api/sessions/[id]/read`, which answered
`400 "Session is not running"` for a live session.

Fix: the Map lives on `globalThis` (pattern: `lib/prompt-queue.ts`). No new
service or protocol was introduced. The Tier 2 daemon is a separate process and
keeps its own registry, bridged over IPC as before.

Verified three ways: `test/pty-registry-split-brain.test.ts` (5 of 6 assertions
fail against the pre-fix module), and a real isolated deployment where the
pre-fix build returned 400 while the shell was demonstrably alive and the fixed
build returns the canary the shell printed.

### Second instance of the same defect: `/ws/events` (found by inspection)

`lib/server-events.ts` kept its broadcaster module-local: `server.ts` registered
it in its graph, the task routes broadcast from theirs, so every API-driven
`task_changed` was silently dropped and the Tasks view fell back to polling.
Same `globalThis` fix, `test/server-events-shared.test.ts` (4/4 fail pre-fix),
and observed before/after on the deployed app.

### docs/acceptance.md (priority 3)

A source-accuracy pass corrected 18 scenario claims that contradicted the
implementation (tombstone table name, spawn-on-attach vs spawn-on-POST, external
worktree attach rules, discard restoring from the index, pause wire-vs-DB
`nextRunAt`, Worktrees living in the Settings & tools menu, the closed mobile
drawer being an always-present inert dialog, the `npm test` PTY retry). Every
box remains `- [ ]` and no pass claim was added — the file is a specification,
and its final sign-off rule still requires each box to be run by a real command
on the final diff.

### Playwright timeouts (priority 4) — investigated, not reproduced

The handover's central rerun had API tests pass while every UI test timed out at
~66s. On the current tree the full suite ran green three times (2.2m, 2.3m,
2.2m; 22 passed / 22 intentionally skipped / 0 failed). Investigation results:

- Cold page load measured 0.98s and every client chunk ~5ms, so dev compile is
  not the bottleneck.
- With the default port occupied by an unrelated server, Playwright fails
  immediately ("already used") rather than silently testing a foreign server,
  which rules out the most likely way to get the API-pass/UI-timeout signature.
- No product defect reproduces the timeouts. The most consistent remaining
  explanation is a transient wedged dev-server/compile state during that rerun.

Caution for future runs: never start the harness while another server holds
`STOA_E2E_PORT`, and treat a run that shows API-pass/UI-timeout as evidence the
browser is not talking to the tree under test.

Reproduced separately (it does not explain the earlier run, since an occupied
port fails loudly): **two dev servers for the same project cannot coexist.**
While a manually started acceptance deployment held the repo's `.next` dev lock,
`npm run test:e2e` failed with only `Error: Process from config.webServer was not
able to start. Exit code: 1`, and the server's own reason (`DEBUG=pw:webserver`)
was `Another next dev server is already running`. Stop any other `tsx server.ts`
for this project before running the harness — the config swallows the child's
output, so the real cause is invisible without that debug channel.

### Local deployment and app test (priority 5)

Deployed with fully isolated state (throwaway runtime root in the system temp
dir holding `DB_PATH`, `STOA_HOME`, `HOME`, `USERPROFILE`, a unique
`STOA_PTY_HOST_NAME`, isolated Git config/hooks; `STOA_AUTH=off` on loopback
only; `STOA_PTY_HOST=0` Tier 1). The developer's historical `stoa.db` was never
touched. URL: `http://127.0.0.1:3210` (left running; stop it by killing the
`tsx server.ts` process, or start your own with the same env pattern).

One env var matters for manual acceptance: `CLAUDE_CONFIG_DIR`. The settings-file
selector, its masked preview, and the launch-time presence check all resolve
`$CLAUDE_CONFIG_DIR` or `~/.claude` via `homeDir()` (`lib/claude-settings.ts`), and
`lib/worktrees.ts` derives the worktrees root from the same `homeDir()`. Redirecting
`HOME`/`USERPROFILE` for isolation therefore also hides the user's real Claude
settings, while leaving `HOME` real would share the worktrees root with a live
instance. Set `CLAUDE_CONFIG_DIR` to the real config dir to test that feature
under isolation; without it the selector correctly lists the isolated home's
(empty) `.claude`.

Verified against that deployment:

- A 15-check probe: honest `400` before attach, WS attach spawning a real PTY,
  the read route returning the exact canary the shell printed, a second viewer
  repainting the same session, `task_changed` delivery on `/ws/events`, clean
  task and session deletion, and `404` after delete. 15/15 passed.
- A real Chromium smoke test: the six destinations render in order, all six
  views open, the New session dialog opens and closes on Escape, zero page or
  console errors.

### Dependency vulnerabilities (priority 6)

`npm audit` went from 10 (2 critical, 2 high, 6 moderate) to **0**. A standard
non-force `npm audit fix` cleared both criticals (cross-spawn Windows command
injection, vite dev-server RCE), both highs (ws unbounded-pong DoS, parse5
surrogate DoS) and four moderates, all within declared ranges; no dependency
range in `package.json` changed. The remaining semver ReDoS had no in-range fix
because `@serwist/turbopack` pins semver to exactly `7.8.5`; one scoped override
(`"@serwist/turbopack": { "semver": "^7.8.6" }`) closes it without touching the
major-6 semver used elsewhere. Serwist is retained: `app/sw.ts`, the
`SerwistProvider`, and `next.config.ts` all use it.

### Independent final review (priority 6)

One read-only correctness/security/cross-platform/simplicity review over the
slices and the retained product. **No blocker-severity findings.** It verified
the product contract end to end (seven tables, hash-only admin tokens,
task-created sessions pinned to `auto_approve = 0`/`approval_mode = 'prompt'`,
conservative recovery, fail-closed worktree removal with canary preservation,
six destinations, bounded backpressure, realpath containment).

Its one major finding was fixed: `lib/banner.ts` wrote the tmux init script —
which embeds the launch argv including the initial prompt — to shared tmp as
`stoa-init-<Date.now()>.sh` with mode `0755` and never removed it (same-millisecond
collision could make one session exec another's argv; prompts stayed
world-readable; the guessable name allowed a symlink redirect). Each launch now
gets an `mkdtemp` `0700` directory with a `0600` script that deletes itself and
its directory before exec; three new assertions fail against the old code.

Minors/nits deliberately left unfixed (pre-existing, product decisions, or
test-churn for a non-exploitable path), recorded for the next session:

- ripgrep exit 2 (e.g. an unclosed `[`) returns `200 {count:0}` instead of an
  error (`lib/code-search.ts:245-247`).
- `maxResults` maps to ripgrep `--max-count` per file, so a single file with many
  hits under-reports the global cap (`lib/code-search.ts:124`).
- `browse=true` also relaxes the Stoa authority-store guard, listing
  `$STOA_HOME` entry names (contents still refused; admin-only)
  (`app/api/files/route.ts:46-61`).
- A stale `${DB_PATH}.init-lock` after a hard kill has no liveness check, so the
  next start spins 15s and refuses; recovery requires deleting that file
  (`lib/db/index.ts:35-66`).
- `statusDetector` is module-local: no user-visible status defect (the display
  layer remaps it), but Hermes/Kimi session-name caches leak until process exit
  in the server graph (`lib/status-detector.ts:586`).
- `POST /api/files/content` has no own admin gate; authority comes from
  `server.ts` stamping every authenticated request, so a plain `next start`
  (unsupported) would leave the write ungated. The false comment claiming a
  per-method gate was corrected instead of changing behavior.

## Verification at this checkpoint (final tree, `e9484af6`)

All gates exit 0, run from uppercase `C:\my-projects\stoa`:

- `npm run typecheck`, `npm run lint`, `npx prettier --check .`,
  `node scripts/guard-surfaces.mjs`: clean.
- `npm test`: unit **235 files / 2,657 tests passed / 3 skipped**, then pty
  **7 files / 53 tests passed**.
- `npm run build`: clean (Turbopack filesystem-tracing warnings only).
- `npm run test:e2e`: **22 passed, 22 intentionally skipped, 0 failed** (desktop
  Chromium + Android-sized Chromium emulation).
- `npm audit`: **0 vulnerabilities**.
- Isolated deployment probe: **15/15**; Chromium UI smoke: **5/5**, zero console
  errors.

Pre-commit hooks ran on every commit; none were skipped.

## Remaining work for a future session

- Run and check off `docs/acceptance.md` boxes only with observed command output;
  the file's own sign-off rule forbids inherited claims.
- Decide the six open minors above (error surfacing for ripgrep failures, global
  vs per-file search caps, `browse=true` authority-store behavior, init-lock
  liveness, statusDetector sharing, files-content POST gate).
- Physical Android IME sign-off remains unclaimed: the emulation project is not
  a device.

## Windows/test cautions

- Always run Vitest with uppercase `C:\my-projects\stoa` as cwd; lowercase path
  casing duplicates module identity and fails suites with zero tests.
- Never run real agent binaries in unit tests; use injected fakes. Real PTY
  tests belong to the serialized pty project.
- Playwright uses isolated temporary state and port 3187 by default
  (`STOA_E2E_PORT` overrides). It must not reuse a developer server or database,
  and it refuses to start if the port is already occupied. It also cannot start
  while any other dev server for this project holds the shared `.next` lock;
  `DEBUG=pw:webserver` reveals that cause, which the harness otherwise hides.
- Worktree tests require real temporary Git repositories and must preserve
  canary files on every refused deletion.
- Do not clean temporary directories with broad prefix sweeps; remove only exact
  paths owned by the test/run.
