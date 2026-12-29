---
title: "Durable task scheduling and recovery"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-TASKS-001
covers:
  - lib/schedule-*.ts
  - lib/prompt-queue.ts
  - app/api/tasks/
  - components/views/TasksView/
depends_on:
  - kb/specs/data-auth.md
---

# Durable Tasks

Tasks persist definitions and occurrence history in SQLite, but fire only while the Stoa server is running. [Schedule rules](../../lib/schedule-rules.ts) support exactly `once`, `interval`, `daily`, and `weekly` rule kinds; wall-clock rules use IANA timezones rather than fixed host offsets.

## Actions and delivery

The [schedule contract](../../lib/schedule-contract.ts) permits exactly `queue_prompt` and `create_session`. Queue delivery enters the transient idle-boundary prompt queue ([lib/prompt-queue.ts](../../lib/prompt-queue.ts)); `delivered` records queue acceptance, not agent completion. Task-created sessions persist prompt-only approval mode (`auto_approve = 0`, `approval_mode = 'prompt'`, enforced by the SQLite triggers owned by [data-auth](data-auth.md)) and receive their prompt once through occurrence-keyed `enqueuePromptIdempotent` queueing, never through a launch-time bypass.

## Concurrency and recovery

[Manual runs](../../lib/schedule-manual.ts), [timer dispatch](../../lib/schedule-tick.ts), and [outcome progression](../../lib/schedule-progression.ts) preserve idempotency, one-active-occurrence (partial unique index on `dispatching`, with timer overlaps recorded as `skipped_overlap`), action-hash, revision, and bounded-error-summary (`≤200` chars) invariants. [Startup recovery](../../lib/schedule-recovery.ts) reconciles proven effects (unproven `create_session` work is marked `failed`/`RECOVERY_BLOCKED` and pauses the task; interrupted `queue_prompt` is never blindly re-sent), marks ambiguous work conservatively, and coalesces downtime (`skip` or bounded `catchup_once`) instead of replaying an unbounded backlog.

The [task detail view](../../components/views/TasksView/TaskDetail.tsx) and [task routes](../../app/api/tasks/route.ts) expose pause, resume, run-now, delete, and immutable occurrence history (with target preflight even when `enabled: false`). See [docs/product.md](../../docs/product.md) for operator semantics and [docs/acceptance.md](../../docs/acceptance.md) for current evidence.
