# V3 product and experience specification

**Status:** Implemented, with the 2026-12-22 simplification: the My Stoa
assistant surface and the Command propose/preview/execute path were removed,
and `assistant_turn` tasks were retired (paused, read-only history). Sections
1–4 and the My Stoa rows of section 3 describe that removed surface and are
kept only as the record of the shipped-then-removed decision; everything else
is current behavior. Last verified: 2026-12-22. See
[the specification index](README.md) for requirement conventions.

## 1. Product promise

**Superseded 2026-12-22 (assistant removed).** Retained as history.

Stoa V3 lets one operator move between three intentions without learning three
products:

1. **Talk:** ask My Stoa a general or project-aware question.
2. **Do:** approve a concrete action and inspect its live session, diff, or run.
3. **Repeat:** save a visual workflow or schedule a task for later.

The assistant is the front door, not the owner of execution truth. SQLite, the
session backend, and existing run engines own state. Every assistant claim about
work MUST be traceable to those records.

## 2. Core journeys

Journeys 2.1 and 2.2 belonged to the removed My Stoa surface; they are kept as
history, not current behavior.

### 2.1 Ask and understand

**Superseded 2026-12-22 (assistant removed).** Retained as history.

1. Open **My Stoa** (the default view for a new workspace).
2. Start a conversation without selecting a project.
3. Optionally attach a project, an existing session/run, or specification files as
   explicit context.
4. Select a harness and model, or keep the operator defaults.
5. Send a message and see progress, a response, and any action proposals.

A general conversation MUST NOT require a repository, a worktree, or auto-approve.
Project context is additive and visible, never inferred from an unrelated previous
conversation.

### 2.2 Act with approval

**Superseded 2026-12-22 (assistant removed).** Retained as history.

1. My Stoa proposes a session, workflow, schedule, or another supported action.
2. The proposal displays target, working directory, harness/model, and side effects.
3. The operator edits editable fields and explicitly confirms.
4. Stoa executes through the canonical service for that action.
5. The conversation links to the resulting session/run and updates from its durable
   state.

Read-only inspection MAY proceed without a write approval. A natural-language
request, a model recommendation, or a scheduled trigger MUST NOT mint approval.

### 2.3 Build and run a workflow

1. Open **Workflows → New workflow**.
2. Choose **Blank canvas** or **From specifications**.
3. For specifications, choose one `specs.md` file or one folder and set the agent
   count and execution profile.
4. Select **Generate**. Stoa starts the conductor automatically and returns a
   validated visual draft.
5. Edit nodes, edges, prompts, and profiles on the canvas; save at any time.
6. Select **Start**, review the run summary, and confirm execution.

There is no template gallery, example gallery, JSON/YAML source editor, or separate
conductor-session setup step.

### 2.4 Schedule work

1. Open **Tasks → New task**.
2. Enter a name and prompt; optionally select a project or saved workflow.
3. Select harness/model, schedule, timezone, and missed-run policy. Long-running
   overlap is skipped by default; the form explains this rather than adding a second
   concurrency control.
4. Save as enabled or paused.
5. Inspect the next occurrence and recent runs and failures.

The UI states that the Stoa server must be running. A paused task never launches.
Enabling a task confirms that exact definition version for dispatch; it approves
nothing else (no provider permission prompts, no auto-merge). Historical
occurrences of the retired assistant-turn kind remain readable.

## 3. Information architecture

### 3.1 Primary navigation

| Destination   | Purpose                                        | Default content                       |
| ------------- | ---------------------------------------------- | ------------------------------------- |
| **Tasks**     | Scheduled tasks and attention requiring action | Next runs, missed/failed occurrences  |
| **Workflows** | User-authored visual definitions               | Saved workflow list and New workflow  |
| **Sessions**  | Interactive and historical agent sessions      | Existing project-grouped session list |
| **Runs**      | Workflow/Fleet/Dispatch execution evidence     | Attention-first run list and detail   |
| **Projects**  | Folder context and project settings            | Folder-registered project list        |

**Insights**, **Agents**, audit, sharing, and application settings remain in the
single **Settings & tools** menu. V3 MUST NOT create a second destination registry
or duplicate these entries across navigation menus.

Existing routes MAY remain as compatibility redirects. New navigation labels do not
require a repository-wide route rename in the same phase. The current single-route
application and pane/tab system remain: V3 destinations are registered views, not a
reason to rewrite Next.js routing. `VIEW_META`, the Settings menu, and palette command
data stay synchronized by the existing registry tests; no fourth registry is added.
A new/empty workspace starts on a blank terminal tab. A returning operator's saved
pane layout is restored rather than yanked away from live terminals; any legacy My
Stoa tab sanitizes to a blank terminal tab.

### 3.2 Sidebar

- Preserve the shipped 240px expanded width and collapsed mode.
- Header contains only the wordmark and collapse control.
- **New session** is the primary action; global Search / Command remains
  `Ctrl/Cmd+K`.
- Session rows stay one-line: title, one quiet status/detail, and actions on
  hover/focus.
- Sessions remain grouped by project.
- The footer retains exactly one **Settings & tools** menu.
- Projects come from folders: a session started in an ordinary folder registers
  that folder as its project automatically. The **New session** overflow menu
  holds **Open project**, **Clone from GitHub**, and **Kill all sessions** — there
  is no **New project** menu entry or button, and empty states lead to **New
  session**.

### 3.3 My Stoa page

**Removed 2026-12-22.** The full-page assistant view, its conversation sidebar,
composer, context/activity panel, and proposal cards went away with the assistant
surface; its recorded requirements (MY-001 through MY-006 and the My Stoa
composition rules) are retired with it. Sessions and runs keep their own terminal,
evidence, and approval surfaces (3.4), and the global Search / Command palette
remains deterministic navigation only — it no longer prefills an assistant
composer.

### 3.4 Sessions and runs

The current terminal, worktree, diff, Git, evidence, and approval surfaces remain.
V3 changes their entry points and hierarchy before changing terminal internals:

- One contextual bar above a terminal.
- Secondary Git/activity panels closed until requested.
- Attention appears once at the highest relevant level, not as simultaneous sidebar,
  header, toast, and terminal badges.
- A completed turn is idle, not “needs you.” Only a real prompt/question or error
  creates attention.
- Internal Fleet/workflow sessions remain inaccessible through generic terminal
  attachment unless their owning run explicitly provides a safe output view.

## 4. Ask / Command Stoa consolidation

**Retired 2026-12-22.** The Ask/Command natural-language surface was removed with
My Stoa: `/api/ask` (already retired at V3), `/api/command/propose`,
`/api/command/preview`, and `/api/command/execute` no longer exist, the command
palette is deterministic navigation only, and no assistant opens from it. MY-001
through MY-006 are retained below strictly as the record of the removed behavior.

**MY-001** My Stoa MUST be the single persistent natural-language assistant surface.

**MY-002** Existing Ask Stoa conversations and command proposals MUST migrate to or
be readable from the new conversation model. If no durable conversation exists in
the current implementation, migration consists of preserving audit records and
starting new V3 conversations; the UI MUST NOT claim old ephemeral prompts are full
chat history.

**MY-003** The existing command palette remains for deterministic navigation and
commands. It MUST NOT open a second assistant. Natural-language requests entered
there open My Stoa with the composer prefilled and nothing executed.

**MY-004** My Stoa MAY create or edit a visual workflow. It always opens the result
in the designer for review. It MUST NOT execute a generated graph in the same turn.

**MY-005** My Stoa responses MUST distinguish observed state from model suggestions.
“Tests pass” requires linked verification evidence; a terminal appearing idle is not
proof of success.

**MY-006** One-shot conversations support the existing `ASK_PROVIDERS` only. An
interactive-only harness remains available through session/workflow actions and its
real terminal; My Stoa MUST NOT fabricate rich chat/tool events for it. V3 retires the
answer-only `/api/ask` route (which exists today with no client caller) rather than
adding a replacement chat surface.

## 5. Scheduled-task experience

**SCH-UI-001** The task list shows name, enabled state, next local occurrence,
target, last outcome, and overlap state without requiring a detail navigation.

**SCH-UI-002** The detail view shows the immutable occurrence history, including
`waiting_approval`, `running`, `delivered`, `completed`, `succeeded`, `failed`,
`interrupted`, `missed`, `skipped_overlap`, and `canceled` where applicable.
“Delivered” never implies that the agent finished or verified the work.

**SCH-UI-003** Editing a task creates a new definition version. Existing occurrence
records retain the version and launch profile with which they were created.

**SCH-UI-004** Enable, pause, run-now, and cancel are distinct actions. **Run now**
creates a manual occurrence and obeys the same approval and overlap policy.

**SCH-UI-005** Destructive deletion requires a confirmation that names the task and
states that execution history is retained or deleted according to the selected
action. The default is retain history.

## 6. New Session cleanup

### 6.1 Remove the per-session budget

**SES-001** Remove **Budget (USD)**, “no budget,” the 80% / 100% push explanation,
and the `STOA_BUDGET_PARK=1` parking explanation from session creation and every
session/status/cost surface. There is no separate budget/playbook session-editing
surface in the current implementation.

**SES-002** Remove `budgetUsd`, `budgetStage`, and `budgetParked`; the park/unpark and
queue/rate-limit/channel/autocompact gates; budget notification triggers; the
`STOA_BUDGET_PARK`, `STOA_BUDGET_SOFT_USD`, and `STOA_BUDGET_HARD_USD` environment
behavior; and the Insights budget-cap/alert cards. Keep cost history, pricing,
spend charts, and per-session spend display as observability.

**SES-003** Blank budget input no longer has semantic meaning because the input does
not exist. Cost display MUST NOT imply that a cap is active.

**SES-004** Fleet and Dispatch run-level reservations, USD/token limits, and hard
stops are independent policy objects and remain unchanged. The unrelated rate-limit
resume day budget also remains. Shared cost helpers MUST be split by responsibility
rather than deleting run safety as a side effect.

**SES-005** During the removal release, session-create requests containing
`budgetUsd` or `playbookId` fail with `400` and a stable `REMOVED_FIELD` code; they
are never silently accepted and stored. Status responses omit removed budget fields,
and deleted playbook routes return `404`.

### 6.2 Remove Playbooks

**SES-010** Remove **Playbooks (reusable recipes)**, **Save current as…**, the empty
recipe state, prompt save/load actions, and session playbook API/UI state.

**SES-011** Do not replace Playbooks with “quick starts” or prompt templates in New
Session. A repeatable multi-step process belongs in Workflows; a one-off instruction
belongs in the composer.

**SES-012** Existing recipe data MUST NOT be silently re-exposed as workflow
examples. Migration and retention rules are defined in
[Architecture](architecture.md); no migration may execute saved prompts.

### 6.3 Required New Session hierarchy

The remaining primary fields are working folder/project, branch/worktree choice,
harness, and model when applicable. Claude’s settings file appears in the
harness-specific position. Auto-approve and advanced environment and container
controls remain progressive disclosures and MUST NOT refill the space with equally
prominent options. (The former orchestration and ad hoc Initial Prompt controls
were removed in the 2026-12-22 simplification — see the index's product
decisions.)

**New Session is the only agent/model editing surface.** The New Session project
selector lists registered projects plus an automatic folder-derived state (no
`Uncategorized` option and no inline project creation); choosing a project fills
its working folder, and editing the folder re-derives the project from it. Project
Settings no longer renders or submits `agentType`/`defaultModel` — partial updates
preserve the project's stored defaults — and Open project omits them on create so
server defaults apply. Clone from GitHub is the only remaining NewProjectDialog
mode (URL, destination, optional derived name, and progress).

## 7. Claude Code settings-file selection

The current implementation accepts a bare filename containing `settings` and ending
in `.json`; therefore `configs-kimi.json` is not a valid discovered name. The local
installation evidence and update diagnosis are recorded in
[Research and decisions](research.md).

**CFG-001** V3 discovery and manual entry MUST use one shared server-side predicate
that preserves every currently valid name and adds the `config` alternative to the
existing `settings` substring rule. The bare-name allowlist remains limited to 64
characters of alphanumerics, dot, underscore, and hyphen, starts with an alphanumeric,
ends in `.json` case-insensitively, and requires an exact-case directory match. This
accepts `configs-kimi.json` while preserving `kimi-settings.json` and
`mysettings.v2.json`; unrelated stores such as `providers.json` remain excluded.

**CFG-002** The configuration root remains `$CLAUDE_CONFIG_DIR` when set, otherwise
the platform-correct home directory plus `.claude`. Absolute paths, traversal,
separators, directories, symlinks/reparse points, and files outside that root MUST
be rejected. Behavior MUST be identical on all three operating systems.

**CFG-003** The default `settings.json` continues to mean “no `--settings` flag.” Any
custom accepted file passes its absolute validated path as one direct-spawn argv
token and suppresses Stoa’s `--model` flag because the file owns model selection.

**CFG-004** Preview remains parsed, masked JSON with secret values replaced by the
literal `XXX`. Listing or previewing a file MUST NOT print provider credentials into
logs, API errors, tests, or documentation.

**CFG-005** The field lists only eligible files but also accepts a valid typed name.
An ineligible or missing name explains the rule and never falls back to another
settings file. Resume/fork revalidates the persisted file at every launch.

**CFG-006** Container and internal worker behavior remains explicit: a launch that
cannot see the selected file fails visibly (the current launch route uses `409`). It
MUST NOT silently omit the file or fall back to the default provider.

## 8. Linear-inspired design contract

**UI-001** Use the existing CSS/token stack and icon library. No second component
framework, theme package, or copied brand assets.

**UI-002** Desktop density uses 32px primary rows, 8px spacing increments, subtle
borders, neutral selection, and status color only where it conveys state. The
existing 0.5rem radius remains the default.

**UI-003** Hierarchy comes from typography, spacing, and progressive disclosure—not
from adding cards around every group. Page titles are compact; dashboard-style metric
tiles are not the default home surface.

**UI-004** Keyboard support includes `Ctrl/Cmd+K`, `Ctrl/Cmd+Enter` where documented,
Escape to close the topmost surface, arrow navigation in lists/menus, and visible
focus. Every non-obvious shortcut appears in the existing in-app help surface.

**UI-005** Motion is short and functional, and respects reduced-motion preferences.
No animated graph background, chat typing effect, or pulsing idle status.

**UI-006** At widths below the desktop breakpoint, navigation becomes a drawer,
detail panels become full-width sheets, and secondary actions enter one overflow
menu. The conversation composer and primary approval remain reachable without
horizontal scrolling.

**UI-007** Mobile interactive targets are at least 44×44 CSS px even when their
visible row is denser. The layout MUST work at 320px without horizontal page scroll.

**UI-008** Every async surface defines loading, empty, error-with-retry, offline,
and stale-data states. Skeletons preserve layout; an empty state never implies that
a failed request returned no records.

**UI-009** Dialogs and sheets trap and restore focus, hide inert background content
from assistive technology, expose names/descriptions, and never rely on hover alone.

**UI-010** Dynamic status and chat updates use restrained live-region announcements.
Terminal output and polling updates MUST NOT continuously interrupt screen readers.

## 9. Product acceptance criteria

These criteria gated the original V3 campaign; the assistant-specific bullets are
retired with the removed surface (marked below). A V3 release candidate satisfies
all of the following without launching real
third-party agent sessions in unit tests:

- (Retired with the assistant.) A new operator can ask a project-free question,
  attach a project, approve a mocked action, and open the action's linked
  terminal/run.
- (Retired with the assistant.) A prompt entered in the command palette arrives
  unchanged in My Stoa and executes nothing before explicit
  submission/approval.
- A user can generate a visual graph from one file and from a folder, edit it,
  save it, reload it, and start it separately.
- No template/example/playbook/session-budget/orchestration/initial-prompt
  control is rendered or accepted by legacy API calls after its removal phase.
- A schedule survives a simulated process restart and cannot create duplicate
  occurrences when scheduler ticks overlap.
- `configs-kimi.json` is discoverable through the same predicate on Windows, macOS,
  and Linux fixtures, while sibling secret stores and path traversal are rejected.
- Keyboard-only and 320px-wide journeys cover scheduling, workflow generation
  review, and opening a terminal.
- `README.md`, setup documentation, in-app help, and every surviving V3 document
  are reconciled with the final behavior before the campaign is declared complete.
