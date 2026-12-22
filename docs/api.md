# Session Coordination API

**Status:** Current.
**Last verified:** 2026-12-22, after the removal of the My Stoa assistant surface
(assistant conversation routes) and the Command propose/preview/execute routes;
`assistant_turn` tasks are retired (paused, read-only history).

These HTTP primitives let external scripts, CI systems, and agents inspect or steer a
running Stoa session. They use the same access control as the other session routes.
For contributor architecture and the broader MCP surface, see [AGENTS.md](../AGENTS.md).

## POST `/api/sessions/[id]/read`

Read a session's rendered screen without sending input.

Request body:

```json
{
  "maxLines": 50
}
```

`maxLines` is optional and limits the response to the last N lines.

Response (`200`):

```json
{
  "content": "the rendered terminal output...",
  "lastLine": "user@host:~/project$ ",
  "status": "idle"
}
```

Errors:

- `400` — session is not running;
- `403` — session access denied;
- `404` — session not found.

## POST `/api/sessions/[id]/wait`

Wait for a session to reach a target status. Stoa polls the rendered-screen status
detector until the target is reached or the timeout expires.

Request body:

```json
{
  "target": "waiting",
  "timeoutMs": 120000,
  "pollIntervalMs": 1000
}
```

- `target` is required: `running`, `waiting`, `idle`, `error`, or `dead`.
- `timeoutMs` is optional: default 120000 (2 minutes), maximum 300000 (5 minutes).
- `pollIntervalMs` is optional: default 1000, minimum 250.

Response (`200`):

```json
{
  "status": "waiting",
  "matched": true,
  "elapsedMs": 3420,
  "lastLine": "[Y/n]"
}
```

`matched` reports whether the target was reached before timeout.

## POST `/api/sessions/[id]/send-keys`

Send text input to a session. Use `wait` and `read` to inspect the rendered prompt
before sending input; never send blind unattended confirmations.

```json
{
  "text": "y",
  "pressEnter": true
}
```

## Prompt-then-wait example

```bash
curl -X POST http://localhost:3011/api/sessions/sess_abc/wait \
  -H "Content-Type: application/json" \
  -d '{"target": "waiting", "timeoutMs": 60000}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/read \
  -H "Content-Type: application/json" \
  -d '{"maxLines": 10}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/send-keys \
  -H "Content-Type: application/json" \
  -d '{"text": "y", "pressEnter": true}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/wait \
  -H "Content-Type: application/json" \
  -d '{"target": "idle", "timeoutMs": 120000}'
```

When Stoa authentication is enabled, send the access token using the same
authentication mechanism as every other API request. Loopback trust and tunnel
security are covered in the [setup guide](setup/README.md).

## Security and limits

All operations pass through `genericSessionRouteAccess`. Inaccessible or unknown
sessions are rejected before any backend operation. The `wait` timeout is capped at
five minutes to bound held requests.

Reading a rendered screen is not proof that a command succeeded. Automation must
validate the actual result and fail closed on ambiguous prompts. In particular, a
single affirmative keystroke may authorize a dangerous action; unattended input
requires an explicit structural safety policy, not a phrase denylist.

## Saved workflows

Definitions live in `saved_workflows` and version by an optimistic-concurrency
`revision`. Every saved graph is validated: only an executable graph is persisted.
Errors use `{ error: string }` plus `code` (`INVALID_WORKFLOW` | `REVISION_CONFLICT`
| `IDEMPOTENCY_CONFLICT`) and, for `INVALID_WORKFLOW`, `errors`
(`WorkflowFieldError[]`); a revision conflict also carries `current:
{ revision, updatedAt }`.

### `GET /api/saved-workflows`

List (newest first). Response: `{ workflows: SavedWorkflow[] }`.

### `POST /api/saved-workflows` (admin)

Body: `{ name, doc, executionDefaults?, sourceManifest? }` where `executionDefaults`
is `{ agentCount: 1..40 }` (default 4) and `sourceManifest` is the optional
latest-generation specification manifest (its digest is recomputed server-side).
Responses: `201 { workflow }`; `400` malformed body (including a malformed
`sourceManifest`); `422 { error, code: "INVALID_WORKFLOW", errors }` when the graph
is not executable.

### `GET /api/saved-workflows/[id]`

Response: `{ workflow }` (includes `revision`, `executionDefaults`, and
`sourceManifest` — null when the workflow was never generated from a source);
`404` unknown id.

### `PATCH /api/saved-workflows/[id]` (admin)

Body: `{ name, doc, revision, executionDefaults?, sourceManifest? }` (omit
`sourceManifest` to clear it). Responses: `{ workflow }`; `404` unknown; `422`
invalid graph; `409 { error, code: "REVISION_CONFLICT",
current: { revision, updatedAt } }` when the saved row moved past the caller's
revision (nothing is written). A material change (graph content, name, execution
defaults, or a changed source-manifest digest) increments the revision;
re-saving the same manifest, moving nodes, or editing notes alone does not.

### `DELETE /api/saved-workflows/[id]`

Unchanged.

## Workflow generation (from specifications)

Generation-only: the conductor designs a graph; nothing runs until a separate
Start. Wire types live in `lib/pipeline/generation-contract.ts`. One active
generation per draft, in memory only — a retry after failure/cancellation is a
new explicit generation id; nothing is persisted or resumed.

### `POST /api/command/generate-workflow` (admin)

Body (`GenerateWorkflowRequest`): `{ draftId, generationId, projectId, source,
summary, agentCount, sameProfileForAll, conductor, worker }` — `source` is
exactly one `{ kind: "file" | "folder", path }` (absolute, inside the registered
project), `summary` is an optional string up to 4000 characters, `agentCount` is
1–40, and `conductor`/`worker` are `{ agent, model }` profiles validated against
the trusted catalogs (`model: null` keeps the harness default). With
`sameProfileForAll: true` both profiles must come from the verified
generator/worker intersection and are normalized to one shared selection.

Success (`200`): `GenerateWorkflowResponse` — `{ doc, executionDefaults,
manifest, generationId, warnings }`: the validated, laid-out `BuilderDoc` draft,
the normalized defaults, the source manifest (path/byte/SHA-256 entries plus a
canonical digest), the echoed generation id, and non-blocking notes (for
example ignored unsupported files). There is no run id.

Errors are `{ error, code, ... }`:

- `400 INVALID_REQUEST` — bad ids, unknown project-id shape, `agentCount` outside
  1..40, `summary` over 4000 characters, a profile the catalogs refuse, or
  same-for-all offering a harness outside that intersection.
- `422` with a `SPEC_*` code plus `path` — the source was rejected by the
  sandboxed import (missing, outside the project, a link, non-UTF-8, or past the
  20 files / 64 KiB each / 256 KiB total bounds). The message names the rule and
  the fix, never file contents.
- `409 GENERATION_IN_FLIGHT` with `activeGenerationId` — the draft already has an
  active generation.
- `422 INVALID_GENERATION_OUTPUT` with bounded `fields` (at most 20 entries of
  `{ stepId, message }`) — the conductor's structured output failed validation.
- `502 GENERATION_FAILED` — the conductor could not be reached or timed out
  (120 s budget).
- `500 GENERATION_FAILED` — an unexpected failure (audited; the message never
  carries a stack trace or a path).
- `409 GENERATION_CANCELED` — the request was canceled or the client
  disconnected; the conductor child was aborted.

### `POST /api/command/generate-workflow/manifest` (admin)

Preview only — it imports and bounds `{ projectId, source }` and returns
`{ manifest }` (file count, sizes, ignored count, digest) BEFORE Generate; it
launches nothing. Errors: `400 INVALID_REQUEST` (no `projectId`) or the same `422
SPEC_*` mapping as above.

## Workflow runs

Runs are durable rows in `workflow_runs` (SQLite): the run survives a server
restart as a record — a run that was live across a restart reads back
`interrupted`, and there is no automatic replay. Statuses: `pending`, `running`,
`succeeded`, `failed`, `partial`, `canceled`, `interrupted`. Canceling a run
aborts the executor at a poll boundary, terminates its exact owned workers, and
persists `canceled` idempotently.

### `POST /api/pipelines` (admin)

Shape A — start a saved revision: `{ workflowId, revision, idempotencyKey? }`.
Shape B — legacy raw spec (MCP): `{ spec, conductorSessionId?, idempotencyKey? }`
(the conductor is accepted but never required). Responses: `201 { run }` (a new
run; `200` on an idempotent replay of the same key + target); `400` malformed body,
invalid raw spec, or unknown conductor; `404` unknown workflow; `409
REVISION_CONFLICT` (the saved row is no longer at that revision) or
`IDEMPOTENCY_CONFLICT` (the key was used for a different target); `422
INVALID_WORKFLOW` (the saved doc is not executable). Shape A uses the definition's
`agentCount` as the maximum parallel workers.

### `GET /api/pipelines?limit=50&offset=0`

Bounded page of run summaries (no snapshots): `{ runs: WorkflowRunSummary[],
nextOffset }`, newest first; `nextOffset` is `null` on the last page. `limit`
defaults to 50 and clamps to 100.

### `GET /api/pipelines/[id]`

Response: `{ run }` (the full run view, including its snapshot); `404` unknown id.

### `POST /api/pipelines/[id]/cancel` (admin)

Response: `{ run }`; `404` unknown id. Repeated calls are idempotent.

## Scheduled tasks

Durable tasks fire a prompt into a session on a cadence (rows in `schedules`,
occurrences in `schedule_runs`). The legacy body shape is unchanged; a body
carrying `action` and/or `schedule` creates a v2 task. Persisted and returned
instants are UTC ISO strings; the server owns the single dispatch loop.

### `GET /api/schedules`

`{ schedules: [...], nextOffset }` — enabled first, then soonest next-run,
bounded (default 50, max 100); `?limit=&offset=` page it. Archived tasks never
appear (archive is the default removal). Each entry carries the legacy row
fields (`id`, `session_id`, `prompt`, `recurrence`, `next_run_at`, `enabled`)
plus the v2 fields: `version`, `action` (one of the kinds below),
`schedule` (the rule object, or null on a legacy row), `actionHash`,
`timezone`, `missedPolicy`, `nextRunAt` (null while paused), `archived_at`
(non-null once archived), `lastOccurrenceId`, `lastError`, `actor`, `createdAt`,
`updatedAt`.

### `POST /api/schedules` (admin)

Legacy: `{ sessionId, prompt, recurrence?, runAt?, name? }` → `201 { schedule }`
(hourly/daily/weekly fixed intervals, or a one-shot `runAt`; validation errors
are `400`).

V2: `{ name?, enabled?, action, schedule | recurrence, timezone?,
missedPolicy?, actor?: "mcp" }` where `action` is one of

- `{ kind: "send_prompt", sessionId, prompt }` — enqueue a prompt into an
  existing interactive session;
- `{ kind: "create_session", projectId, agentType?, model?, name?, prompt }` —
  create a session exactly as the internal session-creation boundary does
  (auto-approve stays off; `agentType` from the session catalog; a model outside
  the static catalog is dropped to the provider default; the seed prompt is
  delivered through the session's queue);
- `{ kind: "start_workflow", workflowId, revision }` — start a saved workflow;
  `revision` is a pinned integer (default) or the literal `"follow_latest"`.

The retired `assistant_turn` kind is no longer accepted and never dispatches:
an update paused every existing assistant-turn task, and its conversations,
tasks, and occurrences remain as read-only history.

and `schedule` is one of

- `{ kind: "once", runAt }` — a UTC instant in the future;
- `{ kind: "interval", everyMinutes (5–43200), anchorAt }`;
- `{ kind: "daily", hour (0–23), minute (0–59) }` — requires `timezone` (a
  valid IANA name); fires at that wall-clock time in the zone;
- `{ kind: "weekly", weekdays (ISO 1 Monday – 7 Sunday), hour, minute }` —
  requires `timezone`.

`recurrence` accepts `hourly` / `daily` / `weekly` (`"once"` means none) and
keeps the legacy fixed-interval math. `missedPolicy` is `"skip"` (default) or
`"catchup_once"` (recovery dispatches only a missed instant no older than 15
minutes). Responses: `201 { schedule }`; `422 { error, code:
"INVALID_SCHEDULE" }` for field/schedule validation; `404 { error, code:
"TARGET_UNAVAILABLE" }` for an unknown, inaccessible, archived-incompatible,
non-interactive, or server-owned target (missing project/workflow, or a pinned
workflow revision that is no longer current). Ordinary v2 tasks carry
`actor: "operator"`. The orchestration MCP server's advanced `action` shape
sends `actor: "mcp", enabled: false`; the service forces that task paused
until a human enables it in Tasks. A request cannot assert
`assistant_proposal`: that actor belonged to the retired assistant surface,
no new task can carry it, and historical `assistant_proposal` rows stay
paused. Legacy MCP prompt bodies keep their existing enabled behavior and
body shape.

### `GET /api/schedules/[id]`

`{ schedule }`; `404` unknown or inaccessible. An archived task stays readable
by id.

### `PATCH /api/schedules/[id]` (admin)

`{ enabled }` pauses/resumes (no version bump; `nextRunAt` reads null while
paused). A body with any v2 field (`action`, `schedule`, `recurrence`,
`timezone`, `missedPolicy`, `name`, `enabled`) plus an optional `version` is an
optimistic-concurrency edit: a material change (action, prompt, schedule,
recurrence, or timezone) bumps `version` and recomputes the next run, and past
occurrences never rewrite. Responses: `200 { schedule }`; `409 { error, code:
"REVISION_CONFLICT", current: { version, updatedAt } }` for a stale revision;
`409 { error, code: "ARCHIVED" }` for an archived task; `422`; `404`.

### `DELETE /api/schedules/[id]` (admin)

`{ removed: boolean }`. Physical deletion (confirmed operation): cascades the
occurrence history. Prefer `POST /api/schedules/[id]/archive`.

### `POST /api/schedules/[id]/archive` (admin)

The DEFAULT removal: the task is hidden from the list, paused (`enabled: 0`,
`nextRunAt: null`) and never dispatches again, while every occurrence is
retained. Idempotent. Responses: `200 { schedule }`; `404`.

### `POST /api/schedules/[id]/run` (admin)

Run now (SCH-021): a MANUAL occurrence at the current definition version with
the same approval and overlap rules; the cadence is untouched. Body:
`{ idempotencyKey? }` (a non-empty string of at most 128 characters) — a retry
with the same key returns the SAME occurrence (`200`). While an occurrence of
the task is still dispatching/waiting/running the response is `409 { error,
code: "OVERLAP_CONFLICT", activeOccurrenceId }` — a manual request is never
silently skipped. Other responses: `201 { occurrence, created: true }`; `409
{ code: "ARCHIVED" }` / `409 REVISION_CONFLICT`; `404 { code:
"TARGET_UNAVAILABLE" }`; `422`.

### `GET /api/schedules/[id]/runs`

The bounded occurrence history, newest first. `{ runs: [...], nextOffset }`;
`?limit=&offset=` page it (default 50, max 100). `404` unknown task. Each
occurrence is the camelCase `ScheduleOccurrence` (`id`, `scheduleId`,
`scheduleVersion`, `scheduledFor`, `status`, `sessionId`, `runId`, `turnId`,
`failureCode`, `errorSummary`, `actor`, `createdAt`, `startedAt`, `endedAt`).

### `POST /api/schedules/[id]/runs/[runId]/cancel` (admin)

Cancel ONE occurrence according to its target: a still-queued prompt is
removed from the queue; a workflow run is cancelled through the existing
cancel service. A create_session occurrence that already created its session
cannot be undone and is refused with `409 { error, code: "CANCEL_CONFLICT" }`
— the same code returned for any other non-cancelable state (already drained,
`waiting_approval`, dispatching). Responses: `200 { occurrence }`; `404`.

### Occurrences

Every due instant writes one immutable row in `schedule_runs` — the definition
snapshot it would run, its version, a unique (schedule, occurrence key) pair,
and a status: `scheduled`, `dispatching`, `waiting_approval`, `running`,
`delivered`, `completed`, `succeeded`, `failed`, `interrupted`, `missed`,
`skipped_overlap`, `canceled`. The terminal meanings never collapse:
`delivered` means the prompt/session creation was durably accepted — NOT task
success; `completed` (historical rows of the retired assistant-turn kind only)
means a one-shot assistant response was persisted; `succeeded` comes only from
a workflow run's own accepted `succeeded` status.
Long-running targets (workflow runs) stay `running` and the scheduler tick
reconciles them against the canonical run state. After downtime, `skip`
records one `missed` occurrence and jumps to the next future instant (no
backlog replay); there is no automatic retry of failed occurrences.

Notifications are attention-only: `waiting_approval`, `failed`, `interrupted`
and `missed` push (payload `kind: "schedule"`, deep link to the exact
occurrence, no approval action); delivery and completion are quiet. Every task
or occurrence change broadcasts `{ type: "schedule_changed", scheduleId,
occurrenceId? }` on `/ws/events` (ids only — never a prompt body).

## Codex model catalog

Codex's model field is free text with a blank default — when blank, Codex's own
configuration decides and Stoa passes no `--model` flag. Stoa keeps no static
Codex catalog (the frozen table survives only so a legacy stored Codex slug is
recognized as foreign on other agents). To suggest current values, the UI can
ask the installed CLI.

### `GET /api/codex-models` (admin)

Returns `{ models: ModelOption[] }` — the installed Codex CLI's current model
list (`codex debug models`, with the CLI's offline bundled fallback), bounded
to 100 entries, cached about 60 seconds per server process. Gated like
`/api/agents`: admin scope plus a same-origin `Sec-Fetch-Site` check. Any
failure — missing binary, timeout, malformed output — returns an empty list,
and the field degrades to plain free text. The call is a fixed local argv (no
user-supplied tokens, no network fetch); only slug, display name, and
visibility are read.

## Server-side library

The underlying functions live in `lib/agent-coordination.ts` and are for server-side
callers only:

```typescript
import {
  promptSession,
  readSession,
  waitForSessionStatus,
} from "@/lib/agent-coordination";

const result = await readSession("sess_abc", 50);

const wait = await waitForSessionStatus("sess_abc", "waiting", {
  timeoutMs: 60000,
  pollIntervalMs: 1000,
});

const prompt = await promptSession("sess_abc", "Fix the bug", {
  pressEnter: true,
  waitFor: "idle",
  timeoutMs: 120000,
});
```
