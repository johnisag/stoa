---
title: "Contained Files and deterministic Search"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-FILES-001
covers:
  - lib/files.ts
  - lib/code-search.ts
  - lib/session-search.ts
  - lib/api-security.ts
  - app/api/files/
  - app/api/code-search/
  - components/FileExplorer/
  - components/views/SearchView/
  - components/CodeSearch/path-containment.ts
---

# Files and Search

[Directory listing](../../lib/files.ts) is lazy by default and bounded during recursive filename search. It avoids traversing directory links and keeps dependency/VCS exclusions narrow so dotfiles and build artifacts remain visible. [File content routes](../../app/api/files/content/route.ts) report binary/oversize content honestly and permit only contained UTF-8 text reads and writes.

## Containment and uploads

[API security](../../lib/api-security.ts) derives allowed roots from projects, sessions, and worktrees, checks canonical realpaths, and fences Stoa authority storage even beneath broad roots. New-file writes validate their nearest existing ancestor; image uploads use a MIME allowlist, decoded-size cap, and exclusive temporary-file creation through [upload-temp](../../app/api/files/upload-temp/route.ts).

## Deterministic search

[Code search](../../lib/code-search.ts) invokes bundled ripgrep with structured argv, no shell, bounded results/context, and `--` before the query. It does not follow links, classifies rejected patterns instead of presenting them as empty results, and filters returned paths to the selected root. The [Search view](../../components/views/SearchView/SearchView.tsx) also provides filename and local entity (`sessions`, `projects`, `tasks`) scopes via local string matching ([session, project, and task search](../../lib/session-search.ts)), keeps opened result paths contained to the selected root via [path containment](../../components/CodeSearch/path-containment.ts), and is not a model chat.

Endpoint fields and error codes are canonical in [docs/api.md](../../docs/api.md), with containment canaries in [docs/acceptance.md](../../docs/acceptance.md).
