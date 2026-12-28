---
name: kb-status
description: 'Record project status the KB-V5 way: dated append-only notes — the newest notes ARE the status.'
---

# Recording status

## Add a note

```
KB_COMMAND status add "Prod cutover moved to July 10" [--body "<detail>"]
```

Writes `KB_DOCS_ROOT/status/YYYY-MM-DD-<slug>.md` (`type: status-update`). Then `KB_COMMAND gen`
rebuilds `KB_DOCS_ROOT/_gen/status-index.md`, newest first.

## When a summary is needed

Write a note titled as the state of the project ("Project state: <one-line summary>"): where we are,
what is next, what is blocked. It becomes the newest note, which the SessionStart hook lists
first at session start. There is no separate snapshot to maintain — a shared hand-edited summary grows into
a log (the KB-V2 lesson).

## Do NOT

- Rewrite or delete an old note — append a new one.
- Record a session log as a status note — sessions go in `KB_DOCS_ROOT/sessions/`.
- Edit `KB_DOCS_ROOT/_gen/status-index.md` — it is generated.
