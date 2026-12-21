# Session Coordination API

**Status:** Current.
**Last verified:** 2026-12-21 against `ae514ad`.

These HTTP primitives let external scripts, CI systems, and agents inspect or steer a
running Stoa session. They use the same access control as the other session routes.
For contributor architecture and the broader MCP surface, see [AGENTS.md](../AGENTS.md).

## POST `/api/sessions/[id]/read`

Read a session's rendered screen without sending input.

Request body:

```json
{
  "maxLines": 50
}
```

`maxLines` is optional and limits the response to the last N lines.

Response (`200`):

```json
{
  "content": "the rendered terminal output...",
  "lastLine": "user@host:~/project$ ",
  "status": "idle"
}
```

Errors:

- `400` — session is not running;
- `403` — session access denied;
- `404` — session not found.

## POST `/api/sessions/[id]/wait`

Wait for a session to reach a target status. Stoa polls the rendered-screen status
detector until the target is reached or the timeout expires.

Request body:

```json
{
  "target": "waiting",
  "timeoutMs": 120000,
  "pollIntervalMs": 1000
}
```

- `target` is required: `running`, `waiting`, `idle`, `error`, or `dead`.
- `timeoutMs` is optional: default 120000 (2 minutes), maximum 300000 (5 minutes).
- `pollIntervalMs` is optional: default 1000, minimum 250.

Response (`200`):

```json
{
  "status": "waiting",
  "matched": true,
  "elapsedMs": 3420,
  "lastLine": "[Y/n]"
}
```

`matched` reports whether the target was reached before timeout.

## POST `/api/sessions/[id]/send-keys`

Send text input to a session. Use `wait` and `read` to inspect the rendered prompt
before sending input; never send blind unattended confirmations.

```json
{
  "text": "y",
  "pressEnter": true
}
```

## Prompt-then-wait example

```bash
curl -X POST http://localhost:3011/api/sessions/sess_abc/wait \
  -H "Content-Type: application/json" \
  -d '{"target": "waiting", "timeoutMs": 60000}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/read \
  -H "Content-Type: application/json" \
  -d '{"maxLines": 10}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/send-keys \
  -H "Content-Type: application/json" \
  -d '{"text": "y", "pressEnter": true}'

curl -X POST http://localhost:3011/api/sessions/sess_abc/wait \
  -H "Content-Type: application/json" \
  -d '{"target": "idle", "timeoutMs": 120000}'
```

When Stoa authentication is enabled, send the access token using the same
authentication mechanism as every other API request. Loopback trust and tunnel
security are covered in the [setup guide](setup/README.md).

## Security and limits

All operations pass through `genericSessionRouteAccess`. Inaccessible or unknown
sessions are rejected before any backend operation. The `wait` timeout is capped at
five minutes to bound held requests.

Reading a rendered screen is not proof that a command succeeded. Automation must
validate the actual result and fail closed on ambiguous prompts. In particular, a
single affirmative keystroke may authorize a dangerous action; unattended input
requires an explicit structural safety policy, not a phrase denylist.

## Server-side library

The underlying functions live in `lib/agent-coordination.ts` and are for server-side
callers only:

```typescript
import {
  promptSession,
  readSession,
  waitForSessionStatus,
} from "@/lib/agent-coordination";

const result = await readSession("sess_abc", 50);

const wait = await waitForSessionStatus("sess_abc", "waiting", {
  timeoutMs: 60000,
  pollIntervalMs: 1000,
});

const prompt = await promptSession("sess_abc", "Fix the bug", {
  pressEnter: true,
  waitFor: "idle",
  timeoutMs: 120000,
});
```
