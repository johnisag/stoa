---
title: "Projects, worktrees, and focused Git"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-GIT-001
covers:
  - lib/projects.ts
  - lib/worktrees.ts
  - lib/git.ts
  - lib/git-status.ts
  - lib/git-history.ts
  - lib/session-service.ts
  - app/api/projects/
  - app/api/worktrees/
  - app/api/git/
  - components/Worktrees/
  - data/worktrees/
depends_on:
  - kb/specs/terminal-sessions.md
  - kb/specs/data-auth.md
---

# Folder grouping and checkout isolation

[Project grouping](../../lib/projects.ts) uses canonical path containment and deepest containing folder semantics. Filing, re-filing, or deleting a project must not rewrite a session's requested working directory or delete source folders; the user-facing invariant is documented in [docs/product.md](../../docs/product.md).

## Worktree lifecycle

[Worktree operations](../../lib/worktrees.ts) and [session creation](../../lib/session-service.ts) validate repository identity, live Git registration, ownership, and session references. Creation or attachment fails closed rather than silently running in the source checkout. Removal is limited to Stoa-owned worktrees (`owned = 1` record and canonical path inside Stoa's worktrees root): non-owned worktrees (`owned = 0`) show no Remove control in the [Worktrees dialog](../../components/Worktrees/WorktreesButton.tsx) and refuse API removal. Exact confirmation (`confirm: true` and `confirmation` strictly equal to the request `path` string), cleanliness (no dirty, staged, untracked, or ignored files), and merge proof (branch HEAD is an ancestor via `merge-base --is-ancestor` of a local or `origin` default/`main`/`master` base ref other than its own — squash-only branches do not pass) are required and never bypassed by session cleanup; session/project deletion never implicitly reclaims a worktree. Bare API removal refuses session-referenced worktrees (`409`) unless `deleteSessions: true` is passed: the dialog (listing via [worktree queries](../../data/worktrees/queries.ts)) sends `deleteSessions` true only for worktrees with referencing sessions (`false` for unused ones) after a confirmation that names every referencing session and warns that they will be permanently deleted and their terminals stopped.

With `deleteSessions: true` and at least one referencing session, `precheckWorktreeRemoval` runs the read-only `assertRemovableWorktree` safety prechecks (without the session-occupancy refusal) before any session is claimed, stopped, or deleted (with zero referencing sessions it goes straight to `deleteWorktree`). Only after prechecks pass are referencing sessions processed sequentially one at a time through [session deletion](../../lib/session-deletion.ts): `claimSessionDeletion` commits tombstones first (FK blockers refuse before any stop), `getSessionBackend().kill` stops the terminal (failure keeps the session row with tombstone fencing for safe retry), then `commitSessionDeletion` deletes only the session row and `clearQueue` drops its queued prompts. Only after all referencing sessions are gone does `deleteWorktree` revalidate safety and zero remaining session references before non-force `git worktree remove --`, then best-effort `git worktree prune` and deleting the `worktrees` DB row — never `--force` or recursive delete, and never removing or modifying source checkouts. Independent read-only precheck queries run concurrently in waves (git-dir/common-dir resolution, then sequential live registration/lock/main-checkout/server-cwd checks, then concurrent status/link-walk/HEAD-branch/default-branch queries, then concurrent base-ref `rev-parse`) while refusals are still reported in original validation order with unchanged status codes and messages; the read-only `merge-base --is-ancestor` loop then runs sequentially in base-ref order (exit `0` stops as merged, exit `1` tries the next base, any other exit refuses immediately) inside `assertRemovableWorktree`, so it runs during prechecks too, and only the mutating steps run sequentially afterward. Non-force `git branch -d --` runs only after worktree and DB-row removal, only when `deleteBranch` is truthy and the branch starts with `feature/` (`deleteBranch` defaults to `true` on `DELETE /api/worktrees` and checked in the dialog, though direct `deleteWorktree` calls default it to `false`); non-`feature/` branches are never deleted, and a failed branch delete after removal still succeeds with `branchDeleted: false` and a `warning`. Failures during session cleanup or later worktree removal report honestly how many sessions were already deleted and that the worktree directory was kept. Read-only worktree prechecks never spawn an agent CLI; only the subsequent shared session-deletion stop step touches backend processes.

## Focused Git

[Structured Git execution](../../lib/git.ts), [porcelain status parsing](../../lib/git-status.ts), and [history helpers](../../lib/git-history.ts) operate on one checkout. Worktree index, HEAD, branch, diff, stage/discard/commit, and history must not leak state from the base checkout (base-checkout drift is reported separately as informational counts/path only). User-controlled refs and pathspecs are data, with option-shaped refs rejected, `--` before pathspecs, and no shell-string execution; discard requires explicit confirmation.

Detailed removal refusal rules and endpoint fields live in the [API reference](../../docs/api.md); acceptance canary scenarios and their verified-versus-partial coverage status are tracked in [docs/acceptance.md](../../docs/acceptance.md).
