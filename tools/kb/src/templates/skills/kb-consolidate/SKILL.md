---
name: kb-consolidate
description: 'Fold new knowledge into the KB: route it to a typed source, rebuild the indexes, verify.'
---

# KB consolidation

Typed sources → generated indexes (`KB_DOCS_ROOT/_gen/`, built, never committed) → gates.
Consolidation updates **sources**.

**When:** before you finish any task that made a decision, changed the project's status or
changed what a doc describes. The Stop hook names failed gates and docs whose covered code
changed, and the nightshift (`kb-nightshift` skill) repairs those two overnight. Neither can
see a decision nobody wrote down.

Three steps:

## 1. Route the knowledge to its typed source

| What happened | Where it goes |
| --- | --- |
| Project status changed | `KB_COMMAND status add "<headline>"` → dated note in `KB_DOCS_ROOT/status/` (append-only; title a note as the state of the project when a summary is needed) |
| A decision was made | New file `KB_DOCS_ROOT/decisions/YYYY-MM-DD-<slug>.md` (`type: decision`, `status: accepted`) |
| Requirements/spec changed | Edit the spec (`type: spec`, with `status`, `created`, `updated`), bump `updated:`, keep `covers:` pointing at the code it governs |
| A working session ended | Note `KB_DOCS_ROOT/sessions/YYYY-MM-DD-<slug>.md` (`type: session`, with `created` and `source`, what the session worked from; `agent_handoff: true` for deliberate handoffs) |
| A concept gained a canonical home | Entry in `KB_DOCS_ROOT/_meta/concepts.yaml` |
| A doc replaced another | `supersedes:` on the new doc; `superseded_by:` + `status: superseded` on the old |
| Material arrived from outside (course notebook, paper, article) | Follow the `kb-ingest` skill |

Before writing, look for the existing home: `KB_COMMAND find <words>`.

## 2. Rebuild

```
KB_COMMAND gen
```

## 3. Verify

```
KB_COMMAND check
```

`check --since <ref>` additionally warns when code a doc `covers`, or a doc it `depends_on`, changed without it.

## Never do

- Edit anything under `KB_DOCS_ROOT/_gen/` — rebuilt by `gen`, ignored by git.
- Paste doc content into agent context — point at paths instead.
- Rewrite history in `KB_DOCS_ROOT/status/` — it is append-only.
