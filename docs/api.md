# Stoa API Reference

**Status:** Current. **Last verified:** 2026-12-24 against `app/api`, `server.ts`, and `lib/*`.

Stoa serves HTTP under `/api` and WebSockets under `/ws` from one origin —
`http://127.0.0.1:3011` by default (`-p` or `PORT` overrides). Paths below are
relative to that origin. Loopback trust, token setup, and tunnel rules are in
the [setup guide](setup/README.md); contributor rules in [AGENTS.md](../AGENTS.md).

## Authentication, scopes, and access rules

When a server token exists, `server.ts` applies its auth gate to every request
except the delegated Fleet capability-action endpoint and the webhook intake
(`POST /api/webhooks/intake`, which checks its own HMAC signature). Loopback
callers are trusted unless `STOA_REQUIRE_AUTH=1`; trusted Tailscale callers follow
`lib/auth.ts`. Pass a token via `Authorization: Bearer <token>`, the auth cookie,
or `?token=<token>` on a first page load (sets the cookie and redirects to the
clean URL). Unauthorized requests get `401`.

Tokens have exactly two scopes (`lib/tokens.ts`) and **no project allowlist** (no
`projectIds` or per-project token scope):

- `admin` — full access. Unauthenticated/trusted connections are also stamped
  scope `admin`.
- `observer` — read-only: `server.ts` rejects any method other than `GET`,
  `HEAD`, `OPTIONS` with `403` before the route runs and overwrites the scope
  header. Routes that also call `requireAdmin` refuse an observer `GET` with
  `403 { error: "admin token required" }`.

Unless a section says otherwise, `GET` handlers are open to observers and
`POST`/`PATCH`/`DELETE` handlers require admin (via the method gate and, where
marked, `requireAdmin`). Error bodies are `{ error: string }` plus optional
`code` and structured detail.

Device tokens (managed by admin-only routes, including `GET`; secrets stored as
SHA-256 hashes, plaintext returned once on create):

- `GET /api/tokens` → `{ tokens }` (`id`, `name`, `scope`, `created_at`,
  `last_used_at`, `revoked_at`).
- `POST /api/tokens` with `{ name, scope: "admin" | "observer" }` →
  `201 { id, token, name, scope }`; `400` invalid name or scope.
- `DELETE /api/tokens/[id]` → `{ revoked: boolean }` (idempotent; `false` when
  already revoked or unknown).

## Session coordination

These HTTP primitives let scripts, CI, and agents inspect or steer an
interactive session. Each looks up the session and enforces common access
rules: `404` unknown session id; `409` internal/server-owned session (such as
`workflow_worker`); `400` terminal backend process not running (for `read`,
`wait`, `send-keys`).

### `POST /api/sessions/[id]/read`

Read the rendered screen without sending input.

- Body (JSON, optional fields): `{ maxLines?: number }` — when non-zero, limits
  output to the last N lines of the trimmed capture.
- Response `200`: `{ content: string, lastLine: string, status: string }`.
- Errors: `400` not running or invalid JSON, `404` unknown, `409` internal,
  `500` backend capture failure.

### `POST /api/sessions/[id]/wait`

Poll the rendered-screen status detector until a target status or timeout.

- Body: `target` required (`"running" | "waiting" | "idle" | "error" | "dead"`);
  `timeoutMs?` default 120000, max 300000; `pollIntervalMs?` default 1000,
  minimum 250.
- Response `200`: `{ status: string, matched: boolean, elapsedMs: number, lastLine: string }`.
  `matched` is whether the target was reached before timeout. If the session
  becomes `dead` while waiting, it returns immediately with `status: "dead"`
  and `matched` = (`target === "dead"`).
- Errors: `400` invalid `target` or not running, `404` unknown, `409` internal.

### `POST /api/sessions/[id]/send-keys`

Send text input via the backend's `pasteText` path. Inspect with `wait`/`read`
first; never send blind unattended confirmations.

- Body: `text` required, non-empty, at most 10,000 characters, containing no C0
  control characters except tab (`\t`) and newline (`\n`), and no DEL (`0x7f`);
  `pressEnter?` defaults to `true`.
- Response `200`: `{ success: true }`.
- Errors: `400` missing/empty/oversized `text`, disallowed control characters,
  or backend not running; `404` unknown; `409` internal.

Typical loop (with auth headers if enabled): `wait` for `"waiting"` → `read`
(`maxLines: 10`) → `send-keys` → `wait` for `"idle"`.

### Safety and server-side library

A rendered screen is not proof a command succeeded: automation must validate
results and fail closed on ambiguous prompts (a single keystroke can authorize
a dangerous action — unattended input needs structural safety rules, not a
phrase denylist). Timeout and length caps bound held requests and input size.

Server-only callers can import `readSession`, `waitForSessionStatus`, and
`promptSession` from `lib/agent-coordination.ts`. `promptSession(sessionId,
text, { pressEnter?, waitFor?, timeoutMs? })` applies the same input rules,
pastes text, and optionally waits; it has no HTTP route (use `send-keys`).

## Projects and folder-based sessions

A project IS a folder (`working_directory`). There is no `Uncategorized`
placeholder or creation ceremony; a session with no project is **unfiled**
(`project_id === null`).

- `GET /api/projects` → `{ projects }` (with dev server configs).
- `POST /api/projects` — body
  `{ name, workingDirectory, agentType?, defaultModel?, devServers? }` →
  `201 { project }`. `workingDirectory` must be an existing directory;
  `agentType` must be a registered provider id; invalid `defaultModel`,
  missing fields, or nonexistent folder → `400`.
- `GET /api/projects/[id]` → `{ project }`; `404` unknown.
- `PATCH /api/projects/[id]` — optional `name`, `workingDirectory`, `agentType`,
  `defaultModel`, `initialPrompt`, `verifyCommand`, `expanded` → `{ project }`.
  `verifyCommand` must parse under Stoa's no-shell verify grammar (`400`
  otherwise); `agentType` is registry-validated; `expanded` only toggles sidebar
  state. `404` unknown.
- `DELETE /api/projects/[id]` → `{ success: true }`; `404` unknown. Running dev
  servers are stopped first; sessions are kept and become unfiled
  (`project_id: null`), and dev-server instances and configs are deleted.

### `POST /api/sessions` and folder rules

`POST /api/sessions` → `201 { session, setup?, initialPrompt? }`. Fields:
`name?`, `workingDirectory?` (default `"~"`), `agentType?`, `projectId?`,
`model?`, `initialPrompt?`, `systemPrompt?`, `autoApprove?`, `groupPath?`,
`settingsFile?` (Claude settings file name, not an arbitrary path), worktree
options (`useWorktree`, `featureName`, `baseBranch`, `existingWorktreePath`,
`existingWorktreeBranch`), `workspaceRepos?`.

- Sending `budgetUsd` or `playbookId` fails with
  `400 { error, code: "REMOVED_FIELD", field }`.
- `projectId` omitted, blank, `null`, or `"uncategorized"` means derive the
  project from the folder. A non-empty `projectId` must exist (else
  `400 Project not found`) and confines the session to that project's folder.
- **Folder auto-registration (create only, explicit project, shell session, or
  existing-worktree attach excluded):** a registrable folder adopts the deepest
  containing project folder or creates a project named after it, keyed by
  canonical path. Folders in `~/.stoa`, the home folder itself, and volume roots
  are never auto-registered. Filing does not change `workingDirectory`: it stays
  the requested folder (e.g. `repo/packages/ui`), not the project root.
- A session left with no project may run only under the user's home or an
  already-known sandbox root; otherwise creation fails with `403`.

`PATCH /api/sessions/[id]` accepts optional `name`, `status`, `workingDirectory`,
`systemPrompt`, `groupPath`, `projectId`:

- `projectId: null` (or `""` or `"uncategorized"`) explicitly unfiles the
  session; `workingDirectory` on that request must be under home.
- An explicit `projectId` moves it to that existing project (`workingDirectory`
  judged against the destination project) and never auto-registers.
- Changing only `workingDirectory` to a new registrable folder re-files
  non-worktree, non-shell interactive sessions under that folder's project
  (auto-registering if needed). Worktree and workspace sessions are not
  auto-re-filed by a folder edit.

## Workflows

Definitions and runs belong to Stoa's server-side engine. **No Conductor session
is required to start, own, or run a workflow.** Workers run as internal
`workflow_worker` sessions: generic session routes (`read`, `wait`, `send-keys`,
etc.) refuse them with `409`, and `/ws/terminal` refuses attach with an `error`
frame. Read run history and progress via `/api/pipelines`.

A `BuilderDoc` is `{ name, workingDirectory, projectId?, worktreePath?, nodes,
notes }` (`workingDirectory` = base folder; `projectId` = owning folder project
or `null`). `executionDefaults` is `{ agentCount, sameProfileForAll, conductor,
worker }`: `agentCount` integer 1–40 (default 4; generation target and max
concurrent workers), `sameProfileForAll` default `true`, and `conductor`/`worker`
profiles `{ agent, model }` defaulting to `{ agent: "claude", model: null }`
(`null` model keeps the harness default).

### Saved workflows

Saved graphs are optimistic-concurrency versioned by `revision`; only executable
graphs are stored. Error bodies add `code` (`INVALID_WORKFLOW` with `errors:
{ stepId: string | null, message: string }[]`, `REVISION_CONFLICT` with `current:
{ revision, updatedAt }`, or `IDEMPOTENCY_CONFLICT`).

- `GET /api/saved-workflows` → `{ workflows }` (newest first; entry shape:
  `{ id, name, doc, history, revision, executionDefaults, sourceManifest, createdAt, updatedAt }`).
- `POST /api/saved-workflows` (admin) — body
  `{ name, doc, executionDefaults?, sourceManifest? }` (`name` non-blank after
  trim; `agentCount` 1–40 if supplied; manifest digest/totals recomputed
  server-side) → `201 { workflow }` (revision 1). Errors: `400` malformed
  body/defaults/manifest, `422` `INVALID_WORKFLOW`.
- `GET /api/saved-workflows/[id]` → `{ workflow }` (`sourceManifest` null if never
  generated or cleared); `404` unknown.
- `PATCH /api/saved-workflows/[id]` (admin) — body
  `{ name, doc, revision, executionDefaults?, sourceManifest? }` →
  `200 { workflow }`. **Omitting (or
  nulling) `sourceManifest` clears it** (pass current manifest to keep it), and
  omitted `executionDefaults` resets to default defaults. Errors: `400`
  malformed, `404` unknown, `422` invalid graph, `409` `REVISION_CONFLICT` with
  `current` (nothing written).
- A material change (`name`, `executionDefaults`, `sourceManifest` digest, or
  spec content of `doc` excluding node positions and notes) increments
  `revision` and appends a `history` snapshot (latest 10 kept). Moving nodes or
  editing notes alone does not bump `revision`.
- `DELETE /api/saved-workflows/[id]` → `{ success: true }`; `404` unknown.

### Workflow generation (from specifications)

Generation-only: a one-shot LLM call (using `conductor` as the generator profile)
drafts a graph; **nothing runs until a separate Start**. At most one generation
per `draftId` is active at a time (in memory only; retries after failure or
cancellation use a new `generationId`; nothing is persisted or resumed). Wire
types are in `lib/pipeline/generation-contract.ts`.

#### `POST /api/command/generate-workflow` (admin)

Body (`GenerateWorkflowRequest`):

- `draftId`, `generationId`: match `^[A-Za-z0-9_-]{8,64}$`.
- `projectId`: non-empty registered project id; its folder bounds the import.
- `source`: `{ kind: "file" | "folder", path }` with an absolute `path` resolving
  (real path) inside the project's real folder, not a symlink/junction at the
  locator; at most 20 files, 64 KiB/file, 256 KiB total UTF-8; only `.md`,
  `.markdown`, `.txt` imported (others counted as ignored).
- `summary?`: string ≤4,000 chars after trim (empty → `null`); `agentCount`:
  integer 1–40; `sameProfileForAll`: boolean.
- `conductor` (generator profile): Ask generator harness (`claude`, `codex`,
  `hermes`, `prime`) with a model valid for its one-shot Ask path (or `null`/blank
  default). `worker`: any non-shell provider with a model valid for that agent
  (or `null` default).
- `sameProfileForAll: true`: both harnesses must be in `SAME_FOR_ALL_AGENTS`;
  returned `executionDefaults` sets both profiles to `conductor`'s selection.

Success `200` (`GenerateWorkflowResponse`, returned directly): `{ doc,
executionDefaults, manifest, generationId, warnings }` — validated laid-out
`BuilderDoc` (inherits `workingDirectory`/`projectId` from the project),
normalized defaults, manifest (path/byte/SHA-256 entries + digest), echoed
generation id, non-blocking notes (e.g. ignored files). No run id.

Errors (`{ error, code, ... }`):

- `400 INVALID_REQUEST` — bad body, ids, missing/blank `projectId`, `agentCount`
  out of range, `summary` too long, non-boolean `sameProfileForAll`, or invalid
  profiles / `sameProfileForAll` harness.
- `422` with `SPEC_*` code (`SPEC_PATH_INVALID`, `SPEC_NOT_FOUND` — also unknown
  `projectId`, `SPEC_OUTSIDE_PROJECT`, `SPEC_LINK_REJECTED`, bounds errors, etc.)
  plus `path` (or `null`) — source/project rejected by import; message names
  the rule and fix, never file contents.
- `409 GENERATION_IN_FLIGHT` (`activeGenerationId`).
- `422 INVALID_GENERATION_OUTPUT` (or other non-special generation code) with
  `fields` (≤20 `{ stepId, message }` entries, default `[]`).
- `502 GENERATION_FAILED` — generator unreachable or timed out (120 s budget);
  `500 GENERATION_FAILED` (`{ error: "Generation failed unexpectedly" }`) —
  unexpected failure (no stack trace); `409 GENERATION_CANCELED` — canceled or
  client disconnected (generator child aborted).

#### `POST /api/command/generate-workflow/manifest` (admin)

Preview only: validates `{ projectId, source }` and returns `{ manifest }` (file
entries, sizes, `ignoredCount`, `digest`) without launching anything. Errors:
`400 INVALID_REQUEST`, `422` `SPEC_*` with `path`, or `500 SPEC_UNREADABLE`.

### Workflow runs

Runs are durable SQLite rows (`workflow_runs`); they survive restarts as records,
and non-terminal runs at startup are marked `interrupted` (never auto-replayed).
Statuses: `pending`, `running`, `succeeded`, `failed`, `partial`, `canceled`,
`interrupted`. Cancel aborts the executor at a poll boundary, terminates its
owned workers, and persists `canceled` idempotently.

- `POST /api/pipelines` (admin) — two body shapes:
  - Shape A (saved revision): `{ workflowId, revision, idempotencyKey? }` —
    `revision` must be a positive integer equal to the current saved revision;
    `maxParallelism` = `workflow.executionDefaults.agentCount`.
  - Shape B (raw spec, legacy MCP): `{ spec, conductorSessionId?, idempotencyKey? }`.
    `conductorSessionId`, if non-empty, must name an existing interactive session
    (`400` otherwise), but is never required, an owner, or an execution step.

  Responses: `201 { run }` (new) or `200 { run }` (same `idempotencyKey` + target
  replay); `400` malformed body, invalid spec, unknown `conductorSessionId`, or
  neither shape; `404` unknown `workflowId`; `409` `REVISION_CONFLICT` (`current`)
  or `IDEMPOTENCY_CONFLICT` (key reused for a different target); `422`
  `INVALID_WORKFLOW` (`errors`).

- `GET /api/pipelines?limit=50&offset=0` → `{ runs, nextOffset }` (summaries
  without snapshots, newest first; `limit` default 50, max 100; `nextOffset` null
  on last page). Each summary:
  `{ id, definitionId, definitionRevision, name, status, createdAt, updatedAt, endedAt, steps }`
  (`steps` = per-status counts).
- `GET /api/pipelines/[id]` → `{ run }` (full view including snapshot); `404`.
- `POST /api/pipelines/[id]/cancel` (admin) → `{ run }`; `404` unknown. Idempotent
  on repeat calls and already-terminal runs.

## Scheduled tasks

Durable tasks (`schedules` rows plus immutable occurrence snapshots in
`schedule_runs`) fire on a cadence via the server's single dispatch loop; instants
on the wire are UTC ISO strings. Wire-mapped endpoints return `{ schedule }` in
`wireSchedule` shape: row fields (`id`, `session_id`, `prompt`, `recurrence`,
`next_run_at`, `enabled`, `version`, `archived_at`, …) plus `action`, `schedule`
(rule object, or `null` for legacy recurrence), `actionHash`, `timezone`,
`missedPolicy`, `nextRunAt` (null while disabled), `lastOccurrenceId`,
`lastOccurrenceStatus`, `lastError`, `actor`, `createdAt`, `updatedAt`.

- `GET /api/schedules` → `{ schedules, nextOffset }` — enabled first, then soonest
  next run; `?limit=&offset=` pages (default 50, max 100; `nextOffset` null at
  end). Archived tasks and internal (server-owned) targets are hidden.

### `POST /api/schedules` (admin)

Two body shapes: legacy `{ sessionId, prompt, recurrence?, runAt?, name? }` or
v2 `{ name?, enabled?, action, schedule?, recurrence?, timezone?, missedPolicy?,
actor?: "mcp" }`. A v2 task carries exactly one of `schedule` or legacy
`recurrence` (`422 INVALID_SCHEDULE` for both or neither).

`action` is one of:

- `{ kind: "send_prompt", sessionId, prompt }` — enqueue a prompt into an
  existing interactive session.
- `{ kind: "create_session", projectId, agentType?, model?, name?, prompt }` —
  create a session in a registered project (`projectId` required, never
  auto-registered here; missing project → `404` `TARGET_UNAVAILABLE` from
  preflight). `agentType` defaults to `"claude"` (explicit unsupported id →
  `422`); a `model` outside the static catalog for that agent drops to the
  provider default; seed prompt is delivered via the session queue.
- `{ kind: "start_workflow", workflowId, revision }` — start a saved workflow;
  `revision` is a pinned integer or `"follow_latest"`.

The retired `assistant_turn` kind is rejected with `422 INVALID_SCHEDULE` on
create and edit and never dispatches.

`schedule` is one of `{ kind: "once", runAt }` (future UTC instant),
`{ kind: "interval", everyMinutes (5–43200), anchorAt }`,
`{ kind: "daily", hour (0–23), minute (0–59) }` (requires `timezone`, valid IANA
name), or `{ kind: "weekly", weekdays (ISO 1–7), hour, minute }` (requires
`timezone`). `recurrence` is `"hourly" | "daily" | "weekly"` (fixed intervals;
`"once"` = none). `missedPolicy` is `"skip"` (default) or `"catchup_once"`.

Responses: `201 { schedule }`; `400` legacy validation errors; `422`
`INVALID_SCHEDULE` for v2 field/cadence errors; `404 { error, code:
"TARGET_UNAVAILABLE" }` for unknown target session/project or pinned workflow
revision mismatch; `409` `REVISION_CONFLICT` on creation conflicts. Body
`actor: "mcp"` is stored as `"mcp"` and forced **paused (`enabled: false`) until a
human enables it**; otherwise `actor` is `"operator"`.

### Other schedule endpoints

- `GET /api/schedules/[id]` → `{ schedule }` (wire shape); `404` unknown or
  inaccessible. Archived tasks remain readable by id.
- `PATCH /api/schedules/[id]` (admin):
  - `{ enabled: boolean }` alone (no v2 keys) toggles pause/resume with no
    `version` check or bump and returns the raw row in `schedule` (`400`
    non-boolean, `404` unknown/internal); use `GET` for the full wire shape.
  - Any of `action`, `schedule`, `recurrence`, `timezone`, `missedPolicy`,
    `name`, or `version` triggers a v2 edit merging omitted fields over the
    stored row (must still yield exactly one cadence). Optional integer
    `version` guards concurrency: stale → `409` `REVISION_CONFLICT` with
    `current: { version, updatedAt }`; archived → `409` `ARCHIVED`. Returns
    `200 { schedule }` (wire shape); `404` unknown; `422` `INVALID_SCHEDULE` on
    invalid fields or an unavailable new `action`/`send_prompt` target.
  - Material changes (`actionHash` — action/target/prompt/profile fields —
    `schedule` rule, `recurrence`, or `timezone`) bump `version` and recompute
    the next run when cadence/timezone changed; `name`, `enabled`, and
    `missedPolicy` alone never bump `version`. Past occurrences never rewrite.
- `DELETE /api/schedules/[id]` (admin) → `{ removed: boolean }` — physical delete
  cascading occurrence history (prefer `archive`). `POST /api/schedules/[id]/archive`
  (admin) → `200 { schedule }` (wire shape) or `404`: hides from list, pauses,
  stops future dispatch, retains occurrences, and is idempotent.
- `POST /api/schedules/[id]/run` (admin) — manual occurrence at the current
  definition version with normal overlap rules; cadence untouched. Optional
  `{ idempotencyKey? }` (non-empty, ≤128 chars); same key replays with `200`.
  Returns `201 { occurrence, created: true }`, or errors: `409`
  `OVERLAP_CONFLICT` (`activeOccurrenceId`) while an occurrence is dispatching/
  waiting/running, `409` `ARCHIVED` or `REVISION_CONFLICT`, `404`
  `TARGET_UNAVAILABLE`, `422` `INVALID_SCHEDULE`.
- `GET /api/schedules/[id]/runs?limit=&offset=` → `{ runs, nextOffset }` (default
  50, max 100, newest first; `404` unknown/internal). Each occurrence:
  `{ id, scheduleId, scheduleVersion, scheduledFor, status, sessionId, runId, turnId, failureCode, errorSummary, actor, createdAt, startedAt, endedAt }`.
- `POST /api/schedules/[id]/runs/[runId]/cancel` (admin) → `200 { occurrence }`
  or `404`: removes a still-queued prompt from its queue, or cancels a workflow
  run via the workflow cancel service. Refused with `409` `CANCEL_CONFLICT` for a
  `create_session` occurrence that already created its session or other
  non-cancelable states (e.g. `waiting_approval`, already drained).

### Occurrences and notifications

Statuses: `scheduled`, `dispatching`, `waiting_approval`, `running`,
`delivered`, `completed` (historical-only), `succeeded`, `failed`,
`interrupted`, `missed`, `skipped_overlap`, `canceled`. Terminal meanings never
collapse: `delivered` = prompt queued or session created (NOT agent success;
terminal for `send_prompt`/`create_session`); `succeeded` = only a
`start_workflow` occurrence whose workflow run reached `succeeded` (reconciled
from canonical run state). After downtime, `skip` records `missed` (bounded
probe) and `catchup_once` dispatches only missed instants ≤15 minutes old;
failed occurrences are never auto-retried.

Attention-only push notifications (`kind: "schedule"`, deep link to the
occurrence, no approval action) fire only for `waiting_approval`, `failed`,
`interrupted`, and `missed`; delivery/completion are quiet. Changes broadcast
`schedule_changed` on `/ws/events`.

## Codex model catalog

Codex's model field is free text; when blank, Codex's own config decides and Stoa
passes no `--model` flag. Stoa keeps no static Codex catalog.

- `GET /api/codex-models` (admin) → `{ models: ModelOption[] }` from the installed
  CLI (`codex debug models`, with offline bundled fallback), capped at 100
  entries and cached 60 s per process. Requires `requireAdmin` plus a
  same-origin `Sec-Fetch-Site` check: if the header is present and not
  `same-origin` or `none` → `403 { error: "cross-origin request refused" }`. Any
  failure (missing binary, timeout, malformed output) returns `{ models: [] }`
  and the field falls back to free text. Fixed local argv, no user tokens or
  network fetch; only slug, display name, and visibility are read.

## WebSocket interfaces

`server.ts` handles `/ws/events` and `/ws/terminal` and leaves other upgrades
(e.g. HMR) to Next.js. Both enforce an Origin allowlist on upgrade even when auth
is off: same-host origins, `STOA_ALLOWED_ORIGINS`, and live tunnel origins in
`~/.stoa/shared-origins` (read per upgrade). Tokens are accepted via auth cookie,
`Authorization: Bearer`, or `?token=`. Failed auth or origin checks close the TCP
socket with `401`.

### `/ws/events` (read-only, `admin` and `observer`)

Clients send no application messages; server pushes JSON text frames:

- `{ type: "status", deltas: StatusDelta[] }` — sent on the status tick only when
  a session's status, `lastLine`, rate-limit state, or prompt presence changed.
  Each delta has `id`, `name`, `status`, `lastLine`, `rateLimit`, `hasPrompt`.
  Connecting resets the snapshot so new clients get current statuses promptly.
  Deltas do not announce removals; clients reconcile via
  `GET /api/sessions/status` (`{ statuses }` keyed by session id; each entry:
  `{ sessionName, status, lastLine, claudeSessionId, agentType, rateLimit, hasPrompt, verifyStatus, verifyRanAt, verifyOutput, cwd }`).
- `{ type: "schedule_changed", scheduleId, occurrenceId? }` — a task definition
  or occurrence changed; refetch schedule queries. (Broadcast carries ids only,
  never prompt bodies.)

Ignore unknown `type` values; on reconnect, refetch status and schedule data once
because frames sent while disconnected are lost.

### `/ws/terminal` (write surface, `admin` only)

An `observer` upgrade is rejected with `401` `"read-only (observer) token"`.
Common JSON text frames:

- Client → server: `{ type: "input", data }` (raw input),
  `{ type: "command", data }` (`data` + `"\r"`), `{ type: "resize", cols, rows }`.
- Server → client: `{ type: "output", data }`, `{ type: "exit", code }`,
  `{ type: "error", message }` (plus mode-specific `{ type: "reset" }` below).

Backend modes:

- **tmux** (default macOS/Linux): each socket spawns a disposable interactive
  shell pty in the home directory at 80×24. The client attaches by sending
  `tmux attach` via `command`/`input`. Socket close (or shell exit) kills that
  shell pty, never the tmux session itself.
- **pty** (default Windows or `STOA_BACKEND=pty`): socket subscribes through
  `PtyTransport`. Client first sends `{ type: "attach", key, spawn?, observer? }`:
  - `key` = backend session key; internal sessions and ambiguous duplicate-key
    mappings are rejected with an `error` frame.
  - `spawn` (`{ binary?, args?, cwd?, env?, envMode? }`, optional) is forwarded to
    the transport when starting a not-yet-running session.
  - `observer: true` makes this socket read-only: its later `input`, `command`,
    and `resize` frames are ignored.
  - Server sends `{ type: "reset" }` before a snapshot replay so the client
    clears its buffer instead of layering a duplicate.
  - Socket close detaches this client and leaves the session running.
