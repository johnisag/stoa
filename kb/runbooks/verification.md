---
title: "Runbook — local development and verification"
type: runbook
status: current
id: RUN-VERIFY-001
covers:
  - package.json
  - vitest.config.ts
  - playwright.config.ts
  - test/setup.ts
  - e2e/
---

# Local development and verification

## Setup and daily commands

On Node.js 25 or newer, install with npm and run the custom foreground server using the scripts in [package.json](../../package.json):

```sh
npm install --include=dev --legacy-peer-deps
npm run dev
```

On Windows, run Vitest from uppercase `C:\my-projects\stoa`; lowercase drive spelling can create duplicate module identities and zero-test suite failures. On Node 25, Vitest workers use `--no-experimental-webstorage` so Node's built-in empty storage globals cannot replace jsdom's browser `localStorage`/`sessionStorage` implementations.

## Local commit gate (related tests only)

Never trigger unrelated tests on a local commit. Run only tests related to the
changed files (`npm run test:related`, or explicit `vitest run --project unit
<test file paths>`) plus Prettier and ESLint on touched files. The Husky
pre-commit hook already runs the surface guard, Prettier on staged files, and
`tsc --noEmit`, so a standalone typecheck is not repeated per commit:

```sh
npm run test:related
npx eslint <touched ts/tsx files>
npx prettier --check <touched files>
```

Rules for local verification:

- `npm run test:related` never runs unfiltered Vitest: clean trees, docs-only
  diffs, and `tsconfig.json`/`package.json` changes exit 0 without spawning
  Vitest. Never use `vitest --changed` directly (an empty changed set runs all
  tests).
- Never run Playwright for a small local change unless it touches behavior a
  specific spec directly covers; run only named spec files (`npx playwright
test <spec file>`), never broad Playwright sweeps, and stop/restart the local
  deployment around any run that needs `.next`. For Worktrees removal changes
  (Settings & tools → Worktrees dialog), the directly covering browser specs
  are `e2e/worktree-removal-ui.spec.ts` and `e2e/git-worktrees.spec.ts`,
  including the explicit attached-session removal flow.
- Full `npm test` (unit + real PTY) and `npm run build` run in GitHub CI or when
  the user explicitly asks for full verification — never automatically per
  local commit. Independent review agents are not required per small commit
  (only large/risky auth/server/PTY/schema/surface changes or explicit user
  request).
- Full `npm run typecheck` (run by CI on Linux) and `npm run lint` (not run by
  `.github/workflows/test.yml`) stay available for explicit full verification;
  for day-to-day commits rely on pre-commit `tsc --noEmit` and touched-file
  ESLint.

Also run KB checks when KB sources or covered code change:

```sh
node tools/kb/bin/kb.mjs gen
node tools/kb/bin/kb.mjs check
```

Keep `covers:` frontmatter values as block sequences (`  - item` lines). A flow
list `[...]` that Prettier moves onto the next line or splits across lines is
rejected by `tools/kb/src/yaml.mjs`; single-line flow lists and block sequences
pass both `kb check` and Prettier.

### Pre-push and CI KB gate

The versioned pre-push hook (`.husky/pre-push`, sourced from
`templates/hooks/pre-push` and executed by Husky through `.husky/_/pre-push`)
and the `kb-gate` job in `.github/workflows/test.yml` run the same strict gate:

- With a known base commit: `node tools/kb/bin/kb.mjs check --strict --since "$base"`
  (warnings, including `covers`/`depends_on` drift warnings, are failures).
- Without a known base (initial push, root commit, or unresolvable base): full
  fallback `node tools/kb/bin/kb.mjs check --strict` (no `--since`, same as CI).
- Deletion refs (all-zero `local_sha`) are skipped when finding a base; a new
  remote branch (`remote_sha` all zeros) uses `git merge-base origin/main
"$local_sha"`. If any pushed ref has no resolvable base, the hook falls back to
  full `check --strict` rather than reusing another ref's base.

`templates/ci/github-kb-gate.yml` on disk is an uninstalled kit reference
template (no `--strict`); Stoa's live CI gate is the `kb-gate` job in
`.github/workflows/test.yml`. `--strict` promotes `--since` drift warnings to
failures, so review and update a spec (bumping `updated:`) whenever its covered
code changes.

### Expected `kb doctor` limitations (informational, not a green gate)

Claude SessionStart/Stop hook registration is intentionally disabled under
Stoa's agent-hook guard (`scripts/guard-surfaces.mjs` hard-fails hook entries in
`.claude/settings.json`). `node tools/kb/bin/kb.mjs doctor` exits **1** by design
and must **not** be treated as a pass/fail adoption gate, nor cited as reporting
only two missing hooks. Expect these red (`✗`) lines:

1. Two unregistered agent-hook lines in `.claude/settings.json`: `kb SessionStart
hook not registered (.claude/hooks/kb-session-start.sh)` and `kb Stop hook
not registered (.claude/hooks/kb-stop.sh)`. Both are intentional; never add
   hook entries to `.claude/settings.json` or machine-local hook configuration to
   suppress them.
2. Twelve `OUTDATED` kit-owned scaffolding lines (`✗ … OUTDATED — re-run … init
--force`), because doctor compares bytes (LF-normalized) against the shipped
   kit templates:
   - Prettier vs byte-owned files (Prettier's `singleQuote: false` and table
     rewrapping make them Prettier-clean but byte-different):
     `templates/ci/github-kb-gate.yml`,
     `templates/ci/github-kb-maintenance.yml`,
     `templates/ci/github-kb-nightshift.yml`, and 7 skills
     (`.claude/skills/{kb-authoring,kb-bootstrap,kb-consolidate,kb-ingest,kb-nightshift,kb-status,karpathy-guidelines}/SKILL.md`).
   - `kb/runbooks/consolidation.md` (Prettier-formatted and locally customized
     for disabled agent hooks and the strict push/PR gates).
   - `templates/hooks/pre-push` (locally customized with `--strict`, deletion
     skip, `origin/main` merge-base for new branches, and full `--strict`
     fallback, so it intentionally differs from kit's hook template).
   - Doctor prints `✓ scaffolding: 3 kit-owned file(s) present and current` for
     the 3 remaining byte-identical files (`.claude/hooks/kb-session-start.sh`,
     `.claude/hooks/kb-stop.sh`, `.claude/skills/kb-bootstrap/kb-survey.sh`).
3. One live pre-push line locally: `✗ pre-push hook does not run 'node
tools/kb/bin/kb.mjs check' — it is not kb-kit's…`. Stoa uses Husky with
   `core.hooksPath = .husky/_`, so doctor inspects `.husky/_/pre-push` — Husky's
   generated shim, which only sources `h` to run `.husky/pre-push` — and does
   not find the literal `kb.mjs` command in that 2-line shim. The real gate is in
   versioned `.husky/pre-push`. When `CI=true`, doctor skips this check and
   prints an info line instead.

All 15 kit-owned files are tracked in git at HEAD, so the untracked-kit warning
does not print now. If they are ever untracked, doctor prints one non-fatal
`⚠ N kit-owned file(s) not in git yet` warning (15 while all are untracked);
that warning clears once they are staged or committed. The five generated-index
invariant lines at the end still report `✓`.

**DO NOT run `node tools/kb/bin/kb.mjs init` or `init --force` (and ignore
doctor's `re-run … init` / `init --force` hints):**

- `init` / `init --force` writes Claude `SessionStart`/`Stop` hook entries into
  `.claude/settings.json`, which the repository's agent-hook guard rejects.
- `init --force` overwrites local sources and templates —
  `kb/runbooks/consolidation.md`, `templates/hooks/pre-push`,
  `templates/ci/*.yml`, and `.claude/skills/*` — with unformatted kit defaults,
  wiping the strict pre-push gate, the disabled-hook instructions, and
  Prettier-clean quoting (`npx prettier --check .` would then fail).
- Do **not** disable or relax Prettier, remove files from Prettier's scope just
  for doctor, or change `scripts/guard-surfaces.mjs` or
  `security/guard.config.json` to silence doctor.

`.husky/pre-push` is tracked in git (byte-identical to
`templates/hooks/pre-push`), and Husky's `prepare` script wires `core.hooksPath`
on `npm install`. To restore a locally modified hook without `kb init`, copy
`templates/hooks/pre-push` over `.husky/pre-push` (and `chmod +x` on
macOS/Linux); doctor's Husky-shim line is still expected. The gates that must
be green are `kb gen`, `kb check` (and `check --strict` / `--strict --since`),
`npx prettier --check .`, and `node scripts/guard-surfaces.mjs` (surface pins
are re-pinned centrally whenever pinned surfaces change).

`npm test` runs unit and real-PTY projects and is reserved for GitHub CI or explicit full verification requests. [Vitest config](../../vitest.config.ts) serializes real PTY files; local commits use `npm run test:related` or explicit unit test file paths only, never unrelated unit/PTY sweeps. Acceptance-specific sweeps (`npm run test:unit -- acceptance`) and real-browser runs (`npm run test:e2e` on specific spec files) are run only when explicitly requested.

## Isolation and evidence

[Test setup](../../test/setup.ts) pins throwaway database paths. [Playwright config](../../playwright.config.ts) redirects the runtime home, database, Git configuration, and PTY endpoint, starts its own loopback server, and uses desktop plus Android-sized Chromium emulation. Never point tests at a live Stoa database, real agent CLI, developer tmux, or shared daemon.

Record observed counts and unrun platforms honestly in [docs/acceptance.md](../../docs/acceptance.md). Do not claim macOS/Linux or physical Android verification from a Windows Chromium run.
