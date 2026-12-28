---
title: "Runbook — consolidation loop"
type: runbook
status: current
---

# Runbook — the consolidation loop

Consolidation updates **sources**; the indexes are rebuilt, never edited:

1. **Write the source.**
   - Status changed → `node tools/kb/bin/kb.mjs status add "<headline>"` (dated, append-only note; title a
     note as the state of the project when a summary is needed).
   - Decision made → a new file under `decisions/`.
   - Spec changed → edit the spec and bump `updated:`; keep `covers:` pointing at the code it governs as block sequences (`- item` lines).
   - Session done → a note under `sessions/` (set `agent_handoff: true` for a deliberate handoff).
   - New concept home → register it in `_meta/concepts.yaml`.
   - Doc replaced → `supersedes:` on the new doc; `superseded_by:` + `status: superseded` on the old.
   - Material from outside (course notebook, paper, article) → `.claude/skills/kb-ingest/SKILL.md`.

   Find the existing home first: `node tools/kb/bin/kb.mjs find <words>`.

2. **Rebuild:** `node tools/kb/bin/kb.mjs gen` (writes `_gen/`, which git ignores).
3. **Verify:** `node tools/kb/bin/kb.mjs check` — typed frontmatter, links, relations, concept and id
   invariants. Add `--since <ref>` to be warned when code a doc `covers`, or a doc it `depends_on`,
   changed without it.

Never edit `_gen/`. Never rewrite an old status note.

## What runs by itself

Writing knowledge down takes judgement, so a person or an agent does it. What is automatic is
finding out that it is owed, and, at night, repairing the two things a machine can see:

| When                          | What happens                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A session starts              | Run `node tools/kb/bin/kb.mjs gen` manually; Claude SessionStart hook registration is disabled by the repository's agent-hook guard                          |
| The agent is about to stop    | Run `node tools/kb/bin/kb.mjs check --strict --since <base>` manually; Claude Stop hook registration is disabled by the same guard                           |
| A push                        | `check --strict` with `--since <base>` when a base is known, else full `check --strict` (`.husky/pre-push`, sourced from `templates/hooks/pre-push`)         |
| A pull request                | `check --strict` with/without `--since` as above in CI's `kb-gate` job (`.github/workflows/test.yml`)                                                        |
| Every night                   | `check --strict --drift` and `doctor`; one issue when red, closed on the first green night (`templates/ci/github-kb-maintenance.yml`)                        |
| Every night, once switched on | the nightshift: an agent repairs failed gates and drifted docs, KB sources only, and leaves one draft pull request (`templates/ci/github-kb-nightshift.yml`) |

The `templates/ci/*.yml` files are uninstalled kit reference templates. Stoa's PR/push CI
runs `check --strict` in the `kb-gate` job of `.github/workflows/test.yml` (and the
pre-push hook runs the same gate). The `doctor` nightly step never goes green in
Stoa's guarded adoption (expected `OUTDATED` formatting/override differences, the
Husky pre-push shim, and intentionally unregistered agent hooks). `doctor` is
informational here: **DO NOT run `kb init` or `init --force`** to make it green —
they write guard-prohibited hooks into `.claude/settings.json` and overwrite local
sources/templates with Prettier-failing kit defaults. See
[verification.md](verification.md) for the exact expected doctor lines.

The nightshift also needs the `ANTHROPIC_API_KEY` repository secret and the setting that lets GitHub
Actions create pull requests. It never merges, and a night with nothing owed starts no agent.
To run it by hand, follow `.claude/skills/kb-nightshift/SKILL.md` in a session.

`node tools/kb/bin/kb.mjs check --drift` lists every doc last committed before something it covers or
depends on: the drift that was merged without a review.

None of this sees a decision nobody wrote down. That is step 1, and it is yours.
