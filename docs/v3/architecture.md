# Stoa V3 architecture

**Status:** Implemented. Last verified: 2026-12-22. Research baseline: `ae514ad`.
This document maps the product contracts to the current codebase and defines data,
migration, and trust boundaries.

## 1. Pre-V3 baseline facts (historical)

This dated `ae514ad` snapshot records the constraints that shaped V3; it is not a
description of the current feature state. The contracts below are the implemented
architecture.

| Area               | Current implementation                                                                                              | V3 consequence                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Application shell  | One client route in `app/page.tsx`; registered pane views in `components/Pane` and `components/views/view-meta.tsx` | Reorganize registered views; do not rewrite routing                                          |
| Assistant          | `lib/ask.ts`, `lib/ask-provider.ts`, `/api/command/propose`, `/api/command/execute`; client-held history            | Persist conversations around the existing service; retire duplicate `/api/ask`               |
| Workflow graph     | Pure `lib/pipeline/engine.ts`, `BuilderDoc` in `builder-model.ts`, saved JSON in `saved_workflows`                  | Keep validators/model and user rows; remove only legacy authoring content                    |
| Workflow execution | `executor.ts` promise loop; in-memory registry capped at 100                                                        | Keep one DAG driver; add durable snapshots, cancel, and startup `interrupted` reconciliation |
| Workflow ownership | `startPipeline` requires an interactive `conductorSessionId` used for ownership/env                                 | Remove picker/requirement; use exact server-owned workflow-run profiles                      |
| Scheduling         | `lib/scheduler.ts` + `schedules`; prompt enqueue only; existing fixed intervals                                     | Extend additively; preserve legacy behavior and one server tick                              |
| Heavy execution    | `lib/fleet/` durable scheduler, leases, ownership, consent, review, merge                                           | Reuse patterns, not the Fleet engine, for lightweight workflows/schedules                    |
| Terminal           | `SessionBackend`; tmux on POSIX, pty on Windows; `PtyTransport` for pty location                                    | No new backend or terminal WebSocket                                                         |
| Prompt delivery    | `lib/prompt-queue.ts` + `lib/status-tick.ts`; rendered-screen status                                                | Legacy scheduled prompts keep this path; one-shot My Stoa does not use a terminal            |
| Memory             | `agent_memory`, `notes`, project docs                                                                               | Explicit attachments only; no vector store                                                   |
| Notifications      | `/ws/events`, web push, service-worker quiet/mute policy                                                            | Add schedule/assistant invalidations through existing channels                               |
| Database           | better-sqlite3, WAL, FK on; schema plus numbered migrations through 87                                              | New migrations begin at 88 and are never reused across PRs                                   |

Two current components are named `ChatView`: `components/ChatView.tsx` (session
transcript) and `components/views/ChatView/` (Ask). The assistant view is named
**MyStoaView** in V3 so imports cannot accidentally couple the two.

## 2. Ownership map

```text
MyStoaView / command palette / Tasks view / Workflow designer
                         │
                         ▼
       assistant service │ command actions │ schedule service
                         │                 │
             existing runAsk/propose       ├── send_prompt ──► prompt queue/status tick
             parser/audit                  ├── assistant_turn ► assistant service
                                           ├── create_session ► Command create-session
                                           └── start_workflow ► startPipeline
                                                             │
                                                             ▼
                                               existing pipeline executor
                                                             │
                                                             ▼
                                               orchestration / SessionBackend
```

Rules:

- Assistant route handlers and schedule dispatch call shared services directly. No
  loopback HTTP self-calls and no synthetic trusted-localhost authority.
- New assistant code does not spawn provider CLIs itself; it calls `runAsk`.
- New workflow code does not spawn terminals itself; it uses pipeline/orchestration
  dependencies and exact workflow ownership profiles.
- New schedule code does not implement provider/worktree execution; it calls one of
  the four validated target services.
- UI route modules contain transport validation, not a second copy of business rules.

## 3. Non-negotiable execution invariants

These current Fleet lessons apply to every new V3 side effect:

1. **Durable truth beats agent memory.** Persist a proposal, definition, occurrence,
   ownership profile, and transition before it affects execution.
2. **Transactional dispatch.** A compare-and-set transition and idempotency record
   precede spawn/enqueue/workflow start.
3. **Startup reconciliation before new launch.** Ambiguous prior side effects block
   that target; they never cause a speculative duplicate.
4. **Exact ownership.** Cleanup/cancel uses immutable session/run ids and launch
   profiles, never prompt text or working-directory guesses.
5. **Human authority is explicit.** Model output and schedule triggers cannot mint
   approval. Every material edit invalidates an old hash/confirmation.
6. **Reports are testimony.** Assistant prose and worker reports do not replace
   canonical run, Git, verification, or rendered-screen evidence.
7. **Unknown states fail closed.** Unknown actions, schedule kinds, roles, models,
   paths, and ownership records are rejected/disabled with an attention event.
8. **One active writer per logical turn/occurrence.** Assistant conversations and
   schedule occurrences serialize their own dispatch; existing file/worktree conflict
   rules remain authoritative.

## 4. Database contracts

Names below are physical unless marked logical. Fields not listed in the subsystem
specs are optional implementation details; fields listed there are normative.

### 4.1 Assistant

`assistant_conversations`:

- `id TEXT PRIMARY KEY`;
- `title TEXT NOT NULL`;
- `project_id TEXT REFERENCES projects(id) ON DELETE SET NULL`;
- `default_provider TEXT NOT NULL`;
- `default_model TEXT`;
- `active_turn_id TEXT`;
- `status TEXT NOT NULL`;
- `revision INTEGER NOT NULL DEFAULT 1`;
- `created_at`, `updated_at`, `last_message_at` UTC ISO text.

Index `(status, last_message_at DESC)` and `(project_id, last_message_at DESC)`.

`assistant_messages`:

- `id TEXT PRIMARY KEY`;
- `conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE`;
- `sequence INTEGER NOT NULL`;
- `turn_id TEXT NOT NULL`;
- `role`, `kind`, `body` bounded text/JSON;
- `provider`, `model` nullable text;
- `idempotency_key TEXT`;
- `action_id` nullable canonical audit reference;
- `created_at` UTC ISO text.

Unique `(conversation_id, sequence)`. Unique `(conversation_id, idempotency_key)`
where the key is non-null. Index `(conversation_id, sequence DESC)` and
`(conversation_id, turn_id)`. A transaction allocates the sequence; it is not computed
in client JavaScript.

Existing Command audit rows remain in `session_events` under `stoa:command`. Ephemeral
pre-V3 chat history is not recoverable; migration preserves audit rows and does not
invent conversations from them. Existing localStorage provider/model may seed a new
conversation's defaults, but no client history is trusted as a server migration.

### 4.2 Saved workflows and runs

Extend `saved_workflows` with:

- `revision INTEGER NOT NULL DEFAULT 1`;
- `execution_defaults_json TEXT` (validated agent count/profiles);
- `source_manifest_json TEXT` (nullable latest generation source/digest).

Existing `builder_doc` and `history` remain byte-compatible. Material updates increment
`revision` inside the same transaction as an optimistic `UPDATE … WHERE revision=?`.
Template/example/snippet deletion requires no saved-row migration.

New `workflow_runs`:

- `id TEXT PRIMARY KEY`;
- `definition_id TEXT` and `definition_revision INTEGER` nullable immutable lineage;
- `name TEXT NOT NULL`;
- `spec_json TEXT NOT NULL` immutable executable input;
- `state_json TEXT NOT NULL` latest bounded executor snapshot;
- `status TEXT NOT NULL` with the Workflow spec's seven states;
- `idempotency_key TEXT UNIQUE`;
- `created_at`, `updated_at`, `ended_at` UTC ISO text.

Definition rows are not cascade-deleted into run evidence. The executor's existing
`onUpdate` writes the snapshot and transition in one statement; terminal status and
`ended_at` settle once. The in-memory registry may remain only as a read-through
cache, never the sole copy.

At startup, `pending`/`running` rows become `interrupted` before Start is enabled.
V3 does not persist executor sleep timers or pretend to replay them. Worker/session
ids already present in step evidence remain inspectable under exact ownership.

### 4.3 Scheduler

Extend `schedules` additively:

- `version INTEGER NOT NULL DEFAULT 1`;
- `action_kind TEXT NOT NULL DEFAULT 'send_prompt'`;
- `target_json TEXT` bounded to 8 KiB;
- `rule_json TEXT` bounded to 2 KiB;
- `timezone TEXT NOT NULL DEFAULT 'UTC'`;
- `missed_policy TEXT NOT NULL DEFAULT 'skip'`;
- `action_hash TEXT`;
- `last_error TEXT`;
- `archived_at TEXT`.

Keep existing `session_id`, `prompt`, `recurrence`, `next_run_at`, `last_run_at`, and
`enabled`. Migration preserves their values and marks every legacy row version 1,
`send_prompt`, `missed_policy='skip'`. Existing missing-session disable and fixed
interval behavior remain unchanged.

New `schedule_runs` contains the occurrence fields in the subsystem spec, including
`schedule_id`, `schedule_version`, `definition_snapshot`, `scheduled_for`, unique
`idempotency_key`, `status`, lease owner/expiry, target ids, action hash, bounded
error, and UTC timestamps. Index `(schedule_id, scheduled_for DESC)` and
`(status, scheduled_for)`.

Archive is the default UI deletion and sets `archived_at` plus `enabled=0`. Physical
DELETE cascades to occurrences only after a separate confirmation. Existing MCP/API
DELETE behavior must be deliberately versioned or kept as physical delete; it must
not silently change to archive without a contract test.

### 4.4 Session-budget and Playbook storage

For the V3 removal release:

- retain dormant `sessions.budget_usd` and the `playbooks` table for rollback/data
  preservation;
- remove every runtime reader/writer, query dependency, prompt-injection path, route,
  status field, and UI surface;
- reject legacy create fields with `400 REMOVED_FIELD`;
- leave rows untouched and never execute their contents.

A later destructive cleanup may drop these objects in its own migration/release
notes, but that is not required to complete V3. `lib/session-cost.ts`, pricing,
transcript caching, and spend history remain. Fleet/Dispatch run budget columns and
modules are explicitly outside this removal.

## 5. Service and API contracts

### 5.1 Assistant service

Extract the current propose operation into a shared server service used by both
`/api/command/propose` and the new assistant routes. It owns:

- conversation/turn transaction and idempotency;
- context/history bounds and provider/model validation;
- one active generation per conversation;
- `runAsk` invocation, timeout/cancellation, parse, persistence, and audit;
- canonical proposal digest and links to action/audit ids.

`/api/command/execute` remains the sole Command action executor. New schedule/workflow
actions are registered in `lib/command/actions.ts` with server-side validators and
previews before they appear in My Stoa.

Assistant cancel aborts only the active `runAsk` child through an injected
cancellation boundary. It does not kill a linked interactive session or workflow.

### 5.2 Workflow APIs

Keep these route families rather than adding a parallel `/api/workflows` API:

- `/api/saved-workflows` and `/api/saved-workflows/[id]` for definitions/history;
- `/api/command/generate-workflow` for one-shot conductor generation;
- `/api/pipelines` and `/api/pipelines/[id]` for runs;
- new `/api/pipelines/[id]/cancel` for idempotent cancellation.

`POST /api/pipelines` accepts legacy `conductorSessionId` but does not require it.
Existing MCP `run_pipeline` callers therefore keep working. Its description is
corrected to document dependency output interpolation. No other MCP execution
authority is expanded.

Generation accepts the normalized source manifest, optional summary, agent count,
and trusted profiles. It returns a `BuilderDoc`, not a run. The same shared generation
service backs the designer and My Stoa proposal card.

### 5.3 Schedule APIs

Extend existing `/api/schedules` CRUD, add occurrence list/run-now/cancel routes from
the subsystem spec, and keep MCP `schedule_*` on the same service. Assistant-proposed
and v2 MCP `action` schedules are paused until a human enables them in Tasks. The
legacy MCP prompt body keeps its existing enabled behavior byte-for-byte. Unknown
action kinds or hash mismatches disable and notify.

No manual `/recover` endpoint is needed in V3: startup recovery is automatic, and an
operator resolves attention through occurrence/target inspection rather than issuing
a broad recovery mutation.

## 6. Execution flows

### 6.1 Assistant turn

1. Validate body/provider/model/context and allocate turn/messages transactionally.
2. Build the bounded prompt and canonical action context.
3. Invoke `runAsk` with clean argv/stdin and an abort/timeout handle.
4. Parse answer/proposal/plan through the existing parser and validators.
5. Persist result, clear active turn, emit conversation invalidation.
6. Execute a mutation only after a separate current digest confirmation.

### 6.2 Workflow generation and Start

1. Resolve project and source root; build the bounded manifest.
2. Call the one-shot conductor; validate roles/graph/profiles; return visual draft.
3. Save a new definition revision with optimistic concurrency.
4. On Start, persist an idempotent immutable run row.
5. Start the existing executor with exact workflow-owned worker profiles and the
   requested parallelism.
6. Mirror every snapshot; cancel/reconcile by exact run id.

Generation never reaches step 4.

### 6.3 Schedule occurrence

1. Read a bounded due batch through the existing scheduler loop.
2. Validate version/action hash/rule/target/overlap in a transaction.
3. Insert occurrence and advance cadence before side effects.
4. Dispatch through exactly one target service.
5. Persist target ids and precise delivery/running/terminal status.
6. On restart, reconcile prior identities before any new due dispatch.

## 7. Security and privacy

- All new HTTP/WS surfaces use existing token/origin/admin-observer gates. Read-only
  assistant proposals do not grant content access beyond the caller's existing role.
- Static models use provider catalogs. Dynamic models follow existing free-text and
  shell-metachar rules. Model strings from LLM output are never executable input.
- Specification paths use existing sandbox/realpath helpers, native path operations,
  regular-file checks, and the Workflow spec's file/count/byte bounds.
- Settings-file names use one pure predicate, exact-case directory matching,
  `lstat`/realpath confinement, masked previews, and direct argv. `providers.json`
  and traversal/symlink targets are not exposed.
- Settings-file V3 requirements apply to the existing interactive Claude session
  launch/resume/fork path. My Stoa, conductors, Fleet workers, Dispatch, and
  containers do not silently inherit that file; unsupported launch contexts fail or
  remain explicitly outside the capability as documented in CFG-006.
- Scheduled action hashes cover prompt, target, profile, and version. Tampering,
  deleted targets, or unknown actions disable and notify rather than retry forever.
- Assistant-proposed scheduled tasks and generated workflows start paused/unexecuted;
  v2 MCP `action` tasks also start paused. The one-shot assistant receives no general
  orchestration MCP grant.
- Prompt/specification bodies are excluded from default logs. API errors contain
  bounded codes/summaries, not provider settings or source contents.
- Scheduled push actions never introduce blind approval keystrokes. Existing opt-in
  push approval remains an independent fail-closed surface.

## 8. Cross-platform requirements

- Use `lib/platform.ts` and existing sandbox path helpers; client path labels use
  `lib/path-display.ts` only.
- No shell-string file discovery, `process.env.HOME`, hardcoded `/tmp`, or slash
  splitting. Direct argv and existing binary-resolution paths remain mandatory.
- Keep tmux behavior identical on POSIX and Windows Tier-1/Tier-2 agreement intact.
  V3 adds no pty-host protocol messages in the assistant/workflow simplification.
- UTC ISO strings are the storage/API convention. Wall-clock schedule computation uses
  Node `Intl` with IANA names; tests include UTC, Europe/Athens, America/New_York, and
  Australia/Lord_Howe on all CI operating systems.
- Tests use isolated SQLite paths, fake clocks/services, and `STOA_PTY_HOST_NAME`
  isolation where a daemon is involved. No real agent binary or tmux is required.

## 9. Bounds and retention

| Surface                       | Bound                                                |
| ----------------------------- | ---------------------------------------------------- |
| Assistant message page        | 50 default / 100 maximum                             |
| Assistant prompt history      | latest 20 messages within 64 KiB; omission disclosed |
| Assistant generation          | one active turn per conversation                     |
| Schedule async target calls   | at most four concurrent calls per scheduler tick     |
| Specification import          | 20 files, 64 KiB each, 256 KiB total                 |
| Generated graph               | 40 nodes maximum                                     |
| Workflow run list/history     | paginated; no unbounded `state_json` growth          |
| Schedule due dispatch         | 50 per tick, four concurrent asynchronous calls      |
| Schedule target JSON / prompt | 8 KiB / 20,000 characters                            |
| Legacy schedule count         | existing list and per-session caps remain            |

Durable history is not unbounded API output. Retention/archive policies remove or
page data explicitly; they do not silently truncate a source, message, run, or error.

## 10. Compatibility checklist

- Existing saved panes restore; only new/empty workspaces default to My Stoa.
- Removed workflow tab ids in localStorage coerce to Build; saved `BuilderDoc` and
  history parse unchanged.
- Legacy MCP `conductorSessionId` is accepted, not required; output interpolation is
  documented accurately.
- Legacy schedule rows fire with their current fixed-interval semantics and prompt
  coalescing; no DST semantics migration occurs.
- Ephemeral Ask messages are not claimed as migrated history; Command audit evidence
  remains.
- Legacy `budgetUsd`/`playbookId` create fields return `400 REMOVED_FIELD`; playbook
  routes are gone and budget status fields disappear.
- Dormant budget/playbook storage never influences behavior or appears in API output.
- Fleet/Dispatch run-level budget and unattended-consent tests remain green unchanged.
