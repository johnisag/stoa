# Stoa Enhancements Plan

> Living implementation plan for making Stoa the most complete self-hosted
> cockpit for AI coding agents. Replaces all previous roadmaps and upgrade docs.
> Updated: 2026-12-20.

## Executive Summary

Stoa is already a capable, mobile-first, cross-platform cockpit for running AI
agents in real terminals. To grow its star count and user base we will close the
gaps with the closest competitors (Agent of Empires, TermHive, agent-dashboard,
Agent Cockpit, OctoAlly, Agency, cctop, fleet) while doubling down on the
features nobody else has: native Windows pty support, autonomous GitHub dispatch,
Fleet orchestration, and a mobile-first PWA.

This plan contains **30 ranked features**, grouped into **5 delivery phases**.
Each feature includes user value, technical seams, effort, and acceptance
criteria. The plan is execution-oriented: every item either extends an existing
Stoa subsystem or opens a small, well-defined new seam.

## Competitive Baseline

Closest competitors and the capabilities Stoa must match or exceed:

| Project                    | Why it matters for Stoa                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Agent of Empires (AoE)     | TUI + web dashboard, multi-backend, worktrees, Docker sandbox, live status, mobile/PWA, persistent sessions |
| TermHive                   | Web multi-agent dashboard, xterm.js, grid/canvas layouts, project wiki, shared content, MCP agent messaging |
| agent-dashboard (bjornjee) | tmux dashboard + PWA, live pane capture, status grouping, GitHub PR workflow, token/cost view               |
| Agent Cockpit              | Browser control room, live terminals, approval queues, session replay, local-first                          |
| OctoAlly                   | Multi-agent hive-mind, live grid, persistence, desktop app, voice                                           |
| Agency                     | Markdown/YAML based, inbox/approve pipeline, CLI + web                                                      |
| cctop                      | htop for Claude Code — live status, context %, tokens, costs                                                |
| fleet                      | TUI cockpit for parallel sessions with worktrees and status via hooks                                       |

Stoa's existing moats: native Windows pty (no tmux/WSL), Fleet autonomous
dispatch, multi-repo worktree sessions, shared memory/notes, Best-of-N, spend
tracking, offline queue, cross-platform backend abstraction.

## Strategy

1. **Differentiate where we already lead** — Fleet, Windows-native pty, mobile
   PWA, dispatch, multi-repo worktrees.
2. **Close parity gaps** — session replay, approval queues, PWA polish, project
   wiki, cost dashboard, team sharing.
3. **Add a small number of "wow" features** — voice control, desktop app,
   Docker sandbox, plugin marketplace, public REST API.
4. **Keep every change cross-platform, tested, and gated by the one-agent
   review.**

## Top 30 Features (Ranked)

### Phase 1: Operator Experience (foundation, highest impact/effort ratio)

| #   | Feature                                | User Value                                                                                            | Existing Seam                                                       | Effort | Status              |
| --- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------ | ------------------- |
| 1   | **Session Replay & Timeline Scrubber** | Re-watch any agent run, jump to errors, share links to specific moments.                              | Snapshots API (`/api/sessions/[id]/snapshots`) + `SnapshotTimeline` | M      | Planned             |
| 2   | **Human-in-the-Loop Approval Queue**   | Central queue for permission prompts, guardrail blocks, and dispatch approvals.                       | Guardrails + Fleet approvals + Ask Stoa                             | M      | **DONE (#420)**     |
| 3   | **PWA Install & Offline-First Shell**  | Install Stoa to phone/desktop home screen; offline queue already exists, make the shell work offline. | serwist service worker + offline queue                              | S      | **Already shipped** |
| 4   | **Session Templates / Quick Starts**   | One-click templates for common tasks (bug fix, refactor, write tests).                                | Playbooks + NewSessionDialog                                        | S      | **Already shipped** |
| 5   | **Real-Time Cost Dashboard**           | Fleet-wide spend, per-project/model, budget alerts.                                                   | `lib/session-cost.ts`, `CostIndicator`, Fleet analytics             | M      | **DONE (#416)**     |

### Phase 2: Team & Collaboration

| #   | Feature                           | User Value                                                             | Existing Seam                | Effort | Status                                       |
| --- | --------------------------------- | ---------------------------------------------------------------------- | ---------------------------- | ------ | -------------------------------------------- |
| 6   | **Multi-User Workspace**          | Multiple users share the same Stoa instance with isolated projects.    | Projects + auth tokens table | L      | **Foundation (#418)** — enforcement deferred |
| 7   | **Project Wiki / Knowledge Base** | Long-lived project docs, automatically linked by agents.               | Notes dialog + shared memory | M      | **DONE (#417)**                              |
| 8   | **Session Sharing & Deep Links**  | Share a read-only session view or a specific replay timestamp.         | Session status + snapshots   | S      | **DONE (#417)**                              |
| 9   | **Audit Log & Compliance Export** | CSV/JSON export of all agent actions, approvals, and guardrail events. | Events ledger + guardrails   | M      | **Already shipped**                          |
| 10  | **Comment / Annotation Layer**    | Add human comments on a session replay or snapshot for hand-off.       | Snapshots + session events   | S      | **DONE (#417)**                              |

### Phase 3: Control & Trust

| #   | Feature                         | User Value                                                                  | Existing Seam                      | Effort | Status                        |
| --- | ------------------------------- | --------------------------------------------------------------------------- | ---------------------------------- | ------ | ----------------------------- |
| 11  | **Approval Queue Mobile Push**  | Get notified on phone when an agent needs approval.                         | Web push + approval queue          | S      | Planned                       |
| 12  | **Docker Sandbox Per Agent**    | Run each agent in a clean container with repo mounted.                      | PtyTransport + container-transport | L      | Deferred (XL)                 |
| 13  | **Guardrails Policy Editor UI** | Visual rule editor for BLOCK/WARN patterns, no JSON editing.                | Guardrails rules + `Rule` type     | M      | **DONE (#418)**               |
| 14  | **Secret Scan Pre-Flight**      | Scan every staged change for secrets before agent commits.                  | `secret-scan` API                  | S      | **Already shipped**           |
| 15  | **RBAC & Permissions**          | Roles (admin, operator, viewer) controlling who can prompt, approve, merge. | Auth tokens + multi-user           | L      | **Foundation shipped (#418)** |

### Phase 4: Scale & Intelligence

| #   | Feature                             | User Value                                                             | Existing Seam                       | Effort | Status                               |
| --- | ----------------------------------- | ---------------------------------------------------------------------- | ----------------------------------- | ------ | ------------------------------------ |
| 16  | **Agent Marketplace / Skill Store** | Discover and install community playbooks, MCP servers, slash commands. | Playbooks + skills API + MCP config | L      | Planned                              |
| 17  | **Multi-Model Routing & Fallbacks** | Auto-switch model on rate-limit or cost; route by task type.           | Model catalog + providers           | M      | **Partial (model-router exists)**    |
| 18  | **Auto-Fix Loop**                   | Detect test/build failure, spawn repair agent, verify, merge.          | Fleet + dispatch + CI fix           | L      | **Partial (dispatch CI fix exists)** |
| 19  | **Code Review Agent**               | Dedicated agent that reviews a PR and posts findings.                  | Dispatch + review planner           | M      | **Partial (review planner exists)**  |
| 20  | **Documentation Agent**             | Keeps README/API docs in sync with code changes.                       | Ask Stoa + git commit               | M      | Planned                              |
| 21  | **Test Generation Agent**           | Generate missing tests for a file or branch.                           | New session + prompt templates      | M      | Planned                              |
| 22  | **Refactor Agent**                  | Safe, scoped refactoring with plan/approve/apply flow.                 | Best-of-N + diff view               | M      | Planned                              |
| 23  | **Smart Cost Alerts**               | Slack/Discord/email when budget threshold breached.                    | Cost dashboard + web push           | S      | **DONE (this phase)**                |

### Phase 5: Platform & Distribution

| #   | Feature                         | User Value                                                   | Existing Seam                    | Effort | Status          |
| --- | ------------------------------- | ------------------------------------------------------------ | -------------------------------- | ------ | --------------- |
| 24  | **Public REST API**             | External tools can query sessions, costs, and dispatch runs. | API routes + tokens              | M      | **DONE (#419)** |
| 25  | **Plugin / Extension API**      | Third-party extensions add UI panels and backend jobs.       | Components + API hooks           | L      | Planned         |
| 26  | **Desktop App Wrapper**         | Native Electron/Tauri wrapper around the web UI.             | Next.js + server.ts              | L      | Planned         |
| 27  | **Voice Control**               | Push-to-talk voice prompt input and spoken status updates.   | Web Speech API + mobile          | M      | Planned         |
| 28  | **One-Click Cloud Deploy**      | Deploy Stoa to Render/Railway/Fly with a single button.      | Docker + install scripts         | M      | Planned         |
| 29  | **CI/CD Webhooks**              | GitHub Actions/GitLab triggers dispatch from CI events.      | Webhooks intake + dispatch       | S      | **DONE (#293)** |
| 30  | **Interactive Onboarding Tour** | First-run guide that creates a sample session.               | StoaGuide + onboarding checklist | S      | Planned         |

## Phase 1: Detailed Implementation Plan

Phase 1 ships the five highest-impact, lowest-risk features. Four of them are
shipped (see the table above); the plan for the one still open follows, listing
files to touch, tests to add, and the gate criteria.

### 1.1 Session Replay & Timeline Scrubber

**What it does:** Turns the existing snapshot system into a playable timeline.
Any session can be opened in a read-only "Replay" view where the user scrubs
through snapshots, sees the rendered terminal at each point, and jumps to
errors/guardrails/events.

**Files to touch:**

- `app/api/sessions/[id]/snapshots/route.ts` — add metadata (timestamp, event markers).
- `components/SnapshotTimeline.tsx` — scrubber UI, extend existing component.
- `components/views/ReplayView/` — new read-only view with rendered terminal.
- `lib/session-status.ts` — expose event markers (error, guardrail, exit, prompt).
- `components/views/view-meta.tsx` — register the new view.

**Tests:**

- Snapshots returned in chronological order with markers.
- Scrubber computes correct snapshot index from timestamp.
- Replay view is read-only (no send/queue buttons).
- Mobile layout renders without overflow.

**Acceptance:**

- Open any session, click "Replay" → see a timeline below the terminal.
- Scrubbing updates the rendered terminal within 200ms.
- Markers show errors, guardrail blocks, and user prompts.

## Review Gate per Phase

Every change (any size — feature, fix, refactor, or docs) gets a local review
of the PR diff by **one** independent, read-only agent. Its brief covers four
lenses:

1. **Correctness / Security**
2. **Conventions / Cross-Platform**
3. **Simplicity / UX**
4. **Adversarial** — try to BREAK the change: edge cases, races,
   malformed/hostile inputs, failure modes, unbounded growth, and any risk
   path the tests don't exercise.

Fix the blocker/major findings; this gate carries equal weight to green CI.
Re-run the review until a round is clean. The CI matrix (ubuntu + macos +
windows) plus prettier must be green as well.

## Success Metrics

After all 5 phases:

- README mentions all shipped features and links to in-app Guide.
- Test coverage stays ≥ 80% for new pure logic.
- No new POSIX-only or Windows-only code without cross-platform abstraction.
- GitHub stars and install script usage tracked as adoption proxy.
- Issue backlog for new features is smaller than backlog for bugs.

## Open Questions

- **Desktop wrapper:** Tauri vs Electron. Tauri is smaller; Electron is more
  familiar. Decision deferred to Phase 5 spike.
- **Multi-user auth:** Stoa is currently single-user. Phase 6 (beyond this plan)
  may add full auth. Phase 2 "workspace" is token-scoped, not login-scoped.
- **Plugin API:** Browser extensions vs server plugins. Spike before Phase 5.
