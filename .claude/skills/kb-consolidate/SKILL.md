---
name: kb-consolidate
description: "Fold new knowledge into the KB: route it to a typed source, rebuild the indexes, verify."
---

# KB consolidation

Typed sources → generated indexes (`kb/_gen/`, built, never committed) → gates.
Consolidation updates **sources**.

**When:** before you finish any task that made a decision, changed the project's status or
changed what a doc describes. The Stop hook names failed gates and docs whose covered code
changed, and the nightshift (`kb-nightshift` skill) repairs those two overnight. Neither can
see a decision nobody wrote down.

Three steps:

## 1. Route the knowledge to its typed source

| What happened                                                   | Where it goes                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project status changed                                          | `node tools/kb/bin/kb.mjs status add "<headline>"` → dated note in `kb/status/` (append-only; title a note as the state of the project when a summary is needed)    |
| A decision was made                                             | New file `kb/decisions/YYYY-MM-DD-<slug>.md` (`type: decision`, `status: accepted`)                                                                                 |
| Requirements/spec changed                                       | Edit the spec (`type: spec`, with `status`, `created`, `updated`), bump `updated:`, keep `covers:` pointing at the code it governs                                  |
| A working session ended                                         | Note `kb/sessions/YYYY-MM-DD-<slug>.md` (`type: session`, with `created` and `source`, what the session worked from; `agent_handoff: true` for deliberate handoffs) |
| A concept gained a canonical home                               | Entry in `kb/_meta/concepts.yaml`                                                                                                                                   |
| A doc replaced another                                          | `supersedes:` on the new doc; `superseded_by:` + `status: superseded` on the old                                                                                    |
| Material arrived from outside (course notebook, paper, article) | Follow the `kb-ingest` skill                                                                                                                                        |

Before writing, look for the existing home: `node tools/kb/bin/kb.mjs find <words>`.

## 2. Rebuild

```
node tools/kb/bin/kb.mjs gen
```

## 3. Verify

```
node tools/kb/bin/kb.mjs check
```

`check --since <ref>` additionally warns when code a doc `covers`, or a doc it `depends_on`, changed without it.

## Never do

- Edit anything under `kb/_gen/` — rebuilt by `gen`, ignored by git.
- Paste doc content into agent context — point at paths instead.
- Rewrite history in `kb/status/` — it is append-only.
