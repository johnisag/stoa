# Stoa V3 GLM implementation blueprint

**Status:** Proposed. Implement in the order below unless a packet explicitly says it
is independent. The main thread remains integrator; parallel read-only research is
fine, but schema/API/write surfaces stay sequential.

## 1. Execution contract for every packet

1. Read `AGENTS.md` and the linked requirement sections before editing.
2. Create a packet branch from current `main`. Do not implement later packets
   opportunistically.
3. Keep the change within the listed write set unless a verified dependency requires a
   minimal addition. Do not redesign adjacent systems.
4. Add failing regression/unit tests before new logic where practical. Tests use fake
   clocks/services and isolated DBs, never real provider CLIs, tmux, or live sessions.
5. Update the named in-app help and current docs in the same PR.
6. Run from PowerShell with an uppercase Windows drive when developing on Windows:

   ```powershell
   npx tsc --noEmit
   npm test
   npm run build
   npx prettier --check .
   ```

7. Run ONE independent read-only review agent covering correctness/security,
   conventions/cross-platform, simplicity/UX, and an adversarial break-it pass. Fix
   blocker/major findings and re-review per `AGENTS.md`.
8. Use a conventional commit and the project's exact `Co-Authored-By` trailer. Push,
   open a PR, and merge only when the operator has authorized it and the exact PR head
   is green on Ubuntu, macOS, Windows, formatting, surface, and secret checks.
9. Do not start live agent sessions to prove behavior. Prove argv/service calls from
   unit tests or mocked boundaries.

Migration numbers are reserved here to prevent parallel-agent collisions: **88 =
workflow runs/defaults, 89 = assistant persistence, 90 = scheduler v2**. If main gains
a migration first, renumber the whole remaining sequence and update this blueprint in
the same PR.

## 2. Packet V3-01 — remove per-session budget enforcement

**Requirements:** SES-001…005.

**Depends on:** none.

### Write set

- UI/form: `components/NewSessionDialog/AdvancedSettings.tsx`, `index.tsx`,
  `NewSessionHelp.tsx`, `hooks/useNewSessionForm.ts`, `data/sessions/queries.ts`.
- Status/rows: `app/api/sessions/status/route.ts`, `lib/session-row.ts`,
  `components/views/types.ts`, `components/SessionList/*`, `components/Projects/*`,
  `components/SessionCard.tsx`, terminal gesture/connection hooks that gate on park.
- Create/server: `app/api/sessions/route.ts`, `server.ts`, `lib/budget.ts`,
  `lib/budget-park.ts`, `lib/db/queries/projects.ts`, `lib/status-tick.ts`,
  `lib/offline-queue.ts`, `lib/auto-compact.ts`, `lib/watchdog.ts`, and rate-limit only
  where the park seam is consumed.
- Analytics: `components/views/AnalyticsView/CostPanel.tsx`, `AnalyticsHelp.tsx`,
  `components/nav/settings-menu.ts`, `/api/sessions/cost` response budget/level fields.
- Tests named below; README/help copy. Leave dormant DB schema/column untouched.

### Implementation

- Delete the New Session field and all park/cap explanations.
- Reject `budgetUsd` on create with `400` + `REMOVED_FIELD` (playbookId lands in V3-02).
- Delete `lib/budget-park.ts`, per-session `lib/budget.ts` enforcement, the 30-second
  stage/push/park loop, and `isBudgetParked` branches. Remove rather than bypass the
  branches so queued/rate-limit/channel/autocompact behavior follows its normal
  non-budget path.
- Remove `STOA_BUDGET_PARK`, `STOA_BUDGET_SOFT_USD`, and `STOA_BUDGET_HARD_USD`
  behavior. Preserve the unrelated rate-limit resume day budget.
- Remove budget badges/cap cards/alerts while retaining spend values, pricing,
  `computeSessionCosts`, transcript caching, and cost charts.
- Do not edit `lib/fleet/budgets.ts`, `lib/fleet/cost-runtime.ts`, Fleet/Dispatch run
  fields, or FleetManagementView budget controls.

### Tests

- Delete obsolete `budget-park` tests; rewrite `budget`, analytics-cost-panel,
  session-cost-route, session-row, session-card-row, status-tick, and New Session tests
  around the reduced contract.
- Create with legacy `budgetUsd` → 400 and no row/side effect.
- Status has no `budgetStage`/`budgetParked`; cost responses expose spend without an
  active-cap implication.
- Queue/rate-limit/channel/autocompact tests prove no park dependency remains.
- Existing Fleet/Dispatch budget suites pass unmodified.

**Acceptance:** no budget control/status/env enforcement exists, spend telemetry still
works, and dormant `sessions.budget_usd` is never read or written.

## 3. Packet V3-02 — remove Playbooks

**Requirements:** SES-005, SES-010…012.

**Depends on:** V3-01 (shared session create files).

### Write set

- Delete `components/NewSessionDialog/PlaybookSelector.tsx`, `data/playbooks/`,
  `app/api/playbooks/`, `lib/playbooks.ts`, and `lib/playbooks-server.ts`.
- Update New Session form/help, `app/api/sessions/route.ts`, `lib/prompt-compose.ts`,
  `lib/command/actions.ts`, `lib/command/create-session.ts`, DB query registration in
  `lib/db/queries/analytics.ts`/`index.ts`, and API manifest/tests.
- Keep the dormant `playbooks` table and migration history unchanged.

### Implementation

- Remove selector, save/load/pin state, routes, queries, auto-recall knowledge blocks,
  and `CreateSessionParams.playbookId`.
- Reject legacy `playbookId` with `400 REMOVED_FIELD`; deleted playbook routes are 404.
- Do not convert recipes into workflows/examples or execute any retained prompt text.

### Tests

- Remove `playbooks*.test.ts`; update prompt-compose, command-execute,
  mcp-config-routes, startup-commands, and New Session tests.
- Legacy create field fails; the assembled prompt has no pinned/playbook knowledge.
- `/api/playbooks*` is absent from the API manifest; saved workflows and notes/memory
  are unaffected.

**Acceptance:** no Playbook UI/API/prompt behavior remains and no dormant row is read.

## 4. Packet V3-03 — widen and harden Claude settings files

**Requirements:** CFG-001…006.

**Depends on:** independent; land after V3-02 if it touches the same create tests.

### Write set

`lib/settings-file.ts`, `lib/claude-settings.ts`, settings launch/path tests, and only
minimal UI/help copy in `SettingsFileSelector.tsx` / `NewSessionHelp.tsx`. Keep the
existing launch/resume/fork integration unchanged except for tests proving preservation.

### Implementation

- Add `config` as an alternative to the current `settings` substring in the one pure
  predicate. Preserve case-insensitive suffix matching, exact-case directory match,
  64-character bound, and currently valid `kimi-settings.json`.
- Add `lstat`/realpath checks for regular files and symlink/reparse-point confinement.
  Do not print file contents or keys in failures.
- Keep default `settings.json` = no flag, custom file = direct argv + no Stoa model,
  resume/fork persistence, masked preview, and missing-file launch 409.

### Tests

- Accept `configs-kimi.json`, `settings-kimi.json`, `kimi-settings.json`, and
  `mysettings.v2.json`.
- Reject `providers.json`, `stats-cache.json`, `.settings.json`, separators, traversal,
  directories, links/junctions, and overlong names.
- Fixtures assert the four real name classes explicitly so an empty listing cannot pass
  vacuously; masked-secret fixtures use inline `gitleaks:allow` from the start.
- Same predicate and exact-case behavior passes on all three CI OSes.

**Acceptance:** requested config name works without arbitrary JSON exposure or changing
current model/settings precedence. README/setup document the new rule.

## 5. Packet V3-04 — subtract legacy workflow authoring

**Requirements:** WF-001, WF-030…042; UI-001…003.

**Depends on:** independent.

### Delete

- `lib/pipeline/templates.ts`, `examples.ts`, `snippets.ts`;
- `TemplatePicker.tsx`, `ParamForm.tsx`, `ExamplesTab.tsx`, `CustomSpecForm.tsx`,
  `SnippetsPanel.tsx`;
- `EXAMPLE_DOC` / Load example and their dedicated tests.

### Change

- `components/views/WorkflowsView/index.tsx`: exactly Build + Runs; Build default.
- `lib/workflows-view-state.ts`: removed persisted tabs/template state safely coerces
  to Build without crashing an existing pane.
- Builder toolbar/helpers: one empty node for Blank canvas; Saved/history/export remain.
- `WorkflowsHelp.tsx`: visual-only, Generate versus Start, saved versus template.

### Tests

- Update workflows-view-state, builder-helpers, use-workflow-doc, pane/palette tests.
- Existing `saved-workflows` and `pipeline-builder-model` tests prove old user graphs
  and history parse unchanged.
- No template/example/snippet/Custom control or module import remains; no new API is
  introduced for them.

**Acceptance:** only visual Build and Runs remain, with no saved-row migration.

## 6. Packet V3-05 — durable, server-owned, cancelable workflow runs

**Requirements:** WF-033, WF-050…056; ARC invariants in Architecture §3.

**Depends on:** V3-04. **Migration:** 88.

### Write set

- DB: `lib/db/schema.ts`, `migrations.ts`, workflow query modules/types.
- Runtime: `lib/pipeline/start.ts`, `registry.ts`, `executor.ts`, orchestration launch
  profile support; `server.ts` startup reconciliation.
- Routes/data: `/api/pipelines`, `/api/pipelines/[id]`, new `cancel` route,
  `data/pipelines/*`.
- UI/help: WorkflowBuilder Start, RunsList, RunDetail, WorkflowsHelp.
- Keep `engine.ts`, `builder-model.ts`, `default-deps.ts` behavior except tested seams.

### Implementation

- Add saved revision/defaults/source columns and `workflow_runs` from Architecture.
- Make `conductorSessionId` optional for MCP compatibility but remove its UI and Start
  requirement. Bind workers to an exact workflow-run-owned internal launch profile.
- Mirror initial/every updated executor snapshot to SQLite; settle terminal status once.
- Add abort/cancel at poll boundaries and exact worker termination through injected
  dependencies; persist `canceled` and make repeated cancel idempotent.
- Before Start is enabled at boot, mark nonterminal persisted runs `interrupted`. Do not
  add replay, Fleet pause/merge, or an automatic second executor.

### Tests

- Migration preserves saved docs; revision conflict returns 409 without lost writes.
- Start without a conductor creates exact owned workers; legacy MCP field still works.
- Double Start shares one run; snapshot survives registry loss/restart.
- Cancel races with success/failure, repeated cancel, and startup reconciliation settle
  exactly one terminal state; ambiguous ownership does not kill a session.
- Output interpolation, shared-worktree serialization, and worker reap suites stay green.

**Acceptance:** no conductor picker/dead-end, runs survive restart as records, and the
existing executor remains the only DAG driver.

## 7. Packet V3-06 — generate from specifications and execution profiles

**Requirements:** WF-002…029, WF-060…063.

**Depends on:** V3-05.

### Write set

- `app/api/command/generate-workflow/route.ts`, `lib/command/plan.ts`, `actions.ts`,
  workflow-role validation (exports stable for `lib/subagents.ts`).
- New small pure specification-manifest module plus sandboxed filesystem reader using
  `lib/api-security.ts` helpers.
- `WorkflowDesignPanel.tsx`, `WorkflowBuilder.tsx`, `WorkflowInspector.tsx`, designer
  data hooks/help. Use migration-88 defaults/source fields.

### Implementation

- Accept `specs.md` or a folder plus optional summary, `agentCount` 1–40, same-for-all
  default, and conductor/worker profiles.
- Build the sorted realpath-confined manifest: `.md`/`.markdown`/`.txt`, 20 files,
  64 KiB each, 256 KiB total, path/byte/SHA-256 entries. No silent truncation or shell
  discovery. Strip unsafe control bytes with the existing sanitizer.
- Scale the generated graph to the requested count, apply trusted profiles after
  structural validation, and return only a laid-out `BuilderDoc`/source digest.
- Add worker default agent/model controls and per-step model selection. Same-for-all is
  limited to the verified generator/worker provider intersection.
- Preserve dirty-draft confirmation, stale-response rejection, 40-node ceiling,
  generation-only behavior, and output-reference closure validation.
- Thread request cancellation through the generate route and `runAsk` so Cancel or
  disconnect stops the conductor. Allow one active generation per draft, return `409`
  for a duplicate in-flight request, and require an explicit new attempt after failure
  or cancellation; no server-resume or durable-generation engine is added.

### Tests

- Deterministic nested manifest, duplicate basenames, digest changes, unsupported files,
  empty set, malformed UTF-8, bounds, traversal, symlink/junction, and file-change races.
- Malicious spec text cannot select a model/path/action or cause a spawn.
- Counts 1, 2, 4, and 40; cycles/dangling refs/invalid roles fail without replacing a
  dirty draft. Same/separate profile matrices include dynamic-model and no-model-flag
  providers.
- Generate route has zero pipeline/session start calls; duplicate in-flight requests
  return `409`, and Cancel/disconnect aborts the fake conductor without creating a draft
  or run.

**Acceptance:** file/folder → editable visual draft works with trusted profiles and no
workers/run until separate Start.

## 8. Packet V3-07 — persistent assistant backend

**Requirements:** MY-002, MY-005, MY-010…026.

**Depends on:** V3-06. **Migration:** 89.

### Write set

- New `lib/assistant/` service and `data/assistant/` query contracts;
  `app/api/assistant/conversations/**`; DB schema/migrations/queries.
- Extract/reuse the current propose service from `/api/command/propose`; retire
  `/api/ask` only after proving no caller remains.
- Existing `lib/ask.ts`, `ask-provider.ts`, `lib/command/{plan,actions,audit}.ts` are
  seams to reuse, not rewrite.
- Assistant cancellation is injected into `runAsk`; no new spawn implementation.

### Implementation

- Add conversation/message tables, pagination, transactions, per-conversation idempotent
  send, one active turn, archive/delete behavior, and action/audit links.
- Include explicit attachments and latest 20 messages/64 KiB with omission metadata;
  full history stays durable.
- Persist parsed answer/proposal/plan and errors. Mutations still execute only through
  `/api/command/execute` with current digest/revision validation.
- Add new schedule/workflow proposal shapes to the Command allowlist only when their
  server validators exist; execution remains separate.
- Add `/ws/events` conversation invalidation and active-call abort. Unknown provider
  output degrades to an answer/audit event.

### Tests

- Conversation CRUD/archive, auth, sequence race, pagination, idempotent retry, one
  active turn, provider/model changes, offline/error recovery, cancellation, and history
  bounds/omission disclosure.
- Proposal digest changes on every material edit; execute revalidation rejects unknown
  actions and authority expansion.
- `/api/ask` removal has no client references; old audit rows remain.

**Acceptance:** a conversation survives reload/restart and no chat send creates a
terminal or executes a proposal implicitly.

## 9. Packet V3-08 — MyStoaView and Linear-style navigation

**Requirements:** MY-001…006; UI-001…010; Workflow My Stoa integration.

**Depends on:** V3-07.

### Write set

- New `components/views/MyStoaView/` from the useful `components/views/ChatView/`
  pieces; leave `components/ChatView.tsx` session transcript alone.
- `components/Pane/index.tsx`, `components/views/view-meta.tsx`, Desktop/Mobile shell,
  `components/SessionList/SidebarTop.tsx`, `components/SidebarRail.tsx`.
- `components/nav/settings-menu.ts`, `lib/quick-switcher-commands.ts`,
  `components/QuickSwitcher.tsx`, `app/page.tsx` only for default view/deep links and
  vetted existing chord retargeting.
- `data/chat` migration to `data/assistant`, ChatHelp → MyStoaHelp, ShortcutsHelp.

### Implementation

- Full-page conversation list + readable message column + on-demand context/activity
  panel. Reuse proposal/plan cards and existing UI primitives/tokens.
- My Stoa is default only for a new/empty workspace; existing pane layout restores.
- Map **Runs** to the existing Fleet Board / RunsList attention surfaces and **Projects**
  to the existing project-management surface. Recompose/relabel those views without a
  new run engine, project backend, or duplicate destination registry.
- Palette free text opens My Stoa prefilled and unsubmitted. Open terminal targets an
  exact linked interactive session.
- Add workflow-design proposal card → load validated doc into Build; no Start.
- Preserve 240px/48px shell, 32px rows, 44px touch targets, 768px drawer/sheet behavior,
  terminal keybinding guards, and existing destination-registry test mirrors.
- Do not extend the unused `components/a/` layer or mint unvetted global shortcuts.

### Tests

- Conversation list/detail, send/reconnect/action confirm, context/right-sheet focus,
  linked terminal, workflow handoff, offline draft, and all five async states.
- Registry/palette/deep-link tests, keyboard-only journey, 320px overflow, screen-reader
  live region, dialog inert/focus restore, existing pane restore.

**Acceptance:** one persistent assistant surface, real terminals one click away, no
second NL drawer or design system.

## 10. Packet V3-09 — scheduler v2 core and legacy compatibility

**Requirements:** SCH-001…014, SCH-030…034.

**Depends on:** V3-07. **Migration:** 90.

### Write set

- `lib/scheduler.ts`, new pure `lib/schedule-rules.ts`,
  `lib/dispatch/recurrence.ts` only if a shared helper is required without changing
  legacy semantics; `server.ts` startup/tick.
- DB schema/migrations and schedule/occurrence queries; existing `/api/schedules`
  transport validation as needed.
- Add occurrence persistence for existing `send_prompt` first; target kinds arrive in
  V3-10.

### Implementation

- Add definition/version/hash/rule/timezone/missed fields and `schedule_runs` from
  Architecture. Migrated rows are `send_prompt` + `skip` and retain current values.
- Implement once/interval/wall-clock daily/weekly with UTC ISO persistence and `Intl`.
  Legacy hourly/daily/weekly fixed intervals remain on current recurrence math.
- Add the occurrence ledger, due batch 50/four async calls, DB-before-side-effect
  ordering, overlap/coalescing, missed/catch-up policies, and startup recovery/readiness.
- Preserve current missing-session disable, one-shot self-disable, queued-prompt
  coalescing, and per-session/list limits. No cron or auto-retry.

### Tests

- Existing `scheduler.test.ts` remains authoritative; add schedule-rules, scheduler-v2,
  and scheduler-recovery tests.
- DST spring/fall, 30-minute zone, leap/month/year, one-jump skip, 15-minute catch-up,
  duplicate ticks, crash before/after enqueue, interrupted status, missed backlog cap,
  version/hash tamper, one timer at startup/shutdown.
- MCP legacy schedule create/list/delete contract passes unchanged.

**Acceptance:** existing prompt schedules keep working while occurrences and wall-clock
rules become durable/restart-visible.

## 11. Packet V3-10 — schedule targets, Tasks UI, and notifications

**Requirements:** SCH-020…034, SCH-UI-001…005, MY-020…026; UI states.

**Depends on:** V3-09.

### Write set

- Scheduler target validators/executors; `/api/schedules/[id]/runs`, `run`, and
  occurrence `cancel`; MCP `schedule_*` only for the same validated fields.
- New `components/views/TasksView/` + TasksHelp, view/nav registration, data hooks.
- My Stoa schedule proposal cards; `lib/push-types.ts`, `app/sw.ts`, existing push and
  notification-policy fan-out.

### Implementation

- Add `assistant_turn`, `create_session`, and `start_workflow` targets through their
  canonical services. No arbitrary action/HTTP/MCP target and no loopback self-fetch.
- Pin workflow revision by default; `follow_latest` is explicit and fails visibly on an
  invalid/deleted revision. Validate action hash at create and every fire.
- Add enable/pause/Run-now/cancel/archive/physical-delete semantics without silently
  changing legacy MCP DELETE. Assistant-proposed tasks start paused.
- Tasks list/detail implements every occurrence state and distinguishes delivered,
  completed, and succeeded. Overlap/manual conflict and next-run timezone are visible.
- Add `schedule` push kind for attention/failure/interrupted/missed, exact deep links,
  and no blind approval action. Ordinary delivery/completion is quiet.

### Tests

- Each target success/failure/ambiguous recovery, hash/target/revision drift, one active
  long-running occurrence, Run-now 409/idempotency, cancel/archive/delete.
- Legacy prompt `delivered` is not success; assistant response is `completed`; workflow
  `succeeded` still requires its run state and never implies tests passed.
- Tasks UI all states, enable/pause/Run-now/cancel, mobile/keyboard/focus/offline.
- Push quiet/mute/deep-link behavior and no approval without the existing independent
  opt-in/revalidation.

**Acceptance:** a user can schedule, inspect, pause, and rerun durable work with no
hidden authority or duplicate occurrence.

## 12. Packet V3-11 — final documentation reconciliation

**Requirements:** DOC-001…003 below.

**Depends on:** V3-01…V3-10.

- **DOC-001:** review `README.md` and every surviving file under `docs/` against final
  code. Update all of them, including files not touched by the last feature PR.
- **DOC-002:** update every affected in-app help surface (`StoaGuide`, MyStoaHelp,
  TasksHelp, WorkflowsHelp, NewSessionHelp, AnalyticsHelp, DispatchHelp, ShortcutsHelp)
  and verify all documentation links.
- **DOC-003:** retire this implementation blueprint and any remaining “Proposed” label
  that has shipped. Convert durable architecture/research pages into current,
  last-verified references or remove superseded material; do not leave a campaign
  ledger on `main`.

Required current-doc outcomes:

- README presents My Stoa, Tasks, simplified Workflows, real terminals, spend telemetry
  without session budget caps, and the actual settings-file rule.
- Setup explains local-server schedule liveness, config filenames, and any changed
  environment/CLI behavior. Removed env vars/features are gone.
- `docs/api.md` includes actual new public routes or links to their current reference;
  removed `/api/ask`, playbooks, and budget fields are absent.
- V3 specs either say **Implemented** with the final verified commit and no lingering
  future tense, or are removed in favor of smaller current docs. Research remains
  explicitly dated and is not presented as live competitor parity.
- Run the full local gate, one read-only review, link check, full CI matrix, and the
  authorized merge. The campaign is not complete before this packet merges.

## 13. Requirement traceability

| Requirements   | Packets                                |
| -------------- | -------------------------------------- |
| SES-001…005    | V3-01, V3-02                           |
| SES-010…012    | V3-02                                  |
| CFG-001…006    | V3-03                                  |
| WF-001…042     | V3-04, V3-05, V3-06                    |
| WF-050…056     | V3-05                                  |
| WF-060…063     | V3-06, V3-08                           |
| MY-001…006     | V3-07, V3-08                           |
| MY-010…026     | V3-07, V3-08, V3-10                    |
| SCH-001…034    | V3-09, V3-10                           |
| SCH-UI-001…005 | V3-10                                  |
| UI-001…010     | V3-04, V3-08, V3-10                    |
| DOC-001…003    | Every packet's same-PR docs plus V3-11 |

If an implementation changes a requirement, stop and update the normative spec and
this matrix in the same PR. Do not silently treat a convenience decision made during
coding as approval to change scope.
