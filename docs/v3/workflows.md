# Workflows

**Status:** Implemented — describes current behavior. Workflows are a visual DAG
product on the pipeline executor in `lib/pipeline/`, not a second orchestration
engine. See [Product and experience](product-experience.md) for navigation and
[`docs/api.md`](../api.md#workflows) for request/response contracts.

## Purpose and boundaries

Workflows fit inspectable graphs: parallel research, review fleets, or shared
outputs. Single prompts belong in an ordinary session from **New session**.

- **Supported:** visual DAG authoring, dependency edges, parallel runs, draft
  generation from specs, named saved workflows, history snapshots, durable
  server-owned runs, live status, cancellation, and run evidence.
- **Not shipped:** prebuilt templates, example galleries, snippets, a raw
  `PipelineSpec`/YAML editor, or an assistant authoring entry point (WF-030,
  WF-040). JSON import/export/copy interchanges a `BuilderDoc` file only.
- **Out of scope:** loops, conditionals, subworkflows, pause/resume, automatic PR
  merge, or merging into Fleet. Fleet and Dispatch stay separate surfaces.

## Conductor naming vs. sessions

- **Generator `conductor` profile (wire name):** `executionDefaults.conductor`
  selects the **one-shot LLM designer** behind **Generate** (`runAsk` in
  `lib/ask.ts`, `lib/command/generate-workflow.ts`). Separate-profile mode labels
  it **Conductor** beside **Workers**. It is not a graph node, creates no Stoa
  session, and never executes graph work.
- **Workflow runs have no conductor session:** `startPipeline` needs no
  `conductorSessionId`. Workers belong to the run with session_role
  `"workflow_worker"`, `conductor_session_id` NULL, and `(runId, stepId)` bound
  by a launch profile hash. New Session UI has no orchestration toggle.
- **Interactive MCP orchestration is separate and still exists:** API-only
  `POST /api/sessions` `enableOrchestration: true` (default `false`) wires MCP
  `spawn_worker` tools for capable providers; once such a session has spawned
  workers, it shows **Workers (N)** in the pane `⋯` **View** menu, which renders
  `ConductorPanel`. The orchestration MCP server
  (`mcp/orchestration-server.ts`) exposes `run_pipeline` (starts a Shape B raw
  run, returns a run id) and `get_pipeline` (polls it). Optional `conductorId` (or the MCP
  server's configured session id) is sent as `conductorSessionId` only when
  present; a supplied id must be an existing interactive session (`400`), never
  required and never an owner. MCP exposes no spec generation.

## BuilderDoc, DAG, and saved definitions

A saved workflow (`SavedWorkflow` in `lib/pipeline/builder-model.ts`, table
`saved_workflows`) has `id` (UUID), `name` (≤120 chars trimmed), `revision` (int
≥1), `createdAt`/`updatedAt`, plus:

- `doc` — a `BuilderDoc`: `{ name, workingDirectory, projectId?, worktreePath?, nodes, notes }`.
  Each `BuilderNode` wraps a `PipelineStep` plus `x`/`y`; `notes` are sticky
  notes; `projectId` lives inside `doc`.
- `executionDefaults` — `{ agentCount, sameProfileForAll, conductor, worker }`;
  profiles `{ agent, model }` (`null` model = default); `agentCount` 1–40 (default 4).
- `sourceManifest` (`SpecManifest` or null) plus `history`: up to 10 snapshots
  `{ id, name, doc, createdAt }`, newest first.

The executable projection is exactly:

```text
docToSpec(doc) = {
  name: doc.name,
  workingDirectory: doc.worktreePath || doc.workingDirectory,
  steps: doc.nodes.map((n) => n.step)
}
```

Coordinates, notes, and `projectId` never enter `PipelineSpec` or `validateSpec`.

### Revision and history rules

- Every `PATCH` is compare-and-set on `revision` (WF-033); a stale value
  returns `409 REVISION_CONFLICT` with `current` and writes nothing.
- `revision` increments only on a **material change**: `name`,
  `executionDefaults`, `sourceManifest.digest`, or `docToSpec(doc)` JSON changed.
  Moving nodes or editing notes saves `doc` and appends a snapshot (max 10)
  without bumping `revision`. Loading a snapshot in the designer loads its `doc`
  locally (dirty confirm) without changing `savedRevision`.
- Save revalidates `sourceManifest` and recomputes `totalBytes`/`digest` server-
  side; omitting/nulling `sourceManifest` on `PATCH` clears it. Deleting a saved
  workflow never deletes its run records.

### Step fields and graph validation

`parseBuilderDoc` whitelists step fields (`id`, `agent`, `task`, `name`, `model`,
`dependsOn`, `workingDirectory`, `outputFile`, `exitCriteria`, `worktreePolicy`)
so stored or imported JSON cannot inject extra fields. `validateSpec`
(`lib/pipeline/engine.ts`) enforces on client and server:

- **Graph:** non-empty `name` (≤120 chars), shell-safe `workingDirectory` (≤4096
  chars), 1–40 steps, ≤780 edges, unique trimmed ids (≤120 chars), `dependsOn`
  naming known steps, no self-dependency, no cycles.
- **Output refs:** every `{{steps.<id>.output}}` must name a transitive upstream
  step, so a step reads only outputs that must already have succeeded.
- **Step fields:** `agent` in `SPAWNABLE_AGENTS` (all non-shell providers);
  non-empty `task` (≤6000 chars); optional `name` (≤80), `model` passing
  `isSafeModel` (letters, digits, `. _ - / : [ ]`, with no trailing colon), `exitCriteria` (≤2000);
  `worktreePolicy` omitted (default `"new"`) or `"shared"`.
- **Paths:** pipeline and step `workingDirectory` reject shell metacharacters
  (`; & | $ ( ) { } < >`, backticks, quotes, newlines); Windows backslashes, `~`,
  and spaces are fine. `outputFile` (≤4096 chars) is not shell-interpolated and
  has no shell-metachar check, but must be worktree-relative with no
  absolute/drive prefix and no `..` segment. The inspector does not edit
  `outputFile` directly; it comes from generation or imported JSON.

## Build and Runs UX

**Workflows** has two segmented tabs: **Build** (default) and **Runs** (active
badge for loaded `pending`/`running` runs). Only `{ tab, openRunId }` persists in
`localStorage` (per pane tab); designer open state, the unsaved canvas, and help
visibility are transient — reload restores the persisted `tab` (default `build`)
with any `openRunId` detail open and the designer closed.

- **Build home:** **Blank canvas**, **From specifications**, help, and saved
  workflows (newest first: name, `rev N`, step count, updated time; distinct
  loading, error/Retry, empty, and offline states — UI-008). **Blank canvas** opens one
  empty node (`agent: "claude"`, `task: ""`), name `"My workflow"`, directory
  `"~/my-project"`. Opening, loading, or editing a canvas launches nothing.
- **Top bar and overflow:** Back (dirty confirm), name input, save-state label,
  Undo/Redo, **Generate from specs**, **Validate**, **Start**, `?` help, and `⋯`
  (**Save** / **Save as new**, **Save a copy**, **Delete current**, **Tidy
  layout**, **Add note**, JSON import/paste/export/copy, **Keyboard shortcuts**,
  **History**). Save is not a separate top-bar button (`?` help: WF-034).
- **Import / Paste JSON:** parsed by `parseBuilderDoc` / `docFromImportedJson`
  (dedupes step ids), dirty-confirmed, loaded as an unsaved draft. Export saves
  `<name>.stoa-workflow.json`.
- **Settings (collapsed by default):** Project context (syncs `workingDirectory`,
  clears `worktreePath`), Worktree (`New worktree` or an existing Stoa worktree
  filtered to the project), Working directory, Agents, profile controls.
- **Canvas and inspector:** add/drag/duplicate nodes, multi-select move/delete
  (confirmed), zoom 50%–200%, center/fit, minimap. Wiring `from → to` means `to`
  depends on `from`; click an edge to remove it. Inspector edits **Step id**
  (rename cascades `dependsOn` and rewrites `{{steps.<oldId>.output}}`; collisions
  refused), **Name**, **Agent**/**Model** (locked under same-for-all; model hidden
  with a note for in-session-model providers), **Task** plus upstream-output
  insertion, **Depends on**, **Exit criteria**, **Shared worktree** (WF-031).
- **Validate and Save (WF-032):** `validateSpec` runs continuously. **Validate**
  (or server `422 INVALID_WORKFLOW`) lists clickable `stepId` errors and canvas
  highlights, live until next load. Save enforces `saveGuard` and server
  validation — only valid graphs persist. Corrupt stored rows load as an empty
  in-memory doc with their name. Stale saves offer **Reload** or **Save as copy**.
- **Runs:** `RunsList` pages summaries (`Load more`). `RunDetail` (also in
  sidebar Runs → **Workflow runs**) shows status, **Cancel** when nonterminal,
  cancel/interrupt notes, a collapsible status-colored DAG, and per-step status,
  deps, detail, session id, timings, and branch/worktree label. **Open session**
  shows only for existing interactive sessions; generic session routes and
  `/ws/terminal` refuse internal `workflow_worker` sessions.

## Execution profiles and `agentCount`

`agentCount` (UI **Agents**, 1–40, default 4; WF-029) has two effects: a
generated proposal must have **exactly** `agentCount` steps, and starting a saved
workflow caps concurrent workers at `agentCount` (`maxParallelism`). Manual graphs
may have any 1–40 valid steps regardless of `agentCount`. The generator is never
counted and never runs during a run.

- **Generator (`conductor`) profile (WF-011):** `CONDUCTOR_AGENTS` = `claude`, `codex`,
  `hermes`, `prime` (`ASK_PROVIDERS`). Models must be in the Ask catalog
  (`isAskModel`) — free-text models are refused even for dynamic-model harnesses.
  `null` model passes no model flag so the harness default applies.
- **Worker profile:** `WORKER_AGENTS` = all non-shell providers. Models pass
  `resolveExactModelForAgent` (static catalogs refuse foreign tokens; free-text
  models follow catalog and shell-safety rules). Providers with no launch model
  flag (`picksModelInSession`, e.g. OpenCode) hide the model input.
- **Same profile for all (default on, WF-010, WF-014):** one harness/model group.
  Allowed harnesses (`SAME_FOR_ALL_AGENTS`) are Ask harnesses with a CLI
  `autoApproveFlag`: `claude`, `codex`, `hermes` (Prime excluded). Generation sets
  both returned profiles from `conductor`. Enabling it in the designer confirms
  before resetting differing node overrides and sets both defaults to shared.
  Separate mode offers **Conductor** (`CONDUCTOR_AGENTS`) and **Workers** (`WORKER_AGENTS`).
- **What runs (WF-013):** runs execute each node's saved `step.agent`/`step.model` from
  the pinned spec — `executionDefaults.worker` never rewrites existing nodes at
  Start, and review summarizes `doc.nodes`. **Generated** steps instead take
  `agent` and `model` verbatim from validated `workerProfile`; the model's `role`
  is only checked against `WORKFLOW_ROLES` and never picks harness or model.
- **Unattended caveat:** workers launch with `auto_approve = 1` and
  `approval_mode = "full-bypass"` (or `"sandboxed-auto"` when `STOA_SANDBOX=1`
  and an OS sandbox primitive is detected) and auto-accept on-screen trust
  prompts. A CLI bypass flag is emitted only where the provider has
  `autoApproveFlag` (and, under `sandboxed-auto`, only while the sandbox wrap is
  active and not downgraded); harnesses without one (Kilo Code, Prime Agent,
  FreeHand) launch without it and can pause on a TUI prompt. `waiting`
  screen status counts as still running, never failure; a `waiting` with no
  detected prompt or rate limit (a finished turn) is acknowledged so a later
  poll reads `idle` and succeeds.

## Specification generation (draft-only)

**From specifications** (Build home) or **Generate from specs** (top bar) opens
the dialog: **Project** (registered project bounding the source), source kind
(**A specs.md file** or **A specification folder**, server-backed host pickers;
switching kind clears the other), **Manifest preview**, **Agents**, profile
controls, optional **Summary** (≤4,000 chars), **Generate**. Manifest preview
posts `{ projectId, source }` to `POST /api/command/generate-workflow/manifest`
(import/bounds only, no model) for file/size/ignored counts and limits or errors.
**Generate** re-validates source then launches the one-shot generator (WF-002). Preview,
open, load, Save, and Validate launch no model (WF-020).

### Import and trust boundary

Import (`lib/pipeline/spec-import.ts`) never follows links or truncates/drops
files to fit limits:

- Locator `path` is absolute and NUL-free. Project `working_directory`
  (home-expanded) and source are `realpath`-canonicalized and source must lie
  inside (or equal) the project root (`SPEC_OUTSIDE_PROJECT`); symlinks/junctions
  at locator, subfolder, or entry fail (`SPEC_LINK_REJECTED`). Missing paths or
  kind mismatches return typed `SPEC_*` errors (WF-003).
- **File** source: one regular `.md` or `.markdown` file (`.txt` is folder-only).
  **Folder** source: deterministic code-point-sorted depth-first walk of `.md`,
  `.markdown`, and `.txt` files; other regular files count as `ignoredCount`;
  non-regular entries fail; >20,000 visited entries aborts.
- **Limits:** 1–20 files, ≤64 KiB/file, ≤256 KiB total (`SPEC_EMPTY`,
  `SPEC_TOO_MANY_FILES`, `SPEC_FILE_TOO_LARGE`, `SPEC_TOTAL_TOO_LARGE`). Reads use
  fatal UTF-8 decoding and re-check non-link `lstat`, size, mtime, and SHA-256
  around each read (`SPEC_CHANGED`) (WF-005).
- Entries are `{ path, bytes, sha256 }` with project-relative POSIX display paths
  (native paths for filesystem calls), code-point sorted, plus `totalBytes`,
  `ignoredCount`, and canonical `digest` (WF-006). Every explicit Generate is
  a new attempt; digest equality affects only save-time revision materiality.
- Prompt assembly (`buildGenerateWorkflowPrompt`) sanitizes texts and summary
  (LF normalization, strip control bytes except LF/tab, trim) inside
  `BEGIN/END SPECIFICATION DATA` blocks marked **UNTRUSTED DATA**, telling the
  model spec text cannot choose agents, models, paths, or actions (WF-007).

### Lifecycle and validation

- **One-shot child:** `runAsk` spawns a non-interactive child (`claude -p`,
  `codex exec`, Hermes without toolsets, `prime-agent -p`) with prompt on stdin and no
  workflow approval grants. The model proposes ids, names, tasks, `dependsOn`,
  `outputFile`, and `exitCriteria` — never `worktreePolicy`, `agent`, or `model`.
- **Concurrency, cancel, timeout (WF-021, WF-022):** client phases `idle`,
  `validating`, `generating`, `draft_ready` (terminal `failed`/`canceled`). One
  in-flight generation per `draftId` is tracked in memory (`409 GENERATION_IN_FLIGHT`).
  **Cancel generation**, unmount, or disconnect aborts and tree-kills the child
  (`409 GENERATION_CANCELED`); 120 s timeout or child error → HTTP 502
  `GENERATION_FAILED`. Generate is disabled while in flight. Nothing persists or
  resumes across restarts; retries use a fresh `generationId`. Errors return
  bounded codes and ≤20 `fields`, never file contents, credentials, or raw stdout.
- **Validation (`validateWorkflowProposal`):** reply must yield exactly
  `agentCount` steps (≤40), known `role`, valid ids, and non-empty tasks (malformed
  `dependsOn` values drop to roots). The `PipelineSpec` (`workingDirectory` =
  project dir) must pass `validateSpec` (WF-025). Failure → `422 INVALID_GENERATION_OUTPUT`
  with bounded `fields` (WF-027); no auto-repair loop and prior canvas stays intact.
- **Draft-only result:** success returns `doc`, `executionDefaults`, `manifest`,
  `generationId`, `warnings` (laid out via `docFromSpec`, `projectId` stamped; no
  run id) and never spawns workers, starts runs, merges, or enables schedules. A
  result reaches `draft_ready` only if `generationId` and canvas fingerprint still
  match (else `failed` as stale), and replaces the canvas only on **Open draft on
  canvas** (dirty confirm), loading an **unsaved** draft (`savedId`/`revision`
  null) with `executionDefaults` and `sourceManifest` (WF-024, WF-028).
  Operator still Saves and confirms Start separately.

## Separate server-owned Start

- **Save gate and review (WF-050):** Start is disabled for an invalid spec. Unsaved/dirty
  canvas opens **StartSaveGate** (saves first, review opens only on save success);
  a clean saved definition opens **StartReviewDialog** directly. Review shows
  name + `revision`, Project, directory/worktree, worktree behavior, step count,
  max parallel workers, node profile summary plus model overrides, unattended
  auto-approve and "generation has not executed work" notices, and **Start run**.
- **Request and idempotency (WF-051):** confirming calls `POST /api/pipelines` Shape A
  `{ workflowId, revision, idempotencyKey }` (admin-gated, no automatic retry; one
  key per review intent reused on double-click/retry). Server re-reads the row:
  `404` unknown, `409 REVISION_CONFLICT` unless current, `422 INVALID_WORKFLOW`
  if invalid. Same key + same target replays `200 { run }`; same key + different
  target → `409 IDEMPOTENCY_CONFLICT`; new → `201`. Success opens Runs → run
  detail. Shape B (`{ spec, ... }`) runs a raw spec (default parallelism 4).

## Worker, worktree, and output execution

- **Immutable snapshot:** `startPipeline` (`lib/pipeline/start.ts`) inserts a
  durable `pending` `workflow_runs` row before starting the background executor,
  pinning `definition_id`, `definition_revision`, `spec_json`, and initial
  `state_json`. Later definition edits never affect a run; runs survive browser
  disconnects. `runPipeline` (`executor.ts`) is the only DAG driver.
- **Scheduling and worktrees:** a step is ready when all `dependsOn` steps
  succeeded. Parallelism is capped by `maxParallelism`, but **any
  `worktreePolicy: "shared"` step clamps the whole run to 1**. Default `"new"`
  steps spawn via `spawnWorker` (`useWorktree: true`, based on the repository's
  default branch, fresh worktree + background setup); failed worktree creation
  falls back to pipeline `workingDirectory` with no worktree; shared steps reuse
  the first shared one.
- **Task delivery:** task text goes to the terminal as literal input once the
  rendered screen matches `readyPatterns` (up to 30 s, auto-accepting trust
  prompts, sending after timeout if no cue appears). A step whose task cannot
  be delivered fails.
- **Ownership and reaping:** workers carry `workflowOwner: { runId, stepId }` and
  `terminateWorkflowWorker` checks stored profile JSON/hash before acting. On any
  terminal run outcome it terminates launched workers with cleanupWorktree set
  to `!succeeded`: succeeded worktrees are kept, non-succeeded removed, and shared
  worktree owner never deletes the shared worktree. Worker DB status is `completed`
  for succeeded steps, `failed` otherwise.
- **Outputs and refs:** after a step succeeds, `outputFile` (default
  `STOA_OUTPUT.md`) is read from its worktree as UTF-8; missing/unreadable/no
  worktree yields `""` (not failure). `interpolateTask` substitutes
  `{{steps.<id>.output}}` (whitespace tolerated) into dependent tasks as literal
  terminal input, not shell text. Shared steps should use distinct `outputFile`
  names so they don't overwrite a shared `STOA_OUTPUT.md`.
- **Outcome detection and skips:** `checkOutcome` polls rendered-screen status:
  `dead`/`error` → `failed`; `idle` → `succeeded` only after seen `running`;
  `waiting` stays running (acknowledged when it has no prompt or rate limit so a
  settled turn later reads `idle`), and pre-work `idle` stays running. A failed
  step cascades `skipped` to dependents. Poll interval is 3 s; a cap of 4,000
  polls without a finished step ends stuck runs. Run `succeeded` reflects screen
  status, not test verification.

## Run persistence, cancel, and restart

- **Storage and statuses (WF-055):** reads (`getWorkflowRunView`, summaries) come from
  SQLite `workflow_runs`, not memory. Nonterminal run statuses: `pending`,
  `running`. Terminal: `succeeded` (all steps succeeded), `failed` (terminal, none
  succeeded), `partial` (mixed terminal with some succeeded), `canceled`,
  `interrupted`. Step statuses: `pending`, `running`, `succeeded`, `failed`,
  `skipped`, `canceled`. Endpoints (`GET`/`POST` under `/api/pipelines`) are in
  [`docs/api.md`](../api.md#workflows).
- **Cancel (`cancelWorkflowRun`, WF-056):** idempotent on terminal rows. A live run aborts
  its `AbortController` (interrupting poll sleep) and waits up to 5 s to settle
  `canceled` and reap workers. A nonterminal row with no live executor in-process
  has `cancelRun` applied to its stored snapshot and is saved `canceled` directly,
  never leaving a stale `running` row.
- **Restart:** before listening, `server.ts` awaits
  `reconcileWorkflowRunsAtStartup()`: every nonterminal row becomes `interrupted`
  and all unfinished workflow workers are stopped in background with exact
  ownership and `cleanupWorktree: false` (worktrees kept, worker DB status `failed`).
  Interrupted runs never resume or replay. Run detail keeps worker session ids.

## Schedule integration

A scheduled task with `action: { kind: "start_workflow", workflowId, revision }`
starts saved workflows on the server's dispatch loop (`revision`: positive
integer or `"follow_latest"`). Cadence and missed policies are in
[Scheduled tasks](assistant-and-scheduled-tasks.md) and
[`docs/api.md`](../api.md#scheduled-tasks).

- **In-process start:** `startWorkflowRun` calls `startPipeline` directly (never
  loopback HTTP) with `idempotencyKey: occurrence.id` (retries reattach to the
  same run), `definition: { id, revision }`, and `maxParallelism` =
  `workflow.executionDefaults.agentCount`.
- **Preflight and pins:** `"follow_latest"` uses the current revision at dispatch;
  a pinned integer is accepted only while equal to current `revision` (only the
  current doc is executable). A missing workflow or stale pin at preflight
  disables the task (`enabled = 0` + bounded `last_error`) with no occurrence.
  Stale revision between preflight and execute, or an invalid/malformed doc or
  spec caught in execute, fails the occurrence `EXECUTOR_FAILED` and pauses the task.
- **Occurrence lifecycle:** execute returns `running` with `runId`, reconciled
  from the run on ticks: run `succeeded` → `succeeded`; `failed`, `partial`,
  `canceled`, or `interrupted` → `failed` (`EXECUTOR_FAILED`). Canceling the
  occurrence calls `cancelWorkflowRun` and settles `canceled`. On restart,
  workflow run reconciliation runs first, then schedule recovery settles a
  nonterminal `start_workflow` occurrence `interrupted` (`INTERRUPTED`) only when
  it has no run row or its run is still nonterminal; a run row already marked
  `interrupted` reconciles to `failed` (`EXECUTOR_FAILED`). Workers are never resumed.
