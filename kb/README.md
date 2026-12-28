---
title: "Knowledge base — front door"
type: guide
---

# Knowledge base

Typed sources → generated indexes → gates. Edit sources; never edit `_gen/`.

Every doc starts with YAML frontmatter holding `title` and `type`; some types need more (below).
Dated records are named `YYYY-MM-DD-<slug>.md` with a slug of three or four words, and dates are written `YYYY-MM-DD`. The
`kb-authoring` skill has the full rules.

| Directory    | Holds                                                                                          | `type`, and fields it needs                                   | Generated index                            |
| ------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------ |
| `status/`    | dated, append-only status notes (`kb status add` writes them); the newest notes are the status | `status-update`: `date`                                       | `_gen/status-index.md`                     |
| `decisions/` | one decision per file; `supersedes:` / `superseded_by:` link replacements                      | `decision`: `status`                                          | `_gen/id-registry.md` (docs with an `id:`) |
| `specs/`     | design specs; `covers:` binds a spec to the code it governs                                    | `spec`: `status`, `created`, `updated`                        | `_gen/xref-map.md`, `_gen/impact-map.md`   |
| `sessions/`  | session and handoff notes; `agent_handoff: true` marks a handoff                               | `session`: `created`, `source` (what the session worked from) | `_gen/sessions-index.md`                   |
| `runbooks/`  | how-to procedures, including the consolidation loop                                            | `runbook`: `status`                                           |                                            |
| `sources/`   | one doc per piece of outside material taken in (`kb-ingest`): what each part gave the KB       | `reference`, with `covers:` the material                      |                                            |
| `_meta/`     | vocabulary (types, statuses, relations), concept registry, frontmatter baseline                |                                                               |                                            |

`_gen/` is built by `kb gen` and ignored by git — run it after cloning. See `runbooks/consolidation.md` for the edit → gen → check loop.

## Stoa source map

- [System and technology overview](specs/system-overview.md)
- [Terminal and durable sessions](specs/terminal-sessions.md)
- [Clean persistence and authentication](specs/data-auth.md)
- [Projects, worktrees, and Git](specs/projects-worktrees-git.md)
- [Durable Tasks](specs/durable-tasks.md)
- [Terminal input and mobile IME](specs/terminal-input.md)
- [Files and Search](specs/files-search.md)
- [Panes and accessible navigation](specs/panes-navigation.md)
- [API surface map](reference/api-surface.md)
- [Development and verification runbook](runbooks/verification.md)
- [Clean-slate scope decision](decisions/2026-12-27-clean-slate-scope.md)

Long-form behavior remains in `docs/`; observed test status remains in
`docs/acceptance.md`. KB sources link to those contracts instead of copying them.

## Hooks, gates, and expected `doctor` output

Claude SessionStart/Stop hook registration is intentionally disabled under the
repository's agent-hook guard (`scripts/guard-surfaces.mjs` hard-fails hook
entries in `.claude/settings.json`). Run `node tools/kb/bin/kb.mjs gen` and
`node tools/kb/bin/kb.mjs check` directly; do not add hook entries or local hook
configuration to work around the guard.

Keep `covers:` lists as YAML block sequences (`covers:` followed by `  - path`
lines), not next-line or multiline `[...]` flow sequences: the bounded parser
(`tools/kb/src/yaml.mjs`) only accepts a complete flow sequence on the key's own
line (or a block sequence), and Prettier expands long flow lists across lines.

The versioned pre-push hook (`.husky/pre-push`, sourced from
`templates/hooks/pre-push` and run through Husky's `.husky/_` shim) and CI's
`kb-gate` job (`.github/workflows/test.yml`) run the same strict gate:
`check --strict` with `--since <base>` when a push/PR base is known, and full
`check --strict` otherwise. `templates/ci/github-kb-gate.yml` is only an
uninstalled kit reference template and is not what Stoa's CI runs.

**`kb doctor` is informational here, never a green gate.** It is expected to exit
1 with more than the two missing hook registrations:

- `✗ .claude/settings.json: kb SessionStart hook not registered` and `… Stop hook
not registered` — intentional; agent-hook registration is guard-prohibited.
- 12 `✗ … OUTDATED` byte-owned scaffolding files: doctor compares bytes against
  unformatted kit templates. Prettier formatting (double quotes, table wrapping)
  changes `templates/ci/github-kb-gate.yml`, `github-kb-maintenance.yml`,
  `github-kb-nightshift.yml` and the 7 `.claude/skills/*/SKILL.md` files;
  `kb/runbooks/consolidation.md` is Prettier-formatted and customized for
  disabled agent hooks; `templates/hooks/pre-push` is customized for the strict
  `--strict` gate and base fallback.
- `✗ pre-push hook does not run 'node tools/kb/bin/kb.mjs check'` locally:
  `core.hooksPath` is `.husky/_`, so doctor reads Husky's generated
  `.husky/_/pre-push` shim (which delegates to `.husky/pre-push`) instead of the
  hook body. CI (`CI=true`) skips the live-hook check.
- Until the kit-owned files are tracked in git, also one `⚠ … kit-owned file(s)
not in git yet` warning (not a failure line by itself, and it clears once they
  are staged or committed). All five projection invariant lines still report `✓`.

**DO NOT run `node tools/kb/bin/kb.mjs init` or `init --force` to "fix" doctor.**
They write Claude `SessionStart`/`Stop` hook entries into `.claude/settings.json`
(prohibited by the agent-hook guard), and `init --force` overwrites
`kb/runbooks/consolidation.md`, `templates/hooks/pre-push`, `templates/ci/*`, and
`.claude/skills/*` with kit defaults — destroying the strict pre-push gate and
Stoa's manual hook instructions and reintroducing single-quoted YAML that fails
`npx prettier --check .`. Never disable Prettier or edit
`scripts/guard-surfaces.mjs` or `security/guard.config.json` for doctor either.
To refresh the hook in another clone, copy `templates/hooks/pre-push` to
`.husky/pre-push` (`chmod +x` on POSIX); doctor's shim line still remains.
