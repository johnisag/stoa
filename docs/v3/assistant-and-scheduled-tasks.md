# Scheduled tasks

**Status:** Current behavior specification for Stoa's durable scheduled tasks.

**Last verified:** 2026-12-24 (`lib/schedule-*.ts`, `lib/scheduler.ts`, `app/api/schedules/**`, `components/views/TasksView/**`).

Section numbers 6–10 and the `SCH-###` labels are retained because code and test comments reference them; `SCH-UI-###` UI labels live in
[product-experience.md](product-experience.md). The filename is kept for existing links. For HTTP request/response shapes and status codes, see
[`docs/api.md`](../api.md#scheduled-tasks).

The My Stoa assistant and its APIs were removed on 2026-12-22. Dormant `assistant_conversations` / `assistant_messages` rows are never read by any
live route or UI, and the `assistant_turn` task kind is retired history only (§6.2).

## 6. Scheduled-task model

### 6.1 Execution boundary

- Tasks fire **only while the Stoa server process is running** — no OS service is installed and a shut-down machine never wakes. Fleet keeps its own
  campaign scheduler; scheduled tasks do not use Fleet leases or admission.
- One server-owned loop (`startScheduler` in `lib/schedule-lifecycle.ts`, armed once in `server.ts`) drives every task (§7.2). Routes and MCP tools
  never arm a loop.
- Each task pairs one validated **action** with one **cadence rule**, dispatched through per-kind validator, preflight, executor, and recovery
  handlers in `lib/schedule-targets.ts`. Arbitrary Command actions, shell commands, and HTTP callbacks are not schedulable.
- Side effects use in-process canonical services, never loopback HTTP: `send_prompt` and `create_session` prompts enter the in-memory prompt queue
  (`lib/prompt-queue.ts`), delivered by the status ticker at an idle turn boundary. `start_workflow` calls `startPipeline` (`lib/pipeline/start.ts`):
  durable `workflow_runs` owned by the workflow itself (`workflow_worker` launch profiles), surviving browser disconnects, cancelable, and needing
  **no interactive conductor session**.

### 6.2 Definition and targets

`wireSchedule(row)` (`lib/schedule-definition.ts`) returns row columns plus camelCase `action`, `actionHash` (SHA-256 hex of canonical
`{ kind, target, prompt? }` JSON, re-checked before dispatch), `schedule` (or `null` for legacy recurrence), `timezone`, `missedPolicy` (`"skip"`
default, or `"catchup_once"`), `nextRunAt` (`null` while paused `enabled !== 1` even though stored `next_run_at` keeps its value), `lastOccurrenceId`,
`lastOccurrenceStatus` (joined on read), `lastError`, `actor` (`"operator"` or `"mcp"` for new tasks; `"assistant_proposal"` historical only), and
`version`. `recurrence` and `schedule` are mutually exclusive.

- **`send_prompt` — `{ kind: "send_prompt", sessionId, prompt }`:** target session must exist and be an interactive session role
  (`isInteractiveSessionRole`); server-owned/internal targets are hidden from reads and refused. Prompt is trimmed, non-empty, at most 20,000
  characters. At most 100 enabled `send_prompt` tasks per session (`SCHEDULE_MAX_PER_SESSION`), checked on enabled create and enabled retargeting to
  another session. If the identical prompt is already pending in the queue, nothing new is enqueued and the occurrence ends `skipped_overlap`
  (`errorSummary`: `"identical prompt still queued — coalesced"`); otherwise it is queued and the occurrence ends `delivered` with `sessionId`
  (queued, not proof the agent finished). Preflight failure (session deleted or no longer interactive) disables the task with a bounded `lastError`
  and records no occurrence. Hard-deleting a session also deletes its schedules (`deleteSchedulesForSession`).
- **`create_session` — `{ kind: "create_session", projectId, agentType?, model?, name?, prompt }`:** `projectId` is required and must be an existing
  registered project (`getProject`), never auto-registered here. Validation uses `validateCreateSessionParams` (`lib/command/actions.ts`): `agentType`
  must be supported (defaults to `claude`); `model` is kept only if in the static catalog (`getModelOptions(agentType)`), else dropped to the provider
  default; `name` is sanitized; `prompt` non-empty, ≤20,000 chars; stored target JSON ≤8 KiB. Execution calls `executeCreateSession` with
  `working_directory` from the project's current folder and auto-approve hard-wired **off**, then queues the seed prompt, ending `delivered` with the
  new `sessionId` (not task completion). Missing project disables at due preflight (`404 TARGET_UNAVAILABLE` on create / Run now); an unrecoverable
  mid-creation crash is handled by recovery (§7.4).
- **`start_workflow` — `{ kind: "start_workflow", workflowId, revision }`:** `revision` is a positive integer or `"follow_latest"`. Preflight checks
  that the saved workflow row exists and, for a pinned integer, that it equals the **current** revision (`follow_latest` runs whatever is current);
  a missing workflow or outdated pin disables the task with an explicit `lastError` at preflight and records no occurrence. Execution parses the
  current `BuilderDoc`; a malformed doc or non-executable spec fails that occurrence `EXECUTOR_FAILED` and pauses the task. Execution calls
  `startPipeline` with `idempotencyKey = occurrence.id`,
  `definition: { id, revision }`, and `maxParallelism = workflow.executionDefaults.agentCount`. The occurrence stays `running` and is reconciled on
  ticks against the workflow run view: `succeeded` → `succeeded`; `failed`, `partial`, `canceled`, or `interrupted` → `failed` (`EXECUTOR_FAILED`).

**Retired `assistant_turn` (history only)** stays in the TypeScript/DB kind union so legacy rows read back as `assistant_turn` and are never
reinterpreted as `send_prompt`:

- Its validator always rejects (`422 INVALID_SCHEDULE`) on create and edit, and the form never offers it. Migration
  `pause_retired_assistant_turn_schedules` paused every enabled row.
- Its preflight returns false (a due leftover row is disabled with the retired diagnostic). Legacy occurrences still `running` or `waiting_approval`
  settle `canceled` through progression or recovery; operator cancel returns `409`.
- In **Tasks**, retired tasks show a `Retired` badge with read-only history plus archive/delete management only (no Edit, Pause/Enable, or Run now).

### 6.3 Schedule rules

```ts
type StoaSchedule =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number; anchorAt: string }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekdays: number[]; hour: number; minute: number };
```

`validateScheduleRule` (`lib/schedule-rules.ts`) rejects unknown fields and enforces:

- `once`: `runAt` is a UTC ISO instant strictly in the future (`Z`, `±hh:mm`, or date-only `YYYY-MM-DD`; offset-less date-times rejected so parsing
  never depends on host timezone). Once fired or recorded `missed`, the rule is spent and the task disables itself.
- `interval`: integer `everyMinutes` 5–43,200 (5 minutes to 30 days) and a valid UTC `anchorAt` (may be past). Fires on the fixed UTC grid
  `anchorAt + k * everyMinutes` strictly after the reference instant — independent of tick latency and DST.
- `daily`: integer `hour` 0–23, `minute` 0–59, and `timezone`. `weekly`: non-empty `weekdays` of integers 1 (Monday)–7 (Sunday) (deduplicated and
  sorted on save), `hour`/`minute`, and `timezone`.
- `timezone` is required for `daily`/`weekly` and must be an IANA zone accepted by `Intl.DateTimeFormat` containing a letter (bare offsets like
  `+02:00` rejected). `once`/`interval` and legacy `recurrence` rows store `timezone = null`.

A task carries **either** `schedule` **or** legacy `recurrence` (`lib/dispatch/recurrence.ts`: `hourly` = 1 h, `daily` = 24 h, `weekly` = 7 d in fixed
UTC milliseconds, drifting across DST; `"once"` means no recurrence). A v2 body with both or neither is `422 INVALID_SCHEDULE`. Legacy first fire
(`computeFirstRunAt`): recurring without `runAt` fires one interval after creation; recurring with a past `runAt` jumps to the next future grid point;
one-shot with a past `runAt` fires as soon as due. A v2 write using `recurrence` starts one legacy interval from now. Cron expressions, sub-minute
cadences, webhook/event triggers, auto-retries, and cross-task dependencies are unsupported. Wall-clock timezone and DST math rules are in §7.1.

### 6.4 Occurrence ledger

Every dispatch, skip, or miss writes an immutable `schedule_runs` row with the definition snapshot (`version`, `action`, `schedule`, `recurrence`,
`timezone`, `missedPolicy`), `action_hash`, `scheduled_for`, `idempotency_key` (unique with `schedule_id`), `status`, `dispatch_lease_json`, links
(`session_id`, `run_id`, `turn_id` on historical rows), bounded `failure_code`/`error_summary` (single line, ≤200 chars), `actor`, and
`created_at`/`started_at`/`ended_at`. `schedule_id` is `ON DELETE CASCADE` (foreign keys on).

The API returns camelCase `ScheduleOccurrence` (`wireScheduleRun`), omitting snapshot, lease, and hash columns. `scheduledFor` is the intended UTC
instant (creation time for Run now); `endedAt` is set only on terminal transition; occurrence `actor` is `"scheduler"` (tick), `"operator"` (Run
now), or `"recovery"` (missed/catch-up) — canceling does not change `actor`.

Active statuses (`SCHEDULE_ACTIVE_RUN_STATUSES`, used by overlap and recovery):

- `dispatching` — persisted with a 120-second lease before the side effect runs; cancel in this state returns `409`.
- `running` — a `start_workflow` run has launched and its canonical run has not reached a terminal status.
- `waiting_approval` — written only on historical `assistant_turn` rows; still treated as active.

Terminal statuses (`SCHEDULE_TERMINAL_RUN_STATUSES`) are guarded on active statuses, so a late executor result never overwrites an operator cancel:

| Status            | Meaning                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `delivered`       | Prompt queued, or session created with seed prompt queued. Not task success; a still-queued prompt can still be canceled.        |
| `succeeded`       | Linked workflow run reached `succeeded` (says nothing about tests unless verified separately).                                   |
| `failed`          | `EXECUTOR_FAILED`, `ACTION_HASH_MISMATCH`, `RECOVERY_BLOCKED`, or `TARGET_UNAVAILABLE` inside `execute`. Never auto-retried.     |
| `interrupted`     | In-flight work at shutdown or executor throw after side effects became possible was not proven complete. Never blindly re-fired. |
| `missed`          | Elapsed instant skipped by the missed policy (`errorSummary` notes coalesced older instants).                                    |
| `skipped_overlap` | Previous occurrence still active, or an identical `send_prompt` prompt still queued.                                             |
| `canceled`        | Operator canceled a queued prompt or workflow run (or legacy `assistant_turn` settled canceled).                                 |
| `completed`       | Historical `assistant_turn` rows only; current code never writes it.                                                             |

`scheduled` is in the status/label union for forward compatibility but never inserted: new occurrences start at `dispatching` or a terminal skip/miss.

## 7. Scheduler semantics

### 7.1 Time and DST

**SCH-001** Persisted and compared instants are UTC ISO strings. Wall-clock math uses Node `Intl.DateTimeFormat` (`formatToParts`) with a memoized
formatter per IANA zone — never host-locale parsing or hardcoded offsets; pure-UTC rules do epoch-millisecond arithmetic.

**SCH-002** A nonexistent local time in a spring-forward gap skips that local day (`skipped_gap`) and computes the next valid day; an ambiguous local
time in a fall-back overlap picks the **earlier** UTC instant (`ambiguous_earlier`), firing at most once per local day. Fixed `interval` and
`recurrence` cadences are unaffected by DST.

**SCH-003** Material changes — `actionHash` (kind, target, prompt), `schedule`, `recurrence`, or `timezone` — bump `version` (starts at 1) by 1. A
`schedule` or `recurrence` change recomputes `next_run_at` from now (`firstRunForDefinition`); a timezone-only change recomputes via `nextRuleRunAt`;
an action-only change bumps `version` without recomputing `next_run_at`. Changing only `name`, `enabled`, or `missedPolicy` never bumps `version`, and
past occurrences never rewrite. Editing an archived task is refused (`409 ARCHIVED`).

### 7.2 Due dispatch and idempotency

**SCH-010** One server-owned `setInterval` runs every 30 seconds (`SCHEDULER_TICK_INTERVAL_MS = 30_000`, `.unref()`ed, cleared on server `close`).
Every tick awaits startup recovery (`boot`) first, expires stale `dispatching` leases older than 120 s (`expireStaleDispatchLeases`), then reads at
most 50 due rows (`next_run_at <= now`, ascending) processed with at most 4 concurrent workers (`SCHEDULE_MAX_CONCURRENT_TARGETS`). One bad row is
logged without aborting the batch. Routes never start another loop.

**SCH-011** Target `preflight` runs before the transaction: an unavailable target disables the task with a bounded `lastError` and writes no
occurrence (`target-gone`). Inside one SQLite transaction (`planBody`):

1. Re-read and require `enabled = 1`, unchanged `version`, and unchanged `next_run_at` — otherwise abort (`blocked`).
2. Look up `(schedule_id, idempotency_key)` where the key is the UTC ISO due instant: if present, advance cadence and stop (`duplicate`).
3. Re-check `action_hash` (for v2 rows carrying one): on mismatch insert `failed` (`ACTION_HASH_MISMATCH`), advance cadence, set `lastError`, and stop
   after commit.
4. If any active occurrence (`dispatching`, `waiting_approval`, `running`) exists, insert `skipped_overlap` and advance cadence.
5. Otherwise insert `dispatching` with its snapshot and lease `{ owner: "scheduler-<pid>", expiresAt: now + 120s }` and advance cadence via a guarded
   `UPDATE ... WHERE next_run_at = ? AND enabled = 1` (or spent-one-shot disable). A zero-row update throws and rolls back the transaction.

Only after commit does `executePlanned` call the executor.

**SCH-012** Unique index, transaction, and guarded cadence update make occurrence dispatch idempotent per `(task, due instant)` — not a claim of
exactly-once external side effects after arbitrary process crashes.

**SCH-013** On executor resolution `resolveActiveScheduleRun` clears the lease and fills `sessionId`/`runId` with `COALESCE` (never erasing an
existing link). Sync `send_prompt`/`create_session` resolve immediately (`delivered`, coalesced `skipped_overlap`, or `interrupted`/`failed`);
`start_workflow` stays `running` until tick reconciliation (`reconcileLongRunningOccurrences` against `getWorkflowRunView`). An executor throw marks
`interrupted` (`EXECUTOR_FAILED`) — never blindly re-fired.

**SCH-014** Pause (`enabled = false`) stops new dispatches but never kills or cancels active work. The Tasks UI sends `{ enabled, version }` on the v2
path (version-checked, no version bump, stored `next_run_at` kept; wire `nextRunAt` is `null` while paused). On resume with a past `next_run_at`, the
next tick dispatches that one elapsed instant once and advances past `max(dueMs, now)` — missed policy runs only at startup (§7.4, SCH-034). Canceling
an occurrence is separate (§9).

### 7.3 Overlap and Run now

**SCH-020** When an occurrence is still active (`dispatching`, `waiting_approval`, `running`) at a due instant, `planBody` writes `skipped_overlap`
(naming the active occurrence id in `errorSummary`) and advances to the next future instant. For `send_prompt`, queue-level coalescing is a second
guard that also ends in `skipped_overlap` when an identical prompt is still waiting in the queue.

**SCH-021** **Run now** (`runScheduledTaskNow`) creates a manual occurrence at the current `version` with `scheduled_for = now` and
`actor = "operator"`. It is allowed while **paused** (runs once without enabling or touching/consuming `next_run_at`; updates `lastOccurrenceId` and
`last_run_at`), refuses archived tasks (`409 ARCHIVED`), unavailable targets (`404 TARGET_UNAVAILABLE`, without disabling the task), and version races
(`409 REVISION_CONFLICT`). It applies the same active-occurrence check but returns `409 OVERLAP_CONFLICT` with `activeOccurrenceId` instead of a skip
row — a manual request is never silently skipped (Tasks shows a conflict banner linking to the blocking occurrence). Optional `idempotencyKey` (1–128
chars, else `manual-<uuid>`): a repeat returns `200 { created: false, occurrence }`; a fresh run `201 { created: true, occurrence }`.

### 7.4 Downtime and recovery

**SCH-030** `startScheduler` runs `recoverSchedulesAtStartup` immediately and every tick awaits it before dispatching. Startup reconciliation resolves
every active (`dispatching`, `waiting_approval`, `running`) occurrence through its target's `recover` handler (current handlers settle by kind
regardless of whether the lease belongs to this process). During uptime, expired `dispatching` leases go through the same per-kind recovery:

- `send_prompt` → `interrupted` (`INTERRUPTED`): the in-memory queue dies with the process, so enqueue may or may not have happened.
- `create_session` → `failed` (`RECOVERY_BLOCKED`) **and pauses the task** (`lastError: "recovery ambiguous — blocked for inspection"`): a session may
  exist without a linkable identity.
- `start_workflow`: looks up `workflow_runs` by idempotency key (`occurrence.id`, persisted before workers spawn). No row → `interrupted`
  (`INTERRUPTED`); terminal run → `succeeded` or `failed` (`EXECUTOR_FAILED`); still pending/running → `interrupted` (workflow startup reconciliation
  also marks non-terminal runs `interrupted`).
- `assistant_turn` (legacy) → `canceled` with the retired diagnostic.

**SCH-031** Missed policies apply **at startup only** to enabled tasks whose `next_run_at` has passed (≤500 due rows per pass; elapsed wall-clock
probes capped at 200 — when truncated, cadence advance anchors from `now` so recovery lands in the future). Under `skip` (default), one `missed`
record is written for the latest elapsed instant (noting coalesced older instants in `errorSummary`) and cadence jumps straight to the next future
instant — no backlog replay. A spent `once` disables the task.

**SCH-032** Under `catchup_once`, if the latest elapsed instant is at most 15 minutes old (`CATCHUP_ONCE_MAX_AGE_MINUTES = 15`), older instants
coalesce into one `missed` record (written without advancing cadence) and that latest instant is dispatched once through normal preflight/hash/overlap
(`dispatchInstant`). Older than 15 minutes behaves as `skip`; a one-time task becomes `missed` and disabled, leaving Run now as the manual option.

**SCH-033** Recovery never silently marks ambiguous side effects delivered or blindly re-fires them: for `send_prompt`/`create_session` it records
`interrupted` or quarantines with `RECOVERY_BLOCKED` (`failed` + task disabled); `start_workflow` recovers exact run identity from its persisted
idempotency key.

**SCH-034** Stoa never auto-retries `failed` or `interrupted` occurrences — the operator inspects and uses Run now. Overdue rows observed during
ordinary uptime (e.g. host sleep with the server process still alive) do **not** use the startup missed policy: the next tick fires the elapsed due
instant once and advances past `max(dueMs, now)`, skipping intermediate instants without writing `missed` rows.

## 8. Notifications and observability

- **Web Push** fires only for `SCHEDULE_ATTENTION_STATUSES` (`lib/schedule-notifications.ts`): `failed` (incl. hash mismatch), `interrupted`,
  `missed`, plus historical `waiting_approval`. `delivered`, `succeeded`, `running`, and `skipped_overlap` update the UI silently. Payloads use
  `kind: "schedule"`, a tag per occurrence (a new banner replaces only that occurrence's), and URL
  `/?action=tasks&schedule=<scheduleId>&run=<occurrenceId>` which Tasks consumes to open the task and highlight the occurrence. They carry no
  approve/stop buttons, session binding, or prompt bodies (`/respond` unreachable, no blind keystrokes). Push failures are caught/logged and never
  break dispatch, tick, or recovery, and follow the normal push subscription policy.
- State changes broadcast `{ type: "schedule_changed", scheduleId, occurrenceId? }` on `/ws/events` to invalidate client queries. Definition `actor`
  is `operator` or `mcp` (historical `assistant_proposal`); occurrence `actor` values are `scheduler`, `operator`, `recovery` (§6.4).
- Logs are single-line, whitespace-collapsed, ≤200 chars (`boundedSummary`) with ids, action kind, status, failure code, and `durationMs` — never
  prompt bodies or credentials. Tasks detail shows next run in the rule's timezone (or UTC) and UTC instant plus plain-words status labels; the form
  defaults wall-clock rules to the browser's IANA zone.

## 9. API and MCP surface

All `/api/schedules` mutations call `requireAdmin` (and all routes sit behind normal request auth); GET routes do not separately call `requireAdmin`.
Full bodies and status codes are in [`docs/api.md`](../api.md#scheduled-tasks):

- `GET /api/schedules` (`?limit=&offset=`, default 50, max 100 → `{ schedules, nextOffset }`, non-archived, enabled first then soonest `next_run_at`)
  and `GET /api/schedules/[id]` (wire schedule; archived tasks remain readable by id; `404` unknown or internal target).
- `POST /api/schedules` — v2 `{ name?, enabled?, action, schedule | recurrence, timezone?, missedPolicy?, actor? }` → `201` wire schedule
  (`422 INVALID_SCHEDULE` field/rule/cap error, `404 TARGET_UNAVAILABLE` preflight failure); or legacy
  `{ sessionId, prompt, recurrence?, runAt?, name? }` → raw row (`400` legacy validation).
- `PATCH /api/schedules/[id]` — v2 merge of `action`, `schedule`, `recurrence`, `timezone`, `missedPolicy`, `name`, `enabled` with optional `version`
  (stale → `409 REVISION_CONFLICT` with `current: { version, updatedAt }`; archived → `409 ARCHIVED`); or legacy `{ enabled: boolean }` alone (no
  version check/bump, returns raw `ScheduleRow`).
- `DELETE /api/schedules/[id]` (`{ removed: boolean }`), `POST /api/schedules/[id]/archive` (`{ schedule }`), `POST /api/schedules/[id]/run` (Run now,
  §7.3), `GET /api/schedules/[id]/runs` (`ScheduleOccurrence` newest first, default 50 max 100), and `POST /api/schedules/[id]/runs/[runId]/cancel`.

**Archive and delete.** Archive is idempotent and sets `archived_at` and `enabled = 0`: hidden from the list, keeps all occurrences, and does not
cancel work already in flight, but refuses v2 edits and Run now (`409 ARCHIVED`); there is no unarchive route. Exception: the legacy
`{ enabled: true }` PATCH path has no archive check, so sending it for an archived id sets `enabled = 1` and lets the row dispatch again. Delete
physically removes the row and cascades all `schedule_runs` (`ON DELETE CASCADE`) — irreversible, with a Tasks confirmation warning that run history
is removed; MCP `schedule_delete` also physically deletes. Hard-deleting a target session likewise deletes its schedules.

**Actor and cancel rules.** V2 `POST` `actor` is fail-closed: only exact `"mcp"` is honored (forced `enabled = false` regardless of body); every other
value becomes `"operator"`, and no request can set `assistant_proposal`. Tasks shows "Proposed — enable to confirm" (and an Enable button) for `mcp`
or historical `assistant_proposal` definitions until enabled. Cancel (`cancelScheduleOccurrence`, `POST .../runs/[runId]/cancel`) returns
`409 CANCEL_CONFLICT` unless `send_prompt` is `delivered` and still in the in-memory queue (removed from queue; already typed or non-`delivered` →
`409`), or `start_workflow` is `running` with a `runId` (calls `cancelWorkflowRun` and marks `canceled`). `create_session` is never cancelable
(`409`); retired `assistant_turn` and `dispatching` rows also return `409`.

Orchestration MCP tools (`mcp/orchestration-server.ts`, `mcp/orchestration-tools.ts`) call the same HTTP routes via loopback `apiCall`:

- `schedule_create` with `action` + `schedule`/`recurrence` sends `actor: "mcp", enabled: false` → created **paused** for human confirmation.
- `schedule_create` with only `prompt` (plus optional `sessionId`, `recurrence`, `runAt`, `name`) sends the legacy body without `actor` → created
  **enabled**, with `sessionId` defaulting to the calling Stoa session (`CONDUCTOR_SESSION_ID` / own id).
- `schedule_list` summarizes page one (id, label, cadence or `paused`, action kind, session prefix, next run, 80-char prompt preview).
  `schedule_delete` calls `DELETE /api/schedules/[id]` (physical cascade delete, not archive).

Removed routes returning `404`: `/api/assistant/conversations` (and subpaths), `/api/ask`, `/api/command/propose`, `/api/command/preview`,
`/api/command/execute`. The only remaining `/api/command` routes are `/api/command/generate-workflow` and `/api/command/generate-workflow/manifest`
for one-shot workflow draft generation (see [workflows.md](workflows.md)); `runAsk` (`lib/ask.ts`, `ASK_PROVIDERS`: `claude`, `codex`, `hermes`,
`prime`) is that generator's non-interactive CLI seam. `lib/command/` validators and `executeCreateSession` remain used by live schedule target
validation and workflow generation.

## 10. Verification

Tests in `test/` lock these behaviors on in-memory SQLite, fake clocks, and fake/injected target services — no real agent CLI, `tmux`, or provider
credentials are required. Rule validation and DST math live in `test/schedule-rules.test.ts`; hashing, PATCH merge, version rules, next-run math,
batching/concurrency, hash mismatch, overlap, Run now, per-target cancel, archive, and legacy recurrence in `test/scheduler.test.ts`,
`test/scheduler-v2.test.ts`, and `test/schedule-targets-v310.test.ts`; startup recovery, quarantine, missed policies, and single-loop wiring in
`test/scheduler-recovery.test.ts` and `test/server-scheduler-wiring.test.ts`.

Form serialization and push policy live in `test/schedule-form.test.ts` and `test/schedule-notifications.test.ts`; route contracts and schema indexes
in `test/schedules-route.test.ts`, `test/schedule-runs-route.test.ts`, and `test/v3-schema-indexes.test.ts`; `assistant_turn` retirement, MCP tools,
and session-delete orphan cleanup in `test/assistant-turn-retirement.test.ts`, `test/scheduler-mcp.test.ts`, and
`test/channel-schedule-orphan-cleanup.test.ts`; Tasks UI flows and deep-link highlight in `test/tasks-view.test.tsx`, `test/tasks-view-form.test.tsx`,
and `test/tasks-view-surface.test.tsx`.
