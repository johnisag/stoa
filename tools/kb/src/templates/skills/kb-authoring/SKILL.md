---
name: kb-authoring
description: 'Author KB docs that pass the gates: typed frontmatter, typed relations, evidence links, single-home.'
---

# Authoring KB docs

## Frontmatter contract

Every doc needs `title` and a `type` from `KB_DOCS_ROOT/_meta/vocab.json`. `visibility` is optional;
when set it must be a vocab value.
Per-type required fields (`type_schemas` in the vocab):
spec → status/created/updated · adr → status/decision · decision → status · plan → status/created ·
session → created/source · analysis → created · runbook → status · status-update → date.

Lifecycle `status:` values normalise (case/space-fold): "In Progress" == in-progress.

## Typed relations (vocab `relations`)

Repo-relative paths, validated by `check`:

- `supersedes: KB_DOCS_ROOT/decisions/old.md` on the new doc; `superseded_by:` on the old one,
  whose `status:` must be `superseded`.
- `covers: [src/billing/**, migrations/]` on a spec — the code it governs. A path that matches
  nothing fails (stale); `check --since <ref>` warns when covered code changed without the spec.
  Paths are repo-relative, not relative to the doc. When `KB_CONFIG` sets `requireCoverage`
  (globs), every file matching it must be named by its exact path in some doc's `covers:`; a glob
  or folder there does not count.
- `depends_on: [KB_DOCS_ROOT/specs/base.md]` on a living doc (spec, guide, runbook) that a change to
  another KB doc can make wrong — not on dated records (decision, session, status note).
  `check --since <ref>` warns when a doc it depends on changed and it did not: review it, then update it.

Add a relation to the vocab only with a consumer (a gate, projection, or agent query) and a validator.

## Evidence as links

Cite code as a relative link — `[auth middleware](../../src/middleware/auth.ts)` — not a bare
backtick path, so the links gate fails when the file disappears. Uncertainty is `*(TBC)*`, never prose.
Leave markers in place until resolved: the SessionStart hook counts the docs that carry them and names
the three with the most. It skips status notes and a marker right after a backtick, as in this sentence.

## Single-home doctrine

Each concept has ONE canonical home (`KB_DOCS_ROOT/_meta/concepts.yaml`). Other docs **link to**
the home — never re-describe the concept under an H1/H2 heading (the impact-map invariant
fails a competing definition).

## Never

- Edit `KB_DOCS_ROOT/_gen/` — generated, ignored by git.
- Link to `KB_DOCS_ROOT/_gen/` from a doc — it may not exist on a fresh clone; name the path in backticks instead.
