# 14 · Scheduled tasks: schedule libs, scheduler tick, API routes, client data

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `schedules`
- **Scope:** Scheduled tasks: schedule libs, scheduler tick, API routes, client data.
- **Tasks:** 2 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −105 lines

## Task index

| ID             | Type     | Severity | Title                                                                                                                                          | Lines removed |
| -------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `schedules-B1` | bug      | high     | Editing a task to a different action kind keeps the old action_kind, so the task breaks and disables itself                                    |            15 |
| `schedules-B2` | bug      | high     | One-shot tasks created through the default MCP/legacy shape cannot be paused, enabled or renamed (422), and Edit turns them into 'Daily 09:00' |             0 |
| `schedules-S1` | simplify | medium   | One schedule error mapper is copied into six route files                                                                                       |            90 |

## Bug fixes

### `schedules-B1` · Editing a task to a different action kind keeps the old action_kind, so the task breaks and disables itself

- **Severity:** high · **Confidence:** high
- **Files:** `lib/db/queries/schedules.ts`, `lib/schedule-service.ts`, `lib/schedule-definition.ts`, `lib/schedule-progression.ts`, `lib/schedule-manual.ts`, `lib/schedule-recovery.ts`, `lib/schedule-targets.ts`, `test/schedule-targets-v310.test.ts`
- **Find:** in `lib/db/queries/schedules.ts`, the line `updateScheduleDefinition: (db: Database.Database) =>`
- **Symbol:** `updateScheduleDefinition`

**Problem.** The UPDATE sets name, session_id, prompt, target_json, recurrence, schedule_json, timezone, missed_policy, next_run_at, action_hash, version and enabled, but NOT action_kind. `rg action_kind` shows the only writer is the INSERT createScheduleV2 (plus migration DDL). actionFromRow (lib/schedule-definition.ts:331-347) and handlerForScheduleRow (lib/schedule-targets.ts:551) both decide by row.action_kind, so the row is read back as the OLD kind with the NEW target. The edit is reachable: TaskFormDialog.tsx:268-295 shows the 'What it does' Select in edit mode and buildWriteBody always sends `action`. The retired-assistant diagnostic (lib/schedule-targets.ts:233) even tells operators to 'edit the task to another action', which can never work today. No test PATCHes a different kind.

**Failure scenario.** Edit a send_prompt task into 'New session' and save. The row keeps action_kind='send_prompt' with session_id='' and prompt='' (toParsed blanks both for other kinds), so the PATCH response already reads {kind:'send_prompt', sessionId:'', prompt:''}. At the next due tick preflight finds no session '' and the task is disabled with 'target session missing or non-interactive'. Expected: it creates the session. Same for every other kind change, including repairing a retired assistant_turn task.

**Change.**

Part 1 (the bug):

1. lib/db/queries/schedules.ts:37 - change `target_json = ?,` to `target_json = ?, action_kind = ?,`.
2. lib/schedule-service.ts - in updateScheduledTask's `.run(...)` add `merged.action.kind,` on a new line directly after `merged.targetJson,` (line 165).

Part 2 (required together with part 1, otherwise an occurrence still running under the old kind is never settled): judge an occurrence by its own snapshot. 3. lib/schedule-definition.ts - directly after actionFromRow add:

```ts
/** The action THIS occurrence ran (the task may have been edited since). */
export function actionFromRun(
  run: ScheduleRunRow,
  row: ScheduleRow
): ScheduleAction | null {
  const snapshot = safeJson(run.definition_snapshot);
  return (snapshot?.action as ScheduleAction | undefined) ?? actionFromRow(row);
}
```

4. lib/schedule-progression.ts - import actionFromRun instead of actionFromRow; replace lines 135-136 with `const action = actionFromRun(run, row);`; delete line 204 (`if (!isLongRunningKind(row.action_kind)) continue;`; the status gate at line 178 already limits this to running/waiting_approval); drop the isLongRunningKind import.
5. lib/schedule-targets.ts - delete the now unused isLongRunningKind (557-563).
6. lib/schedule-manual.ts, cancelScheduleOccurrence - put `const action = actionFromRun(run, row); if (!action) fieldError("stored action is corrupt");` before line 334, change line 334 to `if (action.kind === "create_session") {`, delete the old lines 348-349. In the send_prompt branch replace lines 356-363 with `const index = listQueue(action.sessionId).indexOf(action.prompt);` and line 367 with `removeAt(action.sessionId, index, action.prompt);`. Delete snapshotAction (298-309). Keep the actionFromRow import (runScheduledTaskNow uses it).
7. lib/schedule-recovery.ts:64-65 - `const action = row ? actionFromRun(run, row) : null;` and `const handler = action ? getTargetHandler(action.kind) : null;` with the two imports adjusted.

**Regression test.** test/schedule-targets-v310.test.ts (fixtures exist in beforeEach). (a) `const s = dueOnceTask(SEND_PROMPT); const u = updateScheduledTask(s.id, { action: CREATE_SESSION }, T0 + 1);` expect u.action toEqual CREATE_SESSION; then nowMs = T0 + HOUR and dispatchInstant(getScheduleTask(s.id)! as ScheduleRow, T0 + HOUR, 'scheduler', deps, nowMs); expect createdSessions length 1 and singleRun(s.id).status 'delivered'. Fails today. (b) dispatch dueOnceTask(START_WORKFLOW) so its run is 'running', updateScheduledTask(s.id, { action: SEND_PROMPT }, T0 + HOUR + 1), set runView = { id: 'run-1', status: 'succeeded' }; expect reconcileLongRunningOccurrences(deps) to be 1 and the run status 'succeeded'. (b) passes today and guards against shipping part 1 alone.

**Verify.** `npm run test:unit -- test/schedule-targets-v310.test.ts` · `npx tsc --noEmit`

**Risk.** Positional SQL bindings: the new `?` and the new argument must sit in the same position (right after target_json / merged.targetJson). updateScheduleDefinition has exactly one caller. Shipping part 1 without part 2 would create a wedge: editing start_workflow to send_prompt during a run would leave that run active forever, every due dispatch would become skipped_overlap and Run now would return 409 until a restart. Existing tests insert occurrences with definition_snapshot '{}', which is why actionFromRun falls back to the row.

**Commit.** `fix(schedules): Editing a task to a different action kind keeps the old action_kind, so the task breaks an`

### `schedules-B2` · One-shot tasks created through the default MCP/legacy shape cannot be paused, enabled or renamed (422), and Edit turns them into 'Daily 09:00'

- **Severity:** high · **Confidence:** high
- **Files:** `lib/schedule-definition.ts`, `lib/schedule-form.ts`, `test/scheduler-v2.test.ts`, `test/schedule-form.test.ts`
- **Find:** in `lib/schedule-definition.ts`, the line `if (schedule && recurrence) {`
- **Symbol:** `mergeScheduleUpdate`

**Problem.** createSchedule (lib/scheduler.ts:142-176) stores a one-shot with recurrence NULL and schedule_json NULL. That is the default shape of the MCP schedule_create tool ('re-run the tests in 1 hour'; recurrence: "Omit (or pass 'once') for a single run"). The Tasks UI always sends {enabled, version} for Pause/Enable (data/schedules/queries.ts:221-228), and `version` routes the PATCH to updateScheduledTask -> mergeScheduleUpdate, where `if (!schedule && !recurrence) fieldError("a task needs a schedule rule or a legacy recurrence")` fires although the body never touched the cadence. An MCP `action` body with recurrence 'once' is stored the same way (parseRecurrence('once') returns null), so its paused proposal can never be enabled. In lib/schedule-form.ts:207 legacyRecurrence becomes null for these rows and nothing else is prefilled, so the edit form keeps the emptyTaskForm default (daily 09:00); describeCadence (309-311) renders 'Legacy cadence'. No test covers a NULL/NULL row on the v2 path.

**Failure scenario.** An agent calls schedule_create with prompt + runAt in 1 hour. In Tasks the operator clicks Pause: 422 'a task needs a schedule rule or a legacy recurrence', and the prompt still fires. If the operator opens Edit and only renames it, the saved body carries {kind:'daily',hour:9,minute:0} and the one-shot becomes a task that fires every day.

**Change.**

1. lib/schedule-definition.ts:544 - only enforce the rule when the body touches the cadence: `if (!schedule && !recurrence && (scheduleIn || recurrenceIn)) {`.
2. lib/schedule-form.ts, formFromSchedule - after the closing brace of `if (rule) { ... }` (line 248) add:

```ts
  else if (!form.legacyRecurrence) {
    // A legacy one-shot stores neither a rule nor a recurrence.
    const local = def.nextRunAt
      ? utcIsoToLocalParts(def.nextRunAt, form.timezone)
      : null;
    form.scheduleKind = "once";
    form.onceDate = local?.date ?? "";
    form.onceTime = local?.time ?? "09:00";
  }
```

3. lib/schedule-form.ts:309-312 - replace with `if (!rule) return def.recurrence ? \`Legacy ${def.recurrence} cadence\` : "Once";`.

**Regression test.** test/scheduler-v2.test.ts: `const s = createSchedule({ sessionId: 'sess-1', prompt: 'p', runAt: iso(T0 + HOUR), nowMs: T0 }); const paused = updateScheduledTask(s.id, { enabled: false, version: 1 }, T0 + 1);` expect paused.enabled 0 and paused.next_run_at === iso(T0 + HOUR); then updateScheduledTask(s.id, { enabled: true }, T0 + 2).enabled is 1. Also expect updateScheduledTask(s.id, { schedule: null }, T0 + 3) to throw a ScheduleValidationError with status 422. test/schedule-form.test.ts: formFromSchedule(makeSchedule({ schedule: null, recurrence: null, timezone: 'UTC', nextRunAt: '2027-06-01T10:30:00.000Z' })) gives scheduleKind 'once', onceDate '2027-06-01', onceTime '10:30'; describeCadence(makeSchedule({ schedule: null, recurrence: null })) is 'Once'.

**Verify.** `npm run test:unit -- test/scheduler-v2.test.ts test/schedule-form.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Bodies that explicitly clear the cadence (schedule:null or recurrence:'once' with nothing else) still get the 422. Do not assert that version stays 1: the first v2 PATCH on a legacy row bumps it because action_hash was NULL (existing behavior). A paused one-shot has nextRunAt null on the wire, so its edit form starts with an empty date and the operator must pick one.

**Commit.** `fix(schedules): One-shot tasks created through the default MCP/legacy shape cannot be paused, enabled or r`

## Simplifications

### `schedules-S1` · One schedule error mapper is copied into six route files

- **Payoff:** medium (≈ −90 lines) · **Confidence:** high
- **Files:** `app/api/schedules/route.ts`, `app/api/schedules/[id]/route.ts`, `app/api/schedules/[id]/archive/route.ts`, `app/api/schedules/[id]/run/route.ts`, `app/api/schedules/[id]/runs/route.ts`, `app/api/schedules/[id]/runs/[runId]/cancel/route.ts`, `lib/schedule-errors.ts`, `lib/schedule-manual.ts`, `test/schedule-runs-route.test.ts`, `test/schedule-targets-v310.test.ts`
- **Find:** in `app/api/schedules/route.ts`, the line `function errorResponse(error: unknown): NextResponse | null {`
- **Symbol:** `errorResponse`

**Today.** The same errorResponse function body is at app/api/schedules/route.ts:27-49, [id]/route.ts:38-56, [id]/archive/route.ts:14-32, [id]/run/route.ts:25-53 and [id]/runs/[runId]/cancel/route.ts:22-40, with a sixth inline copy at [id]/runs/route.ts:30-35. The run copy only adds activeOccurrenceId for ScheduleOverlapError, which already extends ScheduleValidationError with status 409 and code OVERLAP_CONFLICT. lib/schedule-errors.ts is imported only by server modules and these routes, and next/server is already in server.ts's import graph through lib/api-security.ts, so the mapper can live there without a new file.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. lib/schedule-errors.ts: add `import { NextResponse } from "next/server";`, move class ScheduleOverlapError here unchanged from lib/schedule-manual.ts:72-81, and add once:

```ts
/** Map a schedule error to its HTTP response; null = not ours (500). */
export function scheduleErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof ScheduleValidationError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error instanceof ScheduleOverlapError
          ? { activeOccurrenceId: error.activeOccurrenceId }
          : {}),
      },
      { status: error.status }
    );
  }
  if (error instanceof ScheduleConflictError) {
    return NextResponse.json(
      {
        error: error.message,
        code: "REVISION_CONFLICT",
        current: { version: error.currentVersion, updatedAt: error.updatedAt },
      },
      { status: 409 }
    );
  }
  return null;
}
```

2. In the five routes delete the local errorResponse, import scheduleErrorResponse from '@/lib/schedule-errors' and call it instead; drop the error-class imports that become unused.
3. In [id]/runs/route.ts replace lines 30-35 with `const mapped = scheduleErrorResponse(error); if (mapped) return mapped;`.
4. lib/schedule-manual.ts: import ScheduleOverlapError from './schedule-errors'.
5. Tests: in test/schedule-runs-route.test.ts delete the ScheduleOverlapError member of the '@/lib/schedule-manual' mock (lines 22-28) and import the class from '@/lib/schedule-errors'; in test/schedule-targets-v310.test.ts import it from '@/lib/schedule-errors' as well.

**Verify.** `npm run test:unit -- test/schedule-runs-route.test.ts test/schedule-targets-v310.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Status codes and JSON bodies are identical; test/schedules-route.test.ts and test/schedule-runs-route.test.ts pin them. The class must be moved, not duplicated, or instanceof breaks. Do not export the mapper from a route.ts file: Next.js rejects extra exports there.

**Commit.** `refactor(schedules): One schedule error mapper is copied into six route files`
