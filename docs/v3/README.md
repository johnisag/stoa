# Stoa V3 specification

**Status:** Proposed — no behavior in this specification is implemented unless the
current repository already provides it.
**Research baseline:** `ae514ad` (`main`, 2026-12-21).
**Implementation audience:** GLM coding agents and Stoa maintainers.

Stoa V3 turns the existing cross-platform terminal cockpit into a personal agent
control center. It adds a full-page **My Stoa** assistant, durable scheduled tasks,
and a Linear-inspired interface while simplifying Workflows to two inputs: a visual
canvas or repository specifications compiled into that canvas.

This is an evolution, not a cloud rewrite. Stoa remains self-hosted,
provider-neutral, mobile-first, and native on Windows, macOS, and Linux. Real
terminals and the `SessionBackend` / `PtyTransport` boundaries remain canonical.

## Read in this order

1. [Product and experience](product-experience.md) — navigation, My Stoa, the
   Linear-inspired UI, session cleanup, and Claude settings-file selection.
2. [Simplified Workflows](workflows.md) — visual authoring, specification imports,
   automatic conductor planning, execution, and migration.
3. [Assistant and scheduled tasks](assistant-and-scheduled-tasks.md) — durable
   conversations, tools and approvals, scheduling, recovery, and notifications.
4. [Architecture](architecture.md) — current-system reuse, data contracts, APIs,
   security, and cross-platform invariants.
5. [Implementation blueprint](implementation-blueprint.md) — PR-sized GLM work
   packets, requirement traceability, tests, and the documentation gate.
6. [Research and decisions](research.md) — current-code evidence, external sources,
   product-value judgments, and resolved design choices.

Normative **MUST**, **SHOULD**, and **MAY** statements describe the V3 target, not
current behavior. Requirement identifiers (`MY-###`, `WF-###`, `SCH-###`, `UI-###`,
`SES-###`, `CFG-###`, and `DOC-###`) are stable references for
implementation and test traceability.

## Product decisions

### My Stoa becomes the home surface

My Stoa is a persistent, full-page assistant rather than a transient prompt drawer.
It supports project-free general questions and project-aware coding work, shows tool
activity and approvals, and links every action to an inspectable session or run. The
existing Ask / Command Stoa capabilities are consolidated into this experience; V3
does not add a third natural-language control surface.

### Workflows stay only where they add leverage

Workflows are for explicit dependencies, reusable fan-out/fan-in, and repeatable
multi-agent execution. A single prompt belongs in My Stoa. Prebuilt templates,
examples, and a second text-DSL authoring workflow are removed. User-created saved
workflows are not “templates” and remain supported.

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

## Completion contract

V3 is not complete when the last code phase merges. A final documentation
reconciliation phase MUST review `README.md` and every surviving document under
`docs/` against the implemented behavior, update or remove stale material, verify
links, and rerun the full repository gate. Future behavior must remain clearly
labelled as proposed; shipped behavior must never continue to be described as a
plan. See **DOC-001** in the implementation blueprint.
