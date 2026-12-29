---
title: "Keep the clean-slate rewrite small and explicit"
type: decision
status: accepted
id: DEC-SCOPE-001
decision: "Use one native Node runtime, a session list plus five navigation destinations, a fresh seven-table database, and admin-only credentials; do not carry legacy compatibility forward."
covers:
  - AGENTS.md
  - lib/db/schema.ts
  - components/nav/primary-nav.tsx
  - lib/auth.ts
---

# Clean-slate product and runtime scope

## Context

The rewrite needs a maintainable cockpit rather than a collection of dormant orchestration surfaces and compatibility readers. The repository-level invariants are recorded in [AGENTS.md](../../AGENTS.md).

## Options considered

1. Preserve legacy schemas, route aliases, and retired orchestration features behind adapters.
2. Build a separate service for every concern and multiple credential roles.
3. Keep one native cross-platform server and a deliberately small product/data contract.

## Decision

Choose option 3. The primary navigation is defined by [PRIMARY_NAV_ITEMS](../../components/nav/primary-nav.tsx) (Projects, Tasks, Search, Files, Git, with sessions opened from the sidebar session list); fresh persistence is defined by the seven-table [clean schema](../../lib/db/schema.ts); credentials resolve to the single admin scope in [auth.ts](../../lib/auth.ts). No historical `stoa.db` importer, schema migration chain, route/action aliases, or retired multi-agent supervision surfaces are part of the product.

## Consequences

Features outside this boundary require an explicit product decision, not accidental resurrection of old files. The current runtime baseline is Node 25+. Schema, routes, UI, tests, and living documentation change together, and local commits verify only related unit tests through [test-related](../../scripts/test-related.mjs) (`npm run test:related`). Detailed current behavior belongs in [docs/product.md](../../docs/product.md), [docs/architecture.md](../../docs/architecture.md), and [docs/api.md](../../docs/api.md); verification status belongs in [docs/acceptance.md](../../docs/acceptance.md).
