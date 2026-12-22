# V3 research and decisions

**Status:** Dated historical research for the implemented V3 specification; not a
current behavior or competitor-parity reference. Note: the assistant direction
recorded here was later reversed — My Stoa shipped in V3 (#449) and was removed on
2026-12-22 (assistant UI, conversation APIs, Command propose/preview/execute APIs;
`assistant_turn` tasks retired as paused read-only history). Claims about the
assistant below are kept as the dated record of that shipped-then-removed decision.
**Research date:** 2026-12-21.
**Code baseline:** `ae514ad` on `main`.

## 1. Method

Six read-only audits covered: workflow code, Ask/session/settings code and local
deployment, assistant/scheduler architecture, application UX, documentation, and
external products. Claims below distinguish code inspection, direct official-source
research, and design judgment. No live third-party agent session was launched and no
provider credential contents were read.

External pages change quickly. Re-check provider-specific flags, limits, and product
claims at implementation time; the architecture does not depend on a competitor's
unverified feature.

## 2. Current-code findings

### 2.1 What already adds value

- The pure pipeline validator, visual `BuilderDoc`, output references, and lightweight
  parallel executor are a distinct, useful workflow substrate.
- `runAsk` plus `/api/command/propose` and `/api/command/execute` (the
  assistant/action spine — removed 2026-12-22) provided a provider-clamped,
  audited, fail-closed one-shot seam.
- `lib/scheduler.ts` already persists prompt schedules and delivers through the
  existing idle-session queue. It has no human Tasks UI or occurrence ledger.
- Fleet already owns durable campaign scheduling, leases, exact ownership, consent,
  recovery, review, and merge. It is the wrong dependency for every lightweight DAG.
- The lean shell already has the 240px sidebar, 32px rows, calm tokens, one Settings
  menu, mobile sheets, keyboard bindings, and terminal drawers V3 needs.

### 2.2 Verified gaps and friction

- Ask history is tab-lifetime client state; `/api/ask` duplicates the propose answer
  path and has no current client caller.
- Workflow Start requires an interactive conductor session even though that session is
  an ownership binding, not an LLM run coordinator. Runs are in-memory and cannot be
  canceled.
- Workflows expose nine templates, 16 examples, prewired snippets, and a Custom JSON
  tab in addition to the visual builder. The inspector edits per-step agent but not
  per-step model.
- The existing scheduler is prompt-only and uses fixed UTC intervals; it does not
  support wall-clock time, assistant/workflow/session targets, or occurrence history.
- Per-session budget enforcement also includes opt-in global soft/hard USD environment
  caps and an Insights cap card. Removing only the New Session field would leave the
  same product concept alive elsewhere.
- Playbooks also feed prompt composition and Command `create_session`; deleting only
  the selector would leave hidden behavior.

## 3. Claude settings-file diagnosis

### Verified current behavior

`lib/settings-file.ts` accepts a bare filename of at most 64 allowed characters that
contains the case-insensitive substring `settings` and ends in `.json`. Listing and
manual entry share that predicate. Resolution requires an exact-case directory match
under `$CLAUDE_CONFIG_DIR` or `~/.claude`.

Therefore:

- `settings-kimi.json`, `kimi-settings.json`, and `mysettings.v2.json` are valid;
- `configs-kimi.json`, `configs.json`, `providers.json`, traversal, and nested paths
  are invalid;
- a custom valid file suppresses Stoa's `--model` and is passed as `claude --settings
<absolute-file>`; the default `settings.json` adds no flag.

### Verified local deployment

The separate installed checkout at `~/.stoa/repo` is on a clean `main` at `4d505f1`
(#445). It does not contain `ae514ad` (#446), `lib/settings-file.ts`,
`lib/claude-settings.ts`, or `SettingsFileSelector.tsx`. Its production build predates
#446. **The settings-file feature is not deployed locally.**

Run `stoa update` to deploy current `main`. After that update, the existing
`settings-kimi.json` / `settings-glm.json` names are eligible. No `configs-*.json` file
was present during the audit. Even after updating, a newly created
`configs-kimi.json` would need the V3 predicate expansion in CFG-001.

CFG-001 deliberately adds `config` as an alternative to the existing `settings`
substring rather than replacing it with a prefix-only rule. A prefix-only rule would
break currently valid names such as `kimi-settings.json`.

## 4. Product-value judgment

### 4.1 Do Workflows add value?

**Yes, narrowly.** Their defensible value is the visual, repeatable DAG with parallel
fan-out/fan-in and `{{steps.*.output}}` data flow. Fleet has durable campaign controls
but no equivalent visual builder/output channel; Ask plans are sequential; Best-of-N
already covers judge-panel-style attempts.

Workflows earn their complexity when:

1. at least three units are independent and preferably file-disjoint;
2. cross-checking, synthesis, or parallel research/review is useful;
3. the graph is repeatable, so authoring cost amortizes;
4. the operator benefits from seeing and steering each branch.

They are overhead for sequential work, same-file edits, a small one-off task, or a
single final answer. My Stoa and ordinary sessions are the correct surface for those.
This is why V3 removes templates/examples rather than encouraging a fleet for every
prompt.

### 4.2 Does Ask Stoa add value?

**Superseded 2026-12-22:** this judgment shipped as My Stoa in V3 (#449) and the
assistant surface was subsequently removed. The analysis is kept as the dated
record of the decision and its reversal.

**Yes only as My Stoa, not as another transient chat box.** It must provide:

1. live Stoa grounding across projects, sessions, runs, and attention;
2. durable context and conversation history;
3. validated actions with previews and separate confirmation;
4. proactive scheduled work and needs-attention notifications;
5. concise cross-session synthesis with drill-down to real terminals/evidence;
6. the same mobile access as the rest of Stoa.

If it only sends one prompt to a model, it is worse than a terminal. If it executes
model proposals without Stoa validation, it is unsafe. Persisting the existing
propose/confirm/execute spine satisfies the value test without a second agent runtime.

## 5. External research

All URLs below were fetched from official documentation/pages on 2026-12-21. Design
lessons are Stoa judgments, not claims that Stoa has the source feature.

| Source                                                                                                                                     | Verified observation                                                                                                    | Design lesson for Stoa                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)                                                                        | Isolated worker contexts, explicit tools/models, background/parallel operation                                          | Keep worker context and authority bounded; summaries beat transcript sprawl          |
| [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)                                                                     | Lead/teammates, shared tasks and messaging; docs warn about token/coordination cost and recommend small, disjoint teams | Default to small fleets and independent work; a graph is not automatically better    |
| [Claude Code scheduled tasks](https://code.claude.com/docs/en/scheduled-tasks)                                                             | Cloud, Desktop-local, and session-scoped scheduling have different execution/liveness guarantees                        | State the server-running limitation honestly; do not promise cloud wake              |
| [Claude Code memory](https://code.claude.com/docs/en/memory)                                                                               | Hierarchical Markdown instructions and per-project persistent memory                                                    | Prefer explicit portable context over a proprietary vector store                     |
| [Claude Code headless](https://code.claude.com/docs/en/headless)                                                                           | Non-interactive print/JSON modes and explicit tool/permission controls                                                  | Reuse the tested one-shot CLI seam; re-check flags at implementation                 |
| [Claude Code mobile](https://code.claude.com/docs/en/mobile) and [Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web) | Mobile access, notifications, and local-session remote-control patterns                                                 | A phone can steer an already-running self-hosted machine without a cloud rewrite     |
| [Kimi Code](https://github.com/MoonshotAI/kimi-code)                                                                                       | Terminal agent with built-in plan/explore/coder subagents and lifecycle hooks                                           | Multi-agent specialization is useful, but Stoa should remain harness-neutral         |
| [Kimi K2.5](https://github.com/MoonshotAI/Kimi-K2.5)                                                                                       | Published Agent Swarm results for dynamically instantiated parallel sub-agents                                          | Wide independent research can benefit from swarm execution; measure value per task   |
| [Kimi consumer home](https://www.kimi.com)                                                                                                 | Current page advertises coding and agent-task upgrades                                                                  | Supports the product direction only; no unverified consumer feature is specified     |
| [Kimi platform](https://platform.kimi.ai/docs)                                                                                             | Current platform documents coding-tool integrations and model variants                                                  | Provider/model availability remains dynamic and must be validated locally            |
| [Linear Method](https://linear.app/method/introduction)                                                                                    | Purpose-built workflows, removing work-around-work, simple starts that scale, brief scoped specs                        | Prefer opinionated defaults and small PR slices over configurable sprawl             |
| [Linear Inbox](https://linear.app/docs/inbox)                                                                                              | Personal priority-separated notification center with bounded open notifications                                         | One capped attention surface is calmer than repeated badges/toasts                   |
| [Linear Workbench](https://linear.app/docs/workbench)                                                                                      | Conversation list, composer, attached work context, local/cloud coding agents, and right-side diff/test activity        | Direct model for My Stoa's full-page conversation + on-demand context/activity panel |
| [Linear agents](https://linear.app/docs/agents-in-linear)                                                                                  | Issues can be delegated to integrated agents with guidance and lifecycle tracking                                       | Chat adds value when attached to real work items and execution evidence              |

**Grok limitation:** accessible official pages did not expose enough consumer-product
text to verify Grok Tasks, memory, personas, or other assistant behavior; some official
properties blocked automated fetches and another returned only a JavaScript shell. V3
therefore takes no Grok consumer parity requirement. Grok API model names/pricing are
also intentionally omitted as irrelevant to the local architecture.

## 6. Decisions and alternatives

| Decision          | Chosen                                                                                                                | Alternative rejected and why                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Assistant runtime | Persist conversations around existing one-shot `runAsk` + Command actions (superseded 2026-12-22 — assistant removed) | A new assistant session kind would add terminal/session/transcript lifecycle without improving the core value |
| Workflow runtime  | Existing pipeline executor plus durable `workflow_runs`                                                               | Fleet would import campaign/review/merge complexity; a new engine would duplicate scheduling                  |
| Conductor         | One-shot planner on Generate; server-owned workers on Start                                                           | The current interactive conductor picker is an ownership dead-end, not useful AI coordination                 |
| Agent count       | One control for generation size and maximum concurrency                                                               | Separate fleet-size and concurrency fields add unexplained complexity                                         |
| Visual-only       | Blank canvas or specs compiled into the canvas                                                                        | Custom JSON/templates/examples/snippets compete with the simple product decision                              |
| Schedule grammar  | Once, fixed interval, wall-clock daily, wall-clock weekly                                                             | A custom five-field cron parser adds DOM/DOW/DST and search-bound complexity for unrequested flexibility      |
| Legacy schedules  | Preserve fixed UTC intervals and `skip` missed policy                                                                 | Reinterpreting them as wall-clock/catch-up would change existing behavior                                     |
| Scheduler targets | Existing prompt, create session, start workflow (`assistant_turn` retired 2026-12-22)                                 | Arbitrary Command/MCP actions would be an unsafe general execution surface                                    |
| Assistant history | Full DB history; latest 20 messages/64 KiB in prompt with disclosure                                                  | Hidden summarization/compaction or unbounded replay is less predictable                                       |
| Linear UI         | Existing lean shell/tokens/view registry                                                                              | Another design system or Next.js route rewrite is unnecessary                                                 |
| Session budget    | Remove UI fields, global per-session enforcement, park behavior, and cap cards; keep telemetry                        | Removing only the form leaves active hidden budget behavior                                                   |
| Removed storage   | Dormant budget/playbook storage for one release                                                                       | Immediate destructive migration is unnecessary and harms rollback/data preservation                           |
| Settings names    | Add `config` to the existing `settings` substring rule                                                                | Prefix-only matching breaks currently valid names; arbitrary JSON broadens secret exposure                    |
| Documentation     | Small current behavior specs plus this dated research record                                                          | Campaign ledgers and resolved issue reports become stale on `main`                                            |

## 7. Documentation cleanup evidence

| Previous file                                      | Outcome                           | Reason                                                                    |
| -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------- |
| `docs/setup/README.md`                             | Retained and updated              | Current operator guide                                                    |
| `docs/agent-coordination-api.md`                   | Replaced by tracked `docs/api.md` | Real shipped API, but orphaned/ignored and framed as an old campaign      |
| `docs/enhancements.md`                             | Removed                           | Superseded by the V3 direction and included features the user is removing |
| `docs/fleet-management.md`                         | Removed                           | Completed campaign ledger; durable invariants moved to Architecture       |
| `docs/issues/ios-safari-websocket-reconnect.md`    | Removed                           | Resolved incident with no inbound documentation dependency                |
| `docs/issues/root-user-claude-skip-permissions.md` | Removed                           | Resolved incident with no inbound documentation dependency                |

A test's use of the string `docs/fleet-management.md` is only a path-claim fixture;
it does not require the document to exist. The stale code comment that linked the old
enhancement roadmap is updated without changing behavior.

## 8. Remaining implementation-time checks

These are verification tasks, not unresolved product questions:

- Re-check provider CLI help before wiring any new flag or model behavior.
- Verify `lstat`/reparse-point behavior for settings and specification files on Windows
  and POSIX without following links.
- Confirm the pipeline executor's current parallelism input before mapping `agentCount`;
  keep pure validation and default behavior covered.
- Preserve existing schedule/API DELETE semantics deliberately while adding archive;
  do not silently change agent-visible behavior.
- Re-read current external docs only for capabilities actually being implemented; do
  not expand V3 scope because a competitor shipped another feature.
