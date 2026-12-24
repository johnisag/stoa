# 15 · Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `views-secondary`
- **Scope:** Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics.
- **Tasks:** 4 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −100 lines

## Task index

| ID                   | Type | Severity | Title                                                                                                             | Lines removed |
| -------------------- | ---- | -------- | ----------------------------------------------------------------------------------------------------------------- | ------------: |
| `views-secondary-B1` | bug  | high     | Activity view stays on Loading in the 24h/7d/30d windows and refetches in an endless loop                         |             0 |
| `views-secondary-B2` | bug  | high     | Agent Monitor and Live Wall always show every session as idle, so the monitor's attention-first order never works |             0 |
| `views-secondary-B3` | bug  | medium   | Tasks list keeps saying "Run active" and polls every 5 s after a run finishes, once its detail was opened         |            60 |
| `views-secondary-B4` | bug  | medium   | Cost panel "By provider" lists models and session-name fragments instead of providers                             |            40 |

## Bug fixes

### `views-secondary-B1` · Activity view stays on Loading in the 24h/7d/30d windows and refetches in an endless loop

- **Severity:** high · **Confidence:** high
- **Files:** `components/views/ActivityView/index.tsx`, `test/activity-view.test.tsx` (new)
- **Find:** in `components/views/ActivityView/index.tsx`, the line `const win = WINDOWS.find((w) => w.key === windowKey) ?? WINDOWS[1];`
- **Symbol:** `ActivityView`

**Problem.** Line 116: `const since = win.days != null ? Date.now() - win.days * DAY : undefined;` runs on every render, and `since` is part of the query key (data/audit/keys.ts: `fleet: (filters) => ["audit", "fleet", filters]`). So each render makes a new query: data is undefined, a fetch starts, its completion re-renders, and the next key is new again. The default window is "7d".
Reproduced by bundling the real component and running it in jsdom against a fake 20 ms server: default 7d window, 3 s = 137 requests, 137 different keys, no row ever shown. The "All" window (since = undefined) = 1 request, rows shown. With the fix below applied in memory: 1 request in 3 s, row shown, and switching window or category costs exactly one more request each.
The loop only ends if a response lands in the same millisecond as the render, which happens with an instantly resolving test stub but not with a real server.

**Failure scenario.** Open Activity from the navigation (default window 7d). The list stays on "Loading…", the header says "0 events" and both export buttons are disabled. Meanwhile the browser sends back-to-back GET /api/audit requests for as long as the tab is open; each one runs a SELECT, a COUNT(*) and getAllSessions on the server.

**Change.**

In components/views/ActivityView/index.tsx only:

1. Line 10: `import { useState } from "react";` -> `import { useMemo, useState } from "react";`
2. Replace line 116 with:

```ts
// Fixed per window choice: a new Date.now() on every render would be a new
// query key every time, so the query would restart forever.
const since = useMemo(
  () => (win.days != null ? Date.now() - win.days * DAY : undefined),
  [win]
);
```

`win` is an element of the module-level WINDOWS array, so its reference is stable. Do not change data/audit/keys.ts.

**Regression test.** New file test/activity-view.test.tsx starting with `// @vitest-environment jsdom`. Stub global fetch with a vi.fn that WAITS about 20 ms (setTimeout) and then returns JSON `{ events: [{ id: 1, session_key: "k", session_name: "Alpha", event_type: "input_enter", payload: null, created_at: Date.now() }], total: 1, limit: 200, offset: 0 }`. Render `<QueryClientProvider client={new QueryClient()}><ActivityView /></QueryClientProvider>` (no TooltipProvider needed). Assert `await screen.findByText("Alpha")`, wait 100 ms, then `expect(fetchMock).toHaveBeenCalledTimes(1)`. The delay matters: with an instantly resolving stub the broken code can show the row by luck. With a 20 ms stub the current code made 64 requests in 1.5 s and never showed the row.

**Verify.** `npm run test:unit -- test/activity-view.test.tsx` · `npx tsc --noEmit`

**Risk.** The window start is fixed while that window stays selected, so a tab left open for days on "24h" keeps some older rows at the bottom. New events still arrive because no `until` is sent.

**Commit.** `fix(views-secondary): Activity view stays on Loading in the 24h/7d/30d windows and refetches in an endless loop`

### `views-secondary-B2` · Agent Monitor and Live Wall always show every session as idle, so the monitor's attention-first order never works

- **Severity:** high · **Confidence:** high
- **Files:** `components/views/AgentMonitorView/index.tsx`, `components/views/LiveWallView/index.tsx`, `components/Pane/index.tsx`, `test/agent-monitor-view.test.tsx` (new)
- **Find:** in `components/views/AgentMonitorView/index.tsx`, the line `export function AgentMonitorView({`
- **Symbol:** `AgentMonitorView`

**Problem.** Both views read `session.status` from the DB row, and nothing in the repo keeps that column up to date: it defaults to 'idle' (lib/db/schema.ts:734), the two production INSERTs (lib/db/queries/sessions.ts:9, lib/db/queries/messaging.ts:24) do not set it, and `updateSessionStatus` (lib/db/queries/sessions.ts:25) has zero callers. The only other writer is PATCH /api/sessions/[id] with `status`, which no in-repo client sends.
AgentMonitorView line 56 calls `buildMonitorRows(sessions, data?.sessions ?? {})` and never passes the existing third parameter `statusById` (lib/agent-monitor.ts:107-111). LiveWallView line 132 uses `STATUS_DOT[s.status]`. Pane already receives the live map (`sessionStatuses`, lines 174 and 205) but passes it only to ProjectsView (line 711).
Run in jsdom with Zulu waiting, Beta running, Alpha idle. Today: all dots are `bg-muted-foreground/50` in both views and the order is Alpha, Beta, Zulu. With the two view changes below applied in memory: monitor order Zulu (amber), Beta (blue), Alpha (idle), and the wall dots are correct. README.md:12 describes the monitor as "sorted by who needs attention".

**Failure scenario.** One agent is waiting on a prompt and another is running. Open Agent Monitor: both dots are grey and rows are sorted by name only, so the session that needs you is not at the top. Live Wall shows the same grey dots.

**Change.**

1. components/Pane/index.tsx: add the line `sessionStatuses={sessionStatuses}` directly after `sessions={sessions}` in both `<LiveWallView` (about line 685) and `<AgentMonitorView` (about line 693).
2. components/views/AgentMonitorView/index.tsx: add `import type { SessionStatus } from "@/components/views/types";`; add `sessionStatuses` to the destructured props and `sessionStatuses?: Record<string, SessionStatus>;` to their type; replace line 56 with:

```ts
const rows = buildMonitorRows(
  sessions,
  data?.sessions ?? {},
  Object.fromEntries(
    Object.entries(sessionStatuses ?? {}).map(([id, s]) => [id, s.status])
  )
);
```

3. components/views/LiveWallView/index.tsx: add the same import and the same optional prop; change the map type to `Record<SessionStatus["status"], string>` and add `dead: "bg-muted-foreground/30",`; change line 132 to `STATUS_DOT[sessionStatuses?.[s.id]?.status ?? s.status]`.
   Do not touch lib/agent-monitor.ts.

**Regression test.** New test/agent-monitor-view.test.tsx (`// @vitest-environment jsdom`). vi.mock "@/hooks/useSessionCosts" and "@/hooks/useMonitorProcesses" to return `{ data: undefined }`. Render AgentMonitorView with sessions Alpha and Zulu, both `status: "idle"`, and `sessionStatuses={{ <zuluId>: { sessionName: "z", status: "waiting" } }}`. Expect the first `button[title^="Open "]` to be "Open Zulu" and its dot to have class `bg-amber-500`. Second case for LiveWallView: mock "@/hooks/useBackendType" to return "pty", "@/components/MiniTerminal" to render null and "@/hooks/useWakeLock" to a no-op; give the sessions a tmux_name; expect Zulu's dot to have `bg-amber-500`. Both fail today.

**Verify.** `npm run test:unit -- test/agent-monitor-view.test.tsx` · `npx tsc --noEmit`

**Risk.** Monitor rows now move as statuses change, which is the documented intent. app/page.tsx passes the display statuses, where a finished turn with no prompt reads as idle, so finished sessions do not turn amber. The Pane wiring (step 1) was checked by reading only.

**Commit.** `fix(views-secondary): Agent Monitor and Live Wall always show every session as idle, so the monitor's attention-`

### `views-secondary-B3` · Tasks list keeps saying "Run active" and polls every 5 s after a run finishes, once its detail was opened

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/TasksView/index.tsx`, `components/views/TasksView/TaskList.tsx`, `components/views/TasksView/TaskDetail.tsx`, `data/schedules/queries.ts`, `test/tasks-view-surface.test.tsx`
- **Find:** in `components/views/TasksView/index.tsx`, the line `const [latestRunByTask, setLatestRunByTask] = useState<`
- **Symbol:** `TasksView`

**Problem.** `latestRunByTask` and `activeByTask` are filled only by the mounted TaskDetail (`onRunsSeen`, TaskDetail.tsx:99-102) and never expire. TaskList prefers them over server data (TaskList.tsx:51 `latestRun?.status ?? schedule.lastOccurrenceStatus`), and `anyActive` keeps the list on the 5 s tick (index.tsx:70-71). The server already sends the current value: `lastOccurrenceStatus` is joined on read (lib/db/queries/schedules.ts:89), and `schedule_changed` events already refresh the list.
Reproduced in jsdom at phone width: open a task whose run is active, go back, run finishes. The list cache says "succeeded" while the row says "Last: Running" and "Run active — Running", and the list was fetched 2 more times in 11 s with nothing active (the normal tick is 30 s). With the change below applied in memory: "Last: Succeeded", no "Run active", 0 extra fetches.

**Failure scenario.** On a phone, open a task while its run is in progress and tap Back. When the run finishes, the row keeps showing "Last: Running" and "Run active — Running" until that task is opened again or the view is closed, and the list keeps polling every 5 s. The same happens on desktop after selecting another task.

**Change.**

Delete the client-side copy and use the server field.

1. TasksView/index.tsx: delete the `latestRunByTask` and `activeByTask` states with their comment and `anyActive` (lines 61-70); line 71 becomes `const listQuery = useSchedulesQuery();`; delete `handleRunsSeen` (108-125); in `handleRemoved` delete both map cleanups (130-141) and the now unused `taskId` parameter; delete both `onRunsSeen={handleRunsSeen}` lines (206, 267) and the props on 224-225; remove the unused imports `ScheduleOccurrence` and `isOccurrenceActive`.
2. TaskDetail.tsx: delete the `onRunsSeen` prop (59-60, 86) and its effect (99-102). Keep the `useEffect` and `ScheduleOccurrence` imports, both are still used.
3. TaskList.tsx: delete the props `latestRunByTask` and `activeByTask` (25-29, 75-76), the `ScheduleOccurrence` import and line 151; `LastOutcome` takes only `schedule` and uses `const status = schedule.lastOccurrenceStatus;`; line 201 becomes `<LastOutcome schedule={s} />`; import the value `SCHEDULE_ACTIVE_RUN_STATUSES` from "@/lib/schedule-contract"; the condition on line 202 becomes `{s.lastOccurrenceStatus && SCHEDULE_ACTIVE_RUN_STATUSES.includes(s.lastOccurrenceStatus) ? (` and line 204 uses `occurrenceStatusLabel(s.lastOccurrenceStatus)`.
4. data/schedules/queries.ts: import `SCHEDULE_ACTIVE_RUN_STATUSES`; make `useSchedulesQuery()` parameterless, drop its `enabled,` line and use:

```ts
    refetchInterval: (query) =>
      flattenSchedulePages(query.state.data).some(
        (s) =>
          s.lastOccurrenceStatus != null &&
          SCHEDULE_ACTIVE_RUN_STATUSES.includes(s.lastOccurrenceStatus)
      )
        ? 5000
        : 30_000,
```

In `useCancelScheduleOccurrence.onSuccess` also add `void qc.invalidateQueries({ queryKey: scheduleKeys.list() });`, as `useRunScheduleNow` does.
Keep `refetchOnWindowFocus: true` and `refetchOnReconnect: true`: a test greps the source for them.

**Regression test.** In test/tasks-view-surface.test.tsx, describe "phone layout and live announcements": keep `let status = "running"`. In `installRouter({ onCall })`, answer GET /api/schedules with `makeSchedule({ lastOccurrenceId: "run-1", lastOccurrenceStatus: status })` and GET /api/schedules/sched-1/runs with `makeRun({ status })`. Create a QueryClient (retry: false) and call `renderTasksView({}, client)`, then `openDetail()`, then wait until `document.getElementById("occ-run-1")` exists. Click "Back to tasks", set `status = "succeeded"`, and `await act(() => client.invalidateQueries({ queryKey: scheduleKeys.list() }))`. Expect `await screen.findByText("Last: Succeeded")` and `screen.queryByText(/Run active/)` to be null.

**Verify.** `npm run test:unit -- test/tasks-view-surface.test.tsx` · `npx tsc --noEmit`

**Risk.** If the newest occurrence is `skipped_overlap` while an older run is still active, the row shows "Last: Skipped" without the "Run active" text. The list now also uses the 5 s tick for active runs whose detail was never opened, which is correct but polls a little more while Tasks is open.

**Commit.** `fix(views-secondary): Tasks list keeps saying "Run active" and polls every 5 s after a run finishes, once its de`

### `views-secondary-B4` · Cost panel "By provider" lists models and session-name fragments instead of providers

- **Severity:** medium · **Confidence:** high
- **Files:** `components/views/AnalyticsView/CostPanel.tsx`, `lib/session-cost.ts`, `test/analytics-cost-panel.test.ts`, `test/agent-monitor.test.ts`, `test/cost-history.test.ts`, `test/analytics-queries.test.ts`
- **Find:** in `components/views/AnalyticsView/CostPanel.tsx`, the line `export function aggregateByProvider(`
- **Symbol:** `aggregateByProvider`

**Problem.** The function takes the text before " — " in the session NAME as the provider and otherwise falls back to the model. Nothing in the repo names sessions that way: names are "Session N" or chosen by the user. `SessionCost` (lib/session-cost.ts:18-40) carries no agent type, although `computeSessionCosts` has `s.agent_type` at hand (line 359).
Ran the real function on "Session 1" (claude-opus-4), "Session 2" (gpt-5) and "Refactor — auth" (claude-opus-4). It returned the providers "Refactor", "claude-opus-4" and "gpt-5".

**Failure scenario.** Open Insight > Cost > "By provider" with Claude and Codex sessions. The Provider column repeats the model table, and a session named "Refactor — auth" appears as a provider called "Refactor". Claude and Codex totals are never shown.

**Change.**

1. lib/session-cost.ts: add `agentType: string;` to `interface SessionCost` after `model`, and change line 358 to `const base = { name: s.name, model: s.model, agentType: s.agent_type };`. All three return paths spread `base`.
2. CostPanel.tsx: in `aggregateByProvider` delete lines 56-62 (comment, name, hasProviderPrefix, prefix, provider) and use `s.agentType` in the `map.get(...)` and `map.set(...)` calls. Change the doc comment to "Aggregate session costs by agent provider, sorted by cost descending."
3. Fixtures typed as SessionCost need `agentType: "claude"`: `makeCost` in test/analytics-cost-panel.test.ts, `cost()` in test/agent-monitor.test.ts and test/cost-history.test.ts, and the object at test/analytics-queries.test.ts:205-212.
4. In test/analytics-cost-panel.test.ts delete the four cases that pin the name heuristic (lines 102-153) and add the case below. Keep "ignores non-finite and negative costs" unchanged.

**Regression test.** In test/analytics-cost-panel.test.ts, `it("groups by agent type, not by session name or model")`: two sessions with agentType "claude" (one named "Refactor — auth", different models, costs 1.0 and 0.5) and one with agentType "codex" (cost 0.7). Expect `[{ provider: "claude", costUsd: 1.5, sessions: 2 }, { provider: "codex", costUsd: 0.7, sessions: 1 }]`.

**Verify.** `npm run test:unit -- test/analytics-cost-panel.test.ts test/agent-monitor.test.ts test/cost-history.test.ts test/analytics-queries.test.ts` · `npx tsc --noEmit`

**Risk.** GET /api/sessions/cost gains one extra field per session. No test compares a whole computeSessionCosts entry exactly; they check single fields or use toMatchObject.

**Commit.** `fix(views-secondary): Cost panel "By provider" lists models and session-name fragments instead of providers`
