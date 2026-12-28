---
title: 'Runbook — consolidation loop'
type: runbook
status: current
---

# Runbook — the consolidation loop

Consolidation updates **sources**; the indexes are rebuilt, never edited:

1. **Write the source.**
   - Status changed → `KB_COMMAND status add "<headline>"` (dated, append-only note; title a
     note as the state of the project when a summary is needed).
   - Decision made → a new file under `decisions/`.
   - Spec changed → edit the spec and bump `updated:`; keep `covers:` pointing at the code it governs.
   - Session done → a note under `sessions/` (set `agent_handoff: true` for a deliberate handoff).
   - New concept home → register it in `_meta/concepts.yaml`.
   - Doc replaced → `supersedes:` on the new doc; `superseded_by:` + `status: superseded` on the old.
   - Material from outside (course notebook, paper, article) → `.claude/skills/kb-ingest/SKILL.md`.

   Find the existing home first: `KB_COMMAND find <words>`.
2. **Rebuild:** `KB_COMMAND gen` (writes `_gen/`, which git ignores).
3. **Verify:** `KB_COMMAND check` — typed frontmatter, links, relations, concept and id
   invariants. Add `--since <ref>` to be warned when code a doc `covers`, or a doc it `depends_on`,
   changed without it.

Never edit `_gen/`. Never rewrite an old status note.

## What runs by itself

Writing knowledge down takes judgement, so a person or an agent does it. What is automatic is
finding out that it is owed, and, at night, repairing the two things a machine can see:

| When | What happens |
| --- | --- |
| A session starts | the indexes are rebuilt; the newest notes, open `*(TBC)*` claims and uncommitted KB files are listed |
| The agent is about to stop | the gates run over the session's work; a failed gate, or a doc whose covered code changed without it, is named once, while the agent still has the context |
| A push | the same gates with `--since` (the pre-push hook) |
| A pull request | the same gates in CI (`templates/ci/github-kb-gate.yml`) |
| Every night | `check --strict --drift` and `doctor`; one issue when red, closed on the first green night (`templates/ci/github-kb-maintenance.yml`) |
| Every night, once switched on | the nightshift: an agent repairs failed gates and drifted docs, KB sources only, and leaves one draft pull request (`templates/ci/github-kb-nightshift.yml`) |

The three CI rows are templates: each runs once it is copied into `.github/workflows/`. The
nightshift also needs the `ANTHROPIC_API_KEY` repository secret and the setting that lets GitHub
Actions create pull requests. It never merges, and a night with nothing owed starts no agent.
To run it by hand, follow `.claude/skills/kb-nightshift/SKILL.md` in a session.

`KB_COMMAND check --drift` lists every doc last committed before something it covers or
depends on: the drift that was merged without a review.

None of this sees a decision nobody wrote down. That is step 1, and it is yours.
