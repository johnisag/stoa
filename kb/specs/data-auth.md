---
title: "Clean persistence and authentication"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-DATA-AUTH-001
covers:
  - lib/db/
  - lib/auth.ts
  - lib/tokens.ts
  - lib/api-security.ts
  - lib/server-http.ts
  - app/api/tokens/
  - app/api/whoami/
depends_on:
  - kb/decisions/2026-12-27-clean-slate-scope.md
---

# Clean database and admin-only authentication

The [database entry point](../../lib/db/index.ts) resolves `DB_PATH` or `$STOA_HOME/stoa-clean.db`. [Schema creation](../../lib/db/schema.ts) defines `user_version = 1` and exactly seven tables, refuses non-clean files instead of migrating them, and never imports historical `stoa.db` state.

## Persistence invariants

Projects, worktrees, sessions, tasks, occurrences, device tokens, and deletion tombstones have distinct tables. Task-created session approval restrictions and deletion fences are enforced in SQLite as well as TypeScript; the authoritative DDL is [lib/db/schema.ts](../../lib/db/schema.ts) together with [the tombstone schema](../../lib/db/session-deletion-claim-schema.ts). Browser layout and theme preferences are deliberately outside this schema.

## Credential boundaries

[Token creation](../../lib/tokens.ts) returns plaintext once and stores only a SHA-256 hash in `auth_tokens`; [token routes](../../app/api/tokens/route.ts) do not accept a scope field. [Authentication decisions](../../lib/auth.ts) have one scope, `admin`, with explicit loopback/Tailscale trust rules (`STOA_REQUIRE_AUTH=1` and `STOA_TRUST_TAILSCALE=1`), cookie bootstrap, and WebSocket Origin checks that stay enforced even for trusted loopback or `STOA_AUTH=off` callers; the [server HTTP and upgrade gates](../../lib/server-http.ts) wire the `HttpOnly` cookie bootstrap redirect, server-injected scope header, and upgrade Origin/token checks. [API security helpers](../../lib/api-security.ts) provide the admin guard and canonical path fences used by content-bearing routes.

The long-form contract is [Authentication and token boundaries](../../docs/architecture.md) plus the [API reference](../../docs/api.md).
