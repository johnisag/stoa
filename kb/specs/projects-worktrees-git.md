---
title: "Projects, worktrees, and focused Git"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-28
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
---

# Folder grouping and checkout isolation

[Project grouping](../../lib/projects.ts) uses canonical path containment and deepest containing folder semantics. Filing, re-filing, or deleting a project must not rewrite a session's requested working directory or delete source folders; the user-facing invariant is documented in [docs/product.md](../../docs/product.md).

## Worktree lifecycle

[Worktree operations](../../lib/worktrees.ts) and [session creation](../../lib/session-service.ts) validate repository identity, live Git registration, ownership, and session references. Creation or attachment fails closed rather than silently running in the source checkout. Explicit removal requires Stoa ownership, exact confirmation, no session reference, cleanliness, and merge proof; session/project deletion does not implicitly reclaim a worktree. Independent read-only precheck queries (git-dir/common-dir resolution, status, link walk, HEAD/branch checks, and base-ref resolution) run concurrently, while refusals are still reported in the original validation order with unchanged status codes and messages, and mutating steps (`merge-base` proof, `worktree remove`) stay sequential after them.

## Focused Git

[Structured Git execution](../../lib/git.ts), [porcelain status parsing](../../lib/git-status.ts), and [history helpers](../../lib/git-history.ts) operate on one checkout. Worktree index, HEAD, branch, diff, stage/discard/commit, and history must not leak state from the base checkout. User-controlled refs and pathspecs are data, with option-shaped refs rejected and no shell-string execution.

Detailed removal refusal rules and endpoint fields live in the [API reference](../../docs/api.md); executable canaries are inventoried in [docs/acceptance.md](../../docs/acceptance.md).
