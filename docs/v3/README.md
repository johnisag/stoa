# Stoa V3 specification

**Status:** Implemented — this specification describes current V3 behavior.
**Simplification (2026-12-22):** the full-page **My Stoa** assistant, its
conversation APIs (`/api/assistant/*`), and the Command propose/preview/execute
APIs (`/api/command/propose|preview|execute`) were removed. `assistant_turn`
scheduled tasks are retired: an additive migration paused every enabled one and
they cannot dispatch; historical conversations, tasks, and occurrences remain
dormant and read-only (nothing was deleted). Sections below that covered the
assistant are marked **Superseded**; the `MY-###` requirements are retired.
What remains current: durable scheduled Tasks (`send_prompt` /
`create_session` / `start_workflow`), the two-input Workflows product
(Build/Runs and specification generation), session/settings-file behavior, and
the Linear-inspired shell.
**Last verified:** 2026-12-22.
**Research baseline:** `ae514ad` (`main`, 2026-12-21).

Stoa V3 turns the existing cross-platform terminal cockpit into a personal agent
control center: durable scheduled tasks and a Linear-inspired interface, with
Workflows simplified to two inputs — a visual canvas or repository
specifications compiled into that canvas. V3 originally also shipped a
full-page My Stoa assistant as the home surface; that surface was removed in
the 2026-12-22 simplification (see the status note above).

This is an evolution, not a cloud rewrite. Stoa remains self-hosted,
provider-neutral, mobile-first, and native on Windows, macOS, and Linux. Real
terminals and the `SessionBackend` / `PtyTransport` boundaries remain canonical.

## Read in this order

1. [Product and experience](product-experience.md) — navigation, the
   Linear-inspired UI, session cleanup, Tasks, and Claude settings-file
   selection. Its assistant sections (product promise, core journeys 2.1–2.2,
   the My Stoa page, and section 4) are **Superseded** — kept as the record of
   the shipped-then-removed surface, not current behavior.
2. [Simplified Workflows](workflows.md) — visual authoring, specification
   imports, automatic conductor planning, execution, and migration. Its
   "My Stoa integration" section is **Superseded**.
3. [Assistant and scheduled tasks](assistant-and-scheduled-tasks.md) — sections
   1–5 (the assistant) are **Superseded/removed**; sections 6–10 (the scheduled
   Tasks model, semantics, and APIs) remain current, minus `assistant_turn`.
4. [Architecture](architecture.md) — current-system reuse, data contracts, APIs,
   security, and cross-platform invariants; assistant subsections are marked
   dormant/removed.
5. [Research and decisions](research.md) — dated baseline evidence, external
   sources, product-value judgments, and resolved design choices, including the
   later reversal of the assistant direction.

Normative **MUST**, **SHOULD**, and **MAY** statements describe current V3
behavior. Requirement identifiers (`WF-###`, `SCH-###`, `UI-###`, `SES-###`,
`CFG-###`, and `DOC-###`) remain stable references for implementation and test
traceability; retired `MY-###` identifiers are kept only inside the superseded
sections they were defined in. The research page is explicitly historical; any
future behavior must be labelled as a proposal.

## Product decisions

### My Stoa becomes the home surface

**Superseded 2026-12-22 — removed, not current behavior.** My Stoa shipped as
the V3 home surface and was subsequently removed along with its conversation
APIs and the Command propose/preview/execute path. The text below is retained
only as the record of the shipped-then-removed decision.

My Stoa is a persistent, full-page assistant rather than a transient prompt drawer.
It supports project-free general questions and project-aware coding work, shows tool
activity and approvals, and links every action to an inspectable session or run. The
existing Ask / Command Stoa capabilities are consolidated into this experience; V3
does not add a third natural-language control surface.

### Workflows stay only where they add leverage

Workflows are for explicit dependencies, reusable fan-out/fan-in, and repeatable
multi-agent execution. A single prompt belongs in an ordinary session. Prebuilt
templates, examples, and a second text-DSL authoring workflow are removed.
User-created saved workflows are not “templates” and remain supported.

A user can start on a blank canvas or select `specs.md` / a specification folder and
an agent count. An explicit **Generate** action automatically launches the conductor
and loads a validated draft into the same visual editor. Generation creates no
workers. Execution always requires a separate **Start** action.

### Scheduling is durable and local

Scheduled tasks survive browser disconnects and server restarts. They execute only
while the Stoa server is running; V3 does not promise a cloud wake service or install
an OS service. Every occurrence is persisted, idempotent, visible, cancellable, and
subject to the same authority rules as manually started work.

### Session creation loses two features

The per-session USD budget, its 80% / 100% alerts, `STOA_BUDGET_PARK` behavior, and
Playbooks are removed from the session product. Spend telemetry remains available as
observability. Independent run-level safety limits, such as Fleet admission budgets,
are not silently removed by this session cleanup.

### Session creation loses two more fields

The **Enable orchestration** (conductor) toggle and the ad hoc **Initial Prompt**
field are removed from New Session. Project defaults and the worktree/workspace
first-launch instructions still apply, and scheduled `create_session` tasks deliver
their seed prompt through the session's queue. The Web Share Target prompt intake
that seeded Initial Prompt is retired with it; ordinary deep links keep working.

### The UI becomes calmer, not heavier

V3 applies Linear-inspired density, hierarchy, keyboard navigation, and progressive
disclosure to the existing lean shell. It does not import another design system or
clone Linear branding. The terminal remains one click away, and mobile keeps 44px
touch targets even where desktop rows are denser.

## Non-goals

- Replacing local execution with Anthropic-, Moonshot-, or xAI-hosted agents.
- Building a general-purpose agent framework or another terminal backend.
- Adding a plugin marketplace, social collaboration, voice, or a desktop wrapper.
- Making generation synonymous with unattended execution.
- Removing cost measurement, audit evidence, provider choice, or terminal access.
- Claiming feature parity with a hosted product from marketing-page similarities.

## Documentation maintenance

Behavior-affecting changes update these references and the affected in-app help in
the same PR. Keep this material limited to current behavior and clearly labelled
proposals; completed campaign plans and resolved issue write-ups do not belong here
as current guidance. Documentation links and the repository verification gate run
with every behavior change.
