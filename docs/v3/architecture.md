# Stoa architecture

**Status:** Living architecture reference for current behavior.
**Last verified:** 2026-12-24.

Stoa runs as one Node/Next.js server (`server.ts`) serving HTTP under `/api`,
WebSockets under `/ws` (events and terminal), and one client page
(`app/page.tsx`), backed by SQLite via `better-sqlite3`. External MCP clients
connect to a separate MCP server process (`mcp/orchestration-server.ts`) that
bridges to HTTP. This file explains how the pieces fit together and which
invariants hold; HTTP schemas and error codes live in
[docs/api.md](../api.md), and cross-platform invariants in
[AGENTS.md](../../AGENTS.md).

## 1. Module boundaries and ownership

- **Routes vs services.** Route modules perform auth/transport validation and
  map domain errors to HTTP. Business rules and SQLite transactions live in
  shared services (`lib/projects.ts`, `lib/session-launch.ts`,
  `lib/command/create-session.ts`, `lib/saved-workflows.ts`,
  `lib/pipeline/start.ts`, `lib/schedule-service.ts`).
- **In-process vs MCP callers.** Server routes, scheduler dispatch, and the
  workflow executor call shared services directly in-process — never loopback
  HTTP self-calls and never forged trusted-localhost headers. The MCP process is
  a separate client: its tools bridge to HTTP routes via `apiCall` with server
  tokens, so normal route auth applies.
- **Client vs server imports.** Client components never import node builtins,
  `lib/platform.ts`, or database modules (browser path labels use
  `lib/path-display.ts`). Pure contract modules shared by client and server stay
  free of node builtins.

Canonical module areas:

- **Shell and navigation:** `app/page.tsx`, `lib/panes.ts`, `components/Pane/`,
  `components/views/view-meta.tsx`, `components/SessionList/SidebarTop.tsx`,
  `components/nav/settings-menu.ts`.
- **Projects and sessions:** `lib/projects.ts` (identity, canonical paths,
  auto-registration), `lib/project-folder.ts`, `lib/worktree-conflict.ts`
  (`normalizeCheckout`), `app/api/projects/`, `app/api/sessions/`, and
  `lib/api-security.ts` (`resolveSandboxedPath`, `tokenizeCommand`). Launch and
  settings-file logic: `lib/session-launch.ts`, `lib/providers.ts`
  (`buildAgentArgs`), `lib/settings-file.ts`, `lib/claude-settings.ts`.
- **Terminal backends:** `lib/session-backend/index.ts` (`getSessionBackend()`),
  `tmux-backend.ts`, `pty-backend.ts`, and `pty/` (`PtyTransport`,
  `LocalTransport`, `HostTransport`, container transport).
- **Workflows:** model/import in `lib/pipeline/builder-model.ts`, `engine.ts`,
  `spec-import.ts`, `spec-manifest.ts`, `generation-profiles.ts`; one-shot
  generation in `lib/command/generate-workflow.ts` and `lib/ask.ts` (`runAsk`);
  execution in `lib/pipeline/start.ts`, `executor.ts`, `default-deps.ts`,
  `worker-sessions.ts`, `run-store.ts`, and `lib/saved-workflows.ts`.
- **Scheduled Tasks:** `lib/schedule-service.ts`, `schedule-lifecycle.ts`
  (timer), `schedule-tick.ts`, `schedule-recovery.ts`, `schedule-progression.ts`,
  `schedule-targets.ts` (handler registry), `schedule-rules.ts` and
  `lib/scheduler.ts` (cadence math), `lib/prompt-queue.ts`, `lib/status-tick.ts`.
- **Orchestration and Fleet:** `lib/orchestration.ts` (worker spawn/messaging/
  termination), `mcp/orchestration-server.ts` and `orchestration-tools.ts`, plus
  the independent `lib/fleet/` and `lib/dispatch/` engines (their own budgets,
  consent, and merge rules; workflow runs and Tasks never run on Fleet).
- **Persistence:** `lib/db.ts`, `lib/db/schema.ts`, `lib/db/migrations.ts`,
  `lib/db/queries/`.

```text
Browser (app/page.tsx) ─► HTTP /api/* ─► shared services ─► SQLite (better-sqlite3)
MCP server (apiCall) ───► HTTP /api/* ──┘                       │
                                                                ▼
                                              SessionBackend (tmux / pty)
From specs ─► generate-workflow route ─► one runAsk child ─► BuilderDoc (nothing runs)
Start / task ─► POST /api/pipelines or task handler ─► startPipeline ─► executor.ts
                                                                      └─► workflow_worker
Timer / Run now ─► schedule-tick ─► target handler ─► prompt queue | create_session
```

## 2. Navigation and client state

- **One route, pane-tab views.** `app/page.tsx` hosts the workspace. Non-terminal
  destinations open as pane tabs typed by `ViewKind` (`lib/panes.ts`) with
  labels/icons in `VIEW_META`. Primary sidebar rows (**Tasks**, **Workflows**,
  **Runs**, **Projects**) and **Settings & tools** menu entries are disjoint
  (`NOT_IN_MENU`).
- **Sidebar session grouping.** Sessions group by `project_id`; rows with `NULL`
  (and not worker children) appear under **Unfiled sessions**. `IDLE_SESSION_CAP`
  (5) caps unpinned idle rows per project and per Unfiled group behind **Show N
  more**; pinned/active rows are always shown and expansion resets on reload.
- **Pane persistence.** Initial state is one blank terminal tab
  (`createInitialPaneState`). `loadPaneState` returns `null` on malformed
  localStorage (caller uses initial state). Non-terminal tabs always have
  `sessionId` and `attachedTmux` cleared, and a legacy `view: "ask"` tab is
  rewritten to a plain terminal tab. Live Wall and Agent Monitor mount only
  while visible to avoid background WebSocket/scan load.
- **Workflows tabs and view state.** Workflows shows **Build** (saved list and
  designer) and **Runs** (durable runs). `lib/workflows-view-state.ts` stores
  only `{ tab: "build" | "runs", openRunId }` per pane tab in localStorage;
  legacy sub-tab ids (`templates`, `custom`, `examples`) and corrupt JSON coerce
  to `build`, state clears on tab close, and storage failures never throw.
  Designer-open state is not persisted. Saved workflows load onto the canvas
  through a one-shot intake channel.

## 3. Folder-based projects and sessions

### Folder identity

A project's `working_directory` is stored canonicalized
(`canonicalFolderPath`: `expandHome` plus `realpathSync`, resolving the nearest
existing ancestor for a non-existent leaf). There is **no UNIQUE index** on that
string. Folder identity uses `projectFolderKey` (built on `normalizeCheckout`
with `homeDir()` and `isWindows`) so `~`, separator, trailing-slash, and Windows
drive-case spellings match the same project, with segment-aware containment
checks (`root === id` or `id.startsWith(root + "/")`) rather than raw string
prefixes. Unfiled sessions store `project_id = NULL` — there is no placeholder
project row.

### Auto-filing on session create

`POST /api/sessions` auto-files an agent session only when no explicit project
was chosen (blank, omitted, or legacy `"uncategorized"` `projectId` all normalize
to `null`), `agentType !== "shell"`, and it is not an attach to an existing
worktree:

1. Validate named `projectId` existence (400 if missing), model safety
   (`isSafeModel` before registration), and refuse forks from server-owned
   parents (409) before touching projects.
2. Compute `target = canonicalFolderPath(input cwd)` from caller input (never a
   fallback ancestor); if registrable, `ensureProjectForDirectory` runs in an
   immediate transaction (with in-lock re-checks) to adopt the deepest containing
   project or insert one named after the folder basename (clamped `default_model`).
3. Re-authorize `target` against the adopted root via the realpath sandbox,
   keeping session cwd at `target`. An explicit project pick confines cwd to
   that project and inherits its defaults instead.
4. Auto-registration is durable even if a later creation or move step fails:
   another in-flight request may already have adopted the folder project, so
   Stoa never deletes it as a rollback. The failed session update itself is not
   persisted.

**Registrable limits (`isRegistrableFolder`):** existing directory that is not a
volume/drive/UNC root, `homeDir()` itself, or inside `~/.stoa` / `stoaHomeDir()`
(custom `STOA_HOME`) on lexical or realpath spelling (blocking symlink escapes).
Refused folders still allow sessions under home or a known project root; else 403.

### Moving sessions and project lifecycle

- **`PATCH /api/sessions/[id]` moves:**
  - A `workingDirectory`-only move (no explicit `projectId`) auto re-files to any
    existing registrable destination, including a home subdirectory for an
    unfiled session. The session must be interactive
    (`isInteractiveSessionRole`) with no `worktree_path` or `worktree_paths`.
    Stoa runs `ensureProjectForDirectory` and re-judges cwd against that root,
    keeping cwd at the destination; otherwise 403. Auto-registered projects
    remain durable even if a later step fails.
  - Explicit `projectId` validates both cwd and stored `worktree_path` under that
    project's root (403 on escape). Explicit `projectId: null` requires both
    under home (403 otherwise).
  - A SQLite trigger (`trg_sessions_launch_profile_immutable`) forbids changing
    `project_id` on server-owned session rows.
- **Project CRUD.** `POST /api/projects` (admin) creates a project explicitly
  from an existing directory (defaults `claude` / agent default model, validated
  if supplied). Project Settings edits name, folder, initial prompt, verify
  command, dev servers (npm/Compose detection via `execFile` of resolved `docker`
  with `windowsHide`), startup commands, and repositories — partial updates
  preserve `agentType`/`defaultModel`. Verify and startup commands tokenize to
  argv (`parseVerifySteps`, `tokenizeCommand`), never shell pipes or `$VAR`
  expansion. Verify runs on worktree turn completion for a pass/fail badge;
  startup commands and `.stoa/worktrees.json` `setup[]` run during worktree setup.
  **Open project** posts a chosen folder; **Clone from GitHub** clones, then
  creates the project row.
- **Deleting a project** stops and removes its dev-server instances (best-effort
  `removeServer` first) and sets its sessions' `project_id = NULL` (the FK on
  `sessions.project_id` has no `ON DELETE` action), never deleting sessions.
- **Launch prompt.** `composeLaunchPrompt` combines boundary instructions
  (worktree/multi-repo), `projects.initial_prompt`, any API `initialPrompt`,
  fleet lessons, and path/branch suffixes. It is composed at create, not stored in
  a session prompt column: interactive create composes all parts and returns
  `initialPrompt` (client delivers via `setPendingPrompt`); scheduled
  `create_session` composes and enqueues only the task's seed prompt (skipped for
  providers with `supportsInitialPrompt: false` such as FreeHand), not the project
  initial prompt or boundary instructions.

## 4. Sessions, backends, and orchestration models

### `SessionBackend` and `PtyTransport`

- All terminal operations go through `getSessionBackend()`: tmux by default on
  macOS/Linux, native `node-pty` on Windows, `STOA_BACKEND=tmux|pty` overrides.
  `PtyTransport` separates `LocalTransport` (in-process pty registry, Tier 1)
  from `HostTransport` (out-of-process pty-host daemon, Tier 2). Tier 2 is default
  on Windows: `server.ts` probes once before listening and falls back to Tier 1
  for the whole process if unreachable (no split brain). A new remote terminal
  would be a new transport, not a second backend or WebSocket handler.
- **Launch argv:** `buildAgentArgs` emits clean tokens without shell quoting.
  Direct pty spawns pass argv arrays; tmux banner scripts (`lib/banner.ts`)
  `shellEscape` each argv token into the `exec` line, and plain command strings
  use `spawnToShellCommand` (`shellQuoteArg`). Binaries resolve via
  `resolveBinary`; Windows
  `.cmd` shims route through `cmd.exe` helpers and spawns pass `windowsHide`.
- **Rendered-screen status:** `statusDetector` feeds terminal output into a
  headless VT emulator and reads `capture()` (the screen), never raw bytes.
  Rendered status drives UI badges, idle-boundary prompt-queue delivery (no
  blind keystrokes), and workflow step completion.
- **Roles and route guard:** `sessions.session_role` is `'interactive'` or a
  server-owned role (e.g. `'workflow_worker'`). Non-interactive sessions are
  refused by generic launch/fork/resume/switch helpers and by generic session
  coordination routes (`lib/session-route-access.ts`, 409).

### Server-owned runs vs interactive MCP conductor orchestration

These are two separate, both-live mechanisms:

1. **Server-owned workflow runs** execute on the server's DAG executor
   (`lib/pipeline/executor.ts`), persist in `workflow_runs`, and spawn internal
   `workflow_worker` sessions with `conductor_session_id = NULL` and a hashed
   launch profile. They never create or require an interactive conductor
   session. Callers: Workflows **Start**, `start_workflow` tasks,
   `POST /api/pipelines` (saved-revision Shape A or raw-spec Shape B), and MCP
   `run_pipeline` / `get_pipeline`. The optional `conductorSessionId` (Shape B)
   or `conductorId` (`run_pipeline`, defaulting from `CONDUCTOR_SESSION_ID` env)
   is **attribution only** — validated to exist and be interactive if supplied
   (400 otherwise), never an owner.
2. **Interactive MCP conductor orchestration** belongs to a live user terminal
   session that opts in via the HTTP create API's `enableOrchestration: true`
   (not a New Session field), installing provider-native MCP config for that
   session. Config conflicts or setup errors delete the unlaunched session row
   and fail 409/503 so a session never inherits another conductor's identity.
   Through MCP tools (`spawn_worker`, `list_workers`, `get_worker_output`,
   `send_to_worker`, `complete_worker`, `kill_worker`, `get_workers_summary`,
   plus shared memory, notes, and channels) it spawns and steers child sessions
   stamped with its `conductor_session_id`, shown in its Workers drawer /
   Conductor panel (`lib/orchestration.ts`). Those children are distinct from
   `workflow_worker` rows. Orchestration MCP failures set `isError: true` on the
   tool result (never inferred from a leading `Error:` in result text); unknown
   and unadvertised names (including privileged Fleet operations such as
   `fleet_tick_run`) return JSON-RPC `-32602` (`INVALID_PARAMS`) with no HTTP call.

## 5. Workflows: generation vs server-owned runs

### Definition model

The canvas edits `BuilderDoc` (nodes, edges, positions); execution runs
`PipelineSpec` from `docToSpec`. `parseBuilderDoc` and `validateSpec` are pure and
shared by client and server; positions are presentation-only. `validateSpec`
enforces unique ids, an acyclic DAG with no self/dangling dependencies and
backward-only edges, ≤40 steps, bounded names (≤120 chars) and tasks (≤6,000
chars), spawnable non-shell worker harnesses, safe models, safe output paths,
valid `worktreePolicy`, and `{{steps.<id>.output}}` references confined to
dependency closure.

`saved_workflows` stores `builder_doc`, `history` (user snapshots), `revision`
(CAS `WHERE revision = ?`), `execution_defaults_json` (`agentCount` 1–40 default
4, `sameProfileForAll`, `conductor`/`worker` profiles), and
`source_manifest_json` (digest recomputed server-side). NULL-default rows read
back with defaults (agentCount 4, revision 1).

### Generation-only workflow drafts

1. **Specification import** (`spec-import.ts`): source is a `.md`/`.markdown`
   file or a folder of `.md`/`.markdown`/`.txt` files inside the selected
   project after realpath resolution. Import rejects `..` traversal, escaping
   absolute paths, escaping symlinks/junctions, non-regular files, and non-UTF-8
   bytes. Folder files sort by code point on repo-relative POSIX display paths
   while reading native paths on disk. Hard bounds — **20 files, 64 KiB each,
   256 KiB total** — fail the entire import on overrun, never truncate. Ordinary
   unsupported files are ignored and counted; zero supported files is an error.
   The `/manifest` endpoint runs import/bounds only. Prompt text sanitizes unsafe
   control bytes (keeping Markdown newlines/backslashes) and separates spec text
   from instructions as untrusted data.
2. **Profiles** (`generation-profiles.ts`): `conductor` here is only the one-shot
   generator profile (`ASK_PROVIDERS` plus Ask-trusted model). `worker` must be a
   non-shell provider with a catalog model or safe free-text model
   (`resolveExactModelForAgent`). When `sameProfileForAll` is true, both must be
   in `SAME_FOR_ALL_AGENTS` (Ask-capable AND `autoApproveFlag` present for
   unattended worker launch); mismatch fails 400, never swapped. Model strings
   in LLM text never override resolved profiles.
3. **Generation call** (`lib/command/generate-workflow.ts`): validates client
   ids (8–64 url-safe chars), summary (≤4,000 chars), and `agentCount`, holding
   one in-memory slot per `draftId` (409 `GENERATION_IN_FLIGHT`; Cancel or
   disconnect aborts). `runAsk` runs once (120s timeout, tree-killed) as a one-shot
   CLI child — **no session row, worker spawn, save, or run** (locked by a
   module-import test). Reply passes `parseAgentReply`, `validateWorkflowProposal`,
   and `validateSpec`; bad output returns 422 `INVALID_GENERATION_OUTPUT` with
   bounded field errors and no auto-repair. Success returns the laid-out `doc`,
   `executionDefaults`, `manifest`, `generationId`, and `warnings`; the client
   checks fingerprint and dirty-canvas confirm before applying.

### Save and Start are separate

- **Save** (`POST`/`PATCH /api/saved-workflows`, admin) requires a valid
  executable graph (422 `INVALID_WORKFLOW`) and matching `revision` on update
  (409 `REVISION_CONFLICT` with `current`). Dirty canvas at Start offers **Save
  and review start** first.
- **Start** (UI) reviews name/revision, parallelism, worker profiles/overrides,
  and consent, and mints one `idempotencyKey` per Start intent. Shape A of
  `POST /api/pipelines` (`{ workflowId, revision, idempotencyKey }`) requires
  the revision to still be current (409 otherwise) — **runs only execute the
  current saved document**.

### Server-owned run execution

- **Single DAG driver and durability.** `startPipeline` checks idempotency after
  validation: same key with same `(definition_id, definition_revision)` (Shape A)
  or identical canonical `spec_json` (Shape B) returns the existing run (200);
  different target fails 409 `IDEMPOTENCY_CONFLICT`; UNIQUE races re-resolve. It
  inserts `pending` into `workflow_runs` before launching `runPipeline`;
  `activeRuns` in `start.ts` holds live cancellation controllers only, and
  runs are SQLite-backed (`workflow_runs` is authoritative).
- **Parallelism and worktrees.** Ready independent steps run in parallel up to
  `maxParallelism` (Shape A: `executionDefaults.agentCount`; Shape B: default 4).
  If any step uses `worktreePolicy: "shared"`, parallelism clamps to 1 and steps
  reuse one established worktree; default steps each get an isolated git worktree.
- **Worker launch and ownership.** `default-deps.ts` spawns via
  `orchestration.spawnWorker` with `workflowOwner: { runId, stepId }` and
  `session_role = 'workflow_worker'`, `conductor_session_id = NULL`, and a
  canonical `launch_profile_json` plus SHA-256 hash binding run, step, and launch
  fields. Workers launch through `SessionBackend` — no new transport or WS
  endpoint. Roles map to worker harnesses deterministically, never from LLM text.
- **Dataflow and completion.** `{{steps.<id>.output}}` interpolates upstream
  output from `step.outputFile || "STOA_OUTPUT.md"` in the producing worktree
  (missing/unreadable -> `""`). Step outcome comes from rendered-screen status:
  `dead`/`error` -> failed; `running` sets `seenRunning`; `idle` succeeds only
  after `seenRunning` (initial at-prompt idle is ignored); `waiting` keeps
  polling (auto-approve handles prompts), acknowledging a `waiting` with no
  prompt or rate limit so a finished turn reads `idle` on a later poll. Failed
  steps skip transitive dependents. Run statuses: `pending`, `running`,
  `succeeded`, `failed`, `partial`, `canceled`, `interrupted`.
- **Persistence and views.** Every executor update mirrors `state_json`,
  `status`, and `updated_at` to `workflow_runs` in one write; `ended_at` is set
  once on first terminal status. List endpoints return paginated summaries
  (default 50, max 100) without `state_json`. Workflows > Runs and sidebar Runs >
  Workflow runs share the same React Query cache. Deleting a saved workflow never
  deletes runs (`definition_id` has no FK cascade).
- **Cancel and teardown.** `cancelWorkflowRun` is idempotent. A live controller
  is aborted with a bounded 5s settle wait; an orphaned non-terminal row with no
  live executor settles `canceled` from its stored snapshot. Teardown
  (`terminateWorkflowWorker`) rebuilds and compares each worker's launch-profile
  hash (refusing invalid or `shell` providers) before killing processes — never
  matching by prompt or cwd. On terminal run teardown (including cancel), worker
  processes are killed and non-succeeded steps' worktrees are removed
  (`cleanupWorktree: !succeeded`); succeeded step worktrees and the
  shared-worktree owner worktree are kept (the owner is forced to
  `cleanupWorktree: false`).
- **Restart.** `server.ts` awaits `reconcileWorkflowRunsAtStartup()` before
  `server.listen`: all non-terminal runs become `interrupted` and every
  unfinished workflow worker is reaped in the background with profile-hash
  verification and `cleanupWorktree: false` (worktrees kept), including workers
  missing from run snapshots. Runs never resume or replay.

## 6. Scheduled Tasks

Full target, cadence, and recovery rules live in
[Scheduled tasks](assistant-and-scheduled-tasks.md); routes and codes in
[docs/api.md](../api.md). Tasks are a server-local timer over a durable SQLite
occurrence ledger.

- **Target handlers** (`schedule-targets.ts` registry with `validate`,
  `preflight`, `execute`, `recover`):
  - `send_prompt` enqueues into an interactive session's prompt queue for
    idle-boundary delivery and settles `delivered` (queue-accepted, not
    agent-completed). An identical prompt already queued coalesces into
    `skipped_overlap`.
  - `create_session` requires a registered project, valid agent, and safe model,
    runs session creation with `autoApprove` hard-wired **off**, and enqueues the
    prompt. It settles `delivered` once the session exists.
  - `start_workflow` (`workflowId` + integer `revision` or `"follow_latest"`)
    starts only the **current** saved revision — a stale pinned revision fails
    preflight and disables the task. It passes the occurrence id as the run's
    `idempotencyKey` and stays `running` while `schedule-progression.ts` tracks
    the run: run `succeeded` -> occurrence `succeeded`; any other terminal run
    status -> `failed`. Canceling the occurrence cancels the linked run.
  - Retired `assistant_turn` exists in the kind union only to parse history:
    `validate` throws 422, `preflight` is `false`, `recover` returns `canceled`,
    and migration 91 disabled enabled rows. It never dispatches.
- **Dispatch invariants.** One `.unref()`'d 30s server timer (≤50 due/tick, ≤4
  concurrent) runs only while the server is up. `preflight` runs first: a gone
  target disables the task with bounded `last_error` and writes no occurrence.
  `planOccurrence` then commits one transaction that CAS-checks `enabled`,
  `version`, `next_run_at`, enforces `(schedule_id, idempotency_key)` uniqueness,
  verifies `action_hash` (mismatch writes terminal `failed`
  `ACTION_HASH_MISMATCH`, advances cadence, and notifies post-commit while
  leaving the task enabled), writes `skipped_overlap` if an occurrence is active
  (`dispatching`, `waiting_approval`, `running`), or inserts a `dispatching` row
  with snapshot, version, and 120s lease and advances `next_run_at` — **before**
  `handler.execute` runs outside the transaction.
- **Run now and cancel.** Run now fires a manual occurrence at current `version`
  without consuming `next_run_at` (409 `OVERLAP_CONFLICT` if active, 409
  `ARCHIVED` if archived, 404 `TARGET_UNAVAILABLE` if target gone). Cancel uses
  compare-and-set and can also remove a `delivered` prompt still queued in
  memory (409 `CANCEL_CONFLICT` otherwise).
- **Cadence and downtime.** v2 `schedule` rules (`once`, `interval`, `daily`,
  `weekly`) use absolute instants or Node `Intl` wall-clock math in an IANA
  `timezone` (DST-aware); legacy `recurrence` rows keep UTC interval math (and
  `action_hash = NULL` skips hash checks). `missedPolicy` `skip` (default) or
  `catchup_once` (latest missed instant only if ≤15 min old, older coalesced
  into one `missed` row, ≤200 instants enumerated).
- **Startup recovery.** Runs once before the first tick, and every tick awaits
  that boot promise so recovery never races dispatch. It settles in-flight
  occurrences via handler `recover` — `send_prompt` -> `interrupted` (prompt
  queue is in-memory), `start_workflow` -> looks up the run by occurrence-id
  idempotency key, `create_session` -> `failed` `RECOVERY_BLOCKED` (never blindly
  retries an ambiguous half-created session) — and applies `missedPolicy`.
  There is no `/recover` HTTP route.
- **Authority and retention.** A v2 `PATCH` checks `version` when supplied (409
  `REVISION_CONFLICT` on mismatch) and recomputes `action_hash`; an `{ enabled }`-only
  toggle skips version checks and returns the raw row. Body `actor` is honored only
  as `"mcp"`, else `"operator"`. Archive sets `archived_at` and disables, keeping
  occurrences (hidden from default list); `DELETE` cascades `schedule_runs`.
  Deleting a session deletes its schedules (`deleteSchedulesForSession`) with
  `preflight` as backstop. MCP `schedule_create` with an `action` object forces
  `enabled: false` and `actor: "mcp"` (handler and service) so a human enables it;
  a plain prompt body creates an enabled `send_prompt` for the caller session.

## 7. Persistence and data lifecycle

`better-sqlite3` runs in WAL mode with `foreign_keys = ON` (`ON DELETE CASCADE`
fires). DDL is in `lib/db/schema.ts` and numbered migrations in
`lib/db/migrations.ts` (tracked in `_migrations`, additive columns via
`addColumnIfMissing`, multi-step rewrites in immediate transactions). Stored
timestamps are UTC ISO strings.

- **`projects` and child tables** (dev servers, startup commands, repositories):
  canonical `working_directory`, model/agent defaults, prompt, verify command.
  `sessions.project_id` has no `ON DELETE` action, so code unfiles first.
- **`sessions`:** `working_directory`, `worktree_path(s)`, `agent_type`, `model`,
  `auto_approve`, `settings_file`, `session_role`, `conductor_session_id`
  (interactive MCP workers only), and launch-profile JSON/hash (protected by
  triggers, `lib/db/session-launch-profile-schema.ts`). The prompt queue itself
  is in-memory and does not survive server restarts.
- **`saved_workflows` / `workflow_runs`:** see section 5; run rows have no FK
  cascade from `saved_workflows` and UNIQUE `idempotency_key` (NULLs distinct);
  `ended_at` is set once.
- **`schedules` / `schedule_runs`:** legacy base columns stay compatible
  (`session_id` is `''` for non-prompt v2 targets, no FK to `sessions`) alongside
  v2 target/cadence/hash/`version`/`archived_at`/`actor` fields, indexed on
  `(enabled, next_run_at)`. Occurrences hold snapshot, version, status, lease,
  target/run ids, and bounded failure fields. Occurrences are unique per
  `(schedule_id, idempotency_key)` and cascade on task delete.
- **Observability, audit, and inert history:** spend samples live in
  `session_costs`. Audit events go to `session_events` under `"stoa:command"`
  (payload-bounded, disabled by `STOA_AUDIT=0`). Dormant `assistant_*` tables,
  `assistant_turn` rows, and `budget_usd`/`playbooks` storage have no runtime
  readers/writers or purge jobs; `POST /api/sessions` refuses
  `budgetUsd`/`playbookId` with 400 `REMOVED_FIELD`.

## 8. Security boundaries

- **Auth, scopes, and tunnels.** `server.ts` enforces token/origin gates on HTTP
  and WebSockets (except the delegated Fleet capability endpoint and
  `POST /api/webhooks/intake`, which checks its own HMAC signature); loopback is
  trusted unless `STOA_REQUIRE_AUTH=1` and Tailscale trust is handled in
  `lib/auth.ts`. Tokens are instance-wide `admin` or `observer` only (SHA-256
  hashed at rest; no per-project token allowlist). `server.ts` stamps and
  overwrites `x-stoa-scope`; `requestScope` returns `admin` only for exact
  `"admin"`, else `observer`. Observers get 403 on non-`GET`/`HEAD`/`OPTIONS`
  methods and on admin-only GETs guarded by `requireAdmin`. `stoa share` fails
  closed against the loopback-trust trap: token auth on, `STOA_REQUIRE_AUTH=1`,
  and a live unauthenticated `HEAD /` probe verified to return 401 before
  sharing; spectator links map to `observer`; public origins are read live on
  each WS upgrade from `$STOA_HOME/shared-origins` (default
  `~/.stoa/shared-origins`).
- **Filesystem sandboxes.** Session cwd/worktree paths pass realpath sandbox
  checks against project root or home. Auto-registration never widens reach: it
  re-authorizes the exact requested folder and refuses home/volume/Stoa roots on
  lexical and realpath forms. Spec import is realpath-confined inside the chosen
  project with byte/count caps before any model starts, and spec text is untrusted.
- **Model and argv safety.** Static models are catalog-clamped; free-text models
  must pass `isSafeModel` charset checks at write time. LLM output never picks
  executable models or argv. Worker harnesses exclude `shell`. Spawns use argv
  arrays (`buildAgentArgs`, `execFile` with `windowsHide` on Windows) — never
  shell-string pipes/redirects; Windows `.cmd` shims route via `cmd.exe` helpers;
  tmux banner scripts `shellEscape` each clean argv token into `exec`. Verify and
  startup commands are tokenized argv with no shell expansion.
- **Claude settings file confinement and secrecy.** Shared bare-name rule
  (`lib/settings-file.ts`): ≤64 chars, leading alphanumeric, `[A-Za-z0-9._-]`,
  contains `settings` or `config` (case-insensitive), ends in `.json`. Resolved
  in `$CLAUDE_CONFIG_DIR` (else `~/.claude`) by exact-case entry match, `lstat`
  regular-file check (no links/dirs), and realpath containment
  (`lib/claude-settings.ts`) — else 400, never substituted. Claude agents only;
  stored absolute path on `sessions.settings_file` passed as `--settings <path>`.
  Non-default files suppress `--model`; default `settings.json` adds no flag.
  Preserved across resume and forks (native, snapshot, Summarize) unless
  `"settings.json"` is passed; launch and Summarize's fork fail 409 if missing,
  while summary generation uses default settings. Previews mask secrets as `XXX`
  and never log raw keys. Workflow/Fleet/Dispatch workers use default settings.
  Containers keep host argv and mount config under a container home without
  translating `--settings` paths.
- **Human authority and fail-closed automation.** Generate produces a draft
  only; Start is a separate reviewed call on the current revision. Scheduled
  `create_session` forces `autoApprove` off; MCP `action` tasks start paused;
  HTTP bodies cannot claim `assistant_proposal` actor identity; `assistant_turn`
  cannot run. Timers feed the idle-boundary prompt queue, never blind keystrokes,
  and push notifications are notices only (opt-in push approvals are a separate
  fail-closed surface).
- **Ownership-bound cleanup and bounded errors.** Workflow cancel, teardown,
  and startup reap verify launch-profile hashes before killing processes.
  Generation error bodies carry codes, display paths (never spec contents),
  bounded field lists, and ≤200-char child failure summaries. Schedule errors
  and logs carry bounded codes/summaries without prompt bodies or keys.

## 9. Cross-platform rules and test isolation

- Use `lib/platform.ts` helpers (`isWindows`, `homeDir()`, `expandHome()`,
  `stoaHomeDir()`, `baseName()`, `resolveBinary()`) and native `path` operations
  — never `process.env.HOME` or hardcoded `/tmp`/`/bin`. POSIX separators appear
  only in manifest display paths and canonical keys (`normalizeCheckout`).
  Wall-clock math uses Node `Intl` with IANA zones (DST tests cover UTC,
  Europe/Athens, America/New_York, and Australia/Lord_Howe). Shared contract
  modules (`builder-model.ts`, `generation-contract.ts`,
  `generation-profiles.ts`, `run-contract.ts`, `schedule-contract.ts`,
  `settings-file.ts`, `spec-manifest.ts`) import no node builtins. Workflows,
  Tasks, and folder projects add no pty-host IPC messages and no terminal
  WebSocket endpoints, and leave the POSIX tmux path unchanged.
- **Key bounds:** sidebar idle cap 5; generation 120s timeout and 1 active run
  per `draftId`; graph ≤40 steps and `agentCount` 1–40; scheduler 30s tick, ≤50
  due/tick, ≤4 concurrent, 120s dispatch lease; workflow cancel 5s settle wait;
  list pages default 50 / max 100.
- **Test isolation:** setup pins an isolated `DB_PATH` per test/worker so
  `npm test` cannot touch a live `~/.stoa` install; daemon tests isolate
  sockets/pipes with `STOA_PTY_HOST_NAME`; tests inject fakes for `runAsk`,
  `ExecutorDeps`, services, and clocks and require no real `tmux` or agent CLI
  on the Windows/macOS/Linux CI matrix.

## Code and test label index

Code comments and tests still cite `WF`, `UI`, `SES`, `SCH`, and `SCH-UI`
requirement labels as historical anchors, not runtime settings or a checklist.
`SCH-###` rules carry their labels in
[Scheduled tasks](assistant-and-scheduled-tasks.md): `SCH-001`, `SCH-002`,
`SCH-003`, `SCH-010`, `SCH-011`, `SCH-012`, `SCH-013`, `SCH-014`, `SCH-020`,
`SCH-021`, `SCH-030`, `SCH-031`, `SCH-032`, `SCH-033`, `SCH-034`. The remaining
code/test-cited labels map to current behavior here:

- `WF-002` — **Blank canvas** / **From specifications** entries; fresh drafts default `sameProfileForAll` on.
- `WF-003`, `WF-005`, `WF-007` — Spec source validation, control-byte
  sanitization, and untrusted spec data separated from instructions (no
  model-chosen paths/actions).
- `WF-006` — Saved source manifest; server-recomputed SHA-256 digest gates whether it bumps `revision`.
- `WF-010`, `WF-011`, `WF-012`, `WF-013`, `WF-014` — Profiles: same-for-all
  populates both; Ask/auto-approve vs worker harness/model rules; per-node
  overrides cleared on confirmed same-for-all; server applies trusted profile,
  never LLM/role-chosen agent or model.
- `WF-020`, `WF-021`, `WF-022`, `WF-023`, `WF-024` — Generation lifecycle:
  preview launches nothing and Generate runs only the one-shot model; in-flight
  state disables Generate; one attempt per draft with abort/retry; generation-only
  source lock.
- `WF-025` — Canonical graph validation bounds (40-step ceiling, size limits) shared by save and generation.
- `WF-027`, `WF-028`, `WF-029` — Dirty-canvas confirm before applying a draft and
  source+revision fingerprint check against stale replies; exact `agentCount`
  target node count.
- `WF-030`, `WF-031` — Secondary controls in one overflow menu; multi-select allows move/delete only (no duplicate).
- `WF-032`, `WF-033` — Validate/save per-node errors (saves require executable
  graphs); optimistic `revision` with 409 Reload / Save-as-copy conflict UX and
  revision bump on material change only.
- `WF-034`, `WF-040` — Workflows help topic coverage; no template/example gallery on Build home.
- `WF-050`, `WF-051` — Start review gate (dirty canvas saves first; pins current
  saved revision); one idempotency key per Start intent after request validation
  (occurrence id doubles as run key for scheduled starts).
- `WF-052`, `WF-053`, `WF-054` — Server-owned run loop between Start and settle:
  durable `pending` insert before execution, parallel DAG workers in worktrees
  with screen-based outcomes and mirrored snapshots.
- `WF-055`, `WF-056` — Startup marks non-terminal runs `interrupted` before
  listen; idempotent cancel of active (`pending`/`running`) runs.
- `SES-005`, `SES-010`, `SES-011`, `SES-012` — Removed session Playbooks (400 `REMOVED_FIELD` on create, no playbook routes).
- `UI-002`, `UI-003`, `UI-004` — 32px desktop rows / 44px phone targets; status
  color and quiet typography only for state; keyboard-operable controls.
- `UI-006`, `UI-007` — 320px single-column list-then-detail without horizontal scroll; 44px phone tap-target floor.
- `UI-008`, `UI-009`, `UI-010` — Full async states (skeleton, error+retry distinct
  from empty, quiet polling); dialog focus trap/restore; one polite live region.
- `SCH-UI-001` — Tasks list row: name, enabled state, next occurrence, target, cadence, and last outcome.
- `SCH-UI-002`, `SCH-UI-003` — Task detail definition and immutable occurrence
  history with exact status labels, versions, notes, active highlight, links.
- `SCH-UI-004`, `SCH-UI-005` — Distinct enable/pause/Run-now/cancel controls
  (retired tasks get management only); Archive default removal keeps history.
