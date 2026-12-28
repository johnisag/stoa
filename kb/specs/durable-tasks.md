---
title: "Durable task scheduling and recovery"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-27
id: SPEC-TASKS-001
covers:
  - lib/schedule-contract.ts
  - lib/schedule-rules.ts
  - lib/schedule-service.ts
  - lib/schedule-manual.ts
  - lib/schedule-tick.ts
  - lib/schedule-recovery.ts
  - lib/schedule-progression.ts
  - app/api/tasks/
  - components/views/TasksView/
---

# Durable Tasks

Tasks persist definitions and occurrence history in SQLite, but fire only while the Stoa server is running. [Schedule rules](../../lib/schedule-rules.ts) support exactly once, interval, daily, and weekly rules; wall-clock rules use IANA timezones rather than fixed host offsets.

## Actions and delivery

The [schedule contract](../../lib/schedule-contract.ts) permits exactly `queue_prompt` and `create_session`. Queue delivery enters the transient idle-boundary prompt queue; `delivered` records queue acceptance, not agent completion. Task-created sessions persist prompt-only approval mode and receive their prompt once through occurrence-keyed idempotent queueing, never through a launch-time bypass.

## Concurrency and recovery

[Manual runs](../../lib/schedule-manual.ts), [timer dispatch](../../lib/schedule-tick.ts), and [outcome progression](../../lib/schedule-progression.ts) preserve idempotency, one-active-occurrence, action-hash, revision, and bounded-error-summary invariants. [Startup recovery](../../lib/schedule-recovery.ts) reconciles proven effects, marks ambiguous work conservatively, and coalesces downtime instead of replaying an unbounded backlog.

The [Tasks UI](../../components/views/TasksView/TaskList.tsx) and [task routes](../../app/api/tasks/route.ts) expose pause, resume, run-now, delete, and immutable occurrence history. See [docs/product.md](../../docs/product.md) for operator semantics and [docs/acceptance.md](../../docs/acceptance.md) for current evidence.
