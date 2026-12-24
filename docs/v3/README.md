# Stoa product and architecture docs

**Status:** Living documentation of current, shipped behavior.
**Last verified:** 2026-12-24.

Files in `docs/v3/` describe the Stoa that runs today; the folder name is kept for
link stability. Stoa is self-hosted, provider-neutral, and mobile-first, and runs
natively on Windows, macOS, and Linux. [AGENTS.md](../../AGENTS.md) holds the
authoritative engineering invariants (cross-platform rules, `SessionBackend` /
`PtyTransport` seams, rendered-screen status, review and verification gates).

## Product overview

- **Shell and navigation:** One client route with split pane tabs. The sidebar
  leads with **Search** (`Ctrl/Cmd+K`), **Tasks**, **Workflows**
  (`Ctrl/Cmd+Shift+Z`), **Runs** (fleet attention lanes plus workflow runs), and
  **Projects**, then **New session** and sessions grouped by project. Sessions
  without a project appear in **Unfiled sessions**; unpinned idle rows are capped
  at 5 per group behind **Show N more**. Everything else — Fleet views, Notes,
  Commands, Sharing, Notifications, Theme, Guide, and **Agents** (installed CLI
  versions and updates) — lives in **Settings & tools** at the sidebar bottom.
- **Folder-based projects:** A project is a working folder, not a record you must
  create beforehand. With New Session's project selector on **Automatic (from
  working folder)**, an agent session files under the deepest containing project
  or registers its folder as a new project, and still runs in the exact folder
  chosen. Explicit creation is **Open project** or **Clone from GitHub** in the
  `…` menu beside **New session**. Sessions with `project_id = NULL` are unfiled.
  Project settings hold an initial prompt, verify command, dev servers, startup
  commands, and repositories. Claude Code sessions can pick a named **Settings
  file** (`--settings`) from their Claude config directory.
- **Sessions and terminals:** All terminal operations go through
  `SessionBackend` — tmux by default on macOS/Linux, native `node-pty` on Windows
  (out-of-process pty-host daemon by default, in-process fallback) — with
  `STOA_BACKEND=tmux|pty` overrides. Agent status comes from the rendered
  terminal screen, never raw bytes. Interactive sessions can opt into MCP
  `spawn_worker` orchestration (with a Workers drawer); that is separate from
  workflow runs. Spend tracking is observability only, with no per-session caps.
- **Workflows:** A visual DAG editor with **Build** and **Runs** tabs, starting
  from a **Blank canvas** or **From specifications** (a file or folder inside a
  project). **Generate** runs a one-shot model call that returns a validated
  draft graph — it creates no session, saves nothing, and starts nothing.
  **Save** stores a revision with optimistic locking; **Start** is a separate
  reviewed action on the current saved revision. Runs execute on the server via
  one DAG executor (not on Fleet, with no interactive conductor session):
  workers run in isolated git worktrees (`workflow_worker` sessions), ready
  steps run in parallel, failed steps skip their dependents, and runs active at
  a server restart become `interrupted` rather than resuming. Fleet and Dispatch
  remain independent engines with their own budgets, consent, and merge rules.
- **Scheduled Tasks:** Durable targets — `send_prompt` (idle-boundary prompt
  queue), `create_session` (`autoApprove` always off), and `start_workflow`
  (pinned or follow-latest current revision; completes when the run succeeds) —
  paired with wall-clock/interval rules in IANA timezones (legacy UTC recurrence
  rows keep their math), an occurrence ledger, overlap skipping, `skip` or
  `catchup_once` downtime policy, and startup recovery. Tasks run only while the
  Stoa server is running. Archive keeps history; Delete removes it. Tasks
  created via MCP with an `action` object always start paused for a human to
  enable. Retired `assistant_turn` tasks survive only as read-only history.

## Documents in this folder

1. [Product and experience](product-experience.md) — navigation, sidebar and
   pane contracts, Tasks and New Session UX, Claude Code settings-file rules,
   and density/design tokens.
2. [Workflows](workflows.md) — definition and node contract, specification
   import and generation profiles, canvas controls, Save/Start boundary, and
   run lifecycle.
3. [Scheduled tasks](assistant-and-scheduled-tasks.md) — target kinds, schedule
   rules and timezones, occurrence ledger, dispatch, overlap, downtime
   recovery, and notifications (filename kept for link compatibility).
4. [Architecture](architecture.md) — module boundaries, navigation state,
   folder/project identity, session backends and orchestration models, workflow
   generation vs server-owned runs, scheduler design, persistence, and security.

Code comments and tests cite `WF-###`, `UI-###`, `SES-###`, `SCH-###`, and
`SCH-UI-###` as historical labels, not runtime settings. `SCH-###` rules are
labelled in [Scheduled tasks](assistant-and-scheduled-tasks.md); every other
cited label (including `SCH-UI-###`) is indexed in
[Architecture](architecture.md#code-and-test-label-index).

## Related references

- [Root README](../../README.md) — feature overview and installation
- [AGENTS.md](../../AGENTS.md) — contributor rules, cross-platform rules, and
  the documentation gate
- [HTTP API reference](../api.md) — endpoints, scopes, request bodies, and error
  codes (single source for HTTP contracts; not duplicated here)
- [Setup guide](../setup/README.md) — installation, environment variables,
  tokens, and tunnel/auth setup

## Maintenance

Behavior-affecting changes update the affected docs and in-app help in the same
PR. Keep these files limited to current behavior and clearly labelled proposals;
resolved campaign plans and historical write-ups belong in git history. Links are
relative to `docs/v3/`; `npx prettier --check .` governs formatting.
