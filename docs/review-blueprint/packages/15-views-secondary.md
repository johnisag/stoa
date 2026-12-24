# 15 · Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `views-secondary`
- **Scope:** Views: Tasks, Verdict Inbox, Activity, Agent Monitor, Live Wall, Analytics.
- **Tasks:** 2 bug fixes · 0 dead-code removals · 0 simplifications · ≈ −100 lines

## Task index

| ID                   | Type | Severity | Title                                                                                                     | Lines removed |
| -------------------- | ---- | -------- | --------------------------------------------------------------------------------------------------------- | ------------: |
| `views-secondary-B3` | bug  | medium   | Tasks list keeps saying "Run active" and polls every 5 s after a run finishes, once its detail was opened |            60 |
| `views-secondary-B4` | bug  | medium   | Cost panel "By provider" lists models and session-name fragments instead of providers                     |            40 |

## Bug fixes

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
