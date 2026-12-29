# Stoa API Reference

Stoa serves HTTP under `/api` and WebSockets under `/ws` from one origin:
`http://127.0.0.1:3011` by default (`-p` or `PORT` overrides). Paths below are
relative to that origin. All access is administrative and intended for trusted
machines or private tailnets — do not expose Stoa to a public network.

## Authentication and scopes

Token auth is on by default. The server token comes from `STOA_TOKEN` or the
auto-generated `$STOA_HOME/token` file (default `~/.stoa/token`, mode `0600` on
POSIX). `STOA_AUTH=off` disables token checks; never use it on a network.

- **Trust policy:** loopback connections are trusted without a token unless
  `STOA_REQUIRE_AUTH=1`. `STOA_TRUST_TAILSCALE=1` opts into trusting Tailscale
  IPv4 CGNAT (`100.64.0.0/10`, including `::ffff:` mapped form) and IPv6 ULA
  (`fd7a:115c:a1e0::/48`) peers. Trusted peers bypass token checks even if they
  send an invalid token.
- **Presenting a token:** any one of (checked Bearer, then cookie, then query):
  - `Authorization: Bearer <token>` (master token or admin device token);
  - Cookie `stoa_token` (same value, URI-encoded in the cookie);
  - `?token=<token>` in the URL query (first value only). On HTTP, a valid
    `?token=` sets the `HttpOnly` cookie and returns `302` to a safe local path
    without `token` in the query (remaining query params preserved). On
    WebSocket upgrades it authenticates the upgrade directly with no redirect.
- **Cookie:** `stoa_token=<encodeURIComponent(token)>; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
  (plus `Secure` when `X-Forwarded-Proto` is `https`).
- **Scope:** every authenticated credential and every trusted connection
  resolves to the single `admin` scope (`auth_tokens` has no `scope` column).
  `server.ts` deletes any client `x-stoa-scope` header and sets it to `"admin"`
  on every admitted HTTP request; handlers guarded by `requireAdmin` check that
  header and return `403 { "error": "admin token required" }` when it is not
  `"admin"`. Failed HTTP or WebSocket token auth returns `401`. Routes that do
  not call `requireAdmin` in-route are still gated by `server.ts`'s auth check.
- **WebSocket Origin check:** upgrades allow either no `Origin` header
  (non-browser clients) or an `Origin` matching the request `Host` or an entry
  in `STOA_ALLOWED_ORIGINS` (comma-separated). Disallowed origins get `401` even
  on trusted loopback.

### Device tokens (admin-only)

Named, revocable admin tokens. Only the SHA-256 hash is stored; the plaintext
secret is returned once on creation. Revocation is live on the next request.

| Endpoint                  | Body       | Response                                                           |
| ------------------------- | ---------- | ------------------------------------------------------------------ |
| `GET /api/tokens`         | —          | `{ tokens: [{ id, name, created_at, last_used_at, revoked_at }] }` |
| `POST /api/tokens`        | `{ name }` | `201 { id, token, name }`                                          |
| `DELETE /api/tokens/[id]` | —          | `{ revoked: boolean }`                                             |

- `name` is trimmed, whitespace-collapsed, and at most 64 characters (`400` if
  missing, non-string, empty, or over 64). `POST` takes **no `scope` field** —
  passing `scope` at all (even `"admin"`) fails with `400`. Every device token
  authenticates with `admin` scope.
- `DELETE` is idempotent: `revoked` is `false` for unknown or already-revoked ids.

## Cross-cutting expectations

### Errors

Error bodies are `{ "error": "<message>" }` with optional `code` and structured
fields. Malformed JSON bodies fail with `400`.

| Status | Meaning                                                                                            |
| ------ | -------------------------------------------------------------------------------------------------- |
| `400`  | Invalid JSON, missing field, malformed path/ref, NUL byte, failed parameter validation             |
| `401`  | Missing or invalid token (or disallowed WebSocket Origin)                                          |
| `403`  | Admin check failed or path outside the allowed sandbox roots                                       |
| `404`  | Unknown resource (session, project, task, commit, settings file) or unavailable task target        |
| `409`  | State conflict: revision mismatch, overlap, worktree in use or dirty, session deletion/launch race |
| `413`  | Payload above the route's size cap                                                                 |
| `422`  | Task definition, action, or schedule validation failure                                            |
| `500`  | External command exited non-zero or internal operation failed                                      |
| `503`  | Session backend unavailable or could not stop a process cleanly                                    |

Task routes use machine-readable `code` values where applicable:
`INVALID_SCHEDULE` (`422` from service `fieldError`, though default-constructed
`ScheduleValidationError` without a code omits `code`), `TARGET_UNAVAILABLE`
(`404`), `REVISION_CONFLICT` (`409`, with `current: { version, updatedAt }`), and
`OVERLAP_CONFLICT` (`409`, with `activeOccurrenceId`). Some task action-kind or
field errors surface `404` with no `code` (e.g. `GET /api/tasks/[id]` unknown id
returns `404 { "error": "not found" }`).

### Structured argv and command failures

External programs (`git`, bundled ripgrep, agent CLIs) run with `execFile`/
`execFileSync`/`spawn` argv arrays and `shell: false`, with bounded timeouts and
output buffers — never shell strings with pipes or redirections. Callers pass
raw argument strings, not shell-quoted text. Routes place `--` option
terminators before user-controlled pathspecs, queries, and revisions where the
tool supports them, reject option-shaped refs (leading `-`) that cannot be
disambiguated, and reject NUL bytes in paths and arguments. Non-zero exits
return error responses; routes never report success after a failed child
command. Secrets and API keys never appear in argv, logs, or error summaries.

### Path containment and allowed roots

Filesystem and Git routes expand `~` and check **canonical realpaths** (following
symlinks and Windows junctions) against the server's allowed roots by path-segment
boundary, never raw string-prefix match. Allowed roots are the directories of
registered projects (`projects.directory`), ordinary sessions' `working_directory`
values, and recorded worktree paths (`worktrees.path`).

- `..` traversal, sibling-prefix tricks (`workspace` vs `workspace-sibling`),
  and symlink/junction escapes outside allowed roots are refused (`403`).
- A requested cwd or read path must exist and resolve inside an allowed root.
- New-file write targets are authorized through their nearest existing
  canonical ancestor so links cannot redirect the write outside a root.
- Stoa's authority storage (SQLite database and sidecars, master token file,
  and the Stoa state tree outside its worktrees) is refused even when it sits
  inside a broad allowed root.

### Destructive confirmation

- **Worktree removal** (`DELETE /api/worktrees`) requires `confirm: true` and
  `confirmation` exactly equal to the sent `path` string, an `owned = 1` row, and
  zero referencing sessions, and never force-deletes or removes a source
  checkout. Optional branch deletion (`deleteBranch` defaults to `true` on this
  route) only tries non-force `git branch -d` on merged `feature/` branches.
- **Git discard** (`POST /api/git/discard`) is a single-file operation only:
  `confirm` must be the literal `true` — an omitted `confirm`, `false`, `"true"`,
  `1`, or `null` is `400` and discards nothing (the gate fails closed, so leaving
  the field out is never authorization). Discarding unstaged work cannot be
  undone (tracked files are restored from the index via `git checkout -- <file>`).
- **Task deletion** (`DELETE /api/tasks/[id]`) permanently deletes the task and
  all of its occurrence history. Pause a task instead to stop future runs while
  keeping the task and history.

## Projects and working-directory invariants

A project is a folder used for grouping (`Project` row: `id`, `name`,
`directory`, `created_at`, `updated_at`). A session with `project_id: null` is
unfiled — there is no placeholder project.

- **Grouping never changes cwd.** A session's `working_directory` is the exact
  requested canonical directory (or its validated worktree path), never silently
  rewritten to the project root.
- **Automatic project choice:** when `POST /api/sessions` omits `projectId` (or
  sends `null`), Stoa files an eligible agent session under the deepest
  containing registered project (by path segment boundaries) or registers its
  existing folder. Plain `shell` sessions, nonexistent paths, home/volume/UNC
  roots, Stoa state directories, and existing-worktree attaches are not
  auto-registered and stay unfiled when unscoped.
- **Explicit project:** a non-null `projectId` must name an existing project and
  confines the session's `working_directory` inside that project's canonical
  root (`403` on escape, `400` for an unknown project id).

## Projects endpoints

| Endpoint                    | Body                    | Result                                                                                                                 |
| --------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects`         | —                       | `{ projects }`                                                                                                         |
| `POST /api/projects`        | `{ name, directory }`   | `201 { project }`; `name` non-blank, `directory` an existing directory (`400` otherwise)                               |
| `GET /api/projects/[id]`    | —                       | `{ project }`; `404` unknown                                                                                           |
| `PATCH /api/projects/[id]`  | `{ name?, directory? }` | `{ project }`; non-blank `name`, existing `directory`; never rewrites session cwds; `404` unknown                      |
| `DELETE /api/projects/[id]` | —                       | `{ success: true }`; removes grouping only — sessions become unfiled and folders/worktrees stay on disk; `404` unknown |

## Worktrees

Worktree-backed sessions run on their own branch in their own Git worktree with
the worktree as cwd. Worktree creation and attach **fail closed**: if branch/base
resolution, Git worktree creation, ownership validation, or session binding
fails, session creation fails and cleans up partial owned state where safe — it
never falls back to the source checkout.

Creating a fresh worktree or attaching to an existing one happens through
`POST /api/sessions`:

- **Create:** `useWorktree: true` with required non-blank `featureName` (`400`
  if missing) and optional `baseBranch` (default `"main"`, must not start with
  `-` or contain NUL). Stoa creates a worktree on a `feature/<slug>` branch under
  `~/.stoa/worktrees` (anchored to OS home, not custom `STOA_HOME`), records a
  `worktrees` row with `owned = 1`, and sets session cwd to that worktree path.
  `createWorktree` removes partial worktree state via non-force
  `git worktree remove` if its own `git worktree add` or `worktrees` row insert
  fails; any worktree failure fails `POST /api/sessions` with `400`/`403` and
  never falls back to the source checkout.
- **Attach:** `existingWorktreePath` (also sets `useWorktree`) names a canonically
  registered linked worktree belonging to the same main repository as the
  project named by `projectId` (or `workingDirectory` if `projectId` omitted).
  External worktrees are allowed **anywhere on disk** (not restricted to Stoa's
  worktrees root); the main checkout is rejected (`400`). Path must exist on
  disk, be live in `git worktree list --porcelain`, and share the repository's
  `getMainRepoPath` (`403` on wrong repo or unregistered path). Client branch
  metadata is ignored; Git's registered branch is authoritative. The `worktrees`
  row is upserted with `owned = 0` on new rows (`MAX(owned)` never downgrades an
  existing `owned = 1` row) and must not already be referenced by any session
  (`worktree_id` or normalized `worktree_path`/`working_directory` → `409`).
  Attach never auto-registers a project and never falls back to the source
  directory. Note `POST /api/sessions` never starts a process itself: process
  launch happens later via tmux `/launch` or PTY WebSocket `attach` with `spawn`.

### `/api/worktrees`

- **`GET /api/worktrees`** → `{ worktrees }`. Scans directory entries directly
  inside Stoa's managed worktrees directory (`~/.stoa/worktrees`) and returns
  enriched rows:
  `{ path, branch, projectId, projectName, attached, sessionId, sessionName, sessions, dirty, ahead, behind, owned }`. `sessions` lists every referencing session as `{ id, name }`; `sessionId`/`sessionName` remain the first entry for compatibility.
  `projectId` here is the main repository root path (or `""`) and `projectName`
  its basename, falling back to the worktrees-root directory entry name
  (`entry.name`) when `getMainRepoPath` cannot resolve a main repository;
  `owned` is a boolean (`true` only when backed by an
  `owned = 1` DB row); `attached` is true when any session references the
  worktree by `worktree_id`, `worktree_path`, `working_directory`, or
  `current_directory` (including subdirectories). `dirty` is an advisory
  staged/unstaged/untracked count check (removal separately checks ignored
  files). Sorted orphans (`attached: false`) first, then by project name and
  branch. An attached external worktree outside `~/.stoa/worktrees` has a
  `worktrees` DB row but is not listed here (it does appear in
  `POST /api/git/check`'s `worktrees` list).
- **`DELETE /api/worktrees`** — explicit removal of one Stoa-owned worktree. Body:
  `{ path, confirm: true, confirmation, deleteBranch?, deleteSessions? }`.
  - `path`: absolute path (required, no NUL); `confirm` must be literal `true`;
    `confirmation` must be a non-empty string strictly equal to the sent `path`
    string (`400` otherwise). `deleteBranch` is an optional boolean (`400` for
    non-boolean), default `true` on this route. `deleteSessions` is an optional boolean (`400` for non-boolean), default `false`.
  - Requires a Stoa-owned (`owned = 1`) `worktrees` record (`409` for unknown or
    `owned = 0` rows) and a Stoa-worktrees-root path (`isStoaWorktree` → `400`
    outside it). Refuses any worktree referenced by any session (`worktree_id`,
    `worktree_path`, `working_directory`, or `current_directory` including
    subdirectories) with `409` unless `deleteSessions: true`. With that explicit opt-in, the route runs the full read-only safety prechecks before touching any session, then permanently deletes all referencing sessions and stops their terminals through the shared tombstone/kill/commit flow, and reruns all prechecks plus the zero-reference fence before removing the worktree. Failures report how many sessions were already deleted and whether the worktree was kept.
  - Revalidates fail-closed before removal: real (non-symlink) root and target
    strictly inside `~/.stoa/worktrees` with exact canonical mapping; `.git`
    gitfile and linked-worktree gitdir/common-dir checks; DB `repository_path`
    common-dir match (`409` mismatch); single current non-bare, non-prunable,
    non-locked `git worktree list` entry (`409`), not main checkout, server cwd
    not inside target; `git status --porcelain=v1 -z --untracked-files=all --ignored`
    empty (`409` on dirty/untracked/ignored or status failure); no nested `.git`
    (other than root gitfile), broken/escaping/self-pointing symlinks, special
    non-file/non-dir entries, or >100,000 walk entries; non-detached branch HEAD
    on safe branch name with `rev-parse` SHA and at least one resolvable base
    commit (`main`/`master`/default branch refs and `origin/` refs) and HEAD
    proven ancestor of at least one base via `merge-base --is-ancestor`: exit `0`
    on any base proves merged, exit `1` on every base refuses `409`, and any
    other/uncertain exit or error code also refuses `409`. Refusals return `400`
    or `409`; unexpected errors return `500`.
  - Runs non-force `git worktree remove -- <canonicalPath>` (`409` and keeps
    worktree on failure), refuses if directory remains (`409`), runs best-effort
    `git worktree prune`, and deletes the DB `worktrees` row. If `deleteBranch`
    and branch starts with `feature/`, runs non-force `git branch -d -- <branch>`.
  - Response: `200 { success: true, branchDeleted, deletedSessionIds, warning? }` — if branch
    deletion fails after the worktree was removed, worktree removal still stands
    and response has `branchDeleted: false` plus `warning` (and the UI shows the
    warning). Session deletion never calls this endpoint.

## Sessions

Session records use snake_case columns (`lib/db/types.ts`), notably: `id`,
`name`, `agent_type`, `model`, `status`, `working_directory`,
`current_directory`, `project_id`, `worktree_id`, `worktree_path`,
`branch_name`, `parent_session_id`, `auto_approve` (`0`/`1` or boolean),
`approval_mode`, `settings_file`, `claude_session_id`, `created_at`,
`updated_at`. Persisted status values are `"idle" | "running" | "waiting" | "error" | "dead"`.
All ordinary session routes are for interactive agent and `shell` sessions.

Supported `agentType` values: the nine agent providers (`claude`, `codex`,
`hermes`, `kilo`, `kimi`, `prime`, `opencode`, `freehand`, `qwen`) and `shell`
for a plain interactive shell. Auto-approve is opt-in per interactive session
and only applies to providers with a verified bypass flag.

### Collection and item routes

- **`GET /api/sessions`** → `{ sessions, homeDir, isWindows }` (`sessions` is
  all session rows; `homeDir` and `isWindows` give clients platform path
  context).
- **`POST /api/sessions`** → `201 { session, initialPrompt? }` (creation
  semantics in `lib/session-service.ts`; persists DB row and optional Git
  worktree, **does not spawn a process** — process start happens via tmux
  `/launch` or PTY WebSocket `attach` with `spawn`).
  - Removed legacy fields `budgetUsd` or `playbookId` fail first with
    `400 { error, code: "REMOVED_FIELD", field }`.
  - Fields: `name?` (control-stripped, ≤200 chars, else default `Session N` or
    `featureName`), `workingDirectory?` (defaults to the explicit project's
    `directory` when `projectId` is given, else `"~"`), `projectId?` (see
    [folder rules](#projects-and-working-directory-invariants)), `agentType?`
    (default `"claude"`; unknown/non-string value → `400`), `model?`,
    `autoApprove?` (default `false`), `initialPrompt?` (string ≤100,000 chars;
    `400` on non-string, non-blank `shell` prompt, or over cap), `settingsFile?`
    (a settings file _name_ in the Claude config directory, e.g.
    `settings-kimi.json`, never an arbitrary path; `claude` only — non-Claude
    non-default `settingsFile` is `400`; empty/default name stores `null`, stored
    value on `session.settings_file` is the resolved file path), and worktree
    options (see [Worktrees](#worktrees)).
  - `model`: non-blank values must not start with `-` and must pass `isSafeModel`
    (`400` otherwise) and are resolved via `resolveModelForAgent` (static
    catalogs fall back to safe default for foreign tokens; free-text models pass
    through). Blank/omitted resolves to provider default (`null` if none).
    Providers with no launch model flag (`shell`, `opencode`) reject a non-blank
    `model` with `400` and store `null`.
  - `autoApprove`: only honored when the provider has a bypass flag
    (`approval_mode` becomes `"full-bypass"`); for `shell` or providers without
    a bypass flag it is stored as `auto_approve: 0`, `approval_mode: "prompt"`,
    never an error.
  - **Initial prompt delivery (interactive):** non-blank `initialPrompt` is
    composed (with worktree cwd guardrails for worktree sessions). For
    providers with `initialPromptFlag !== undefined` (`claude` positional,
    `codex` positional, `opencode --prompt`, `qwen --prompt-interactive`), the
    composed prompt is returned as `initialPrompt` in the `201` response for
    first launch only (reconnects omit it); for providers without one
    (`hermes`, `kilo`, `kimi`, `prime`, `freehand`), Stoa enqueues it immediately
    server-side via `enqueuePromptIdempotent(session.id, composed, session.id)`
    and omits `initialPrompt` so it is never delivered twice by this path.
  - An unfiled (`project_id: null`) non-worktree session's cwd must be an
    existing directory (`400` otherwise) and resolve by realpath under home or
    a registered project root (`403` outside them). Worktree failures return an
    error (`400`/`403`) instead of running in the source checkout; an
    already-referenced worktree attach fails with `409`.
- **`GET /api/sessions/[id]`** → `{ session }`; `404` unknown.
- **`PATCH /api/sessions/[id]`** — optional `name`, `status`, `workingDirectory`,
  `projectId` → `{ session }`.
  - Renaming also renames a live backend session and an unpushed Stoa-created
    `feature/` branch where applicable; conflicts on reserved backend names
    return `409`. Invalid name or `status` → `400` (`status` one of `"idle" |
"running" | "waiting" | "error" | "dead"`).
  - `projectId: null`, `""`, or `"uncategorized"` unfiles the session (cwd and
    any worktree path must lie under home, else `403`); a non-empty
    `projectId` moves it to an existing project whose root contains the
    session's cwd and worktree path (`400` unknown/non-string project, `403`
    outside it), without auto-registering.
  - `workingDirectory` must be a non-empty NUL-free string (`400` otherwise) and
    is realpath-contained against the target project root (or home when
    unfiled/unfiling). A nonexistent `workingDirectory` fails `realpath` in
    `resolveRealSandboxedPath` and returns `403` (as does a path outside that
    root); an existing path that is not a directory returns `400`. Changing only
    `workingDirectory` on a non-worktree agent session
    (not `shell`) can re-file it to the destination folder's project while
    keeping the requested folder as cwd. `404` unknown session, `409` while a
    deletion is in progress.
- **`DELETE /api/sessions/[id]`** → `{ success: true }`. Claims deletion by
  committing `session_deletion_tombstones` rows (covering primary and canonical
  backend keys, enforced by insert/update fence triggers on `sessions`) in an
  immediate transaction first, stops the session's backend process
  (`getSessionBackend().kill(backendKeyForSession(session))`), deletes only
  that session row (child fork links and `project_id` become `NULL` via
  `ON DELETE SET NULL`), and clears its in-memory prompt queue. Tombstones stay
  permanently. Never deletes worktrees, folders, projects, other sessions, or
  `queue_prompt` task rows (those tasks disable themselves with target-gone
  `lastError` on their next timer fire or fail `404 TARGET_UNAVAILABLE` on
  manual `run`); reclaim an orphaned Stoa-owned worktree explicitly with
  `DELETE /api/worktrees`. Errors: `404` unknown session, `409` deletion
  rejected (tombstone claim failure or restricting external FK reference),
  `503` backend process could not be stopped (tombstones stay committed so a
  retry resumes safely).

### Launch, read, status, send-keys, fork, queue, diff

- **`POST /api/sessions/[id]/launch`** — ensure a server-side tmux session exists
  before the browser attaches. Body `{ initialPrompt? }` (optional override,
  max 200,000 characters). Returns `{ success: true, created, sessionName }`
  (`created: false` when the tmux session already existed). Errors: `400` invalid
  `initialPrompt`, `404` unknown session, `409` when the active backend is not
  `tmux` (on `pty` attach itself spawns the process), session settings file
  missing, or deletion in progress.

- **`POST /api/sessions/[id]/read`** — capture the rendered terminal screen
  without sending input or attaching/resizing any viewer (safe concurrently
  with live viewers). Body `{ maxLines? }` (optional positive integer 1–10,000
  limiting `content` to the last N lines of the trimmed capture). Returns
  `{ content, lastLine, status }` (`status` and `lastLine` from the status
  detector). Errors: `400` `maxLines` out of bounds or backend process not
  running (`"Session is not running"`), `404` unknown session, `500` capture
  failure.

- **`GET /api/sessions/status`** → `{ statuses }`, keyed by Stoa session id:
  `{ [id]: { sessionName, status, lastLine?, agentType?, claudeSessionId?, rateLimit?, hasPrompt?, cwd? } }`.
  `status` is read from the rendered screen (`"running" | "waiting" | "idle" | "error" | "dead"`),
  `hasPrompt` distinguishes an open interactive question from finished-turn idle,
  and `cwd` is the live pane cwd only when it differs from stored cwd and passes
  the Files sandbox. Backend failure returns `503 { error, statuses: {} }`.

- **`POST /api/sessions/[id]/send-keys`** — paste text into a running session
  terminal. Body `{ text, pressEnter? = true }`. `text` must be non-empty, at
  most 10,000 characters, and free of C0 control characters except tab (`\t`)
  and newline (`\n`) and of DEL (`0x7f`). Returns `{ success: true }`.
  Errors: `400` invalid/oversized `text` or backend process not running, `404`
  unknown. Inspect with `read` first rather than confirming blind prompts.

- **`POST /api/sessions/[id]/fork`** — fork a session into a new session row in
  the parent's working directory (`parent_session_id` set to the parent id).
  Body `{ name? }` (optional; defaults to `<parent name> (fork)`). Returns
  `201 { session, forkMode, seeded }`:
  - `forkMode: "native"` (providers with native fork support): branches the
    parent conversation on first attach via resume + fork flags (`seeded: false`).
  - `forkMode: "scrollback"` (the eight non-native-fork agents): launches fresh
    and enqueues a bounded seed into the new session's idle prompt queue from
    up to 200 rendered parent scrollback lines (control-stripped transcript tail
    capped at 16,000 code points plus fixed header/footer wrapper text);
    `seeded` is true only when a non-empty seed was queued (capture failure or
    blank parent degrades to an unseeded fresh session).
  - `forkMode: null` for `shell`: fresh plain shell in the same directory, no
    prompt seed (`seeded: false`).

  Errors: `404` unknown parent, `409` parent deletion in progress.

  The fork inherits the parent's `working_directory`, `project_id`, worktree
  association, `model` (when the provider has a model flag), `auto_approve`/
  `approval_mode`, and `settings_file` (Claude only); `claude_session_id` starts
  null and native forks resolve the parent conversation on first launch.

- **`/api/sessions/[id]/queue`** — per-session prompt queue, drained by the
  server at an **idle terminal boundary with no open permission/trust prompt**
  (one prompt per idle period). Responses are `{ queue: string[] }`.
  - `GET` → pending prompts; `404` unknown session.
  - `POST` body `{ text, clientId? }` → updated `{ queue }`. `text` must be a
    non-blank string up to 100,000 characters (`400` empty, `413` too long).
    `clientId` (optional string ≤200 chars) makes replays idempotent via
    `enqueuePromptIdempotent` (longer or non-string values are ignored without
    error; seen-key cache holds at most 1,000 keys FIFO per process).
  - `PATCH` body `{ action: "remove" | "up" | "down", index, text? }` → updated
    `{ queue }`. `index` must be a non-negative integer (`400`); unknown `action`
    is `400` (malformed JSON body is treated as `{}` → `400`). When `text` is
    supplied, the operation is a no-op if that item is no longer at `index`
    (protects against racing an idle dispatch).
  - `DELETE` → `{ queue: [] }` (clears pending items; does not kill the session
    or interrupt an in-flight turn).

- **`GET /api/sessions/[id]/diff`** (admin) — cumulative diff of the session
  checkout (committed changes since the base merge-base + uncommitted +
  untracked files; read-only), against the linked worktree's `base_branch` when
  set (else `HEAD`). Returns `{ supported, baseRef, diff }` (`supported: false`,
  `diff: ""` when the cwd is not a Git repository). Errors: `404` unknown
  session, `500` diff failure.

## Tasks (durable scheduled actions)

A task pairs exactly one `action` with one `schedule` rule. Types are defined in
`lib/schedule-contract.ts` (`TaskDefinition`, `TaskOccurrence`, `TaskWriteBody`).
A `TaskDefinition` row has `{ id, name, enabled, version, action, actionHash, schedule, timezone, missedPolicy, nextRunAt, lastRunAt, lastOccurrenceId, lastOccurrenceStatus, lastError, createdAt, updatedAt }`
(`nextRunAt` is `null` while paused or for a spent `once` rule).

### Actions (`action.kind`)

Exactly two kinds are accepted; unknown kinds or extra fields (such as
`autoApprove`, `approvalMode`, or `worktreeId`) are rejected with
`422 INVALID_SCHEDULE`.

- **`queue_prompt`** — `{ kind: "queue_prompt", sessionId, prompt }`.
  Queues `prompt` for a target session whose DB `status !== "dead"` (row must
  exist at write/preflight; process liveness is checked at terminal delivery),
  delivered through the idle-boundary prompt queue (never pasted over an open
  prompt or rate-limit notice). `sessionId` is a non-blank string; `prompt` is a
  trimmed non-blank string with `prompt.length` at most 20,000 characters
  (interior control characters are not stripped by `validateTaskPrompt` — only
  `trim()` is applied).
- **`create_session`** — `{ kind: "create_session", projectId, agentType, model, name, prompt }`
  (`projectId` required non-blank string; `agentType` defaults to `"claude"` and
  must be one of the nine agent ids — `shell` or unknown ids rejected `422`;
  `model` defaults to `null`; `name` optional string, control-stripped and
  capped at 80 chars, default `""`; `prompt` required trimmed non-blank string
  at most 20,000 characters). Target project must exist in `projects` at write
  (`404 TARGET_UNAVAILABLE`) and still exist at execution (`project.directory`
  used as cwd, never auto-registering a project). `createTaskSession` names the
  session row `` `Task ${agentType}` `` — `action.name` is validated and hashed
  on the task definition but not passed into session naming today. Prompt is
  delivered **exactly once** to the new session via
  `enqueuePromptIdempotent(session.id, prompt, occurrenceId)` into the
  idle-boundary prompt queue (dedupe key `occurrenceId` per session in the
  1,000-key FIFO set; **never also in launch argv or a launch prompt flag**),
  and `occurrence.sessionId` records the session. `delivered` means session
  row provenance plus queue acceptance — not that the prompt was pasted into a
  running process or that the agent finished. Model must be `null`/blank or pass
  `isSafeModel` (≤200 chars; non-catalog models on static-catalog agents fall
  back to `null` at write; execution re-resolves via `resolveStoredModel`, which
  rejects leading `-` or unsupported `modelFlag` with a `SessionCreateError`
  that settles the occurrence `failed` `EXECUTOR_FAILED`).
  **Auto-approve is hard-wired off on the server** (`auto_approve = 0`,
  `approval_mode = "prompt"`, also enforced by SQLite `BEFORE INSERT` and
  `BEFORE UPDATE` triggers `trg_sessions_task_approval_insert` /
  `trg_sessions_task_approval_update` on any row with non-null
  `task_occurrence_id` — not by a table `CHECK`) — client flags, models,
  profiles, or settings cannot turn permission bypass on. `createTaskSession`
  persists the row and prompt in/adjacent to one immediate transaction and
  starts no process itself.

### Schedule rules (`schedule`)

Four rule kinds, computed with pure rule helpers (`lib/schedule-rules.ts`),
never host-local ad-hoc offsets. Unknown fields inside `schedule` are rejected.

| Kind       | Fields                       | Constraints                                                                                                       |
| ---------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `once`     | `runAt`                      | ISO instant with explicit `Z` or `±HH:MM` offset (or `YYYY-MM-DD`), future at write; normalized to UTC ISO `...Z` |
| `interval` | `everyMinutes`, `anchorAt`   | Integer 5–43,200 minutes; `anchorAt` UTC ISO instant (`Z`/offset or `YYYY-MM-DD`), normalized to UTC ISO          |
| `daily`    | `hour`, `minute`             | `hour` 0–23, `minute` 0–59; requires `timezone`                                                                   |
| `weekly`   | `weekdays`, `hour`, `minute` | Non-empty `weekdays` of ISO weekdays 1 (Mon)–7 (Sun); `hour`/`minute` as above; requires `timezone`               |

- `timezone` must be a valid IANA zone name (e.g. `"Europe/Athens"`) for `daily`
  and `weekly` wall-clock rules, and may be omitted or `null` for `once` and
  `interval` rules. Wall-clock daily/weekly rules resolve DST transitions by
  calendar day in that zone.
- `missedPolicy` is `"skip"` (default) or `"catchup_once"`.
- `name` is optional, trimmed, max 256 characters (may be `""`); `enabled`
  defaults to `true` on create.

### Lifecycle and overlap rules

- Tasks fire **only while the Stoa server process is running**, and at most one
  active occurrence per task runs at a time. Overlapping timer instants are
  recorded as `skipped_overlap` rather than stacked.
- **Pause** stops future timer fires (`enabled = false`) and never kills a
  session, an in-flight turn, or an active `dispatching` occurrence. On the wire
  `task.nextRunAt` is `null` whenever `enabled` is false (`wireTask` maps
  disabled rows to `nextRunAt: null`), while the stored `next_run_at` column is
  left as-is until resume or cadence advance.
- **Resume** preflights target availability (`404 TARGET_UNAVAILABLE` if gone),
  and when resuming a disabled `queue_prompt` task enforces the same
  100-enabled-per-session cap before any write (`422 INVALID_SCHEDULE` above
  cap with zero mutation; an already-enabled task's idempotent resume skips the
  cap check and is allowed). It re-arms the next future instant from now
  without replaying missed backlog. A spent `once` rule has no future instant
  and stays disabled (`enabled: false`, `nextRunAt: null`).
- **Run now** creates a manual occurrence at the current version without
  changing `enabled` or the cadence (`next_run_at` column unchanged; works while
  paused). It refuses overlap with an active (`dispatching`) occurrence of the
  same task (`409 OVERLAP_CONFLICT` with `activeOccurrenceId`).
- **Missing timer target:** a due timer fire whose target session is missing or
  `dead` or whose target project is gone disables the task (`enabled: false`,
  bounded `lastError`, `lastError` also written via `disableTaskWithError`)
  without writing a `dispatching` occurrence row. An invalid stored action
  disables the task with `INVALID_ACTION` on the occurrence; an `actionHash`
  mismatch records a `failed` occurrence with `failureCode: "ACTION_HASH_MISMATCH"`
  and sets `lastError` without disabling the task. A manual `run` on an
  unavailable target returns `404 TARGET_UNAVAILABLE` without disabling the
  task.
- **Versioning:** `version` starts at 1 and increments on material edits
  (`action` changed, or `schedule`/`timezone` changed); `name`, `enabled`, and
  `missedPolicy` edits do not bump it. Passing `version` to `PATCH`, `pause`,
  `resume`, or `run` enforces optimistic concurrency — non-integer `version`
  fails `422` and stale `version` fails `409 REVISION_CONFLICT` (`current:
{ version, updatedAt }`). Before each dispatch the server re-validates the
  stored action and re-checks `computeActionHash` against `actionHash` and fails
  closed on mismatch (`ACTION_HASH_MISMATCH`).

### Occurrence history and statuses

Each fire, manual run, or recorded skip writes an occurrence row (wire type
`TaskOccurrence`), initially `dispatching` and settled once to a terminal
status by CAS (`status`/`session_id`/`failure_code`/`error_summary`/`ended_at`
only update while `status = 'dispatching'`; explicit task `DELETE` removes the
history):

`{ id, taskId, version, kind, scheduledFor, status, actor, sessionId, failureCode, errorSummary, createdAt, startedAt, endedAt }`

- `kind` is `queue_prompt` or `create_session` (read by joining `tasks` and
  projecting `tasks.target_kind`, since `task_occurrences` stores no `kind`
  column). `scheduledFor` is the due UTC ISO instant (or a manual run instant
  strictly increasing past the task's max `scheduledFor` if clock collisions).
- `status` is one of `dispatching` (the only active status; its side effect may
  be in flight or done), `delivered`, `failed`,
  `interrupted`, `missed`, `skipped_overlap`, or `canceled` (all terminal).
- `sessionId` records the target session for `queue_prompt` or the created
  session id for `create_session` when known. `errorSummary` is a bounded safe
  diagnostic that never contains a full prompt body or secrets.
- `failureCode` may be `ACTION_HASH_MISMATCH`, `INVALID_ACTION`,
  `TARGET_UNAVAILABLE`, `EXECUTOR_FAILED`, `INTERRUPTED`, or `RECOVERY_BLOCKED`.

### Startup recovery (conservative, before new fires)

Recovery runs at scheduler startup before new timer fires and never blindly
replays effects or auto-retries failed/interrupted occurrences:

- **Unfinished `queue_prompt`** from a prior process becomes `interrupted`
  (`failureCode: "INTERRUPTED"`, summary noting the transient queue) — it is
  never blindly re-sent or auto-retried.
- **Ambiguous `create_session`** whose created session cannot be proven by
  exact `sessions.task_occurrence_id = occurrence.id` provenance becomes
  `failed` with `RECOVERY_BLOCKED` **and pauses the task** (`enabled: false`,
  bounded `lastError`) for human inspection. If provenance exists, the
  occurrence is reconciled to that `sessionId` with status `delivered` without
  creating a session or enqueuing a prompt again. Unknown task action kinds
  left `dispatching` become `failed` `RECOVERY_BLOCKED` and pause the task.
- **Missed downtime instants:**
  - `skip` (default): writes one bounded `missed` record and advances the cursor
    to the next future instant (no backlog replay).
  - `catchup_once`: dispatches only the latest missed instant when it is at most
    15 minutes old; older missed instants coalesce into one `missed` record.

### Task routes (`/api/tasks`)

All task mutations (`POST`, `PATCH`, `DELETE`) call `requireAdmin` and return
`403` without admin scope. Malformed JSON returns `400` (lifecycle and `run`
POSTs also accept an empty body as `{}`; a non-object JSON body is `400`).
List endpoints accept `?limit=&offset=` (default limit 50, max 100) and return
`nextOffset` (or `null` when no further page exists). Error mapping for
`ScheduleValidationError` / `ScheduleConflictError` follows the codes in
[Errors](#errors).

| Endpoint                                         | Body                                                                                                                                 | Response                                                                                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tasks`                                 | —                                                                                                                                    | `200 { tasks: TaskDefinition[], nextOffset: number \| null }` — enabled first, then soonest `nextRunAt`                                                                                                           |
| `POST /api/tasks`                                | `{ name?, enabled?, action, schedule, timezone?, missedPolicy? }`                                                                    | `201 { task: TaskDefinition }`                                                                                                                                                                                    |
| `GET /api/tasks/[id]`                            | —                                                                                                                                    | `200 { task }`; `404 { error: "not found" }`                                                                                                                                                                      |
| `PATCH /api/tasks/[id]`                          | Any of `{ name?, enabled?, action?, schedule?, timezone?, missedPolicy?, version? }` (merged over current definition; no other keys) | `200 { task }`; `404` unknown                                                                                                                                                                                     |
| `DELETE /api/tasks/[id]`                         | —                                                                                                                                    | `200 { removed: true }` — permanently deletes task and cascades its occurrence history; `404` unknown                                                                                                             |
| `POST /api/tasks/[id]/pause`                     | Optional `{ version? }`                                                                                                              | `200 { task }` — `enabled: false`, wire `nextRunAt: null`, future timer fires stop; running work is untouched                                                                                                     |
| `POST /api/tasks/[id]/resume`                    | Optional `{ version? }`                                                                                                              | `200 { task }` — re-arms next future instant from now; `404 TARGET_UNAVAILABLE` if target session/project is gone; `422 INVALID_SCHEDULE` when enabling a disabled `queue_prompt` task at the 100-per-session cap |
| `POST /api/tasks/[id]/run`                       | Optional `{ idempotencyKey?, version? }`                                                                                             | `201 { occurrence, created: true }`; `200 { occurrence, created: false }` on replay                                                                                                                               |
| `GET /api/tasks/[id]/occurrences?limit=&offset=` | —                                                                                                                                    | `200 { occurrences: TaskOccurrence[], nextOffset: number \| null }` — newest `scheduledFor` first; `404` unknown task                                                                                             |

Route specifics:

- **`POST` / `PATCH`:** only the listed keys are accepted (`recurrence`,
  `autoApprove`, etc. fail `422` with `INVALID_SCHEDULE`). `POST`/`PATCH` bodies
  must be valid JSON (`400` on malformed JSON; non-object bodies fail `422`).
  `action` and `schedule` are validated and normalized together (`timezone`
  must be IANA for `daily`/`weekly`; `once` `runAt` must be future at write).
  `POST /api/tasks` preflights target availability **regardless of `enabled`**
  (`404 TARGET_UNAVAILABLE` if session is missing/`dead` or project missing),
  while the 100-enabled-`queue_prompt`-tasks-per-target-session cap (`422` above
  cap) applies only when `enabled: true`. `PATCH` preflights target when enabling
  or changing action on an enabled task (`next.enabled && (row.enabled !== 1 ||
next.actionChanged)`) and applies the cap on enable, on switching an already-enabled task from another action kind into `queue_prompt`, or on target-session change while enabled and `queue_prompt`.
  `resume` (`resumeTask`) enforces the same cap only when resuming a disabled
  task (`row.enabled !== 1`) with a `queue_prompt` action — after version and
  target checks and before the SQL update, so a cap refusal throws
  `422 INVALID_SCHEDULE` with zero mutation; resuming an already-enabled task
  is idempotent and skips the cap check.
  Note `pause`/`resume`/`run` ignore unknown extra keys in their optional body
  (they read only `version` and, for `run`, `idempotencyKey`).
- **`pause` / `resume` / `run`:** `version` in the body is optional (`422` if
  non-integer; `409 REVISION_CONFLICT` on mismatch). `run` uses
  `idempotencyKey` (1–128 characters after trim, or a generated `manual-<uuid>`):
  retrying with the same key returns the already-recorded occurrence (`200`,
  `created: false`) without running again. Overlap check and idempotency check
  happen atomically before any effect starts: a new `run` while another
  `dispatching` occurrence of the task is active fails with `409 OVERLAP_CONFLICT`
  and writes no occurrence row. `run` awaits execution and returns the settled
  `occurrence` (`delivered`, `failed`, or `interrupted`), records `actor` as
  `"operator"`, and never changes `enabled`, `nextRunAt`, or `version`.

## Files and search

### Files

Workspace file paths below are confined to allowed roots by canonical realpath
checks (except the folder-picker `browse` listing mode, which uses a lexical
path check and still refuses Stoa authority files). `FileNode` is
`{ name, path, type: "file" | "directory", size?, extension?, children? }`.

- **`GET /api/files?path=...`** — lazy directory listing. Default returns direct
  children only, with **no preloaded `children` arrays** on directories.
  Only `node_modules`, `.git`, `.venv`, and `venv` are excluded — dotfiles,
  `.env` files, and build output remain visible. Response:
  `{ files: FileNode[], path }`. Errors: `400` missing `path`; `403` outside
  allowed roots, protected Stoa state, or nonexistent target (realpath `ENOENT`
  in `resolveRealSandboxedPath`); `500` on root permission/read failures after
  realpath containment succeeds. Optional query params:
  - `recursive=true` and `depth` (integer 1–8, default 2): bounded recursion
    for filename/path search; recursion never follows directory symlinks or
    junctions and is entry-capped.
  - `browse=true` (admin `requireAdmin`): shallow folder-picker listing mode
    (`recursive` forced false even if `recursive=true` is sent) that relaxes the
    workspace-root check to navigate to a new project folder using lexical
    `resolveSandboxedPath`, while explicitly re-applying
    `isProtectedStoaAuthorityPath(resolved)` in the route (`403` `Path is inside
Stoa's own state` for Stoa's authority store, including `$STOA_HOME` outside
    exempt `repo`/`worktrees` subtrees — protected state is not relaxed);
    returns directory listings only — never file contents. Here root `ENOENT`
    in `listDirectory` yields `{ files: [], path }`, and root permission/read
    errors surface `500` rather than a fake empty `200`.
- **`GET /api/files/content?path=...`** (admin `requireAdmin`) — read a UTF-8 text file inside
  allowed roots (1 MiB cap). Response `{ content, isBinary, size, path }`:
  binary files return `isBinary: true` and a short placeholder notice, and
  files above 1 MiB return a size-limit notice with `isBinary: false` and no
  partial file bytes. Errors: `400` missing/NUL `path`, `403` outside allowed
  roots, protected state, or a nonexistent file (`realpath` `ENOENT` in
  `resolveRealSandboxedPath`), `500` directory/non-regular file or read failure
  after realpath containment succeeds.
- **`POST /api/files/content`** (admin `requireAdmin`) — write or create a UTF-8 text file (the only
  workspace file mutation; no rename, delete, or mkdir endpoints). Body
  `{ path, content }` (`content` string, max 1 MiB UTF-8 bytes). New targets are
  checked via `resolveRealSandboxedWritePath` (nearest existing realpath
  ancestor). Response `{ success: true, size, path }`. Errors: `400` missing/NUL
  `path` or non-string `content`, `403` outside allowed roots/protected state,
  `500` oversized (`>1 MiB`) content or write failure — size is checked before
  `writeFileSync`, so oversized writes never touch the target file and missing
  parent directories are never created. This handler calls `requireAdmin`
  in-route (returning `403` without admin scope) in addition to `server.ts`
  token auth.
- **`GET /api/files/roots`** (admin) → `{ roots, separator }`: filesystem roots
  for the folder picker (existing drive letters like `C:\` on Windows, `["/"]`
  on POSIX) and the OS path separator.
- **`POST /api/files/upload-temp`** (admin) — terminal image paste/drop temp
  sink. Body `{ base64, mimeType?, filename? }`: `mimeType` is optional — omitted
  or empty defaults to `png` (`validateUploadMimeType`); non-empty values must be
  allowlisted image MIME types (`image/png`, `image/jpeg`, `image/webp`,
  `image/gif`, lowercased and trimmed). Missing, empty, or non-string `base64` or a
  disallowed non-empty `mimeType` returns `400`; over 5 MiB decoded (or above the
  base64 length pre-check) returns `413`. Writes with exclusive-create into the
  OS temp `stoa-screenshots` directory and returns `{ path }`.

### Code search (`/api/code-search`)

- **`GET /api/code-search`** (admin `requireAdmin`) — deterministic content search over a
  root using the bundled `@vscode/ripgrep` binary with `--` before the query
  (no `--follow`, so symlinks are not traversed; timeout 10s and 16 MiB buffer).
  Results are filtered by lexical containment (`path.resolve`/`path.relative`)
  inside the realpath-verified searched root and returned relative to it.
  Response:
  `{ results: [{ file, line, column, matchText, lineText }], query, path, count, maxResults, truncated }`
  (`line` is 1-based; `column` is a 0-based character index in the cleaned
  `lineText` window; `lineText`/`matchText` are control-stripped and windowed to
  ≤600 chars). Errors: `400` missing/blank query, missing `path`, query >500
  chars, `filePattern` over 200 chars, or NUL in params; `403` `path` outside
  allowed roots, protected state, or nonexistent (`realpath` `ENOENT`); `500`
  missing ripgrep binary, search timeout/signal/output-limit kill, spawn error,
  or any other unclassified search failure. Ripgrep non-match (exit `1`) returns
  `200` with `count: 0` and `results: []`. Ripgrep errors never return `200`
  empty: classified pattern/glob rejections (`CodeSearchRejectedError` thrown on
  non-`0`/`1` exits such as exit `2` when stderr indicates an invalid regex or
  glob) return `400` with a classified message (`Search pattern is not a valid
regular expression` or `File glob is not valid`), and ripgrep's stderr (which
  carries in-tree absolute paths) is never echoed. `truncated` is `true` when
  the match budget was filled (`rawMatches.length >= maxResults`), so a short
  list is not presented as complete; the per-file `--max-count` bound equals
  `maxResults` rather than a fraction of it. Query parameters:
  - `query` (required, non-blank, ≤500 chars, no NUL), `path` (required root);
  - `maxResults` (1–1000, default 100), `contextLines` (0–10, default 2);
  - `caseSensitive=true`, `fixedStrings=true` (literal string instead of regex);
  - `filePattern` (optional glob filter, ≤200 chars).
- **`GET /api/code-search/available`** → `{ available: boolean }` (whether the
  ripgrep binary is available).
- **Filename/path search** uses the bounded recursive listing from
  `GET /api/files?path=...&recursive=true&depth=...` (filtered client-side) — no
  model chat or separate search service.

### Retained output search (`/api/output-search`)

- **`GET /api/output-search?q=...`** — case-insensitive pure-JS substring search
  across on-disk Claude transcripts for session rows with `agent_type === "claude"`,
  a captured `claude_session_id`, and `working_directory` (other sessions are
  skipped; unreadable transcripts are skipped without failing the search). `q` is
  trimmed and clamped to 200 characters; queries under 2 characters return
  `{ results: [], query, count: 0 }`. Returns:
  `{ results: [{ id, name, agentType, total, hits: [{ role: "user" | "assistant", snippet }] }], query, count }`.
  Each session has at most 5 control-stripped, windowed snippets (≤200 chars each;
  `total` is the full per-session matching line count). `results` is sorted by
  `total` descending and capped at 50 sessions; `count` is the uncapped total
  number of matching sessions found. Reads run in batches of 12 with early bail
  on request abort.

## Focused Git (`/api/git`)

Git routes operate on **one checkout** (`path`, a session's cwd or linked
worktree path). A linked worktree's branch, HEAD, index, and working tree stay
independent of the main checkout. `path` is required on every route and must
realpath inside allowed roots (`403` otherwise); non-repository paths return
`400`. Git processes run through structured `git` argv with `--` before
pathspecs and containment checks on per-file paths.

- **`GET /api/git/status?path=...`** → status for that checkout:
  `{ branch, ahead, behind, staged, unstaged, untracked, baseWorktree }`.
  Each entry in `staged`/`unstaged`/`untracked` is
  `{ path, status, staged, oldPath? }` (`status` in `modified | added | deleted | renamed | copied | untracked | unmerged`).
  `baseWorktree` is `{ path, branch, count } | null` reporting uncommitted
  changes in the base checkout when `path` is a linked worktree (informational
  only — never merged into the lists). With `?file=<relPath>&staged=true|false`
  (admin) returns `{ diff }` for that single file.
- **`GET /api/git/root?path=...`** (admin) → `{ repoRoot: string | null }` (null
  when not a repo or when the repo root itself is outside allowed roots).
- **`POST /api/git/check`** body `{ path }` → repo and branch discovery for New
  Session / Git setup. Local callers may probe under home; remote admin callers
  are confined to allowed roots (`403` otherwise). Response when a repo:
  `{ isGitRepo: true, branches, defaultBranch, currentBranch, worktrees }`.
  When not a repo: `{ isGitRepo: false, branches: [], defaultBranch: null, currentBranch: null }`.
  There is no multi-repo workspace discovery.
  The `worktrees` list covers live linked worktrees other than `path` itself
  (both Stoa-managed and external ones), each annotated
  `{ path, branch, head, isStoa, attached }`.
- **`GET /api/git/branch?path=...`** → `{ branch, branches, defaultBranch }`
  (`400` if not a Git repository).
- **`POST /api/git/branch`** (admin) body `{ path, branchName }` →
  `{ success: true, branch }`. Creates and switches with `git checkout -b` (never
  resets an existing branch); invalid branch name → `400`.
- **`POST /api/git/stage`** and **`POST /api/git/unstage`** body `{ path, files? }`
  → `{ success: true }`. `files` may list up to 2,000 strings (non-empty,
  NUL-free; `400` on non-array, >2,000 entries, or empty/NUL-containing item).
  Omitted or empty `files` stages all (`git add -A`) or unstages all
  (`git reset HEAD`). Non-empty `files` runs per-file `git add -- <file>` or
  `git reset HEAD -- <file>` sequentially; a failing git command aborts the
  loop and returns a non-200 error (`500 { error }`, `success` never `true`) —
  earlier per-file operations in the same loop are not rolled back.
- **`POST /api/git/discard`** body `{ path, file, confirm }` → `{ success: true }`.
  Explicit destructive single-file discard. `confirm` must be the literal `true`;
  omitted or any other value is `400` (`confirm !== true` refuses before any path
  resolution or git call). `file` is required and validated in `discardChanges`
  as one literal file strictly inside the checkout (rejects NUL, trailing slash,
  globs `*?[`, pathspec magic `:(`/`!:`, `.`/checkout root, directories on disk,
  and outside paths) before any command or unlink runs. Tracked files restore
  working-tree bytes **from the index** via `git checkout -- <file>` (staged
  content is kept; deleted-on-disk tracked files also follow this path);
  untracked files check that `realpath(dirname(target))` is inside
  `realpath(checkout)` and `unlinkSync` the single file. Nonexistent file or
  failing git step returns `500 { error }` (never `success: true`), outside
  checkout roots return `403`, non-git `path` returns `400`. No files outside the
  target file are modified by a contained call.
- **`POST /api/git/commit`** body `{ path, message, branchName? }` →
  `{ success: true, output, newBranch, branchName? }`. Commits staged changes in
  this checkout only (`400` if none are staged or `message` is blank/NUL-bearing).
  On main/master with a valid `branchName`, creates and switches to that branch
  first and reports `newBranch: true`.
- **`POST /api/git/push`** body `{ path }` → `{ success: true, message: "Already up to date", pushed: false }`
  when an upstream exists and HEAD is not ahead, else `{ success: true, output, pushed: true, setUpstream }`
  (sets upstream when missing; never force-pushes). Missing `origin` → `400`.
- **`GET /api/git/history?path=...&limit=...`** → `{ commits }` of
  `{ hash, shortHash, subject, body, author, authorEmail, timestamp, relativeTime, filesChanged, additions, deletions }`.
  `limit` is clamped 1–200 (default 30).
- **`GET /api/git/history/[hash]?path=...`** (admin) → `{ commit }` (summary
  fields plus `files: [{ path, oldPath?, status, additions, deletions }]`).
  Unknown commit → `404`.
- **`GET /api/git/history/[hash]/diff?path=...&file=...`** (admin) → `{ diff }`
  for one file in that commit (`400` when `path` or `file` is missing).

## Provider/model settings, backend, and whoami

- **`GET /api/whoami`** → `{ scope: "admin" }` (the caller's request scope; every
  admitted credential resolves to `admin`).
- **`GET /api/backend`** → `{ backend: "pty" | "tmux" }` (active session backend).
- **`GET /api/claude-settings`** → `{ files: string[] }`: settings/config file
  names in the Claude config directory (`settings.json` first). With
  `?file=<name>` → `{ name, content }` where `content` is the file's JSON text
  with secret values masked as `"XXX"` (`404` if missing, unsafe name, or not a
  JSON object). Pass a listed name — never a path — as `settingsFile` on session
  creation.
- **`GET /api/codex-models`** (admin; cross-origin `Sec-Fetch-Site` refused with
  `403`) → `{ models: [{ value, label }] }`: installed Codex CLI model catalog
  for model-picker suggestions (up to 100 entries). Falls back to `{ models: [] }`
  on missing CLI, timeout, or parse failure so callers can use free-text input.

## WebSockets

Both WebSocket endpoints share the HTTP auth model: browser clients
authenticate with the `stoa_token` cookie, other clients with `Authorization: Bearer`
or `?token=`, and the Origin allowlist is always enforced (`401` on rejection).
Both sockets disable Nagle (`TCP_NODELAY`) and drop slow viewers whose queued
outbound bytes exceed **4 MiB** by closing the socket without a final error frame —
clients treat a bare close as a reconnect signal and repaint from a fresh state
snapshot.

### `/ws/terminal`

Terminal attach and I/O. All frames are JSON text.

**Client → server messages**

| Message   | Fields                                                     | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attach`  | `{ type: "attach", key, spawn?, observer?, cols?, rows? }` | `pty` backend: attach this socket to backend key `key` (must be a string and must NOT map to more than one stored session — unowned keys are allowed; deletion-fenced keys refused). `spawn` (`{ binary?, args?, cwd?, env? }`) is passed through to the transport to spawn/respawn the process if not already running. `cols`/`rows` positive integers set initial size. `observer: true` attaches read-only: `input` and `resize` from that socket are ignored. |
| `input`   | `{ type: "input", data: string }`                          | Raw terminal input bytes. Ignored on observer attachments and on exited PTYs until a fresh `attach` spawns a process.                                                                                                                                                                                                                                                                                                                                             |
| `command` | `{ type: "command", data: string }`                        | Writes `data` followed by carriage return (`\r`). On `tmux` backend clients attach with `command` (e.g. `tmux attach -t <name>`).                                                                                                                                                                                                                                                                                                                                 |
| `resize`  | `{ type: "resize", cols, rows }`                           | Resize with positive integer dimensions. Unchanged sizes are deduped; `pty` mode sizes for all non-observer viewers; observer resize is a no-op.                                                                                                                                                                                                                                                                                                                  |

**Server → client messages**

- `{ type: "reset" }` — clear client screen and scrollback before a snapshot.
- `{ type: "output", data }` — terminal output; a fresh attach delivers reset +
  coherent snapshot + buffered live bytes exactly once with no gap or duplicate,
  then streams live output. Overlapping attaches elect the newest handle and
  detach the loser.
- `{ type: "exit", code }` — process exited (delivered once; socket closes on
  tmux mode). Input after exit is ignored until a new `attach` with `spawn`.
- `{ type: "error", message }` — attach/spawn/access failure (e.g. ambiguous
  `key` owned by >1 stored row, invalid key type, attach transport error, or
  deletion fence). Tombstoned keys are refused with a deletion-in-progress
  message (checked before and after `attachStream`).

Disconnecting or closing a socket detaches only that viewer; live `pty` sessions
keep running (in-process Tier 1 or out-of-process pty-host Tier 2), and tmux
sessions survive because each socket's disposable shell exits without killing
tmux. On `pty` attach-backlog overflow (4 MiB) the server closes the socket
fail-closed rather than delivering a partial tail; reconnect to get a fresh
snapshot.

### `/ws/events`

Read-only server push channel; clients send no application messages.

- **Status deltas:** `{ type: "status", deltas: [{ id, name, status, lastLine, rateLimit, hasPrompt }] }`.
  Computed from rendered screens on a ~2.5 s server tick while at least one
  client is connected (or a prompt queue is pending). A new connection resets
  the baseline so the next tick broadcasts the current status of all managed
  sessions. `id` is the Stoa session id; clients merge deltas into their status
  cache and may keep a REST status poll as a backstop.
- **Task change invalidations:** `{ type: "task_changed", taskId, occurrenceId? }`.
  Emitted on task create/update/pause/resume/run/delete and occurrence
  transitions. Payloads carry **ids only** — never prompt text, errors with
  secrets, or terminal content — so clients refetch affected `/api/tasks`
  queries.
