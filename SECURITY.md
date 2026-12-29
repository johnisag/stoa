# Security

## Reporting

Found a vulnerability? **Do not open a public issue.**

Report it privately by emailing the maintainer, or through GitHub's private
vulnerability reporting on this repository (**Security → Report a vulnerability**).

A useful report includes:

- Affected Stoa commit/version and OS (Windows, macOS, or Linux) plus session
  backend (`tmux` or `pty`).
- What configuration was in effect (loopback default vs `STOA_HOST` LAN bind,
  `STOA_REQUIRE_AUTH`, `STOA_AUTH`, `STOA_ALLOWED_ORIGINS`).
- Reproduction steps or a minimal proof of concept, and the concrete impact
  (unauthenticated access, cross-site request/WebSocket forgery, filesystem escape
  outside approved roots, command execution, or privilege boundary bypass).

Please give the maintainer a reasonable opportunity to investigate and ship a fix
before public disclosure. Do not test against machines, accounts, or tailnets you
do not own or have permission to assess.

## Local web and terminal security model

Stoa serves a live terminal interface: anyone who can reach `/ws/terminal` and pass
its checks can type commands as your OS user. Treat access to Stoa as equivalent
to remote shell access to your account.

- **Bind address:** Stoa listens on `127.0.0.1` by default (`STOA_HOST`). Only set
  `STOA_HOST` to `0.0.0.0` or a LAN/tailnet interface IP when you intend remote
  devices to connect, and scope OS firewall rules to networks you trust.
- **Master token:** one master token (`STOA_TOKEN` or `$STOA_HOME/token`,
  auto-generated and written with mode `0600` on POSIX) gates non-trusted clients.
  Comparison is length-guarded `timingSafeEqual`. Anyone holding the token has
  full control of Stoa and its terminals — there are no per-project or limited-scope
  tokens. Device tokens persisted in the `auth_tokens` table store only a unique
  token hash (`token_hash`) and have **no `scope` column**: every non-revoked token
  resolves to admin (`resolveTokenScope` returns `"admin"`). Keep `$STOA_HOME/token`
  private and never paste it into screenshots, logs, or issue reports. Rotating
  `STOA_TOKEN` or the token file requires a server restart (the token is cached at
  startup).
- **Loopback trust and `STOA_REQUIRE_AUTH`:** requests originating from loopback
  (`127.0.0.0/8`, `::1`) bypass the token by default. `STOA_REQUIRE_AUTH=1`
  requires the token even on loopback — turn it on on multi-user machines or
  whenever you want defense-in-depth around local browser traffic.
- **`STOA_AUTH=off` is dangerous off localhost:** setting `STOA_AUTH=off` disables
  token authentication on every request. Never combine `STOA_AUTH=off` with a
  non-loopback `STOA_HOST`.
- **Tailscale network trust (`STOA_TRUST_TAILSCALE=1`):** opt-in and off by
  default. When enabled, any client connecting from a Tailscale CGNAT/ULA source
  address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) is trusted without a token.
  Enable this only on a tailnet where every member device is trusted with a
  shell on your host. Note that Stoa checks the TCP peer address — behind a
  reverse proxy that terminates connections on loopback, clients appear as
  loopback (`STOA_REQUIRE_AUTH=1` closes that gap for non-tailnet proxies).
- **`?token=` cookie bootstrap:** opening `?token=<valid-token>` sets an
  `HttpOnly`, `SameSite=Lax` cookie (`Secure` when `x-forwarded-proto` is `https`)
  and 302-redirects to a validated local path with `?token=` stripped (open-redirect
  guards reject `//` and `/\` paths). `HttpOnly` keeps scripts from reading the
  cookie and `SameSite=Lax` limits cross-site sending, but the URL itself is a
  credential until you visit it — avoid sharing tokenized URLs over untrusted
  channels and prefer setting a clean cookie on a device you control.
- **WebSocket Origin allowlist (CSWSH defense):** WebSocket upgrades run an
  Origin check **before** token checks and **always** — even when loopback is
  trusted or `STOA_AUTH=off`. Same-host origins (matching `Host`) and exact/URL-host
  matches from `STOA_ALLOWED_ORIGINS` pass; any other browser `Origin` or a
  malformed `Origin` is denied. Requests without an `Origin` header are treated as
  non-browser clients and must still pass token/trust checks. Set
  `STOA_ALLOWED_ORIGINS` narrowly if you put Stoa behind a reverse proxy on a
  separate domain — never wildcard it to untrusted sites.

## Filesystem and API root boundaries

Stoa's file, search, and Git HTTP APIs restrict paths to server-derived approved
roots (`getAllowedPathRoots()` in `lib/api-security.ts`): registered project
folders, session working directories, and individually recorded worktree paths.
The worktrees parent directory is not a blanket approved root.

- **Protected state paths:** `$STOA_HOME/token`, `$STOA_HOME/stoa-clean.db`, an
  explicit `DB_PATH`, their SQLite sidecars (`-wal`, `-shm`, `-journal`), and the
  `<DB_PATH>.init-lock` initialization lock file are refused even when a broader
  approved root contains them. `isProtectedStoaAuthorityPath` checks both lexical
  and canonical path identities. Under the default `~/.stoa` state home only,
  first-level `~/.stoa/repo` and `~/.stoa/worktrees` entries are exempt from the
  blanket `$STOA_HOME` state-directory block (a custom `STOA_HOME` gets no such
  exemption). Fresh databases default to `$STOA_HOME/stoa-clean.db` (`user_version =
1`, exactly seven tables including `session_deletion_tombstones`) and never
  import or open historical `stoa.db` files.
- **Symlink and traversal resistance:** existing-path listings, file reads,
  searches, and Git paths resolve `realpath` and must land inside a canonical
  allowed root (`resolveRealSandboxedPath` — a nonexistent target fails this
  `realpath` check and returns `403`, while directory/read failures on an
  existing contained path return `500`); writes also canonicalize the nearest
  existing parent directory (`resolveRealSandboxedWritePath`) so `../` traversal,
  absolute paths outside roots, shared-prefix sibling names, and symlink/junction
  aliases cannot escape or overwrite state outside the sandbox.
- **Bounded file and search operations:** the lazy Files tree lists direct
  children per expansion, skips only `node_modules`, `.git`, `.venv`, and `venv`
  (so dotfiles and `.env` files inside the workspace stay visible), never recurses
  into symlink/junction children, and caps recursion at depth 8 (plus per-directory
  and total entry budgets). File content reads and text writes (both `GET` and
  `POST /api/files/content` also call `requireAdmin` in-route) are capped at
  1 MiB; binary (NUL-containing) and oversized reads return size notices rather
  than raw/garbled bytes, and oversized writes fail before touching the file.
  Content search runs bundled `@vscode/ripgrep` with `shell: false` and `--`
  before the query (so flag-shaped queries are literal patterns, never ripgrep
  flags), without `--follow`. The requested root itself must pass realpath
  containment; returned file paths are filtered by lexical containment
  (`path.resolve(root, file)` inside the resolved root spelling), not per-result
  realpath resolution, and ripgrep is bounded by a 10 s timeout, a 16 MiB output
  buffer, a per-file `--max-count` bound equal to the full requested `maxResults`
  (not a fraction), and a 1000-result cap (results sliced to `maxResults` with a
  `truncated` flag when the budget is filled). Timeout/spawn failure returns an
  error (`500`), never a fabricated empty success. Ripgrep exit `1` is a genuine
  non-match (`200` `count: 0`); non-`0`/`1` exits (e.g. exit `2` for a bad regex
  or glob) never return `200` empty — classified pattern/glob rejections
  (`CodeSearchRejectedError`) return `400` with a classified message and other
  ripgrep failures return `500`, without echoing stderr's absolute paths.
  Opening a match in Files re-checks canonical realpath containment.
- **Folder picker browse mode:** `GET /api/files?browse=true` intentionally relaxes
  the root check for navigation so you can pick a new project folder. It requires
  full-access admin authorization (`requireAdmin`), is always shallow (recursive
  forced off, and the route explicitly re-applies `isProtectedStoaAuthorityPath`
  returning `403` on protected Stoa state such as `$STOA_HOME` outside exempt
  `repo`/`worktrees` subtrees), and returns a shallow listing of
  entry names, paths, and types only — **never file contents**. File content reads,
  writes, and code search never relax their root or auth checks for `browse=true`.
  Do not treat directory names exposed by browse mode as secret.

**Boundary limit:** approved roots protect Stoa's HTTP file/search/git APIs, **not**
what runs inside a terminal. Agent CLIs and shells launched in sessions run as
real processes with your OS user's filesystem and network privileges. If an
agent runs arbitrary commands, only OS-level isolation (a separate user account,
container, or VM) — not Stoa's file API sandbox — confines those commands.

## Worktree, Git, and launch safety

- **Fail-closed worktree creation and attach:** worktree-backed sessions run in
  their own verified worktree as cwd when their process is launched/attached
  (`POST /api/sessions` validates and persists the session row in one immediate
  transaction — it does not spawn a process itself). If worktree creation,
  base/branch resolution, or ownership validation fails, session creation fails
  and `createWorktree` cleans up partial worktree state from `git worktree add` or
  `worktrees`-row failures with non-force `git worktree remove` — it never falls
  back to launching in your source checkout or persists a session row pointing at
  a different directory. Attaching an existing worktree verifies via Git that it is
  a live registered linked worktree of the same repository (matching canonical
  Git common directory, present in `git worktree list`), rejects the main checkout,
  refuses paths already referenced by any session (`409`), and derives the branch
  from Git. External linked worktrees anywhere on disk (outside the Stoa worktrees
  root too) attach as `owned = 0`, and attaching an `owned = 1` worktree never
  downgrades it (`MAX(owned)` upsert). Session deletion and project deletion never
  delete worktrees; a `queue_prompt` task targeting a deleted session is not
  cascade-deleted (manual run then returns `404 TARGET_UNAVAILABLE`).
- **Worktree reclaim and session-deletion guards:** worktree reclaim
  (`DELETE /api/worktrees` or Settings & tools → Worktrees) requires
  `owned = 1` on a non-symlink record inside the server worktrees root
  (`~/.stoa/worktrees`, anchored to the OS home directory), a `.git` regular file
  whose gitdir/common-dir layout matches the recorded repository, explicit
  confirmation (`confirm: true` plus `confirmation` strictly equal to `path`, and
  `deleteBranch` and `deleteSessions` booleans when given — non-boolean values
  return `400`), and refuses non-Stoa paths (`400`), unowned
  or unknown `worktrees` records (`409`), sibling-prefix paths, the worktrees root
  itself, traversal, home/drive roots, symlink/junction escapes (at the target or
  inside its tree), lost `.git` linkage, plain non-worktree directories, and
  cross-repository ownership mismatches. It **refuses dirty worktrees of every
  kind** — staged, unstaged, untracked, or ignored-only changes (`git status
--porcelain=v1 -z --untracked-files=all --ignored` must be empty), nested git
  repositories, walk-size overflow (>100,000 entries), unproven ancestry of `HEAD`
  to a known base branch commit (`refs/heads/<b>` and `refs/remotes/origin/<b>`
  resolved for `<default>`, `main`, and `master` other than the worktree's own
  branch — `merge-base --is-ancestor` exit `0` on at least one resolved base
  proves merged, exit `1` on all bases refuses, and any other/uncertain exit or
  error code also refuses), locked/prunable/missing-main worktrees, or running
  inside the target. By default (`deleteSessions` omitted or `false`) it also
  refuses (`409`) whenever any session references the worktree (via
  `worktree_id`, or `worktree_path`/`working_directory`/`current_directory`
  equal to or inside it by lexical or canonical realpath comparison key).

  Attached Stoa-owned worktrees can be removed only via explicit
  `deleteSessions: true` (the confirmed Worktrees dialog flow lists every
  referencing session): first `precheckWorktreeRemoval` runs ALL safety prechecks
  above (read-only, without the occupancy refusal and without mutating git, disk,
  or sessions) so unsafe worktrees refuse with every session still intact; then
  each referencing session is stopped and permanently deleted via
  `claimSessionDeletion` → backend `kill` → `commitSessionDeletion` tombstone
  commit with `clearQueue`; then `deleteWorktree` re-runs `assertRemovableWorktree`
  and a final zero-session occupancy re-check (`409` if any session still
  references it) right before non-force `git worktree remove`. On partial failure
  during session deletion, the worktree is NOT removed and the error states how
  many referencing sessions (with names/ids) were already permanently deleted
  after their terminals were stopped plus the specific failure (claim failure
  keeps that row; kill failure keeps that row safely claimed for retry; commit
  failure after kill reports the stopped terminal whose row could not be
  deleted). On failure of the final removal after sessions were deleted, the
  non-`200` response states how many referencing sessions were already
  permanently deleted and that the worktree directory was kept. Clean removal
  uses non-force `git worktree remove` (no `rm` and never `--force`), prunes
  registrations, deletes the `worktrees` row, returns `200` with
  `deletedSessionIds`, and only for `feature/…` branches optionally deletes the
  branch with non-force `git branch -d` (`deleteBranch` route default `true`;
  non-`feature/` branches are kept and report `branchDeleted: false` without a
  warning); if `git branch -d` fails after the worktree was removed, it returns
  `200` with `branchDeleted: false` and a `warning`. Plain session deletion kills
  the backend under the canonical backend key
  and writes a `session_deletion_tombstones` fence (with SQLite insert/update
  triggers blocking re-creation or key changes onto a tombstoned key) before
  deleting the row; plain session deletion and project deletion never remove
  another session's worktree, a worktree shared with a remaining session, a
  source folder named by `working_directory`, or the main checkout even if row
  metadata is spoofed, and an `owned = 0` attached external worktree is never
  removed by worktree reclaim.

- **Git command construction and checkout scoping:** Git operates on the selected
  checkout's own index, branch, HEAD, and working tree (a linked worktree's
  operations never leak into or alter the base checkout). Every Git route enforces
  the approved-root `realpath` sandbox (`403` outside roots) and `isGitRepo` (`400`
  when not a repo) behind `server.ts` authentication, which sets `x-stoa-scope:
admin` on admitted HTTP requests (routes with an in-route `requireAdmin` check
  that header). Git runs via `execFile`/`execFileSync` argv arrays with no shell
  and `GIT_TERMINAL_PROMPT: "0"` on the sync status runner, and passes `--` before
  pathspecs. Branch names and refs starting with `-` are rejected and ref
  resolution passes `--end-of-options` to prevent option injection. Stage/unstage
  loops process requested files sequentially without cross-file rollback (`git add
-A` / `git reset HEAD` for all-files), so a mid-list failure returns non-200 after
  earlier files may already be staged/unstaged. Discard requires `path` and `file`
  (and `confirm` literal `true` — omitted `confirm` or any other value returns
  `400`), verifies the target path is inside the
  checkout, and fails honestly (non-200) on nonexistent untracked files or git
  errors. Discarding tracked (`git checkout -- <file>`, which restores from the
  **index**, not `HEAD`) or untracked (`unlinkSync` after checking the parent
  realpath is inside the checkout) changes is irreversible for uncommitted work.
- **Agent argv, models, and secrets:** session launches build clean argv tokens via
  `buildAgentArgs` — spawned without a shell for PTYs or quoted token-by-token
  (`shellQuoteArg`) at the tmux boundary. On the PTY path, Windows npm `.cmd`/
  `.bat` shims are unwrapped to their direct native executable target
  (`resolveNpmCmdShim`) or refused rather than spawned through a shell. **Stoa
  never auto-installs missing agent
  CLIs**: a missing executable fails launch with `Agent CLI "<binary>" was not
found — install it or add it to PATH` (never an install script, shell fallback,
  or substitute binary). Non-empty free-text model strings must
  pass `isSafeModel` (character allowlist: letters, digits, and `. _ - / : [ ]`
  only, with no trailing `:`; leading `-` is separately rejected by write boundaries
  such as `resolveStoredModel`); static-catalog models are constrained to the
  provider catalog. Scheduled `create_session` tasks validate `projectId` and an
  allowlisted non-`shell` agent id, require a non-blank `prompt` ≤20,000 chars, and
  hard-wire `auto_approve = 0` and `approval_mode = 'prompt'` both in
  `createTaskSession` and via SQLite triggers (`trg_sessions_task_approval_insert`
  and `trg_sessions_task_approval_update` on rows with non-null
  `task_occurrence_id`, not a table `CHECK`) — client flags, profiles, settings,
  or direct SQL writes cannot turn bypass on for task sessions. The task prompt is
  queued **exactly once to that new session's idle prompt queue** via
  `enqueuePromptIdempotent` keyed by `occurrenceId`, never in launch argv or a
  launch prompt flag. Secrets and API keys never go into logs or error summaries
  (summaries are capped at 200 chars); FreeHand connection arguments pass
  environment variable **names** (`--api-key-env`), never key values, and keys
  resolve from FreeHand's own credential store when the environment variable is
  unset. Idle queue delivery (`queueActor`) skips rate-limited sessions, running/
  error/dead statuses, and any status with a non-null `prompt` (open permission/
  trust dialog); it pastes only on explicit `idle` and submits via
  `pasteText(..., { enter: true })` (bracketed-paste + CR in one PTY write, or tmux
  buffer paste followed by `Enter`) — Stoa never pastes over a permission dialog
  or synthesizes bare Enter to force delivery.

## Threat model — supply-chain / persistence

Stoa runs AI coding agents in real terminals, so the highest-value target is
**arbitrary code execution on the host or in CI** via a self-propagating payload.
Such an attack persists by hooking every surface that auto-runs when you touch the
project. We defend each one.

The surface guard (`scripts/guard-surfaces.mjs`) **pins the EOL-normalized
byte-content (SHA-256)** of every file under a surface dir in
`security/surface-pins.json`, and fails on any deviation — so it catches a
_changed_ surface, not just a new one (e.g. trojaning `scripts/postinstall.js`
while leaving its `package.json` command string intact, or editing `.husky/pre-commit`).

| Surface                                                                                                                                                                                                                                                   | Auto-runs on                                                                                                                                                         | Defense                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **all** `package.json` scripts (lifecycle **and** `test`/`build`/…)                                                                                                                                                                                       | `npm install` / CI / you                                                                                                                                             | pinned exact-string; add/change/remove fails. A **lifecycle** script that invokes an **unpinned** file (e.g. `tools/run.js`) is itself a violation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| every file under `scripts/`, `.husky/`, `.github/`, `.claude/`, **`.cursor/`, `.gemini/`, `.codex/`, `.agents/`**, `security/` + root rule/config files (`.cursorrules`, `.windsurfrules`, `.mcp.json`, `.claude.json`, `.prettierrc`, `.prettierignore`) | the above + git/CI events + editor/agent config loads + prettier in hooks                                                                                            | **content-hash pinned**, any extension; any byte change or new file fails. Covers Cursor `hooks.json`/`mcp.json`/`environment.json`/`rules/*.mdc`, Gemini `settings.json`/`commands/*.toml`, and cross-tool `*/skills/*` roots — all schema-agnostically. Root prettier configs are pinned because Prettier `plugins` load code on `pre-commit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `.github/workflows/*`, composite `actions/*`                                                                                                                                                                                                              | every CI run                                                                                                                                                         | content-pinned; CI `permissions: contents: read`; actions SHA-pinned; **the CI guard runs the guard CODE from the BASE branch** (a PR can't weaken the logic); the _pins/config_ trust root is the CODEOWNERS review gate (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| the guard's own config + pins (`security/`)                                                                                                                                                                                                               | —                                                                                                                                                                    | byte-pinned **and** code-owned; `guard.config.json` is **fail-closed** — must be **tracked** (an untracked/gitignored config is ignored **and** flagged), can only WIDEN coverage / TIGHTEN limits, and `oversizeAllowlist` is **not** user-widenable, so it can never disarm the guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `.claude/*`, `.cursor/*`, `.gemini/*`, `.claude.json`, `.mcp.json` `hooks` + **MCP servers**                                                                                                                                                              | agent CLI start (Cursor hooks fire on `workspaceOpen` with **no approval**; Gemini folder-trust is **OFF by default**, so a committed `.gemini/` auto-execs ungated) | structured **JSON** scan: fails on any `hooks` key or any MCP server (the default `mcpAllowlist` is **empty** — Stoa ships no default-allowed MCP servers; only an explicit `mcpAllowlist` entry in a tracked `security/guard.config.json` can allow one). Shells/metachars/decoys, interpreter `-e`/`-r`/`--require`/`--import` preloads, code-injecting `env` (`NODE_OPTIONS`/`LD_PRELOAD`/…), bare package/module args (`npx <pkg>`, `python -m <mod>`), and dir-name spoofing are rejected — matching counts only a command basename or a file-like script argument's basename (case-insensitive). An _unparseable_ config is itself a violation. TOML agent configs such as `.codex/config.toml` are byte-pinned (not JSON-scanned) in-repo, so a re-pin is the (code-owned) review point. All **on top of** the byte-pin above |
| `.vscode/tasks.json`                                                                                                                                                                                                                                      | folder open                                                                                                                                                          | hard-fails if **tracked/committed** (we don't use it); an untracked local file only warns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| oversized / obfuscated blob anywhere (incl. `lib/`, `app/`)                                                                                                                                                                                               | bundled/run by CI or you                                                                                                                                             | repo-wide sweep: fails on >1 MB or minified/obfuscated source (`package-lock.json` and other lockfiles are on the non-widenable `oversizeAllowlist`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| committed credentials                                                                                                                                                                                                                                     | exfiltration                                                                                                                                                         | `gitleaks` (`secret-scan`) in CI; `.env*` gitignored (`.env.example` kept); enable GitHub push protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The guard runs in **both** the husky pre-commit hook (`.husky/pre-commit` runs
`node scripts/guard-surfaces.mjs` before `scripts/precommit.js` formats staged
files and runs `tsc --noEmit`) and the CI **`surface-guard`** job.

A **hook** or an **MCP server entry** (unless explicitly allowlisted in a tracked `security/guard.config.json` — the default allowlist is empty) in any agent config hard-fails
**even when the config is untracked/gitignored** (`.claude/settings.local.json`, a
local `.mcp.json`, `.claude.json`) — that gitignored-and-invisible-to-review file
is the exact persistence vector an attacker picks, so advisory-only would let it
slide. A merely _unpinned_ benign local file (an `.md` note, your own
`.vscode/tasks.json`) is an **advisory warning** only, so it never blocks
unrelated commits. (CI only sees committed files — a gitignored config is caught
by the local **pre-commit** run, not by CI; keep the hook installed.)

### Hardening details & known limits

Adversarial reviews drove these mitigations (each is regression-tested):

- **MCP/hook configs that aren't under a surface dir** (`.mcp.json`, `.claude.json`)
  are byte-pinned as **root surface files**, so the structured allow-check is
  defense-in-depth, not the sole gate — a committed config can't add a server
  without a code-owned re-pin. The allow-check matches the command basename or a
  **file-like** arg only, so `npx <pkg>` (registry confusion), `python -m <mod>`,
  `node -r/--require/--import` preloads, dir-name spoofs, and code-injecting `env`
  (`NODE_OPTIONS`/`LD_PRELOAD`/`NODE_PATH`/…) are all rejected.
- **Git submodules** can't be byte-pinned (their contents live in another repo) and
  auto-load on `clone --recurse-submodules`, so a submodule mounted at/under a
  surface path is a hard violation, and a surface file _inside_ a submodule routes
  as committed → violation (not advisory). **Symlinked** surface dirs are rejected
  for the same reason (the link target isn't scanned).
- **Lifecycle script targets** are pinned even when **extensionless** (`postinstall:
"node ./bin/setup"`), and the gitignored-drop walk covers files `git ls-files`
  omits. `skipDirs` and `oversizeAllowlist` are **not** user-widenable (widening
  either would disarm the payload sweep).
- **Known limits (documented, low residual):** the structured TOML drift parser
  (`--global`) degrades to a whole-file hash alert on exotic inline tables (still
  not silent); Windows trailing-dot/space path folds are blocked by git's
  `core.protectNTFS` for committed paths rather than by the guard itself; and a
  **non-git** invocation (no CI/hook context) trusts a local `guard.config.json` —
  but `skipDirs`/`oversizeAllowlist` are non-widenable regardless, so it can't
  disarm the payload sweep. The real enforcement contexts (CI, pre-commit) are
  always git.

**When you legitimately change a surface**, re-pin in the SAME PR:

```sh
node scripts/guard-surfaces.mjs --update    # regenerates security/surface-pins.json
```

**The pins are the trust root, and CODEOWNERS review is what protects them.** The
CI job runs the guard _code_ from the base branch (so a PR can't weaken the guard
logic), but it reads `security/surface-pins.json` from the PR head — so a PR that
trojans a surface **and** re-pins it would pass the byte-pin check on content alone.
What stops that is the human gate: because `security/` is code-owned (`.github/CODEOWNERS`
also owns `SECURITY.md` and `scripts/guard-surfaces.mjs`), a re-pin cannot merge
without a code-owner's review. This only holds when branch protection has
**"Require review from Code Owners"** enabled (see below) — without it, a re-pin is
unreviewed and the guard's byte-pin layer can be silently re-baselined.

### Reuse in another repo (drop-in)

`scripts/guard-surfaces.mjs` is **self-contained and zero-dependency** (node
builtins only). To protect any other repo:

```sh
cp scripts/guard-surfaces.mjs <repo>/scripts/
cd <repo> && node scripts/guard-surfaces.mjs --init
```

`--init` pins the current surfaces, wires a pre-commit hook (husky if present,
else a native `.git/hooks/pre-commit`), and writes `.github/workflows/surface-guard.yml`.
Commit `security/surface-pins.json`, then add the **`surface-guard`** check to that
repo's required status checks **and code-own `security/` + `scripts/`** (the guard
only blocks when the CI check is required and the trust root is reviewed). Tune for
non-npm layouts (Python/Go/monorepo) with an optional `security/guard.config.json`
overriding a subset of the defaults (`surfaceDirs`, `surfaceFiles`, `scriptExts`,
`mcpAllowlist`, `globalTargets`, …) — e.g. add `GEMINI.md`/`AGENTS.md`/`CLAUDE.md`
to `surfaceFiles` to pin those agent-instruction files too (left unpinned by
default since they double as hand-edited docs); absent ⇒ baked defaults. Overrides are
**fail-closed** — the config must be a **tracked** file (an untracked/gitignored one
is ignored and flagged), coverage lists are unioned with the defaults (never shrunk),
`maxFileBytes` can only drop, and `oversizeAllowlist` is **not** user-widenable, so
a committed config can't disarm the guard.

## Running agents safely

- **Treat an untrusted repo as hostile code.** Opening one with Claude Code, Codex,
  Cursor, Gemini CLI, or another agent can mean remote code execution: a malicious
  `.claude/settings.local.json` hook, a `.mcp.json` / `.cursor/mcp.json` /
  `.gemini/settings.json` MCP server, or a `.cursor/hooks.json` (runs on
  `workspaceOpen` with no approval) / Gemini `hooks` block (folder-trust is off by
  default) can execute commands the moment you open the project. Review those
  files before trusting a repo.
- **Understand auto-approve / permission-bypass modes.** Stoa sessions launch with
  interactive permission prompts by default unless you opt into an agent's bypass
  mode. Bypass flags — Claude Code `--dangerously-skip-permissions`, Codex
  `--dangerously-bypass-approvals-and-sandbox`, Hermes/Kimi/Qwen `--yolo`, OpenCode
  `--auto` — tell the agent to run shell commands and edit files without asking
  you (Kilo Code, Prime Agent, FreeHand, and plain Terminal sessions have no
  bypass toggle). Combined with a hostile repo (or poisoned web/issue content an
  agent reads), that turns prompt injection into immediate code execution as your
  OS user. Scheduled `create_session` tasks keep auto-approve hard-wired off on
  the server; keep it off for manual sessions on code you don't fully trust.
- **Agents are not sandboxed by Stoa's API roots.** An agent running in a terminal
  inherits your user account's access to `~/.ssh`, cloud credentials, other
  repositories, and the network. If you need stronger isolation for untrusted work,
  run Stoa or the session inside a dedicated OS user account, VM, or container with
  only the mounts and credentials that task needs.

## Out-of-repo persistence (global agent configs)

Once _any_ code runs (a script, a hook, or a hijacked auto-approve agent obeying a
poisoned instruction), it can write your **global** agent configs to re-run itself
in **every future session, in any repo** — e.g. an `mcpServers` entry in
`~/.codex/config.toml` or `~/.claude.json`, a global hook in `~/.claude/settings.json`
or `~/.cursor/hooks.json`, or a shell-rc / cron entry. **The repo guard is a
commit-time tripwire for the repo — it cannot see or prevent this**, which is a
runtime concern on your machine.

Two complementary mitigations:

- **Detect drift** (machine-local; run after setting up your agent configs, and
  periodically or after a session you're unsure about):

  ```sh
  node scripts/guard-surfaces.mjs --global --update   # write baseline to ~/.stoa/global-baseline.json
  node scripts/guard-surfaces.mjs --global            # alert on any new/changed MCP server or hook
  ```

  `--global` hashes/diffs a fixed set of home-directory agent config files:
  `~/.codex/config.toml`, `~/.hermes/config.toml`, `~/.claude.json`,
  `~/.claude/settings.json`, `~/.cursor/mcp.json`, `~/.cursor/hooks.json`, and
  `~/.gemini/settings.json` (with a whole-file hash fallback alert on TOML files its
  structured drift parser can't reduce cleanly). It alerts on newly appeared config
  files, newly added MCP server entries, a `hooks` block that was not in the baseline,
  and any other content-hash change to a watched file (and emits notes for watched
  files removed since the baseline) — every alert is relative to your baseline.

  This is **detection, not prevention** — it fires _after_ a payload ran, and only
  watches those files. It does **not** watch shell rc files or cron entries,
  system-wide settings (`/etc/gemini-cli/*`, `C:\ProgramData\Cursor\hooks.json`),
  or per-extension manifests (`~/.gemini/extensions/*/`). Baseline your known-good
  setup first so pre-existing entries don't mask later changes, and review any
  unexpected entry that appears in a diff rather than blindly re-baselining.

- **Reduce the chance of the write:** do not run auto-approve agents on untrusted
  repositories, and isolate risky work under a separate OS user or container/VM
  that cannot write to your real `~` config directories.

## Recommended repo settings (one-time, in GitHub UI)

- Branch protection on `main` → **required status checks**: add **`surface-guard`**,
  **`secret-scan`**, **`prettier-check`**, and **`kb-gate`** alongside
  `ubuntu-latest` /
  `windows-latest` / `macos-latest`.
  **This is load-bearing** — the CI guard only _blocks_ a malicious PR once it's a
  required check (a local git hook is bypassable with `git commit --no-verify` or
  can be absent on a fresh clone).
- Branch protection: also require PR + **review from Code Owners** (and **Do not
  allow bypassing the above settings** / include administrators). `.github/CODEOWNERS`
  already assigns ownership for `/.github/`, `/.claude/`, `/security/`, `/scripts/`,
  `/.vscode/`, `/package.json`, `/package-lock.json`, `/.husky/`, `/.mcp.json`,
  `/CLAUDE.md`, `/AGENTS.md`, and `/SECURITY.md` — verify it stays in sync with
  `guard-surfaces.mjs` changes.
- Enable **secret scanning** + **push protection**.
- Enable **Dependabot** alerts/updates; keep `package-lock.json` committed.
- Rotate any credential that was exposed to a compromised machine — assume burned.
