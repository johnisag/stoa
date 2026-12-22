# My Stoa assistant and scheduled tasks

**Status:** Split by the 2026-12-22 simplification. Sections 1–5 (the My Stoa
assistant: boundary, conversation model, lifecycle, actions/authority, retention)
describe a surface that was **removed** — the My Stoa UI, the
`/api/assistant/*` routes, and the `/api/command/propose|preview|execute` routes
no longer exist, and the `MY-###` requirements are retired. Those sections are
kept only as the record of the shipped-then-removed design. Sections 6–10 (the
scheduled Tasks model, semantics, notifications, APIs, and tests) remain
**current**, minus the retired `assistant_turn` kind: an additive migration
paused every enabled assistant-turn task, the kind cannot dispatch or be
created, and its conversations, tasks, and occurrences remain dormant read-only
history. Last verified: 2026-12-22.

## 1. Assistant boundary

**Removed 2026-12-22.** Retained as the record of the removed design; nothing in
this section is current behavior.

My Stoa is a durable conversation and action layer over the existing
`runAsk` → propose → confirm → execute spine. The current Ask implementation already
supports `claude`, `codex`, `hermes`, and `prime` through bounded, non-interactive CLI
calls with provider/model validation. V3 persists that experience instead of creating
an interactive assistant terminal for every chat.

The assistant has three responsibilities:

1. Persist conversations, turns, and explicit context.
2. Build bounded prompts for the existing answer/proposal/plan parser.
3. Present schema-valid actions for separate operator confirmation.

Session creation, terminal input, workflow execution, scheduling, verification, and
audit evidence remain with their canonical Stoa services. A conversation can link to
many sessions/runs created by its actions; no implicit backing terminal is required.

V3 retires the duplicate answer-only `/api/ask` surface, which exists at the baseline
with no client caller. My Stoa uses the same service as `/api/command/propose`, whose
answer path already subsumes it and whose client is the current chat UI.

## 2. Conversation model

**Removed 2026-12-22.** The tables below stay in the database as dormant,
read-only history (nothing deleted); the contracts are listed for retention
reference only.

### 2.1 Conversation

Physical table: `assistant_conversations`.

| Field                                       | Contract                                                          |
| ------------------------------------------- | ----------------------------------------------------------------- |
| `id`                                        | Opaque server id                                                  |
| `title`                                     | Bounded operator-editable title; a generated title is replaceable |
| `projectId`                                 | Nullable; explicit default project context                        |
| `defaultProvider` / `defaultModel`          | Existing Ask-provider/model validation                            |
| `activeTurnId`                              | Nullable; at most one generation per conversation                 |
| `status`                                    | `active`, `generating`, `needs_approval`, `error`, `archived`     |
| `revision`                                  | Optimistic-concurrency counter                                    |
| `createdAt` / `updatedAt` / `lastMessageAt` | UTC ISO timestamps                                                |

A project-free conversation needs no repository, worktree, or terminal. It does not
inherit a project from an unrelated conversation. A session/run linked by one action
does not silently become the target of every later action.

Provider/model changes apply to the next one-shot turn and are recorded on the
resulting messages. Stoa history remains visible, but the UI does not claim that a
provider-native interactive transcript moved between harnesses.

### 2.2 Message and turn records

Physical table: `assistant_messages`.

| Field                         | Contract                                                                    |
| ----------------------------- | --------------------------------------------------------------------------- |
| `id`                          | Opaque server id                                                            |
| `conversationId` / `sequence` | Unique ordered position within the conversation                             |
| `turnId`                      | Groups the user input, assistant result, and action records for one request |
| `role`                        | `user`, `assistant`, `system`, or `action`                                  |
| `kind`                        | `text`, `proposal`, `plan`, `action_result`, `approval`, `error`            |
| `body`                        | Bounded display/structured JSON; never credential-bearing settings content  |
| `provider` / `model`          | Nullable actual turn profile                                                |
| `idempotencyKey`              | Unique per conversation for client send retries                             |
| `actionId`                    | Nullable link to the canonical command/audit record                         |
| `createdAt`                   | UTC ISO timestamp                                                           |

Messages are the durable My Stoa history. Canonical action, session, workflow-run,
and verification records remain the evidence for what actually executed; assistant
prose never supersedes them.

API responses paginate messages (default 50, maximum 100). Individual user messages
are limited to 64 KiB; larger specification inputs use the workflow source importer.
A conversation keeps full history, while prompt construction is explicitly bounded
as described below.

### 2.3 Context attachments

Context is explicit and per conversation/turn:

- project id;
- existing session/run id;
- workflow definition/revision;
- validated specification manifest;
- existing project note/wiki or agent-memory reference.

No vector database, automatic cross-project memory, or hidden whole-filesystem index
is added. Existing `notes` and `agent_memory` are read only when attached or requested
through a read-only action. Removing an attachment affects later turns, not historical
message evidence.

## 3. Send and receive lifecycle

**Removed 2026-12-22.** MY-010 through MY-019 are retired with the assistant
surface; no one-shot turns exist.

**MY-010** Sending persists the user message, turn id, next sequence, and
`activeTurnId` in one transaction before any provider process starts. The UI shows
accepted/generating/completed/error from server state, not optimistic success.

**MY-011** One conversation has one active generation. A send while another is active
returns `409` with the active turn. Different conversations may run concurrently,
subject to the existing Ask process/timeout limits.

**MY-012** The assistant service builds a prompt through the existing Ask/Command
builder using the current Stoa context, explicit attachments, and the latest history
that fits a deterministic 20-message / 64 KiB budget. The context panel discloses when
older messages are omitted. Full history remains in SQLite; V3 adds no hidden summary
or bespoke compaction.

**MY-013** The service calls the existing `runAsk` implementation with clean argv and
stdin. It does not create a terminal, call `tmux`/`node-pty`, send keystrokes, or add a
WebSocket protocol. The initial UI renders the completed parsed response; it does not
simulate token streaming or expose raw chain-of-thought.

**MY-014** Repeating a send with the same idempotency key returns the existing turn.
A browser refresh may reattach to that turn but cannot submit it again. Provider
success, parsed answer/proposal/plan, or bounded error is written before `activeTurnId`
is cleared.

**MY-015** On reconnect, the client refetches the conversation and latest message page.
Existing `/ws/events` may carry a lightweight conversation invalidation. Terminal bytes
stay on the existing terminal WebSocket when a linked session is opened.

**MY-016** Offline input remains an unsent local draft. It appears in durable history
only after the server accepts it. The existing terminal offline prompt queue is not
reused for one-shot assistant turns.

**MY-017** A transport failure after provider launch marks the turn `error`/`unknown`;
it never causes a blind second provider call. The operator may explicitly retry into a
new turn linked to the failed one.

**MY-018** Only providers in `ASK_PROVIDERS` are selectable for one-shot My Stoa turns.
Other harnesses remain available through normal session/workflow actions. The UI never
fabricates rich chat/tool events for an unsupported interactive-only provider.

**MY-019** The current `/api/command/propose` parser remains the only response parser.
Unknown actions or malformed structured output degrade to a plain answer and an audit
event; they never become executable content.

## 4. Actions and authority

**Removed 2026-12-22.** MY-020 through MY-026 are retired with the assistant
surface and the Command propose/preview/execute routes. The surviving schedule
service keeps the underlying principles: an enable confirms only that exact
definition version, fail-closed unattended gates stay with their owning
subsystems, and model or schedule triggers never mint approval.

### 4.1 V3 action allowlist

My Stoa may propose only server-implemented, schema-valid actions:

- existing Command Stoa actions (`create_session`, `dispatch_issue`, `open_view`,
  `list_sessions`, `best_of_n`);
- create or revise a visual workflow draft;
- generate a workflow from a validated specification manifest;
- create, edit, pause, resume, or run-now a scheduled task;
- start a saved workflow revision after its Start review;
- inspect an existing session/run/verification result.

New actions join `lib/command/actions.ts` and their execute validators before becoming
available in chat. There is no arbitrary model-supplied HTTP route, shell command,
MCP method, or JavaScript callback.

### 4.2 Approval contract

**MY-020** Every mutating proposal displays a server-built preview with action kind,
target, working directory/repository, harness/model, schedule or workflow revision,
and relevant unattended/auto-approve consequences.

**MY-021** Confirmation is bound to the canonical proposal digest and current target
revision. Editing any material field invalidates the old confirmation. Approval is
single-use and cannot be replayed for another action.

**MY-022** A model response, imported specification, scheduled occurrence, or MCP
request cannot approve its own proposal. Human/admin authority is verified by the
same route middleware as the corresponding manual action. `/api/command/execute`
revalidates the action even when the proposal came from My Stoa.

**MY-023** Read-only inspection uses the existing admin/observer content boundaries.
The assistant never broadens filesystem, transcript, diff, secret, or session access.

**MY-024** Creating or enabling a schedule is explicit approval to dispatch the exact
future task definition version. It does not approve provider permission prompts,
auto-merge, expanded file claims, or a later edited version. Assistant-proposed tasks
are paused until this separate confirmation.

**MY-025** Destructive, merge, and unattended permission behavior retains the owning
subsystem's fail-closed gates. My Stoa adds no blanket “always allow” toggle and no
autonomous MCP tool grant.

**MY-026** Action results link to their canonical session/run/audit ids. The **Open
terminal** action appears for an accessible linked interactive session; internal
Fleet/workflow sessions remain under their owning run's output rules.

## 5. Conversation retention and history

**Removed 2026-12-22.** Retained as the record of the removed design; the dormant
rows keep whatever retention the database already holds and are only read.

- Archive hides a conversation without deleting linked session/run evidence.
- Delete is separate and confirmed; it does not kill or delete linked sessions/runs.
- Messages and attachments are bounded in API responses and eligible for explicit
  retention cleanup; execution/audit evidence follows its owning subsystem.
- Search filters title, project, and normalized message text through bounded SQLite
  queries. Raw terminal search remains the existing session-search feature.
- No conversation is uploaded to an external memory service by Stoa itself. Normal
  provider API calls still follow the selected Ask harness and settings.

## 6. Scheduled-task model

### 6.1 Reuse boundary

V3 extends `lib/scheduler.ts`, the existing `schedules` table, and its server tick.
Legacy `send_prompt` behavior remains compatible: the prompt is enqueued into an
existing session, the existing status ticker delivers at an idle boundary, duplicate
queued prompts coalesce, missing sessions disable the schedule, and the existing
interval recurrence tests remain authoritative.

Fleet remains the heavy campaign scheduler. V3 borrows its durable lease, ownership,
hash-pin, and recovery patterns without creating a third general scheduler.

### 6.2 Definition

Extend `schedules` additively. The logical definition contains:

| Field                            | Contract                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| `id` / `name`                    | Existing id and bounded name (maximum 256)                                                 |
| `enabled`                        | v2 MCP action proposals start paused (historical assistant-proposed rows stay paused)      |
| `version`                        | Incremented on prompt, target, profile, schedule, or timezone change                       |
| `actionKind`                     | `send_prompt`, `create_session`, or `start_workflow` (`assistant_turn` retired 2026-12-22) |
| `prompt` / `targetJson`          | Bounded action input; maximum prompt remains 20,000 characters                             |
| `actionHash`                     | SHA-256 of canonical action, prompt, target, and launch profile                            |
| `schedule`                       | Tagged union below; legacy `recurrence` remains supported                                  |
| `timezone`                       | IANA timezone for wall-clock daily/weekly rules                                            |
| `missedPolicy`                   | `skip` (default and all migrated legacy rows) or `catchup_once`                            |
| `nextRunAt`                      | Nullable UTC ISO string; null when paused                                                  |
| `lastOccurrenceId` / `lastError` | Nullable latest occurrence / bounded safe diagnostic                                       |
| `createdAt` / `updatedAt`        | UTC ISO timestamps                                                                         |

Targets map to existing services:

- `send_prompt`: existing session id plus prompt;
- `create_session`: a validated session-creation parameter subset;
- `start_workflow`: saved workflow id plus pinned revision, or an explicit
  `follow_latest` policy.

The retired `assistant_turn` target (assistant conversation id plus prompt) was
paused by an additive migration and can neither be created nor dispatch; its
tasks and occurrences remain read-only history.

Following latest pauses dispatch on an invalid/deleted revision and never silently
uses an older one. No arbitrary Command action is schedulable; each `actionKind` has a
dedicated validator and executor.

### 6.3 Schedule union

V3 supports four shapes:

```ts
type StoaSchedule =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number; anchorAt: string }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekdays: number[]; hour: number; minute: number };
```

- `once`: `runAt` is a UTC ISO instant in the future when enabled.
- `interval`: integer 5–43200 minutes (5 minutes to 30 days), anchored to the previous
  scheduled UTC instant rather than completion time.
- `daily`: local `hour` 0–23 and `minute` 0–59 in the definition timezone.
- `weekly`: one or more ISO weekdays (1 Monday through 7 Sunday), deduped and sorted;
  local time and timezone follow `daily`.

Persisted/API instants are UTC ISO strings; calculations may use epoch milliseconds.
Legacy hourly/daily/weekly rows keep their existing fixed-interval UTC math, including
its documented DST behavior. Wall-clock daily/weekly is a new, distinct rule rather
than a silent semantic migration.

Free-form cron, seconds-level schedules, event/webhook triggers, automatic retries,
and cross-schedule dependencies are outside initial V3. This avoids a custom cron
parser and preserves the smaller tested recurrence surface.

### 6.4 Occurrence ledger

New table: `schedule_runs`. (Statuses referencing the retired assistant surface —
`waiting_approval`, `completed` — survive on historical rows; nothing new creates
them.)

| Field                                   | Contract                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `id` / `scheduleId` / `scheduleVersion` | Immutable definition identity                                               |
| `definitionSnapshot`                    | Canonical action/prompt/target/profile used for this occurrence             |
| `scheduledFor`                          | Intended UTC ISO instant; creation time for manual Run now                  |
| `idempotencyKey`                        | Unique schedule/due-instant key; manual occurrences get a unique manual key |
| `status`                                | State below                                                                 |
| `dispatchLease`                         | Owner and expiry for the short dispatch/recovery window                     |
| `sessionId` / `runId` / `turnId`        | Nullable canonical execution links                                          |
| `actionHash`                            | Exact hash approved for this occurrence                                     |
| `failureCode` / `errorSummary`          | Bounded safe diagnostic                                                     |
| `createdAt` / `startedAt` / `endedAt`   | UTC ISO timestamps                                                          |

Statuses:

- `scheduled` — persisted but not yet due;
- `dispatching` — leased by the scheduler;
- `waiting_approval` — an assistant/action proposal needs a human decision;
- `running` — a long-running canonical target is active;
- `delivered` — a prompt was durably accepted by the target queue, or a requested
  session/conversation turn was created;
- `completed` — a one-shot assistant response was persisted;
- `succeeded` — a workflow run reached its own accepted `succeeded` status;
- `failed` — launch/execution failed or recovery is ambiguous;
- `interrupted` — Stoa stopped during dispatch/execution;
- `missed` — outside the selected catch-up policy after downtime;
- `skipped_overlap` — a long-running prior occurrence was still active;
- `canceled` — operator canceled according to target rules.

`delivered` is not task success. An idle terminal is not proof of completed work, and
workflow `succeeded` does not imply tests passed unless linked verification evidence
separately proves that claim. The UI uses these precise labels.

Archive is the default task-removal operation and retains occurrence history. Physical
delete is a separate confirmed operation whose cascade behavior is explicit.

## 7. Scheduler semantics

### 7.1 Time and DST

**SCH-001** Persist and compare UTC ISO instants. Use Node `Intl` or an existing tested
timezone helper for IANA wall-clock calculations; do not use host-locale parsing or
hardcoded offsets. No native dependency is added.

**SCH-002** For a nonexistent local daily/weekly time during a DST spring transition,
skip that local occurrence and compute the next valid scheduled day. For an ambiguous
local time during a fall transition, choose the earlier UTC instant and schedule it
only once. Fixed intervals are unaffected by civil-time changes.

**SCH-003** Changing timezone, local time, weekdays, or schedule kind increments the
definition version and recomputes `nextRunAt`; it does not rewrite past occurrences.

### 7.2 Due dispatch and idempotency

**SCH-010** Exactly one server-owned scheduler loop uses the existing cheap due-row
query and cadence. Add a maximum of 50 due dispatches per tick in `nextRunAt` order and
at most four concurrent asynchronous target calls. Routes never arm another loop.

**SCH-011** Before a side effect, a SQLite transaction verifies enabled state,
version/action hash, `nextRunAt`, overlap, and unique occurrence key; inserts the
occurrence/lease; advances the cadence; and commits. Only then may it call the target
service. Existing `fireSchedule` DB-before-queue ordering remains.

**SCH-012** Duplicate ticks and retries with the same occurrence key cannot create a
second occurrence. This is idempotent dispatch, not a claim of exactly-once external
process creation.

**SCH-013** The scheduler records returned session/run/turn ids and clears the lease.
A failure known to precede any side effect may leave the row due. Once side effects are
possible, recovery follows section 7.4 instead of blindly firing again.

**SCH-014** Pausing prevents new dispatches but does not kill active work. Cancel
occurrence and archive/delete task are separate operations.

### 7.3 Overlap and Run now

**SCH-020** Long-running targets use `skip` overlap: if the previous occurrence is
dispatching, waiting, or running, persist `skipped_overlap`, link it, and advance to
the next future instant. Existing prompt-level coalescing remains the final guard for
`send_prompt`.

**SCH-021** **Run now** creates a manual occurrence with the current definition version
and the same approval rules. If a long-running occurrence is active, return `409` with
its link; do not silently skip a manual request.

### 7.4 Downtime and recovery

**SCH-030** Startup recovery runs before any new scheduled dispatch. It reconciles
`dispatching` and active occurrences against exact persisted session/run/turn
ownership, expires stale leases, and resolves or quarantines ambiguous launches.

**SCH-031** `skip` preserves the existing one-jump behavior: mark the latest elapsed
occurrence `missed`, record a bounded count of older elapsed instants in an event, and
advance to the next future instant. No backlog replay occurs.

**SCH-032** `catchup_once` dispatches only the latest missed instant and only when it is
no more than 15 minutes old at recovery. Older missed instants are coalesced into one
`missed` record/event; the next future instant is then computed. A one-time task outside
the window becomes `missed` with an explicit Run now option.

**SCH-033** For legacy prompt enqueue, a crash after the DB transition but before the
in-memory enqueue becomes `interrupted`, not silent delivery and not a blind duplicate.
For spawn/workflow calls, if a side effect may have occurred but no exact
identity is recoverable, block further occurrences and request inspection.

**SCH-034** V3 does not auto-retry failed occurrences. The operator can inspect and Run
now. Provider-native rate-limit/resume behavior remains subject to existing policy and
cannot create another occurrence.

## 8. Notifications and observability

- Default notifications are for `waiting_approval`, `failed`, `interrupted`, and
  `missed`; delivery/completion updates the task list without a push.
  (`waiting_approval` survives on historical assistant-era rows only.)
- Notification deep links open the exact occurrence and its approval/output surface.
- No notification action sends blind Enter/approval keystrokes. Existing push-response
  opt-ins remain independent and fail closed.
- Reuse the current push/service-worker policy with a `schedule` payload kind.
- Task and occurrence events record actor (`operator`, `assistant_proposal`
  (historical), `mcp`, `scheduler`, `recovery`), definition version, and canonical
  target ids.
- Metrics/logs contain no prompt body by default: task id, occurrence id, schedule kind,
  status, durations, and failure code are sufficient.
- The UI exposes next run in the selected display timezone while preserving definition
  timezone and UTC instant in detail text.

## 9. API behavior

The assistant routes were **removed 2026-12-22** and no longer exist:

- `GET/POST /api/assistant/conversations`;
- `GET/PATCH/DELETE /api/assistant/conversations/[id]` (archive was the normal DELETE
  behavior; physical deletion was a separate confirmed operation);
- `GET/POST /api/assistant/conversations/[id]/messages`;
- `POST /api/assistant/conversations/[id]/cancel`.

The Command propose/preview/execute routes were removed with them. Existing
`/api/schedules` and `/api/schedules/[id]` keep the additive fields plus:

- `GET /api/schedules/[id]/runs`;
- `POST /api/schedules/[id]/run` for Run now;
- `POST /api/schedules/[id]/runs/[runId]/cancel`.

All mutation routes accept idempotency/revision data where applicable. They return
`409` for stale revisions, overlap, or consumed confirmation; `422` for field/schedule
validation; `403` for authority failures; and `404` for unknown/inaccessible targets.
List endpoints are bounded. No mutation returns success without its persisted
conversation, task, occurrence, action, session, or run id.

## 10. Required test matrix

### Pure logic

- Schedule validation, UTC conversion, wall-clock next-run calculations, both DST
  transitions, leap days, month/year boundaries, and timezone changes.
- Legacy fixed-interval behavior remains byte-for-byte compatible with current
  recurrence tests.
- Idempotency derivation, overlap, missed-policy/catch-up cutoff, bounded coalescing,
  and occurrence transitions.
- (Retired with the assistant.) Prompt history bounds/omission disclosure,
  per-conversation turn serialization, and provider/model validation.
- (Retired with the assistant.) Canonical action digest invalidation on every
  material field change.

### Database/runtime with fakes

- Concurrent due ticks create one occurrence and at most one fake target side effect.
- Crash before launch, after launch before id persistence, during prompt enqueue,
  during recovery, and during cancel never produce an uninspected duplicate.
- Pause/edit/version/hash changes cannot dispatch an old enabled definition.
- Multiple due batches remain bounded/fair; a multi-month outage creates no unbounded
  backlog.
- `delivered`, `completed`, and workflow `succeeded` retain their distinct meanings.
- Restart arms exactly one scheduler loop and shutdown clears all timers.

### UI

- (Retired with the assistant.) Project-free/project-attached conversations,
  offline draft, reconnect, duplicate-send prevention, action
  preview/edit/confirm, and linked-terminal open.
- Task create/validate/enable/pause/Run-now/conflict/history flows with accessible
  mobile and keyboard states.
- Notifications link to the exact occurrence and expose no approval by default.

All runtime tests use fake clocks, fake session/run services, and isolated
databases. They never require a real agent CLI, `tmux`, or provider credentials.
