---
name: kb-bootstrap
description: "Seed a comprehensive KB from any codebase: deep survey → evidence-linked sources → optional adversarial review → kb check green. Stack-agnostic."
---

# KB Bootstrap — comprehensive knowledge-base seeding from any codebase

> **Use ONCE**, right after `node tools/kb/bin/kb.mjs init`, when the KB is empty or thin. kb-kit
> provides the deterministic rails (types, projections, gates); this skill
> fills them with content **derived from the code, never invented**. The
> referee is `node tools/kb/bin/kb.mjs check`.
>
> **Stack-agnostic.** Works on any codebase — Python, TypeScript, Go, Rust,
> Java, Ruby, Elixir, C/C++, C#, PHP, Dart, Lua, Haskell, Scala, Kotlin,
> Swift, and anything else. The survey script adapts to what it finds.

## The principle

Every factual claim in every doc MUST cite a code path. A claim you cannot
anchor to code is marked `*(TBC)*`, never stated as fact. This is what makes
the resulting KB trustworthy — a reader can follow any claim back to the code
that proves it.

## Pre-flight

```sh
# Confirm kb-kit is installed and green
node tools/kb/bin/kb.mjs check
# Confirm the survey script is available
bash .claude/skills/kb-bootstrap/kb-survey.sh --help
# Note your docs root — all Phase 2 docs are written under it
grep -m1 docsRoot kb.config.json
```

If either fails, re-run `node tools/kb/bin/kb.mjs init`.

---

## Phase 1 — Deep Survey (read-only, exhaustive)

**Goal:** produce a structured inventory of the codebase that an agent can
reason over. This is NOT a quick skim — it is an exhaustive scan.

### 1a. Run the automated survey

```sh
# Structured text survey — write to a file, read sections as needed
bash .claude/skills/kb-bootstrap/kb-survey.sh > /tmp/kb-survey.txt

# A short JSON summary (project facts, manifests, languages) — only the text output has every section:
bash .claude/skills/kb-bootstrap/kb-survey.sh --json > /tmp/kb-survey.json
```

> **The survey is a heuristic starting point, not an authoritative inventory.**
> It uses filename globs and grep patterns to find signals. False negatives
> (non-standard conventions) and false positives (comments matching patterns)
> are expected. You MUST reconcile the survey against the actual code in Phase 1b.

The survey output covers: manifests, languages, entry points, architecture
(dirs/packages/modules), data models, API surface, infrastructure, tests,
business-logic signals, cross-cutting patterns (auth, error handling,
logging), and tech-debt signals.

> **Context window management.** On a large repo the survey can emit thousands
> of lines. Always write it to a file (`> /tmp/kb-survey.txt`) and read the
> sections you need rather than loading the whole output into context.

### 1b. Manual deep-read (the agent's job)

The survey script finds the signals. The agent must now READ the key files
to understand them. Target your reading at these categories (adjust the
file globs to match the survey output for this codebase):

| Category                    | What to read                                                                                                                            | What to extract                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Entry points**            | `main.*`, `index.*`, `server.*`, `app.*`, `bin/*`                                                                                       | How the system starts; what framework/bootstrapping is used; the request lifecycle         |
| **Package manifests**       | `package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`, `requirements.txt`, `Gemfile`, `pom.xml`, etc.                                | Tech stack, key dependencies, scripts/tasks, version constraints                           |
| **Architecture boundaries** | Top-level dirs, workspace configs (`pnpm-workspace.yaml`, `turbo.json`, `lerna.json`), module/package dirs                              | Service boundaries, package graph, module dependency direction                             |
| **Data models**             | `schema/`, `model/`, `entity/`, `migration/`, `types/`, `*.sql`, `*.prisma`, `*.proto`                                                  | Core domain entities, relationships, constraints, migration history                        |
| **API surface**             | Route handlers, `@app.route`, `router.get`, `@RequestMapping`, OpenAPI specs, `*.proto`, `*.graphql`                                    | Public API contracts, endpoint inventory, request/response shapes                          |
| **Business logic**          | Files in `src/`, `core/`, `lib/`, `domain/`, `internal/`, `services/` — especially files with high complexity or domain-specific naming | The rules the system enforces; workflows; policies; permission checks; state transitions   |
| **Infrastructure**          | `.github/workflows/`, `Dockerfile`, `docker-compose.*`, `terraform/`, `.env.example`                                                    | How it deploys, what services it depends on, environment configuration                     |
| **Tests**                   | `test/`, `spec/`, `__tests__/`, `*_test.*`, `*.spec.*`                                                                                  | What behaviours are asserted; test strategy (unit/integration/e2e); coverage gaps          |
| **Cross-cutting**           | Auth middleware, error handlers, logging setup, config loaders                                                                          | Authentication strategy, authorisation model, error-handling patterns, observability stack |

### 1c. Produce the proposed doc inventory

Based on the survey + manual read, produce a **proposed doc inventory** table.
Start with 8–15 sources (the human can approve more at the Phase 1d gate).
All doc paths below are relative to your docs root (`<docsRoot>/specs/...`, etc.).

| #     | Proposed doc                                       | type      | One-line scope                                           | Key evidence (code paths)                                  |
| ----- | -------------------------------------------------- | --------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| 1     | `specs/system-overview.md`                         | spec      | What the system IS, its purpose, high-level architecture | `README.md`, entry points, top-level dir structure         |
| 2     | `specs/tech-stack.md`                              | spec      | Languages, frameworks, key dependencies, version policy  | `package.json`/`go.mod`/etc., CI configs                   |
| 3     | `specs/architecture.md`                            | spec      | Module/package boundaries, dependency graph, data flow   | Top-level dirs, workspace config, import analysis          |
| 4     | `specs/data-model.md`                              | spec      | Core domain entities, relationships, persistence layer   | `schema/`, `model/`, migrations, ORM definitions           |
| 5     | `reference/api-surface.md`                         | reference | Public API contract — every endpoint or RPC              | Route handlers, OpenAPI/proto/graphql specs                |
| 6     | `specs/business-rules.md`                          | spec      | The non-obvious rules the system enforces                | Domain logic files, validation, policy checks              |
| 7     | `runbooks/deployment.md`                           | runbook   | How to build, deploy, and operate the system             | `Dockerfile`, CI/CD, infra configs                         |
| 8     | `runbooks/local-dev.md`                            | runbook   | How to set up the dev environment and run tests          | Makefile/scripts, test config, `.env.example`              |
| 9     | `decisions/YYYY-MM-DD-<slug>.md`, one per decision | decision  | A non-obvious choice and its rationale                   | Commit history, comments, ADRs, code that looks deliberate |
| 10-15 | _(as needed)_                                      |           | Domain-specific or project-specific docs                 |                                                            |

Also produce a **"deliberately NOT writing yet"** list for anything
speculative, unclear, or too volatile to document reliably.

### 1d. STOP — get human approval

Present to the human: (1) the proposed doc inventory table with evidence
paths, (2) the "deliberately NOT writing yet" list, (3) the total doc count.
Wait for an explicit "yes" / "approve" before Phase 2. A bootstrap that dumps
60 plausible-sounding docs nobody can trust is the failure mode this phase
exists to prevent. If running unattended, halt and report — do not auto-approve.

---

## Phase 2 — Author (approved items only, one at a time)

Author each approved doc following these rules:

### Authoring rules

1. **Every factual claim cites its evidence** as a relative link to the code path,
   so the links gate fails the moment the file disappears:

   ```
   The API gateway routes all `/api/v1/*` requests through the
   [auth middleware](../../src/middleware/auth.ts) (line 14).
   ```

   A claim with no code-path evidence is `*(TBC)*`, never stated as fact.

2. **Typed frontmatter** from `kb/_meta/vocab.json`. Every doc needs `title`
   and a `type` from the vocab (`visibility` is optional). Per-type required fields apply
   (spec → status/created/updated; decision → status; adr → status/decision;
   session → created/source; etc.).

3. **One canonical home per concept** (`kb/_meta/concepts.yaml`). If a concept
   (e.g. "authentication flow", "order lifecycle") is described in a doc,
   register it with its home file + anchor. Other docs must LINK to it, never
   re-describe it under an H1/H2 heading.

4. **Link, never duplicate.** If an existing README or doc covers something,
   link to it. Do not re-describe it — the single-home gate enforces this.

5. **Mark uncertainty.** Anything you are not 100% sure about gets `*(TBC)*`
   with a note on what needs verification. These become the follow-up backlog.

6. **No timestamps in the body.** Use frontmatter `created:`/`updated:` only.

### Doc templates by type

**spec:**

```markdown
---
title: "<Subject>"
type: spec
status: draft
created: YYYY-MM-DD
updated: YYYY-MM-DD
---

# <Subject>

## Overview

<1-2 paragraphs: what this covers and why it matters>

## Detail

<Sections with code-path-evidenced claims>

## Open questions

- _(TBC)_ <what needs verification>
```

**decision:**

```markdown
---
title: "<Decision title>"
type: decision
status: accepted
decision: "<The one-line call>"
---

# <Decision title>

## Context

<Why this decision was needed>

## Options considered

1. **Option A** — <pros/cons>
2. **Option B** — <pros/cons>

## Decision

<What was chosen and why>

## Consequences

<What this means going forward>
```

**runbook:**

```markdown
---
title: "<Runbook title>"
type: runbook
status: current
---

# <Runbook title>

## Prerequisites

<What you need before starting>

## Steps

1. <Step with exact command or action>

## Troubleshooting

<Common issues and fixes>
```

**reference:**

```markdown
---
title: "<Reference title>"
type: reference
---

# <Reference title>

<Comprehensive listing — e.g. every API endpoint with method, path, auth, response>
```

---

## Phase 3 — Wire into the KB

After authoring the approved docs:

### 3a. Register typed IDs

Add `id:` frontmatter to any doc that should be trackable in the ID registry
(e.g. `id: SPEC-ARCH-001`). The `id-registry` projection will compile them.

### 3b. Register concepts

Add entries to `kb/_meta/concepts.yaml` for every concept that gained a
canonical home:

```yaml
concepts:
  - concept: Authentication flow
    home: kb/specs/architecture.md#authentication-flow # repo-relative
    aliases: [auth flow, login flow]
```

### 3c. Record the bootstrap event

```sh
node tools/kb/bin/kb.mjs status add "KB bootstrapped from codebase survey"
```

### 3d. Bind specs to the code they govern

Add `covers:` (repo-relative paths or globs) to every spec, e.g.
`covers: [src/billing/**, migrations/]`. The relations gate fails a path that
matches nothing, and `node tools/kb/bin/kb.mjs check --since <ref>` warns when covered code
changes without the spec — this is how the KB stays in sync with the code.

---

## Phase 4 — Adversarial review (optional)

**Run it when** the approved inventory exceeded ~8 docs or the code is
business-critical; **skip it** for a small repo whose author can re-verify every
claim alone — `node tools/kb/bin/kb.mjs check` green is the minimum bar either way.

**Goal:** verify the bootstrapped KB against the code using five independent
review lenses. This catches claims that are wrong, incomplete, stale, or
structurally inconsistent.

Run each review as a separate agent (your harness's sub-agent tool — in
Claude Code, the Agent tool). Each agent gets the codebase + the KB docs and
produces a findings report. All findings are collected before any fixes.

> **Single-agent fallback.** If sub-agents are
> unavailable, run each lens sequentially yourself. Treat each pass as a fresh
> review: re-read the relevant docs and code from scratch, do not rely on
> memory from the authoring phase. The adversarial discipline matters more
> than parallelism.

### Agent 1 — The Architect (structural verification)

**Mission:** verify that every architecture claim in the KB matches the
actual code structure.

Check:

- Does `specs/architecture.md` match the actual directory/module layout?
- Are package/module boundaries accurately described?
- Is the dependency graph correct (who imports whom)?
- Are there modules/packages NOT mentioned in any doc?
- Does the described data flow match the actual request lifecycle?

Output: list of structural mismatches with `doc:line` → `code-path` evidence.

### Agent 2 — The Skeptic (claim-by-claim challenge)

**Mission:** try to BREAK every factual claim in the KB.

For each claim in each doc:

- Find the code path it cites (or note that it cites none).
- Read that code.
- Does the code actually support the claim? Or does it contradict it?
- Is the claim stale (the code changed since the claim was written)?
- Is the claim overgeneralised (true in one case, stated as universal)?

Output: list of broken claims with `doc:line` → `code-path` → contradiction.

### Agent 3 — The Gap-Hunter (coverage analysis)

**Mission:** find important code that has NO documentation.

Check:

- Are there domain/business-logic files with no corresponding doc?
- Are there API endpoints not listed in `reference/api-surface.md`?
- Are there data models not described in `specs/data-model.md`?
- Are there infrastructure components (databases, queues, caches) not mentioned?
- Are there important cross-cutting concerns (rate limiting, caching, retries) undocumented?

Output: list of undocumented areas with code paths and a proposed doc/section.

### Agent 4 — The Staleness Auditor (temporal drift)

**Mission:** find docs that reference code that no longer exists or has changed.

Check:

- Do cited code paths (file:line) still exist?
- Have functions/classes been renamed since the doc was written?
- Have config values or environment variables changed?
- Are referenced dependencies still in the manifest?
- Do commit messages indicate changes that invalidate doc claims?

Output: list of stale references with `doc:line` → what changed.

### Agent 5 — The Consistency Synthesizer (cross-reference integrity)

**Mission:** verify structural consistency across the KB.

Check:

- Run `node tools/kb/bin/kb.mjs check` — are all gates green?
- Run `node tools/kb/bin/kb.mjs doctor` — is the adoption healthy?
- Are there concept single-home violations (same concept as H1/H2 in two docs)?
- Are cross-references between docs valid (no broken links)?
- Is the frontmatter on every doc valid per the vocab?
- Does the newest status note reflect current truth?
- Are there duplicate or conflicting claims across docs?

Output: `node tools/kb/bin/kb.mjs check` output + list of cross-reference issues.

### Review synthesis

Collect all five reports. Triage findings into:

- **MUST FIX** (contradictions, broken claims, broken gates)
- **SHOULD FIX** (gaps, staleness, missing concepts)
- **BACKLOG** (`*(TBC)*` items, nice-to-have docs)

Fix all MUST-FIX items before proceeding. SHOULD-FIX items are fixed if
time permits; otherwise they become the follow-up backlog.

---

## Phase 5 — Verify and close

```sh
node tools/kb/bin/kb.mjs gen
node tools/kb/bin/kb.mjs check
node tools/kb/bin/kb.mjs doctor
```

All three must be green before declaring done.

### Close-out report

Produce a written report:

- Docs written (count + list)
- Concepts registered (count)
- `*(TBC)*` items (count) — leave the markers where they are; the SessionStart
  hook lists the docs that carry them, so they stay the follow-up backlog
- Findings from the adversarial review, if run (MUST-FIX resolved, SHOULD-FIX/BACKLOG deferred)
- Gates green (paste the `check` + `doctor` output)

### Retire the skill

After the first successful bootstrap, this skill retires. New knowledge flows
through `kb-consolidate` (the steady-state loop: edit source → `gen` → `check`).

---

## If a step fails

- **`node tools/kb/bin/kb.mjs check` red after authoring:** the error names the file + gate. Fix
  the _source_ doc (never anything under `_gen/`), re-run `node tools/kb/bin/kb.mjs gen`, then
  `node tools/kb/bin/kb.mjs check`. Common fixes: add a missing required frontmatter field (see
  `vocab.json`), register a concept in `concepts.yaml`, or split a duplicated
  concept into its canonical home.
- **Survey output looks empty or truncated:** re-run the survey; if still
  empty, the repo may have no tracked files — run `git ls-files | head` to
  verify. The survey always exits 0, so emptiness is the only failure signal.
- **Human rejects the Phase 1d inventory:** ask what to add, remove, or merge.
  Revise the table and re-present. Do not author until re-approved.

---

## Never do

- **Write beyond the approved inventory** without going back for approval.
- **Describe behaviour the code does not evidence** — uncertainty is `*(TBC)*`.
- **Re-describe a concept outside its canonical home** — link instead.
- **Edit anything under `kb/_gen/`** — the indexes are rebuilt by `gen`
  and ignored by git.
- **Run bootstrap twice** — after the first pass, use `kb-consolidate`.
- **Skip verification** — `node tools/kb/bin/kb.mjs check` green is the minimum; for a large or
  critical codebase the adversarial review is what separates a trustworthy KB
  from a plausible-sounding pile of markdown.
