# 14 · Scheduled tasks: schedule libs, scheduler tick, API routes, client data

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `schedules`
- **Scope:** Scheduled tasks: schedule libs, scheduler tick, API routes, client data.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −105 lines

## Task index

| ID             | Type     | Severity | Title                                                    | Lines removed |
| -------------- | -------- | -------- | -------------------------------------------------------- | ------------: |
| `schedules-S1` | simplify | medium   | One schedule error mapper is copied into six route files |            90 |

## Bug fixes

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
