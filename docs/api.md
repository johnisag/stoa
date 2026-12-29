# Stoa API Reference

Stoa serves HTTP under `/api` and WebSockets under `/ws` from one origin:
`http://127.0.0.1:3011` by default (`-p` or `PORT` overrides the port;
`STOA_HOST` overrides the `127.0.0.1` bind host). Paths below are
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
    `?token=` on an **untrusted** peer with token auth enabled sets the
    `HttpOnly` cookie and returns `302` to a safe local path (`safeRedirectPath`
    refuses `//` and `/\`) with **all** `token` query keys stripped and
    remaining query params re-encoded via `URLSearchParams`. On trusted peers
    (e.g. default loopback) or with `STOA_AUTH=off`, the trust gate short-circuits
    before query-token bootstrap: the request is allowed directly with **no**
    `Set-Cookie` and **no** `302` (the token stays in the URL). On WebSocket
    upgrades a valid `?token=` authenticates the upgrade directly with no redirect.
- **Cookie:** `stoa_token=<encodeURIComponent(token)>; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
  (plus `Secure` when `X-Forwarded-Proto` is `https`).
- **Scope:** every authenticated credential and every trusted connection
  resolves to the single `admin` scope (`auth_tokens` has no `scope` column).
  `server.ts` deletes any client `x-stoa-scope` header and sets it to `"admin"`
  on every admitted HTTP request; handlers guarded by `requireAdmin` check that
  header and return `403 { "error": "admin token required" }` when it is not
  `"admin"`. Failed HTTP token auth returns `401` with an **HTML** page
  (`text/html`, `AUTH_REQUIRED_HTML`), not a JSON `{ error }` body; failed
  WebSocket upgrade token or Origin auth writes a raw HTTP `401` response with a
  plain reason body (`token` or `origin`) before closing the socket. Routes that
  do not call `requireAdmin` in-route are still gated by `server.ts`'s auth check.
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

Route error bodies are `{ "error": "<message>" }` with optional `code` and
structured fields. Server-level auth rejections are the exception (HTTP `401`
HTML page, WebSocket `401` plain reason body, and an uncaught HTTP gate
exception returning `500` plain text `internal server error`).

Malformed JSON bodies fail with `400` on routes that gate on
`parseJsonBody`/`request.json()`. Exceptions: `POST /api/sessions/[id]/fork`
treats a malformed (or non-object) JSON body as `{}` defaults and still runs;
queue `POST`/`PATCH` parse malformed JSON as `{}` and then fail `400` on the
missing required `text`/`index`. Non-object JSON bodies are also not uniformly
rejected with `400` outside Tasks (e.g. `POST /api/sessions` applies field
defaults to primitives/arrays/`null`; `PATCH /api/sessions/[id]` with `null`
throws in the handler and returns `500`).

| Status | Meaning                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------- |
| `400`  | Invalid JSON, missing field, malformed path/ref, NUL byte on routes with explicit NUL checks, failed parameter validation |
| `401`  | Missing or invalid token (or disallowed WebSocket Origin)                                                                 |
| `403`  | Admin check failed or path outside the allowed sandbox roots                                                              |
| `404`  | Unknown resource (session, project, task, commit, settings file) or unavailable task target                               |
| `409`  | State conflict: revision mismatch, overlap, worktree in use or dirty, session deletion/launch race                        |
| `413`  | Payload above the route's size cap                                                                                        |
| `422`  | Task definition, action, or schedule validation failure                                                                   |
| `500`  | External command exited non-zero or internal operation failed                                                             |
| `503`  | Session backend unavailable or could not stop a process cleanly                                                           |

Task routes use machine-readable `code` values where applicable:
`INVALID_SCHEDULE` (`422` from service `fieldError`, though default-constructed
`ScheduleValidationError` without a code omits `code`), `TARGET_UNAVAILABLE`
(`404`), `REVISION_CONFLICT` (`409`, with `current: { version, updatedAt }`), and
`OVERLAP_CONFLICT` (`409`, with `activeOccurrenceId`). Some task action-kind or
field errors surface `404` with no `code` (e.g. `GET /api/tasks/[id]` unknown id
returns `404 { "error": "not found" }`).

### Structured argv and command failures

Git and search/model-listing subprocesses run with `execFile`/`execFileSync`/
`spawn`/`spawnSync` argv arrays and `shell: false`, with bounded timeouts and
output buffers (bundled ripgrep uses `spawnSync` with `shell: false`; on Windows
npm `.cmd` shims such as `codex` may be wrapped in `cmd.exe /c` argv with
`shell: false`). Session process launching differs by backend: `pty` spawns pass
clean `binary` + `args` argv directly to `node-pty` (`pty.spawn`, no shell
quoting), whereas `tmux` launches pass a shell-quoted command string
(`wrapWithBanner`/`spawnToShellCommand`) as the tmux `new-session`/`respawn-pane`
command argument (and `pty` fallback without `binary` uses a shell `-c`/
`-Command`/`/c` command string). Some tmux backend helpers (`kill`/`exists`/
`rename`) also invoke tmux through shell strings via `exec`. Callers of route
field validators pass raw argument strings, not shell-quoted text. Git/search
routes place `--` option terminators before user-controlled pathspecs, queries,
and revisions where the tool supports them (and `--end-of-options` when resolving
commit refs), reject option-shaped refs (leading `-`) that cannot be
disambiguated, and reject NUL bytes in path/argument guards. Non-zero exits on
checked git/search commands return error responses; routes never report
`success: true` after a failed checked child command. Secrets and API keys never
appear in argv, logs, or error summaries (FreeHand passes env var **names** via
`--api-key-env`, never key values).

### Path containment and allowed roots

Filesystem and Git routes expand `~` and check **canonical realpaths** (following
symlinks and Windows junctions) against the server's allowed roots by path-segment
boundary, never raw string-prefix match. Allowed roots are the directories of
registered projects (`projects.directory`), ordinary sessions' `working_directory`
values, and recorded worktree paths (`worktrees.path`), dropping any root that
itself resolves to a protected Stoa authority path.

- `..` traversal, sibling-prefix tricks (`workspace` vs `workspace-sibling`),
  and symlink/junction escapes outside allowed roots are refused (`403`).
- A requested cwd or read path must exist and resolve inside an allowed root.
- New-file write targets are authorized through their nearest existing
  canonical ancestor so links cannot redirect the write outside a root.
- Stoa's authority storage (SQLite databases `<stateHome>/stoa-clean.db` and
  `DB_PATH` with `-wal`/`-shm`/`-journal`/`.init-lock` sidecars, master token
  file, and the Stoa state tree) is refused even when it sits inside a broad
  allowed root. Under the **default** `~/.stoa`, only the first-level `repo` and
  `worktrees` subtrees are exempt from the state-tree refusal (so `~/.stoa/repo`
  is allowed when inside an allowed root). When `STOA_HOME` is set to a
  non-default state directory, that entire custom state tree — including its
  `repo` and `worktrees` subdirectories — is treated as protected authority.

### Destructive confirmation

- **Worktree removal** (`DELETE /api/worktrees`) requires `confirm: true` and
  `confirmation` exactly equal to the sent `path` string, an `owned = 1` row
  (`409` if missing or `owned = 0`), and a Stoa-worktrees-root path (`400`
  otherwise). By default it also requires zero referencing sessions (`409`
  otherwise); explicit `deleteSessions: true` instead runs all read-only safety
  prechecks first, stops and permanently deletes referencing sessions, then
  revalidates everything (including zero remaining references) before removal.
  It never force-deletes or removes a source checkout (`400`). Optional branch
  deletion (`deleteBranch` defaults to `true` on this route) only tries non-force
  `git branch -d` on merged `feature/` branches after the worktree is removed.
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

- **Grouping never changes cwd.** A session's `working_directory` is the
  validated requested directory (or its validated worktree path), never
  silently rewritten to the project root. Unscoped non-worktree creation stores
  the realpath-canonical folder path; project-scoped non-worktree creation
  stores the realpath-verified absolute caller path (`path.resolve`, which may
  preserve a symlink alias).
- **Automatic project choice:** when `POST /api/sessions` omits `projectId`, or
  sends `null`, `""`, `"uncategorized"`, or a non-string value, Stoa treats the
  request as unscoped and files an eligible agent session under the deepest
  containing registered project (by path segment boundaries) or registers its
  existing folder. Plain `shell` sessions, non-registrable folders (home or
  volume roots, Stoa state directories), and existing-worktree attaches are not
  auto-registered. Only unscoped sessions whose directory is an existing,
  non-protected directory inside home or an existing project root (including
  default `~/.stoa/repo` or `~/.stoa/worktrees` paths outside the protected
  authority subtrees) stay unfiled when not registered; **nonexistent**
  `workingDirectory` fails `400` (non-worktree) and protected Stoa state or a
  `shell`/non-registrable directory outside home and known project roots fails
  `403` — creation fails rather than returning an unfiled session there.
- **Explicit project:** a non-blank string `projectId` (after trim, and not
  `"uncategorized"`) must name an existing project (`400` for an unknown project
  id) and confines the session's `working_directory` inside that project's
  canonical root (`403` on escape). On `PATCH /api/sessions/[id]`, in contrast,
  non-string non-null `projectId` values fail `400`.

## Projects endpoints

| Endpoint                    | Body                    | Result                                                                                                                                                                                                                                       |
| --------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects`         | —                       | `{ projects }`                                                                                                                                                                                                                               |
| `POST /api/projects`        | `{ name, directory }`   | `201 { project }`; `name` non-blank, `directory` an existing directory (`400` otherwise)                                                                                                                                                     |
| `GET /api/projects/[id]`    | —                       | `{ project }`; `404` unknown                                                                                                                                                                                                                 |
| `PATCH /api/projects/[id]`  | `{ name?, directory? }` | `{ project }`; non-blank `name`, existing `directory` (`400` on invalid provided field); body is validated **before** id lookup, so invalid body on an unknown id returns `400`, valid body on unknown id `404`; never rewrites session cwds |
| `DELETE /api/projects/[id]` | —                       | `{ success: true }`; removes grouping only — sessions become unfiled and folders/worktrees stay on disk; `404` unknown                                                                                                                       |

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
  inside Stoa's managed worktrees directory (`~/.stoa/worktrees`, anchored to
  OS home via `homeDir()` — not custom `STOA_HOME`) and returns entries where
  `Dirent.isDirectory()` is true (symlink entries are skipped) and
  `isStoaWorktree` passes, enriched as:
  `{ path, branch, projectId, projectName, attached, sessionId, sessionName, sessions, dirty, ahead, behind, owned }`.
  `branch` is `git rev-parse --abbrev-ref HEAD` (`"HEAD"` when detached),
  falling back to `entry.name` if git fails; `dirty`/`ahead`/`behind` come from
  `getGitStatus` (`dirty` is `staged + unstaged + untracked > 0`, advisory only
  — removal separately checks ignored files), defaulting to `false`/`0`/`0` if
  `getGitStatus` fails. `sessions` lists every referencing session as
  `{ id, name }` in `getAllSessions` order (`updated_at DESC`); `sessionId`/
  `sessionName` are the first entry's `id`/`name` (`null` when `sessions` is
  empty) for compatibility.
  `projectId` here is the main repository root path (or `""`) and `projectName`
  its basename, falling back to the worktrees-root directory entry name
  (`entry.name`) when `getMainRepoPath` cannot resolve a main repository;
  `owned` is a boolean (`true` only when backed by an `owned = 1` DB row —
  matched by normalized lexical path or realpath fallback, independent of
  `isStoaWorktree`); `attached` is true when any session references the
  worktree by `worktree_id` (matching a `worktrees` row at this path), or by
  `worktree_path`, `working_directory`, or `current_directory` at or inside
  the worktree (segment-boundary match on normalized lexical/realpath keys,
  case-folded on Windows). Sorted orphans (`attached: false`) first, then by
  `projectName` and `branch` (`localeCompare`). An attached external worktree
  outside `~/.stoa/worktrees` has a `worktrees` DB row but is not listed here
  (it does appear in `POST /api/git/check`'s `worktrees` list). Unexpected
  errors return `500 { error: "Failed to list worktrees" }`.
- **`DELETE /api/worktrees`** — explicit removal of one Stoa-owned worktree.
  No in-route `requireAdmin` (gated by `server.ts` token auth like the rest).
  Body: `{ path, confirm: true, confirmation, deleteBranch?, deleteSessions? }`.
  - Non-object or array JSON body → `400`; `path` must be a non-blank string
    without NUL (`400`) and satisfy `path.isAbsolute(expandHome(path))`
    (`400` if relative). `confirm` must be literal `true` (`400`);
    `confirmation` must be a non-empty string strictly equal to the raw sent
    `path` string (`400` otherwise). `deleteBranch` and `deleteSessions` are
    optional booleans (`400` for non-boolean when not `undefined`), defaulting
    to `true` and `false` respectively.
  - Order of checks after body validation: `isStoaWorktree` (`400` outside
    `~/.stoa/worktrees`), then `getWorktreeRecordByPath` `owned === 1` (`409`
    for unknown or `owned = 0` rows), then referencing-session occupancy
    (`worktree_id` equal to that row's id, or `worktree_path`/
    `working_directory`/`current_directory` at or under the target on
    lexical/realpath keys): `409` (`Worktree is in use by a session — delete
the session first`) unless `deleteSessions: true`.
  - **Safety sequencing with `deleteSessions: true`:** when referencing
    sessions exist and `deleteSessions === true`, the route first runs
    `precheckWorktreeRemoval` (all read-only worktree safety prechecks below,
    minus the occupancy check) **before** claiming or touching any session — an
    unsafe worktree refuses with `400`/`409` and every session intact. Then
    `deleteReferencingSessions` processes referencing sessions **one at a time
    in order** through the shared service: `claimSessionDeletion` (IMMEDIATE
    transaction: FK blocker check + `session_deletion_tombstones` rows),
    `getSessionBackend().kill(backendKeyForSession(session))`, then
    `commitSessionDeletion` and `clearQueue(session.id)`. Only after all
    referencing sessions are deleted does `deleteWorktree` run, which
    **re-runs** every safety precheck **and** a final lexical zero-reference
    occupancy fence immediately before `git worktree remove`.
  - Per-session failure statuses and partial progress (worktree is always
    kept on failure; body is `{ error }` JSON only — progress counts appear in
    the message text, not structured fields): session claim failure → `409`;
    backend `kill` failure → `503` (that session's row kept, deletion safely
    tombstoned for retry); `commitSessionDeletion`/queue-clear failure → `500`
    (that session's terminal stopped, row deletion failed). Error messages
    state how many sessions were already permanently deleted (or that none
    were) and that the worktree was not removed. If `deleteWorktree` itself
    fails after some/all sessions were deleted, the error status is its `400`/
    `409` refusal status (or `500` otherwise) and the message reports how many
    referencing sessions were already deleted with terminals stopped and that
    the worktree directory was kept. Without `deleteSessions: true`, a `409`
    occupancy refusal happens before any session is touched.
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
  - Response: `200 { success: true, branchDeleted, deletedSessionIds, warning? }`
    — `deletedSessionIds` is **always** an array of session ids permanently
    deleted by this request (`[]` when none were deleted, including
    unattached worktrees). `branchDeleted` is `true` only when `deleteBranch`
    was not `false`, the branch starts with `feature/`, and `git branch -d`
    succeeded. If branch deletion fails after the worktree was removed, worktree
    removal stands and response has `branchDeleted: false` plus `warning`; if
    `deleteBranch` is `false` or branch is non-`feature/`, response is
    `branchDeleted: false` with **no** `warning`. `DELETE /api/sessions/[id]`
    never removes worktrees or calls this route; conversely `DELETE
/api/worktrees` with `deleteSessions: true` deletes session rows directly
    via the shared deletion service (not by calling `DELETE
/api/sessions/[id]`). Unexpected internal errors without a `400`/`409`/`503`
    status return `500`.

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
  - Fields: `name?` (non-string or blank after trim/C0-and-DEL strip → ignored;
    valid names have `[\x00-\x1f\x7f]` removed, trimmed, and **sliced** to 200
    chars rather than rejected for length; fallback order is `featureName`
    then `Session N`, not `Session N` first), `workingDirectory?` (defaults to
    the explicit project's `directory` when `projectId` is given, else `"~"`;
    omitted/`null` defaults, any other non-string, blank, or NUL-containing
    value fails `400`), `projectId?` (only a non-blank trimmed string other
    than `"uncategorized"` scopes to an existing project; omitted, `null`,
    `""`, `"uncategorized"`, and non-string values are all treated as unscoped
    — see [folder rules](#projects-and-working-directory-invariants)),
    `agentType?` (default `"claude"` when omitted or `null`; unknown string or
    non-string value → `400`), `model?` (see model rules below), `autoApprove?`
    (default `false`), `initialPrompt?` (string ≤100,000 chars; `400` on
    non-string, non-blank `shell` prompt, or over cap; surrounding whitespace
    trimmed before composing), `settingsFile?`
    (a settings file _name_ in the Claude config directory, e.g.
    `settings-kimi.json`, never an arbitrary path; non-string non-null → `400`;
    `claude` only — non-Claude non-default `settingsFile` is `400`; empty/
    default name (`settings.json`) stores `null`, otherwise must pass
    `isValidSettingsFileName` and resolve to an existing plain file in the
    config directory or `400`; stored value on `session.settings_file` is the
    resolved file path; a non-null `settings_file` suppresses `--model` on
    **every** Claude launch/resume so `--settings` decides the model),
    `claudeSessionId?` (resume id stored in the shared `claude_session_id`
    column: trimmed non-empty string kept **only** when `agentType` has
    `supportsResume: true` — currently `claude`, `hermes`, `kimi`; otherwise or
    when blank/non-string it is silently stored as `null`, never an error), and
    worktree options (see [Worktrees](#worktrees)).
  - `model` write rules:
    - Providers with no launch model flag (`def.modelFlag` unset: `shell`,
      `opencode`) reject a non-blank string `model` with `400` (`Model is not
supported for ...`) and store `null` for omitted/`null`/blank `model`.
    - Otherwise a non-blank `model` must be a string, trimmed, not start with
      `-`, and pass `isSafeModel` (`/^[A-Za-z0-9._/:[\]-]+$/` and not ending in
      `:` — allowed characters are ASCII letters, digits, and `. _ - / : [ ]`,
      no spaces/quotes, no trailing colon). Failures throw `400` (non-string
      non-null values that lack `.trim()` throw a TypeError and surface as
      `500` from the route's generic catch). Stored value is then resolved via
      `resolveModelForAgent`:
      - `claude` (static catalog): kept only if in `getModelOptions("claude")`
        (`sonnet`, `claude-sonnet-4-6`, `opus`, `claude-opus-4-7`, `haiku`,
        `claude-haiku-4-5`); any other safe value falls back to `"sonnet"`.
      - Free-text agents (`codex`, `hermes`, `kilo`, `kimi`, `prime`,
        `freehand`, `qwen`): non-blank safe values pass through verbatim
        **unless** they equal a foreign static-catalog model
        (`isForeignStaticModel`: Claude's static catalog values for all of
        them, plus legacy Codex catalog values `gpt-5.5`, `gpt-5.4`,
        `gpt-5.3-codex`, `gpt-5.3-codex-spark`, `gpt-5.4-mini`, `gpt-5.4-nano`
        except on `codex` itself), in which case they are replaced by that
        agent's default below.
    - Blank/omitted model resolves to the provider default via
      `resolveModelForAgent(agentType, null) || null`: `"sonnet"` (`claude`),
      `"zai:glm-5.4"` (`hermes`), `"kimi-coding/k3.1-pro"` (`prime`); `null` for
      `codex`, `kilo`, `kimi`, `freehand`, `qwen`, `shell`, `opencode`.
  - **Hermes `<provider>:<model>` tokens and resume argv (create & resume):**
    Hermes has no separate provider column; an inference provider rides inside
    the `model` string. Known provider slugs: `zai` (default provider),
    `kimi-coding`, `anthropic`, `openai-codex`, `openrouter`, `nous`, `deepseek`
    (ids of `HERMES_PROVIDER_OPTIONS` in `lib/providers/hermes.ts`). Default
    token is `zai:glm-5.4` (`HERMES_DEFAULT_MODEL`). Launch argv
    (`buildAgentArgs` with `resolveHermesLaunch`, used for both initial spawn
    and resume) splits on the **first** `:` only when the prefix is an exact
    known slug and the remainder is non-empty and does not start with `-`: then
    it emits `--provider <slug> -m <rest>` (inner colons/slashes in `<rest>` are
    preserved, e.g. `openrouter:vendor/model:free` → `--provider openrouter -m
vendor/model:free`). Tokens with no known prefix (bare `kimi-k3`, slash form
    `anthropic/claude-sonnet-5`, or unknown prefix `foo:bar`) emit
    `-m <full token>` with **no** `--provider`.
    On **resume** (`claude_session_id` non-null and `supportsResume`), Hermes
    emits `--resume <id>` (`resumeFlag`) **and still emits `--provider`/`-m`**
    from `resolveModelForAgent("hermes", session.model)` (blank stored `model`
    also resolves to `zai:glm-5.4` at launch); unlike Claude
    (`restoresModelOnResume: true`), Hermes does **not** omit the model on
    resume/fork. Kimi resume emits `--session <id>`; Claude resume emits
    `--resume <id>` and omits `--model`.
    Flag order in clean argv: `[autoApproveFlag?] [--settings?] [--provider?]
[-m/--model?] [--resume/--session <id> | --resume <parent> --fork-session]
[initialPrompt]` (FreeHand connection args come before all of these, and
    `--model` rather than `-m`). These launch options drive PTY WebSocket
    `attach` with `spawn` (`buildAgentArgsForSession`) and tmux `/launch`.
    FreeHand tokens `kimi:`/`glm:`/`ali:` add connection args (`--provider`,
    `--api-base`, `--api-key-env` env var names) and strip the prefix from
    `--model`; legacy unqualified `glm-*` keeps the full model with the legacy
    `openai-chat` Z.AI connection args; other FreeHand tokens pass no
    connection args.
  - `autoApprove`: only honored when the provider has a bypass flag
    (`approval_mode` becomes `"full-bypass"`); for `shell` or providers without
    a bypass flag it is stored as `auto_approve: 0`, `approval_mode: "prompt"`,
    never an error.
  - **Initial prompt delivery (interactive):** non-blank `initialPrompt` is
    composed (with worktree cwd guardrails for worktree sessions). For
    providers with `initialPromptFlag !== undefined` (`claude` positional,
    `codex` positional, `opencode --prompt`, `qwen --prompt-interactive`), the
    composed prompt is returned as `initialPrompt` in this `201` response
    whenever non-blank `initialPrompt` was given (`POST` always returns it for
    those providers; omitting it on reconnects is the client's first-launch
    responsibility); for providers without one
    (`hermes`, `kilo`, `kimi`, `prime`, `freehand`), Stoa enqueues it immediately
    server-side via `enqueuePromptIdempotent(session.id, composed, session.id)`
    and omits `initialPrompt` so it is never delivered twice by this path.
  - An unfiled (`project_id: null`) non-worktree session's cwd must be an
    existing directory (`400` otherwise) and resolve by realpath under home or
    a registered project root (`403` outside them; protected Stoa authority
    paths also fail `403`). Worktree failures return an
    error (`400`/`403`) instead of running in the source checkout; an
    already-referenced worktree attach fails with `409`. (On attach, the
    `owned = 0` `worktrees` row upsert happens before the occupancy-check
    transaction, so a `409` occupancy refusal leaves that `worktrees` row
    persisted.) `POST /api/sessions` also accepts a top-level non-object JSON
    value without a field error (treated as field defaults) and returns `500`
    on unexpected internal errors.
- **`GET /api/sessions/[id]`** → `{ session }`; `404` unknown.
- **`PATCH /api/sessions/[id]`** — optional `name`, `status`, `workingDirectory`,
  `projectId` → `{ session }` (`500` on unexpected failure; `null` JSON body
  fails `500` when dereferenced).
  - Renaming also best-effort renames a live backend session (updating stored
    `tmux_name` when it succeeds) and an unpushed `feature/` branch on a Stoa
    worktree (`worktree_path` passing `isStoaWorktree`); backend or branch
    rename failures are logged and the display `name` update still proceeds.
    Name collisions with another session's reserved backend key or an already
    existing backend session name return `409`. Invalid `name` (non-string, or
    empty after stripping `[\x00-\x1f\x7f]` and trim; valid names are sliced to
    200 chars) or `status` → `400` (`status` one of `"idle" |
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
    (not `shell`) with `isRegistrableFolder` can re-file it via
    `ensureProjectForDirectory` (registering the destination folder if needed)
    to the destination folder's project while keeping the requested folder as
    cwd. `404` unknown session, `409` while a deletion is in progress.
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
  `503` backend process could not be stopped (tombstones stay committed and the
  session row stays so a retry resumes safely; retrying `DELETE` after a
  committed deletion returns `404`). Unexpected commit/internal errors return
  `500`.

### Launch, read, status, send-keys, fork, queue, diff

- **`POST /api/sessions/[id]/launch`** — ensure a server-side tmux session exists
  before the browser attaches. Body `{ initialPrompt? }` (optional string,
  max 200,000 characters; `null`/omitted/empty-string treated as omitted).
  Returns `{ success: true, created, sessionName }` (`sessionName` is
  `backendKeyForSession(session)`; `created: false` when the tmux session
  already existed). `initialPrompt` here overrides only the **launch argv**
  prompt (`initialPromptFlag` positional/flag, trimmed) for providers with
  `initialPromptFlag !== undefined` — it is **not** composed with worktree
  guardrails, **not** enqueued to the prompt queue, and ignored for providers
  without a prompt flag (`hermes`, `kilo`, `kimi`, `prime`, `freehand`).
  Errors: `400` malformed JSON or invalid `initialPrompt`, `409` when the
  active backend is not `tmux` (**checked before session lookup**, so on `pty`
  an unknown session id also gets `409` rather than `404` — on `pty` WebSocket
  `attach` itself spawns the process), `404` unknown session (on `tmux`),
  `409` deletion in progress or backend key not uniquely owned by this row,
  `409` session settings file missing (`settings_file` set on row and file not
  present at launch), `503` deletion-race cleanup failed (fence tripped and
  killing the process failed), `500` backend create/other failure.

- **`POST /api/sessions/[id]/read`** — capture the rendered terminal screen
  without sending input or attaching/resizing any viewer (safe concurrently
  with live viewers). Body `{ maxLines? }` (optional positive integer 1–10,000;
  `null`/omitted means all lines — `content` is the whole trimmed capture, else
  last `maxLines` lines of the trimmed capture). Returns
  `{ content, lastLine, status }` (`status` and `lastLine` from the status
  detector). Errors: `400` malformed JSON, `maxLines` out of bounds, or backend
  process not running (`"Session is not running"`), `404` unknown session,
  `500` capture failure.

- **`GET /api/sessions/status`** → `{ statuses }`, keyed by backend-row session
  id (Stoa session id when matched to a session row; for an unmanaged backend
  name matching `{provider}-{uuid}` without a row, the uuid suffix):
  `{ [id]: { sessionName, status, lastLine, agentType, claudeSessionId, rateLimit, hasPrompt, cwd } }`
  — all eight keys are present on each entry (nullable values: `claudeSessionId`,
  `rateLimit`, and `cwd` may be `null`). Only backend sessions matching a DB
  session's `backendKeyForSession` or `getManagedSessionPattern()` are included
  (unmatched arbitrary backend names are omitted). `status` is read from the
  rendered screen (`"running" | "waiting" | "idle" | "error" | "dead"`),
  `hasPrompt` (`prompt != null`) distinguishes an open interactive prompt from
  finished-turn idle, and `cwd` is the live pane cwd only when it differs from
  stored `working_directory` and passes the Files sandbox (else `null`).
  Side effects of this GET: when `claude_session_id` is not yet stored/cached it
  resolves one per provider (`claude` from most recent `<5 min` `.jsonl` file
  in the Claude project dir skipping `agent-*` and already-taken ids; `hermes`
  and `kimi` from their rendered startup banner ids via `statusDetector`) and
  persists it to `sessions.claude_session_id` (that UPDATE does not bump
  `updated_at`). Separately it bumps `sessions.updated_at` (without changing
  the `status` column) for rows whose detected status newly entered
  `running`/`waiting`/`error` since the previous poll. Backend list failures
  (`listWithActivity` and `list`) are swallowed and fall back to `[]` — a dead
  backend listing yields `200 { statuses: {} }`; `503 { error, statuses: {} }`
  is returned only for an uncaught outer error (e.g. DB/detector failure).

- **`POST /api/sessions/[id]/send-keys`** — paste text into a running session
  terminal. Body `{ text, pressEnter? = true }` (`pressEnter` passed to
  `pasteText(..., { enter: pressEnter })`). `text` must be non-empty, at
  most 10,000 characters (`SEND_KEYS_MAX_LENGTH`), and free of C0 control
  characters except tab (`\t`) and newline (`\n`) and of DEL (`0x7f`).
  Returns `{ success: true }`.
  Errors: `400` missing/invalid/oversized `text`, malformed JSON, or backend
  process not running (`"Tmux session not running"`), `404` unknown session,
  `500` paste failure. Inspect with `read` first rather than confirming blind
  prompts.

- **`POST /api/sessions/[id]/fork`** — fork a session into a new session row in
  the parent's working directory (`parent_session_id` set to the parent id).
  Body `{ name? }` (optional; sanitized via `sanitizeSessionName`, defaulting
  to `<parent name> (fork)`). Malformed JSON or non-object body is **ignored**
  and falls back to `{}` defaults (the fork still runs and returns `201` —
  exception to malformed-JSON `400`). Returns `201 { session, forkMode, seeded }`:
  - `forkMode: "native"` (providers with `supportsFork: true` — currently only
    `claude`): branches the parent conversation on first launch via
    `--resume <parentClaudeSessionId> --fork-session` (`seeded: false`) **only
    if** the fork's own `claude_session_id` is still unset and the parent row
    still has a non-null `claude_session_id` (`resolveNativeForkParentId`);
    otherwise it launches fresh without parent resume.
  - `forkMode: "scrollback"` (the eight agents without native fork support):
    launches fresh and enqueues via plain `enqueuePrompt` into the new
    session's idle prompt queue a seed built from up to 200 captured parent
    scrollback lines (control/ANSI-stripped, per-line trailing whitespace
    trimmed, blank runs collapsed) where the **entire** prompt including
    header/footer wrapper text is capped at `FORK_SEED_MAX_LENGTH` = 16,000
    **UTF-16 code units** (`String.length`, surrogate-safe cut keeping the
    most recent tail — not 16,000 code points); `seeded` is true only when a
    non-empty seed was queued (capture failure or blank parent degrades to an
    unseeded fresh session).
  - `forkMode: null` for `shell` (or an invalid `agent_type` id): fresh plain
    shell in the same directory, no prompt seed (`seeded: false`).

  Errors: `404` unknown parent, `409` parent deletion in progress, `500` fork
  failure.

  The fork inherits the parent's `working_directory`, `project_id`, worktree
  association (`worktree_id`, `worktree_path`, `branch_name` falling back to
  the linked `worktrees` row branch), `model` (when the provider has a model
  flag — e.g. a Hermes parent's `zai:glm-5.4` token is copied verbatim — else
  `null`), `auto_approve` (`Boolean(parent.auto_approve)`) with derived
  `approval_mode` (`"full-bypass"` when `auto_approve` else `"prompt"`),
  `settings_file` (Claude only), and `launch_options_json`; `claude_session_id`
  starts null.

- **`/api/sessions/[id]/queue`** — per-session prompt queue, drained by the
  server at an **idle terminal boundary with no open permission/trust prompt**
  (one prompt per idle period). Responses are `{ queue: string[] }`. All four
  methods return `404` for an unknown session id.
  - `GET` → pending prompts.
  - `POST` body `{ text, clientId? }` → updated `{ queue }`. `text` must be a
    non-blank string up to 100,000 characters (`400` empty/non-string, `413`
    too long); the raw untrimmed `text` is enqueued. `clientId` (optional
    **non-empty** string ≤200 chars) makes replays idempotent via
    `enqueuePromptIdempotent` (empty string, longer, or non-string values are
    ignored without error and every call enqueues). Idempotency keys are
    scoped per session (`sessionId\0clientId`); the seen-key cache holds at
    most 1,000 keys FIFO across all sessions per process.
  - `PATCH` body `{ action: "remove" | "up" | "down", index, text? }` → updated
    `{ queue }`. `index` must be a non-negative integer (`400`); unknown
    `action` is `400` (malformed JSON body is treated as `{}` → `400`).
    Non-negative `index` out of range (or `up` at `index` 0 / `down` at last
    index) is a `200` no-op. When `text` is supplied **and is a string**, the
    operation is a `200` no-op if that item is no longer at `index` (non-string
    `text` is ignored and the op runs without the text guard).
  - `DELETE` → `{ queue: [] }` (clears pending items; does not kill the session
    or interrupt an in-flight turn).

- **`GET /api/sessions/[id]/diff`** (admin `requireAdmin`) — cumulative diff of
  the session checkout (committed changes since the base merge-base +
  uncommitted + untracked files; read-only). `baseRef` is the linked worktree's
  `base_branch` when set, not `"HEAD"`, and verifiable as a commit ref via
  `git rev-parse --verify ...^{commit}`, else `"HEAD"`; tracked diff runs
  against the merge-base of `baseRef` and `HEAD` (falling back to base tip or
  plain `git diff` on unborn HEAD). Up to 100 non-ignored untracked files
  (`MAX_UNTRACKED = 100`, first 100 from `git ls-files --others
--exclude-standard`) are appended via `git diff --no-index`. Returns
  `{ supported, baseRef, diff }` (`supported: false`, `baseRef: null`,
  `diff: ""` when the cwd is not a Git repository or does not exist). Errors:
  `404` unknown session, `500` unexpected failure (most git diff/ls-files
  errors are caught internally and degrade to partial/empty diff text).

## Tasks (durable scheduled actions)

A task pairs exactly one `action` with one `schedule` rule. Types are defined in
`lib/schedule-contract.ts` (`TaskDefinition`, `TaskOccurrence`, `TaskWriteBody`).
A `TaskDefinition` row has `{ id, name, enabled, version, action, actionHash, schedule, timezone, missedPolicy, nextRunAt, lastRunAt, lastOccurrenceId, lastOccurrenceStatus, lastError, createdAt, updatedAt }`
(`nextRunAt` is `null` on the wire while paused or for a spent `once` rule).

Metadata column semantics (SQL-level facts): `lastOccurrenceId` and
`lastRunAt` are stamped by cursor advance (timer planning, overlap/missed/
invalid-action/hash-mismatch paths via `advanceTaskCursor`) and at manual
`run` commit before execution settles (`touchTaskLastRun`) — so they do **not**
mean "last completed run". `lastOccurrenceStatus` is a live subquery on
`task_occurrences.status` for `last_occurrence_id`. `lastError` is set on task
auto-disable and on `failed`/`interrupted` CAS settlements, and is cleared
unconditionally by **every** `PATCH` (`last_error = NULL`) and **every**
`resume`; it is **not** cleared by `pause` or by a later `delivered`
occurrence (so a stale `lastError` can coexist with recent successes).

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
  (`projectId` required non-blank string, stored trimmed; `agentType` defaults
  to `"claude"` when omitted or `null` and must be one of the nine agent ids —
  `shell` or unknown ids rejected `422`; `model` defaults to `null`; `name`
  optional string, `null`/omitted → `""`, `sanitizeText` strips C0 controls
  **except** tab/LF/CR plus DEL (`\x7f`), trims, and slices to 80 UTF-16 code
  units; `prompt` required trimmed non-blank string at most 20,000 characters).
  Target project row must exist in `projects` at write (`404 TARGET_UNAVAILABLE`)
  and at `run`/`resume` preflight (`isTargetAvailable` checks only the
  `projects` row, not disk); at execution `project.directory` is used as cwd
  (never auto-registering a project) and `createTaskSession` **also** checks
  `isDirectoryOnDisk(project.directory)` — a missing folder at execution
  throws `SessionCreateError("Project folder does not exist")` and settles the
  occurrence `failed` `EXECUTOR_FAILED` without disabling the task. `createTaskSession`
  names the session row `` `Task ${agentType}` `` — `action.name` is validated
  and hashed on the task definition but not passed into session naming today.
  Prompt is delivered **exactly once** to the new session via
  `enqueuePromptIdempotent(session.id, prompt, occurrenceId)` into the
  idle-boundary prompt queue (dedupe key `occurrenceId` per session in the
  1,000-key FIFO set; **never also in launch argv or a launch prompt flag**),
  and `occurrence.sessionId` records the session. `delivered` means session
  row provenance plus queue acceptance — not that the prompt was pasted into a
  running process or that the agent finished. Model must be `null`/blank or
  ≤200 chars and pass `isSafeModel` (which itself allows leading `-`):
  non-catalog models on static-catalog agents (`claude`) fall back to `null`
  at write; free-text agents (including `opencode` at write!) accept any safe
  model at write. Execution re-resolves via `resolveStoredModel`, which:
  rejects leading `-` or unsupported `modelFlag` (`shell`, `opencode`) with a
  `SessionCreateError` settling the occurrence `failed` `EXECUTOR_FAILED`
  (`errorSummary: "session creation refused"`); substitutes the provider
  default for a free-text foreign static-catalog model (`resolveModelForAgent`)
  rather than failing; and resolves blank/`null` model to the provider default
  (`"sonnet"`, Hermes `"zai:glm-5.4"`, etc., or `null` where none). Non-
  `SessionCreateError` throws during live `create_session` execution without
  `task_occurrence_id` provenance also settle `failed` with
  `RECOVERY_BLOCKED` and `disableTask: true` (pausing the task even outside
  startup recovery).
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
  and `weekly` wall-clock rules. For `once` and `interval` rules it may be
  omitted, `null`, `""` (normalized to `null`), **or** any valid IANA zone name
  (stored in `timezone` though ignored by `once`/`interval` instant math);
  invalid zone names or offset strings like `"+02:00"` fail `422
INVALID_SCHEDULE` on any rule kind. Wall-clock daily/weekly rules resolve DST
  transitions by calendar day in that zone. `weekly.weekdays` values are
  normalized at write to sorted, deduplicated ascending integers.
- `missedPolicy` is `"skip"` (default) or `"catchup_once"`.
- `name` is optional, trimmed, max 256 characters (may be `""`); explicit
  `name: null` is accepted and becomes `""` — on `PATCH` that **resets** an
  existing name to `""`. `enabled` defaults to `true` on create (`enabled: null`
  and `missedPolicy: null` fail `422`).

### Lifecycle and overlap rules

- Tasks fire **only while the Stoa server process is running**, and at most one
  active occurrence per task runs at a time. Overlapping timer instants are
  recorded as `skipped_overlap` rather than stacked.
- **Pause** stops future timer fires (`enabled = false`) and never kills a
  session, an in-flight turn, or an active `dispatching` occurrence. On the wire
  `task.nextRunAt` is `null` whenever `enabled` is false (`wireTask` maps
  disabled rows to `nextRunAt: null`), while the stored `next_run_at` column is
  left as-is until resume or cadence advance. Pausing an already-paused task
  still updates `updated_at` and broadcasts `task_changed`.
- **Resume** preflights target availability (`404 TARGET_UNAVAILABLE` if gone),
  and when resuming a disabled `queue_prompt` task enforces the same
  100-enabled-per-session cap before any write (`422 INVALID_SCHEDULE` above
  cap with zero mutation; an already-enabled task skips the cap check and is
  allowed). Resume is **not** a pure no-op on an already-enabled task: it still
  recomputes `next_run_at = firstRunForSchedule(rule, timezone, nowMs)` from
  now (which can drop an overdue pending instant), writes
  `enabled = nextRunAt !== null ? 1 : 0`, clears `last_error = NULL`, updates
  `updated_at`, and broadcasts `task_changed` without bumping `version`. It
  re-arms the next instant from now without replaying missed backlog. A spent
  `once` rule has no future instant and stays disabled (`enabled: false`,
  `nextRunAt: null`).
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
  and sets `lastError` without disabling the task (manual `run` checks hash
  mismatch **before** target preflight and also returns a `201` terminal failed
  occurrence with no side effects). Manual `run` on a corrupt/unknown stored
  action returns `422 INVALID_SCHEDULE` and writes **no** occurrence row and
  does not pause the task. A manual `run` on an
  unavailable target returns `404 TARGET_UNAVAILABLE` without disabling the
  task.
- **Versioning:** `version` starts at 1 and increments on material edits
  (`action` changed, or `schedule`/`timezone` changed); `name`, `enabled`, and
  `missedPolicy` edits do not bump it. Passing a non-null `version` to `PATCH`,
  `pause`, `resume`, or `run` enforces optimistic concurrency — `version: null`
  (or omitted) **skips** the check on all four, a non-null non-integer `version`
  fails `422 INVALID_SCHEDULE`, and a stale integer `version` fails
  `409 REVISION_CONFLICT` (`current: { version, updatedAt }`). `version` is in
  the allowed-key list on `POST /api/tasks` too, but `parseTaskCreate` ignores
  its value without validating it (any `version` value on `POST` inserts
  `version = 1`). Before each dispatch the server re-validates the
  stored action and re-checks `computeActionHash` against `actionHash` and fails
  closed on mismatch (`ACTION_HASH_MISMATCH`).

### Occurrence history and statuses

Every fire, manual run, or recorded skip writes an occurrence row (wire type
`TaskOccurrence`), but not all start in `dispatching`:

- Rows that actually execute start `dispatching` and are settled **at most
  once** by CAS (`UPDATE ... WHERE status = 'dispatching'` sets `status`,
  `session_id = COALESCE(?, session_id)`, `failure_code`, `error_summary`,
  `ended_at`).
- Non-executed paths insert **directly into a terminal status** (never
  `dispatching`, never CAS-settled; `started_at` stays `NULL` and `ended_at`
  is set at insert): timer `skipped_overlap`, startup `missed` records, and
  non-dispatch `failed` rows for timer `INVALID_ACTION`, timer
  `ACTION_HASH_MISMATCH`, and manual `run` `ACTION_HASH_MISMATCH` (and manual
  non-dispatch hash-mismatch broadcasts once without CAS). Explicit task
  `DELETE` removes the task's occurrence history. `canceled` is a valid enum
  value but no current code path writes it.

`{ id, taskId, version, kind, scheduledFor, status, actor, sessionId, failureCode, errorSummary, createdAt, startedAt, endedAt }`

- `kind` is `queue_prompt` or `create_session` (read by joining `tasks` and
  projecting `tasks.target_kind`, since `task_occurrences` stores no `kind`
  column). `scheduledFor` is the due UTC ISO instant (or a manual run instant
  strictly increasing past the task's max `scheduledFor` if clock collisions).
- `status` is one of `dispatching` (the only active status; its side effect may
  be in flight or done), `delivered`, `failed`,
  `interrupted`, `missed`, `skipped_overlap`, or `canceled` (all terminal;
  `canceled` is never produced by current code).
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
- **Missed downtime instants (`applyMissedPolicies`):**
  - Scope: only up to **500** due tasks per recovery pass (`listDueTasks`
    `LIMIT 500` ordered by `next_run_at ASC`). Overdue tasks beyond 500 get no
    missed-policy row in recovery and remain enabled with their past
    `next_run_at` for the regular timer tick right after recovery.
  - Stored schedule rule invalid → task disabled with `lastError` and **no**
    occurrence row.
  - Elapsed instants between cursor and `now` are probed up to
    `SCHEDULE_MISSED_PROBE_CAP` = **200** instants for `daily`/`weekly` rules
    (`truncated: true` if more remain); `interval` rules compute the count
    arithmetically with no cap (`truncated: false`).
  - `skip` (default): writes one terminal `missed` record (`scheduledFor` =
    latest missed instant, `actor: "recovery"`, `failureCode: null`, bounded
    summary naming count of missed instants) and advances the cursor to the
    next future instant (no backlog replay). Cursor advance also stamps
    `last_run_at`/`last_occurrence_id` and sets `enabled` to `next !== null`
    (a spent `once` rule ends `enabled: false`, `nextRunAt: null`). The `skip`
    path does **not** preflight target availability — a `skip` task whose
    session died while the server was down stays enabled for its next future
    instant (the next timer tick will then handle target-gone).
  - `catchup_once`: dispatches the latest missed instant (`actor` `"recovery"`)
    only when it is **at most 15 minutes old** (`<= 900_000` ms) **and**
    `!truncated`. When `older > 0` it first writes one coalesced `missed`
    record for the older instants (`scheduledFor` = the **first** due instant
    `dueMs`, cursor not advanced by that record) before dispatching `latestMs`;
    when `older === 0` no `missed` row is written. If `truncated` is true
    (>200 elapsed `daily`/`weekly` instants) or `latestMs` is older than 15
    minutes, it falls back to the `skip` behavior above (one coalesced
    `missed` row at `latestMs` + cursor advance, even if `latestMs` itself is
    recent — e.g. >200 missed daily instants).

### Task routes (`/api/tasks`)

All task mutations (`POST`, `PATCH`, `DELETE`) call `requireAdmin` and return
`403` without admin scope. Malformed JSON returns `400` (lifecycle and `run`
POSTs also accept an empty body as `{}`; a non-object JSON body is `400`).
List endpoints accept `?limit=&offset=` (`limit` parsed with `parseInt`, must
be finite `>0` else default `50`, then clamped 1–100; `offset` `parseInt` `>0`
else `0`) and return `nextOffset` (or `null` when no further page exists).
Error mapping for `ScheduleValidationError` / `ScheduleConflictError` follows
the codes in [Errors](#errors). Unknown-id `404` message text differs by
route: `GET /api/tasks/[id]` and `DELETE /api/tasks/[id]` return
`404 { error: "not found" }`, while `PATCH`, `pause`, `resume`, `run`, and
`GET .../occurrences` return `404 { error: "task not found" }` (no `code`).

| Endpoint                                         | Body                                                                                                                                 | Response                                                                                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tasks`                                 | —                                                                                                                                    | `200 { tasks: TaskDefinition[], nextOffset: number \| null }` — enabled first, then soonest `nextRunAt`                                                                                                           |
| `POST /api/tasks`                                | `{ name?, enabled?, action, schedule, timezone?, missedPolicy?, version? }` (`version` accepted but ignored, see below)              | `201 { task: TaskDefinition }`                                                                                                                                                                                    |
| `GET /api/tasks/[id]`                            | —                                                                                                                                    | `200 { task }`; `404 { error: "not found" }`                                                                                                                                                                      |
| `PATCH /api/tasks/[id]`                          | Any of `{ name?, enabled?, action?, schedule?, timezone?, missedPolicy?, version? }` (merged over current definition; no other keys) | `200 { task }`; `404` unknown                                                                                                                                                                                     |
| `DELETE /api/tasks/[id]`                         | —                                                                                                                                    | `200 { removed: true }` — permanently deletes task and cascades its occurrence history; `404` unknown                                                                                                             |
| `POST /api/tasks/[id]/pause`                     | Optional `{ version? }`                                                                                                              | `200 { task }` — `enabled: false`, wire `nextRunAt: null`, future timer fires stop; running work is untouched                                                                                                     |
| `POST /api/tasks/[id]/resume`                    | Optional `{ version? }`                                                                                                              | `200 { task }` — re-arms next future instant from now; `404 TARGET_UNAVAILABLE` if target session/project is gone; `422 INVALID_SCHEDULE` when enabling a disabled `queue_prompt` task at the 100-per-session cap |
| `POST /api/tasks/[id]/run`                       | Optional `{ idempotencyKey?, version? }`                                                                                             | `201 { occurrence, created: true }`; `200 { occurrence, created: false }` on replay                                                                                                                               |
| `GET /api/tasks/[id]/occurrences?limit=&offset=` | —                                                                                                                                    | `200 { occurrences: TaskOccurrence[], nextOffset: number \| null }` — newest `scheduledFor` first; `404` unknown task                                                                                             |

Route specifics:

- **`POST` / `PATCH`:** only the allowed keys are accepted (`recurrence`,
  `autoApprove`, etc. fail `422` with `INVALID_SCHEDULE`); `version` is an
  allowed key on both, validated as optional concurrency token on `PATCH`
  (`null`/omitted skips check) and silently ignored on `POST` (which always
  inserts `version = 1`). `POST`/`PATCH` bodies
  must be valid JSON (`400` on malformed JSON; non-object bodies fail `422`
  `INVALID_SCHEDULE`).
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
  skips the cap check (but still recomputes `next_run_at` and clears
  `last_error` — see Lifecycle).
  Note `pause`/`resume`/`run` ignore unknown extra keys in their optional body
  (they read only `version` and, for `run`, `idempotencyKey`).
- **`pause` / `resume` / `run`:** `version` in the body is optional (`null` or
  omitted skips the check; non-null non-integer `422`; stale integer
  `409 REVISION_CONFLICT`). `run` uses
  `idempotencyKey` (stored trimmed):
  omitted, `null`, or `""` generates `manual-<uuid>`; non-string, whitespace-only
  string (`" "`), or trimmed length outside 1–128 fails `422 INVALID_SCHEDULE`.
  Keys are scoped per `(task_id, idempotency_key)` — timer occurrences use their
  `scheduledFor` ISO instant as `idempotency_key`, so a manual key equal to an
  existing timer `scheduledFor` also replays that occurrence.
  Ordering inside `runTaskNow`: task lookup (`404`) and `version` check
  (`422`/`409`) run **before** replay lookup — so replaying with a stale
  `version` returns `409 REVISION_CONFLICT`, not `200 created: false`. After
  `version` passes, replay lookup runs **before** overlap, hash, and target
  checks: a matching key returns `200 { occurrence, created: false }` for the
  recorded occurrence (in whatever status it currently has, even
  `dispatching`), with no re-execution, no target preflight, and no new
  `task_changed` broadcast. For a **new** key, version check, overlap check
  (`409 OVERLAP_CONFLICT` with `activeOccurrenceId`, writing no row), and
  occurrence insert commit in one synchronous transaction before any effect
  starts. `run` then awaits execution and returns the settled
  `occurrence` (`delivered`, `failed`, or `interrupted`, or a directly inserted
  terminal `failed` hash-mismatch row on `201`), records `actor` as
  `"operator"` for executed manual rows, and never changes `enabled`,
  `next_run_at` column, or `version`. If the task (and cascaded occurrences) is
  deleted while `run` is awaiting execution, the final read-back can fail
  `404 { error: "occurrence not found" }`.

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
  `{ files: FileNode[], path }`. Errors: `400` missing or empty `path`; `403` outside
  allowed roots, protected Stoa state, or nonexistent target (realpath `ENOENT`
  in `resolveRealSandboxedPath`); `500` on root permission/read failures after
  realpath containment succeeds. Optional query params:
  - `recursive=true` and `depth`: bounded recursion for filename/path search;
    `depth` is coerced with `Number` + `Math.floor` and **clamped** to integer
    1–8 (`NaN`/empty/non-numeric → default `2`; never rejected with `400`).
    `walk` starts the root at `depth = 0` and recurses into non-link
    subdirectories while `depth < depthLimit`, so `depth=1` lists up to **2
    entry levels** (children + grandchildren) and default `depth=2` up to **3
    levels** (descended directories get a `children` array, possibly `[]`).
    Recursion never follows directory symlinks or junctions and is entry-capped
    (5,000 entries per directory, 20,000 total entries per listing).
  - `browse=true` (admin `requireAdmin`): shallow folder-picker listing mode
    (`recursive` forced false even if `recursive=true` is sent) that relaxes the
    workspace-root check to navigate to a new project folder using lexical
    `resolveSandboxedPath`, while explicitly re-applying
    `isProtectedStoaAuthorityPath(resolved)` in the route (`403` `Path is inside
Stoa's own state` for Stoa's authority store — protected state is not relaxed;
    under default `~/.stoa` the `repo`/`worktrees` exemptions apply as in Path
    containment); returns `FileNode` listings of **both directories and files**
    (files with `size`/`extension`), never file contents. Here root `ENOENT`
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
  sink. Body `{ base64, mimeType?, filename? }`: `mimeType` is optional —
  omitted, non-string, or empty string (`""`) defaults to `png`
  (`validateUploadMimeType`); non-empty strings are lowercased and trimmed and
  must be allowlisted image MIME types (`image/png`, `image/jpeg`, `image/webp`,
  `image/gif` — a whitespace-only string `" "` fails `400`). Missing, empty,
  or non-string `base64` or a disallowed non-empty `mimeType` string returns
  `400`; over 5 MiB decoded (or above the base64 length pre-check) returns
  `413`. Writes with exclusive-create into the OS temp `stoa-screenshots`
  directory and returns `{ path }`.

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
  `maxResults` rather than a fraction of it. If `request.signal.aborted` is
  already true before searching, returns `200 { results: [], query, path,
count: 0, maxResults }` (note: `truncated` is **omitted** on that early-abort
  path only). Query parameters:
  - `query` (required, non-blank, ≤500 chars, no NUL), `path` (required root);
  - `maxResults` (clamped to integer 1–1000, default 100) and `contextLines`
    (clamped to integer 0–10, default 2): both use lenient `parseInt(v, 10)`
    clamping (`"5abc"` → `5`, `5000` → `1000`, non-numeric/empty → default);
    out-of-range values are clamped, never `400`. `contextLines` is passed to
    ripgrep as `--context=N`, but `searchCode` drops every ripgrep JSON event
    whose `type !== "match"`, so context lines never appear in the response
    items — `contextLines` affects only ripgrep's work/output volume;
  - `caseSensitive=true`, `fixedStrings=true` (literal string instead of regex);
  - `filePattern` (optional glob filter, ≤200 chars).
- **`GET /api/code-search/available`** → `{ available: boolean }` (whether the
  ripgrep binary is available).
- **Filename/path search** uses the bounded recursive listing from
  `GET /api/files?path=...&recursive=true&depth=...` (filtered client-side) — no
  model chat or separate search service.

### Retained output search (`/api/output-search`)

- **`GET /api/output-search?q=...`** — case-insensitive pure-JS substring search
  over extracted text turns of on-disk Claude transcripts for session rows with
  `agent_type === "claude"`, a captured `claude_session_id`, and
  `working_directory` (other sessions, unreadable transcripts, malformed JSON
  lines, non-user/assistant rows, and assistant non-`text` blocks such as
  `tool_use`/`thinking` are skipped without failing the search; only user
  `message.content` string/`JSON.stringify` text and assistant `type: "text"`
  blocks are scanned via `extractTranscriptEntries`). `q` is
  trimmed and clamped to 200 characters (missing `q` treated as `""`); queries
  under 2 characters return `{ results: [], query, count: 0 }`. Returns:
  `{ results: [{ id, name, agentType, total, hits: [{ role: "user" | "assistant", snippet }] }], query, count }`.
  Matching is counted per `\n`-delimited line of cleaned turn text (a line with
  multiple matches increments `total` once). Each session has at most 5
  control-stripped, windowed snippets — `SNIPPET_MAX` = 200 characters in the
  slice plus leading/trailing `…` outside the slice, so up to **202** chars —
  and `total` is the full per-session count of matching lines (not capped at
  5). `results` is sorted by `total` descending and capped at 50 sessions;
  `count` is the uncapped total number of matching sessions found. Reads run
  in batches of 12 with early bail on request abort.

## Focused Git (`/api/git`)

Git routes operate on **one checkout** (`path`, a session's cwd or linked
worktree path). A linked worktree's branch, HEAD, index, and working tree stay
independent of the main checkout. `path` is required on every route and must
realpath inside allowed roots (`403` otherwise — including nonexistent `path`,
which fails realpath rather than returning `isGitRepo: false`). Non-repository
directories return `400 { error: "Not a git repository" }` on **all** git routes
except `GET /api/git/root` and `POST /api/git/check` (which return `200` with
`repoRoot: null` / `isGitRepo: false`).

Git commands run with structured `git` argv (`execFile`/`execFileSync` seam)
with `--` before pathspecs. Per-file containment (`isContainedPath` inside
`path`) is enforced only in `getFileDiff` (`git/status?file=`) and
`discardChanges` (`git/discard`) — **not** in `git/stage`, `git/unstage`, or
`git/history/[hash]/diff` (see their bullets). NUL handling on `path`/`file`
varies: routes with explicit NUL guards return `400`; routes without one pass
`path` into `resolveRealSandboxedPath` where `realpath` fails → `403`, and
`git/status?file=` with a NUL in `file` throws inside `getFileDiff` and returns
`500 { error }`.

- **`GET /api/git/status?path=...`** → status for that checkout:
  `{ branch, ahead, behind, staged, unstaged, untracked, baseWorktree }`.
  Top-level `branch` is `"HEAD"` on a detached HEAD. Each entry in
  `staged`/`unstaged`/`untracked` is
  `{ path, status, staged, oldPath? }` (`status` in `modified | added | deleted | renamed | copied | untracked | unmerged`).
  `baseWorktree` is `{ path, branch: string | null, count } | null` reporting
  uncommitted changes (`staged.length + unstaged.length + untracked.length`)
  in the base checkout when `path` is a linked worktree (`branch` is `null` on
  detached HEAD; informational only — never merged into the lists). Whenever
  the `file` query key is present (`searchParams.has("file")`), the route calls
  `requireAdmin` (`403` without admin); with a non-empty `?file=<relPath>&staged=true|false`
  it returns `{ diff }` for that single file (`isContainedPath` enforced,
  failure → `500`), while an **empty** `?file=` returns the normal status
  object after passing the admin check.
- **`GET /api/git/root?path=...`** (admin) → `{ repoRoot: string | null }` (null
  when not a repo or when the repo root itself is outside allowed roots).
- **`POST /api/git/check`** body `{ path }` → repo and branch discovery for New
  Session / Git setup. Local TCP loopback callers (`requireLocalhost`) may probe
  inside home or allowed roots; non-local callers must pass `requireAdmin` and
  are confined to allowed roots (`403` otherwise — non-local without admin
  scope gets `403`). Response when a repo:
  `{ isGitRepo: true, branches, defaultBranch, currentBranch, worktrees }`.
  When an existing directory is not a repo: `200 { isGitRepo: false, branches: [], defaultBranch: null, currentBranch: null }` (non-object/missing `path` or nonexistent directory → `400`/`403`, not `isGitRepo: false`).
  There is no multi-repo workspace discovery.
  The `worktrees` list covers live non-bare non-prunable worktrees **other than
  the repository's main checkout** (`rawWorktrees[0]` from git porcelain — not
  "other than `path`"): when `path` itself is a linked worktree, `path` itself
  IS included. Each entry is `{ path, branch, head, isStoa, attached }` where
  `branch` is `""` when detached and `head` is the full sha, `isStoa` is a
  path-prefix check under `~/.stoa/worktrees` (`isStoaWorktree`, **not** DB
  `owned = 1` — an `owned = 0` attach row under that root still gets
  `isStoa: true`), and `attached` is true if any session's `working_directory`,
  `current_directory`, or `worktree_path` normalizes to or under the worktree
  path (`annotateWorktrees`).
- **`GET /api/git/branch?path=...`** → `{ branch, branches, defaultBranch }`
  (`branch` is `"HEAD"` when detached; `400` if not a Git repository).
- **`POST /api/git/branch`** (admin) body `{ path, branchName }` →
  `{ success: true, branch }`. Creates and switches with `git checkout -b` (never
  resets an existing branch); invalid branch name → `400`, but a **valid
  already-existing** branch name fails `git checkout -b` and returns `500`.
- **`POST /api/git/stage`** and **`POST /api/git/unstage`** body `{ path, files? }`
  → `{ success: true }`. `files` may list up to 2,000 strings (non-empty,
  NUL-free; `400` on non-array, >2,000 entries, or empty/NUL-containing item).
  Omitted or empty `files` stages all (`git add -A`) or unstages all
  (`git reset HEAD`). Non-empty `files` runs per-file `git add -- <file>` or
  `git reset HEAD -- <file>` sequentially with **no** per-file
  `isContainedPath` check (only `assertPathArgument` non-empty/NUL checks —
  `../sibling` or absolute paths outside `path` but inside the same repo can
  stage/unstage outside `path`); a failing git command aborts the
  loop and returns a non-200 error (`500 { error }`, `success` never `true`) —
  earlier per-file operations in the same loop are not rolled back.
- **`POST /api/git/discard`** body `{ path, file, confirm }` → `{ success: true }`.
  Explicit destructive single-file discard. `confirm` must be the literal `true`;
  omitted or any other value is `400` (`confirm !== true` refuses before any path
  resolution or git call). `file` is required and validated in `discardChanges`
  as one literal file strictly inside the checkout (rejects NUL, trailing `/`
  or `\`, globs `*?[`, prefixes `:(` and `!:` only, `.`/checkout root,
  directories on disk, and lexical paths resolving outside `path`) before any
  command or unlink runs — note git's other pathspec-magic prefixes `:!` and
  `:/` are **not** blocked by those two prefix checks and are passed verbatim
  after `--` to git. Tracked files restore
  working-tree bytes **from the index** via `git checkout -- <file>` (staged
  content is kept; deleted-on-disk tracked files also follow this path);
  untracked files check that `realpath(dirname(target))` is inside
  `realpath(checkout)` and `unlinkSync` the single file. Nonexistent file,
  `file` containment/magic refusal inside `discardChanges`, or failing git
  step returns `500 { error }` (never `success: true`); `403` is returned only
  when the checkout `path` itself fails the allowed-roots sandbox, and `400`
  for non-git `path`, missing string `path`/`file`, or `confirm !== true`.
  For ordinary literal file paths (not `:!`/`:/` pathspec-magic forms), no
  files outside the target file are modified by a contained call.
- **`POST /api/git/commit`** body `{ path, message, branchName? }` →
  `{ success: true, output, newBranch, branchName? }` (`branchName` returned
  when `newBranch: true`). Commits staged changes in
  this checkout only (`400` if none are staged, `message` is blank/NUL-bearing,
  or `branchName` fails validation).
  On main/master with a valid `branchName`, creates and switches to that branch
  first (`createBranch` failure, e.g. branch already exists, returns `500`
  before committing) and reports `newBranch: true`.
- **`POST /api/git/push`** body `{ path }` → `{ success: true, message: "Already up to date", pushed: false }`
  when an upstream exists and HEAD is not ahead, else `{ success: true, output, pushed: true, setUpstream }`
  (sets upstream when missing; never force-pushes). Missing `origin` → `400`.
- **`GET /api/git/history?path=...&limit=...`** → `{ commits }` of
  `{ hash, shortHash, subject, body, author, authorEmail, timestamp, relativeTime, filesChanged, additions, deletions }`.
  `limit` is parsed leniently (`parseInt`) and clamped 1–200 (default 30). On an
  unborn branch (zero commits) `git log` exits non-zero and the route returns
  `500`, not `{ commits: [] }`.
- **`GET /api/git/history/[hash]?path=...`** (admin) → `{ commit }` (summary
  fields plus `files: [{ path, oldPath?, status, additions, deletions }]` with
  `status` in `added | modified | deleted | renamed` — copied files map to
  `modified` and `oldPath` is set only for renames). `hash` is resolved via
  `git rev-parse --verify --quiet --end-of-options <hash>^{commit}` so any
  rev-ish (full/short sha, tag, branch, `HEAD`) resolves to a commit; unsafe or
  option-shaped (leading `-`) `hash` → `400`. Unknown commit → `404
{ error: "Commit not found" }`.
- **`GET /api/git/history/[hash]/diff?path=...&file=...`** (admin) → `{ diff }`
  for one file in that commit. Errors: `400` missing `path`/`file`, NUL in
  `file`, or unsafe/option-shaped `hash`; `403` `path` outside allowed roots;
  `404 { error: "Commit not found" }` for an unknown commit; `500` git diff
  failure. `file` is passed after `--` with no `isContainedPath` checkout
  containment check.

## Provider/model settings, backend, and whoami

- **`GET /api/whoami`** → `{ scope: "admin" }` (the caller's `x-stoa-scope`
  header as stamped by `server-http.ts` on every admitted request; outside the
  custom server without that header the handler returns `{ scope: null }`).
- **`GET /api/backend`** → `{ backend: "pty" | "tmux" }` (active session backend:
  `STOA_BACKEND` `pty`/`tmux` override, else `pty` on Windows / `tmux` on POSIX).
- **`GET /api/claude-settings`** → `{ files: string[] }`: settings/config file
  names (plain `.json` names containing `settings` or `config`) directly in the
  Claude config directory (`settings.json` first, then alphabetical). With
  `?file=<name>` → `{ name, content }` where `content` is **pretty-printed**
  JSON (`JSON.stringify(..., null, 2)`) with secrets masked as `"XXX"`:
  secret-named keys (`isSecretKey`/`CREDENTIAL_KEY_RE` — credential-like key
  names themselves are also replaced with `"XXX"`) mask their entire child
  subtree regardless of type, string values are token/url-pattern masked, and
  nesting deeper than `MAX_DEPTH` (32) becomes `"XXX"`. Returns `404
{ error: "Settings file not found or not a JSON object" }` if the exact-case
  directory entry is missing, fails `isValidSettingsFileName`, is not a plain
  non-symlink regular file directly in the config dir (`lstat` via
  `isPlainFileIn`), exceeds **256 KiB** (`MAX_FILE_BYTES`), is unreadable, or
  does not parse as a non-array JSON object. Pass a listed name — never a path
  — as `settingsFile` on session creation.
- **`GET /api/codex-models`** (admin; cross-origin `Sec-Fetch-Site` refused with
  `403` unless absent/`same-origin`/`none`) → `{ models: [{ value, label }] }`:
  installed Codex CLI model catalog (`codex debug models`, via `cmd.exe /c` on
  Windows `.cmd` shims) for model-picker suggestions (up to 100 entries,
  hidden `visibility` dropped, unsafe slugs dropped, deduped). If that fails
  or parses empty (missing CLI, non-zero exit, timeout, oversize output, or
  malformed JSON), it next queries the offline `codex debug models --bundled`
  catalog with the same filters; `{ models: [] }` is returned only when both
  yield nothing. Results — **including** failure `[]` — are cached in memory
  for **60 s** (`CODEX_MODELS_TTL_MS`) per server process.

## WebSockets

Both WebSocket endpoints share the HTTP auth model: browser clients
authenticate with the `stoa_token` cookie, other clients with `Authorization: Bearer`
or `?token=`, and the Origin allowlist is always enforced (`401` on rejection).
Both sockets disable Nagle (`TCP_NODELAY`) and drop slow viewers whose queued
outbound bytes exceed **4 MiB** by closing the socket without a final error frame —
clients treat a bare close as a reconnect signal and repaint from a fresh state
snapshot.

### `/ws/terminal`

Terminal attach and I/O. All frames are JSON text. Behavior below for
`attach`/`observer`/deletion fences applies to the **`pty` backend**; on `tmux`
a fresh disposable local shell spawns immediately per socket on connect and
`handleTmuxTerminalConnection` handles only `input`, `resize`, and `command`
(`attach` and `observer` are ignored — `observer: true` does **not** suppress
`input` on tmux, and key-type/ambiguous-key/deletion-fence checks run only on
the `pty` handler).

**Client → server messages**

| Message   | Fields                                                     | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attach`  | `{ type: "attach", key, spawn?, observer?, cols?, rows? }` | `pty` backend only: attach this socket to backend key `key` (must be a string and must NOT map to more than one stored session — unowned keys are allowed; deletion-fenced keys refused). `spawn` (`{ binary?, args?, cwd?, env? }`) is passed through to the transport to spawn/respawn the process if not already running. `cols`/`rows` must **both** be integers in `1..1000` (`MAX_TERMINAL_DIMENSION = 1000`) to set initial size (if only one is given or either is invalid/out-of-range, **both** are ignored and the socket's previous size is used — initialized `80x24` and kept across `attach` frames on that socket). `observer: true` attaches read-only locally: `input` and `resize` from that socket are ignored. |
| `input`   | `{ type: "input", data: string }`                          | Raw terminal input bytes. On `pty`, ignored on observer attachments and while the attached process is exited/not running (see `exit` note below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `command` | `{ type: "command", data: string }`                        | Writes `data` followed by carriage return (`\r`) to the socket's backend/disposable shell. On `tmux` backend clients attach with `command` (e.g. `tmux attach -t <name>`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resize`  | `{ type: "resize", cols, rows }`                           | Resize with integer dimensions in `1..1000` (invalid or >1000 silently ignored). On `pty` Tier 1 each non-observer viewer updates its own sizing slot and the shared PTY is resized to the componentwise **minimum** of all non-observer viewers' sizes (so a larger viewer cannot shrink the PTY below a smaller viewer's size; removing a viewer recomputes the min). The resulting PTY `resize` is deduped when unchanged. Tier 2 shares one daemon sub slot per key on the shared connection. Observer `resize` is a no-op on `pty`.                                                                                                                                                                                            |

**Server → client messages**

- `{ type: "reset" }` — clear client screen and scrollback before a snapshot.
- `{ type: "output", data }` — terminal output; a fresh attach delivers reset +
  coherent snapshot (when non-empty string; empty snapshot still sends `reset`)
  - buffered live bytes atomically with no gap or duplicate from the server,
    then streams live output. Overlapping attaches elect the newest handle and
    detach the loser.
- `{ type: "exit", code }` — process exited (sent once per live attach/pending
  exit; socket closes on tmux mode). Re-attaching to an already-exited PTY
  without `spawn` in Tier 1 delivers a read-only repaint (`reset` + snapshot
  `output`) **without** another `exit` frame. Input after exit reaches a new
  process if one is later running under the same key (another client's spawn
  suffices — this socket need not re-send `attach` with `spawn`).
- `{ type: "error", message }` — on `pty`: attach/spawn/access failure (e.g.
  ambiguous `key` owned by >1 stored row, non-string `key` ("Invalid session
  key"), attach transport error, or deletion fence — tombstoned keys refused
  with a deletion-in-progress message checked before and after `attachStream`,
  or "Session deletion cleanup failed" on post-fence kill failure). On `tmux`:
  `"Failed to start terminal"` only when the per-socket shell PTY fails to spawn.

Disconnecting or closing a socket detaches only that viewer; live `pty` sessions
keep running (in-process Tier 1 or out-of-process pty-host Tier 2), and tmux
sessions survive because each socket's disposable shell exits without killing
tmux. On `pty` attach-backlog overflow (4 MiB) the server closes the socket
fail-closed rather than delivering a partial tail; reconnect to get a fresh
snapshot.

### `/ws/events`

Read-only server push channel; clients send no application messages.

- **Status deltas:** `{ type: "status", deltas: [{ id, name, status, lastLine, rateLimit, hasPrompt }] }`.
  Computed from rendered screens on a ~2.5 s (`2500` ms) server tick while at
  least one client is connected (or a prompt queue is pending), only broadcast
  when `deltas.length > 0` (with an overlap guard so ticks do not stack). A new
  connection resets the baseline so the next tick broadcasts the current status
  of all managed sessions (to all clients). `status` is in `"running" | "waiting" |
"idle" | "error" | "dead"`. For DB-matched backend sessions `id` is the Stoa
  session id; unmanaged backend names matching the managed `{provider}-{uuid}`
  pattern also appear with `id` set to their name's uuid suffix. Clients merge
  deltas into their status cache and may keep a REST status poll as a backstop.
- **Task change invalidations:** `{ type: "task_changed", taskId, occurrenceId? }`.
  Payloads carry **ids only** — never prompt text, errors with secrets, or
  terminal content — so clients refetch affected `/api/tasks` queries. Exact
  emission points (callers should treat messages as dirty hints, not a complete
  per-row changelog):
  - Task `POST` create, `PATCH` (even a no-op `{}`), `pause` (even when already
    paused), and `resume` (even when already enabled) each emit `{ type, taskId }`
    (no `occurrenceId`). `DELETE` emits `{ type, taskId }` only when a task row
    was actually deleted.
  - Executing occurrences emit `{ type, taskId, occurrenceId }` on **CAS
    settlement** (`applyOccurrenceOutcome`), not when the `dispatching` row is
    created. Startup in-flight settlement (`settleInFlight`) broadcasts that
    frame **twice** (once inside `applyOccurrenceOutcome`, once again after).
  - Timer non-dispatch outcomes that write rows (`skipped_overlap` overlap,
    `INVALID_ACTION`, `ACTION_HASH_MISMATCH`) and startup `missed` records emit
    `{ type, taskId }` **without** `occurrenceId` (timer `duplicate`/`blocked`
    outcomes emit nothing). A manual `run` non-dispatch hash-mismatch row emits
    `{ type, taskId, occurrenceId }`, and a manual `run` **replay**
    (`200 created: false`) emits nothing. `occurrenceId` is always present only
    on the settlement and manual-non-dispatch paths above.
