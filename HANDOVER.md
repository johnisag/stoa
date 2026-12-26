# Stoa clean-slate rewrite — session handover

Date: 2026-12-26

## Purpose

This is the continuation point for the clean-slate rewrite of Stoa into a focused development cockpit. It is not a compatibility refactor: there are no external consumers, legacy API aliases, importers, orchestration compatibility branches, or migrations from the historical database.

The user explicitly requested frequent, focused commits on a branch. Do not push unless the user separately asks.

## Branch and commits

Branch: `clean-slate-rewrite`

No push has been performed.

Commits created during this session, oldest first:

1. `3e6a743d` — `Rewrite Stoa as a focused development cockpit`
2. `1a358432` — `Remove stale onboarding readiness checklist`
3. `f1e9da52` — `Hide Windows child process consoles`
4. `9bd9bb43` — `Remove excluded CLI and service-worker tests`
5. `83911334` — `Align remaining UI tests with retained surfaces`
6. `ca0bd83f` — `Test the retained schema and ordinary sessions`

The large first commit is the integrated clean-slate checkpoint. Subsequent commits are deliberately separated by concern. Check `git log` and this file's final checkpoint section for any documentation/handover commits added after the list above.

## Retained product

- Sessions for Claude Code, Codex, Hermes Agent, Kilo Code, Kimi Code, Prime Agent, OpenCode, FreeHand, Qwen Code, and plain shells.
- Real PTY/daemon/tmux sessions, reconnects, coherent snapshots, resizing, multiple viewers, bounded backpressure, structured launch/resume/relaunch/fork behavior, clipboard and Android IME handling.
- Persistent tabs and one/two/four-pane layouts shared correctly between desktop and mobile.
- Projects and deepest-containing-project grouping without rewriting a session's requested cwd.
- Stoa-owned worktrees plus external registered worktrees stored as `owned=0`; fail-closed removal only for explicitly confirmed, owned, clean worktrees.
- Focused single-checkout Git.
- Durable tasks with exactly `once`, `interval`, `daily`, and `weekly` schedules and exactly `queue_prompt` and `create_session` actions.
- Bounded, canonically contained Search and Files.
- Exactly six navigation destinations in order: Sessions, Projects, Tasks, Search, Files, Git.

Excluded orchestration/admin products were removed end to end: workflows/runs/DAGs, dispatch/Fleet/conductors/workers, verdicts, Live Wall, Agent Monitor, Notes, custom commands, MCP orchestration, shared agent memory and inter-agent messaging, usage/spending products, sharing/tunneling, PR automation, multi-repo Git, and dev-server/startup-command products.

## Database and security contract

- Fresh default database: `$STOA_HOME/stoa-clean.db`.
- Historical `stoa.db` is ignored, never imported, copied, or migrated.
- Exactly seven tables: `projects`, `worktrees`, `sessions`, `tasks`, `task_occurrences`, `auth_tokens`, and `session_deletion_tombstones`.
- Fresh schema version is `user_version = 1`; no migration compatibility chain.
- Auth tokens are admin-only and hash-only; there is no token scope column or observer role.
- Task-created sessions persist `auto_approve = 0` and `approval_mode = "prompt"`.
- Conservative task recovery must never repeat ambiguous effects.
- Session/project deletion never recursively deletes source folders or worktrees.
- Secrets must not enter logs, error summaries, or argv.
- Do not expose Stoa to public networks.

## Verification at this checkpoint

### Green

- Full unit suite: **245 test files passed; 2,817 tests passed; 3 skipped; 0 failed**.
- Serialized real PTY suite: **7 test files passed; 53 tests passed; 0 failed**.
- TypeScript: `npm run typecheck` passed; pre-commit typechecks also passed for every commit.
- ESLint: `npm run lint` passed on the handover tree with zero errors and zero warnings.
- Production `npm run build` passed on the handover tree. Turbopack emitted 10 dynamic-filesystem tracing warnings; these were warnings, not build failures.
- Playwright harness agent reported **22 passed, 22 intentionally skipped, 0 failed** across desktop Chromium and Android-sized Chromium emulation. This covered navigation, sidebar, panes, terminal IO, Android IME emulation, containment, Git, and worktrees.
- Surface pins were regenerated for legitimate script changes; `node scripts/guard-surfaces.mjs` passed during the subsequent commits.
- The pre-commit hooks ran normally; no hooks were skipped.

### Important limits

- Unit and serialized PTY projects were run separately and both passed. Before final completion, rerun the combined `npm test` gate after any remaining code changes.
- The browser agent earlier reported **22 passed, 22 intentionally skipped, 0 failed** across desktop Chromium and Android-sized Chromium emulation. A central rerun at this handover did **not** reproduce that green result: early API containment/Git checks passed, but the Files UI, Git UI, worktree cwd/UI, and dirty-worktree dialog scenarios each hit 1.1-minute timeouts. The rerun was stopped after five minutes rather than waiting through further timeouts, so there is no complete central pass/fail count. Investigate this discrepancy before claiming browser acceptance; the partial log is `%TEMP%\stoa-handover-e2e.log`.
- Android-sized Chromium is emulation, not physical Android/Gboard/Samsung IME verification.
- No final local deployment has been performed yet. There is no acceptance URL to hand over.
- No independent final read-only review has been completed.
- Dependency audit previously reported **10 vulnerabilities: 6 moderate, 2 high, 2 critical**. They have not been reviewed or fixed; do not describe them as resolved.

## Known follow-up issue

The browser acceptance agent reported a Tier 1 custom-server split-brain risk: `lib/session-backend/pty/registry.ts` uses a module-local `Map`, while `server.ts` through `tsx` and Next-bundled API routes may load separate module instances. In that situation, a PTY spawned by WebSocket attach may be invisible to `POST /api/sessions/[id]/read`, which returns `Session is not running`.

This needs direct reproduction and the smallest correct fix, with a regression test. Do not introduce a new registry service or protocol merely to address it. Tier 2 daemon behavior and the browser harness's WebSocket output assertions passed; the harness deliberately did not treat that read endpoint as proof of PTY output.

## Next-session resume sequence

1. Start from the repository root and inspect the branch/tree:

   ```powershell
   Set-Location "C:\my-projects\stoa"
   git status --short --branch
   git log --oneline -10
   ```

2. Read the final checkpoint section below for documentation/audit changes collected after the unit run.
3. Apply any remaining safe orphan deletions from the audit as small, separately committed slices. Do not delete `lib/summarize.ts` blindly; retained output search may still use its transcript parsing.
4. Reproduce and fix the Tier 1 PTY registry issue, then run focused backend/read-route tests.
5. Run all final gates from uppercase `C:\my-projects\stoa`:

   ```powershell
   npm run typecheck
   npm run lint
   npm test
   npm run build
   npm run test:e2e
   node scripts/guard-surfaces.mjs
   npx prettier --check .
   ```

6. Deploy locally with isolated `STOA_HOME`, `DB_PATH`, home directories, and PTY endpoint, following the isolation pattern in `playwright.config.ts`. Test the actual app and record the URL and exact results. Do not use or delete the developer's historical `stoa.db`.
7. Review the npm audit findings without weakening dependency overrides or hiding unresolved vulnerabilities.
8. Complete one independent read-only correctness/security/cross-platform/simplicity review. Fix only concrete blocker/major findings; avoid review churn.
9. Keep documentation accurate and commit each completed slice. Do not push without explicit user approval.

## Windows/test cautions

- Always run Vitest with uppercase `C:\my-projects\stoa` as cwd. Lowercase path casing can create duplicate module instances and zero-test/current-suite failures.
- Never run real agent binaries in unit tests; use injected fakes. Real PTY tests belong to the serialized PTY project.
- Playwright uses isolated temporary state and port 3187 by default (`STOA_E2E_PORT` can override it). It must not reuse a developer server or database.
- Worktree tests require real temporary Git repositories and must preserve canary files on every refused deletion.
- Do not clean temporary directories with broad prefix sweeps. Remove only exact paths owned by the test/run.

## Documentation status and remaining corrections

The documentation pass updated `README.md`, `AGENTS.md`, `SECURITY.md`, `.env.example`, `docs/product.md`, `docs/architecture.md`, `docs/api.md`, `docs/setup/README.md`, and `components/StoaGuide.tsx`. These edits reconcile the clean database, scope-less admin tokens, retained routes, task queue behavior, session creation/spawn boundaries, external worktree attach, fail-closed removal, and six-destination navigation with current source.

Documentation is **not fully complete**:

- `docs/acceptance.md` was not edited and still needs a detailed source-accuracy pass. Keep its boxes unchecked and do not add pass claims until the corresponding gates actually pass. Known stale examples include `session_deletions` vs `session_deletion_tombstones`, token scope remnants, task occurrence columns, session POST vs later spawn, external `owned=0` attach behavior, task pause wire-vs-database `nextRunAt`, discard restoring from the index, Files error codes, Worktrees under Settings & tools, and accessible-name/inert drawer browser selectors.
- One optional `docs/setup/README.md` development note was not added: local `npm test` retries the whole PTY project up to three times unconditionally, `npm run test:pty` runs once, and CI retries only recognized native-crash signatures. Docs-only CI skip patterns do not include `SECURITY.md` or `.env.example`.
- The documentation agent did not run gates. Central typecheck/lint/unit/PTY/build results in this file predate only the final documentation/text edits; the pre-commit typecheck was rerun when those edits were committed.

## Residual audit findings

The read-only residual audit completed. It made no edits. Its actionable findings remain for the next session:

### Live excluded behavior to remove first

- `app/api/git/check/route.ts` still imports `findGitReposUnder`, recursively scans non-repository directories, and returns `subRepos` for a multi-repo workspace. The retained client does not consume `subRepos`. Remove this branch while retaining ordinary single-repository checks.
- After that route change, `lib/repo-scan.ts` and `test/repo-scan.test.ts` have no remaining production consumer and can be deleted.

### Orphaned modules and dedicated tests

Repository-wide import searches found no production callers for these clusters:

- `lib/watchdog.ts` and `test/watchdog.test.ts`.
- `lib/auto-compact.ts` and `test/auto-compact.test.ts`.
- `lib/compact-memory.ts` and `test/compact-memory.test.ts`.
- `lib/workflows-view-state.ts`.
- `lib/telemetry/otel.ts` and `test/otel-genai-export.test.ts`.
- `lib/web-fetch.ts` and `test/web-fetch.test.ts`.
- `lib/process-tree.ts`, `lib/listening-ports.ts`, and their two dedicated tests.
- `lib/rate-limit-window.ts`, `lib/rate-limit-window-source.ts`, and `test/rate-limit-window.test.ts`.
- `lib/transcript-cache.ts`, `lib/context-window.ts`, `lib/sqlite-time.ts`, and their dedicated tests.
- `components/nav/fleet-nav.tsx`; remove only its empty-nav assertions from `test/lean-shell-contract.test.ts` and `test/nav-reachability.test.ts`, preserving the other navigation tests.

Verify imports again before deletion, then commit these as one or a few small orphan-removal slices and rerun focused tests.

### Retained code to prune, not delete wholesale

- Keep `lib/summarize.ts`: `lib/output-search.ts` uses `extractTranscriptEntries`. Prune unused `parseClaudeTranscript`, `lastAssistantText`, `buildSummaryPrompt`, and, after compaction removal, `sanitizeDigest`; retain extraction coverage in `test/summarize.test.ts`.
- Remove unused `DevServerSkeleton` from `components/ui/skeleton.tsx`.
- Remove unread `verifyStatus`, `verifyRanAt`, and `verifyOutput` fields from `components/views/types.ts`.
- Remove ignored multi-repo compatibility props from `components/GitDrawer/index.tsx`.
- Remove dead `isWorkspace` behavior from `components/NewSessionDialog/worktree-validation.ts` and its dedicated workspace assertions, preserving normal worktree validation tests.
- `SessionBackend.getPid` has no production caller in `lib/session-backend/types.ts`, `pty-backend.ts`, or `tmux-backend.ts`; remove only after checking lower-level PID operations independently.
- Clean stale readiness/cost/orchestration comments in `app/api/backend/route.ts`, `lib/claude-transcript.ts`, `app/api/output-search/route.ts`, `lib/banner.ts`, `lib/session-attention.ts`, `components/FileExplorer/FileExplorer.tsx`, and `lib/markdown-block.ts`.

The audit found no other live excluded orchestration product behavior. Keep `components/FleetBar/FleetBar.tsx`: despite its historical name, it is only the retained session-attention bar. Durable Tasks' `dispatching` occurrence state and local scheduler worker loop are retained task mechanics, not the removed Dispatch product.

## Final checkpoint section

The code/test handover checkpoint is `ca0bd83f`, followed by the documentation and handover commits recorded in `git log`. The full unit suite is green. The residual audit findings above are intentionally left unapplied so this session can pause at a clean, committed boundary rather than beginning another deletion sweep.

No local deployment, successful final central browser run, independent final review, or claim of overall completion is implied by this handover.
