# Stoa product specification

Stoa is a self-hosted, mobile-friendly cockpit for AI coding agents and plain shell terminals, running natively on Windows, macOS, and Linux from one custom Node server on `http://127.0.0.1:3011` by default. Its entire product surface is six destinations — **Sessions**, **Projects**, **Tasks**, **Search**, **Files**, **Git** — plus the session list, New session action, and tab/split-pane terminal workspace. Worktrees live inside **Sessions** and **Git**, never as a seventh navigation destination.

## Navigation and accessibility

- Primary navigation renders exactly `Sessions`, `Projects`, `Tasks`, `Search`, `Files`, `Git` in that order from one shared `PRIMARY_NAV_ITEMS` list. Sessions maps to the terminal workspace; the other five open their own view tabs.
- The same six items and handlers appear in three presentations:
  - **Expanded desktop sidebar**: session list, New session action, nav rows, and resizable width (220–520px, default 240px).
  - **Collapsed desktop icon rail**: individually labelled icon buttons for the same six destinations, New session, an explicit expand control, and `Mod+B`.
  - **Mobile drawer** (below 768px): closed initially, opened from a labelled drawer trigger button.
- Icon-only buttons have accessible names; disclosures expose `aria-expanded` and `aria-controls`; all controls have visible focus rings and logical tab order. The mobile drawer has `role="dialog"` and `aria-modal="true"`, moves focus inside on open, traps Tab/Shift+Tab, keeps background content inert while open, restores body scroll on close, and returns focus to the trigger after Close, backdrop, Escape, or deferred dialog close autofocus.
- Global shortcuts never hijack terminal input: `Mod+B` and global keybindings do not fire as app shortcuts while focus is inside `.xterm` or text inputs.
- Browser `localStorage` retains pane/tab layout (`stoa-pane-state`), desktop rail collapse (`stoa:sidebar-collapsed`), sidebar width (`stoa:desktop-sidebar-width`), and theme (`theme` via next-themes) — never in SQLite.

## Agent harnesses and plain shell

Stoa preserves all nine agent harnesses and plain **Terminal** (`shell`) on Windows, macOS, and Linux (`PROVIDER_IDS` / `PROVIDERS`):

| Harness      | Id         | Binary        | Verified capabilities / flags                                                                         |
| ------------ | ---------- | ------------- | ----------------------------------------------------------------------------------------------------- |
| Claude Code  | `claude`   | `claude`      | `--model`, `--resume`, native fork, `--dangerously-skip-permissions`, positional prompt, `--settings` |
| Codex        | `codex`    | `codex`       | `--model`, bypass flag, positional prompt; resume/fork off                                            |
| Hermes Agent | `hermes`   | `hermes`      | `-m` model, `--resume`, `--yolo`; prompt via idle queue                                               |
| Kilo Code    | `kilo`     | `kilo`        | Free-text `--model`; auto-approve/resume/fork off                                                     |
| Kimi Code    | `kimi`     | `kimi`        | `-m` model, `--session` resume, `--yolo`; prompt via idle queue                                       |
| Prime Agent  | `prime`    | `prime-agent` | Binary `prime-agent`; free-text `--model`; auto-approve/resume/fork off                               |
| OpenCode     | `opencode` | `opencode`    | No launch model flag (`/models` in session); `--auto`, `--prompt`                                     |
| FreeHand     | `freehand` | `freehand`    | `--model` routing; key passed as env var NAME (`--api-key-env`), never value                          |
| Qwen Code    | `qwen`     | `qwen`        | `-m` model, `--yolo`, `--prompt-interactive`; resume/fork off                                         |
| Terminal     | `shell`    | OS shell      | `defaultInteractiveShell()`; no model, auto-approve, prompt, or resume flags                          |

`buildAgentArgs` returns clean, unquoted `{ binary, args }` tokens for shell-less spawn; callers never shell-quote or pre-escape them. Models pass `isSafeModel` and static/free-text catalog rules (blank model omits the flag). Auto-approve is opt-in per interactive session only where a real bypass flag exists.

## Durable sessions, resume, relaunch, and fork

- All session operations go through `getSessionBackend()`. Backend defaults to tmux on macOS/Linux and native `pty` (ConPTY/PTY) on Windows (`STOA_BACKEND` overrides; never WSL/tmux on Windows). tmux sessions and out-of-process PTY-host daemon sessions survive Stoa server restarts; in-process sessions survive browser disconnects. Socket disconnect detaches viewers without killing a live session.
- Resume is supported only where `supportsResume` (`claude`, `hermes`, `kimi`) using the provider's `resumeFlag` and captured session id. Providers with `restoresModelOnResume` (Claude) omit `--model` on resume/fork. Validated `settingsFile` names (a file name in Claude's config dir, never an arbitrary path, Claude only) persist across fresh, resume, and fork launches.
- Relaunch is explicit (`attach` with `spawn` after exit): respawns the stored provider, model, cwd, settings, and launch options in a fresh process. A socket reconnect after exit never auto-respawns, and input to an exited PTY is blocked until relaunch.
- Fork (`POST /api/sessions/[id]/fork`, agent sessions) follows provider capability:
  - `supportsFork` (Claude): `forkMode: "native"` — first attach runs `--resume <parent claude_session_id> --fork-session`; the child captures its own conversation id.
  - Other agents: `forkMode: "scrollback"` — fresh launch seeded once via the idle prompt queue with up to 200 sanitized parent rendered lines (≤16,000 chars); a dead/unreadable parent degrades to a fresh unseeded session, never emitting parent resume or `--fork-session`. Plain `shell` has no agent fork.

## Terminal streaming, viewers, and backpressure

- `/ws/terminal` uses **JSON text frames only** (no binary protocol). Client → server: `attach` (`key`, optional `spawn { binary?, args?, cwd?, env? }`, `observer?`, `cols?`, `rows?`), `input` (`data`), `command` (`data` plus `\r`), and `resize` (`cols`, `rows` positive integers). Server → client: `reset`, `output` (`data`), `exit` (`code`), and `error` (`message`).
- Coherent attach delivers `reset` + rendered snapshot + buffered boundary bytes + live stream exactly once, with no gap or duplicate (including `reset` on an empty snapshot). An exit racing attach is held until after snapshot and final output. Reconnect repaints from a fresh `attach` snapshot including bytes produced while away.
- Overlapping attaches elect one winner and detach the loser's handle. Multiple viewers each receive live output once, and a new viewer never resets an already-attached viewer's screen. PTY size is the minimum over non-observer viewers; unchanged or invalid resize frames are dropped before SIGWINCH. `observer: true` preview sockets ignore input/resize and do not affect sizing (a socket mode, not an auth scope).
- `exit` is delivered once with its code. Attach backlog and socket `bufferedAmount` are capped at 4 MiB: overflow closes that viewer socket fail-closed with no partial tail and no fabricated `exit`/`error` frame; the client recovers by reconnecting for a fresh snapshot.

## Copy, paste, Ctrl+C, and Android clipboard/IME

- **Selection copy**: Ctrl/Cmd+C with a non-empty selection, Ctrl+Shift+C, native `copy`, and toolbar Copy write exact selection text via `clipboard.writeText` (`execCommand("copy")` fallback) and zero bytes to the PTY. Focus outside the terminal is never intercepted.
- **Terminal-aware Ctrl+C**: with no non-empty selection (including empty-string selection), Ctrl+C sends `\x03` (ETX) once to the PTY and never writes clipboard. Selection → Ctrl+C copies without killing the command; clearing selection → Ctrl+C interrupts.
- **Exact-once paste**: native `paste` and Chromium default `insertFromPaste` never both fire for one paste; descendant targets in `.xterm` never double-deliver; toolbar Paste routes once through xterm paste, with a manual paste modal fallback when Clipboard API is unavailable. Consecutive pastes never accumulate textarea residue. LF/CRLF normalize to `\r`; with mode 2004 on, xterm wraps once in `ESC[200~`…`ESC[201~` and appends **no Enter**, so multiline and large (~600 KB mixed Unicode) pastes arrive exactly once with all characters intact as one block, never executing lines.
- **Android clipboard/image paste**: mobile clipboard paste uses the same exact-once bracketed path. Image paste/drop uploads via `/api/files/upload-temp` and inserts only the returned temp path once; image+text events cancel DOM default so the text payload is never pasted twice.
- **Android soft-keyboard normalizer** (`mobile-enter.ts` on xterm's helper textarea):
  - Never commits preedit text or sends `\r` mid-composition. IME Enter during composition defers to `compositionend` and emits committed text followed by exactly one `\r` (never LF; only the IME's trailing commit newline is stripped). Multi-line commits route through bracketed paste.
  - Enter after composition emits an immediate `\r`. Two genuine Enter presses emit two CRs — never cooldown-deduplicated.
  - Does not race xterm's deferred composition flush timer; non-cancelable `beforeinput` never double-sends paired `input` events; blur, external paste, textarea value clear, unpaired keydown, and rotation reconcile implicit composition termination.
  - Crossing 768px or toggling mobile input settings reuses one xterm instance, one WebSocket, and one textarea with no stacked `beforeinput`/composition listeners; touch scrolling and reconnect snapshots remain intact.

## Persistent tabs and split panes

- Layout is a binary split tree capped at `MAX_PANES = 4` supporting 1, 2, and 4 panes in horizontal and vertical splits with resizable persisted `sizes`. Each leaf pane owns independent `tabs`, `activeTabId`, and focused session; splitting, closing an inactive tab, or switching focus in one pane never clobbers another pane's tabs.
- Tabs are terminal tabs (`sessionId`, `attachedTmux`) or view tabs (`view` kind); non-terminal view tabs stay mounted while hidden. Layout persists in `localStorage` with strict parsing that normalizes malformed trees, duplicate ids, or out-of-range active ids without dropping live session bindings.
- `closePane` on the last pane and `closeTab` on a pane's only tab are refused unchanged. Closing a pane redistributes sizes and collapses one-child splits. Session deletion/death clears only matching tabs' session bindings. `canSplit` and `canClose` are false on phone viewports even with a persisted multi-pane tree.
- Desktop and mobile share one pane state and one active attachment per tab: crossing 768px or toggling the drawer never mounts duplicate desktop+mobile terminals or concurrent duplicate session subscriptions/WebSockets for a tab.

## Folder Projects and cwd invariant

- A Project is a folder (`id`, `name`, `directory`, timestamps) for grouping and containment. Under Automatic project choice (unscoped session create), `ensureProjectForDirectory` files an eligible session under the **deepest containing registered project** by path segment boundary (`site` never contains `site-admin`) or registers the requested existing folder itself. Keys fold separators and drive-letter case on Windows; POSIX case is significant.
- Auto-registration is narrow: only unscoped agent creates in an existing registrable folder. Plain `shell` sessions, nonexistent paths/regular files, home roots, volume/drive/UNC roots, Stoa's `STOA_HOME`/`~/.stoa` tree, and existing-worktree attaches are never auto-registered and stay **Unfiled** (`project_id IS NULL` under Unfiled sessions, never a placeholder row/sentinel).
- **cwd invariant**: `working_directory` is the exact canonical requested directory (or validated worktree path), never rewritten to project root by filing, re-filing, project edit, or removal. Explicit `projectId` bounds cwd to that project's canonical realpath (`403` on escape); `..` and symlink/junction escapes are refused.
- **Removal preserves source, sessions, and cwd**: deleting a project removes grouping only — sessions become Unfiled (`ON DELETE SET NULL` plus explicit clearing) and stay in DB/UI, folders and worktrees stay on disk (no worktree side-effect deletion), and cwd strings do not change.

## Worktrees inside Sessions and Git

Worktrees are created, attached, displayed, inspected, and explicitly removed inside **Sessions** (New session worktree options, worktree-backed session cards/shared-checkout warnings, worktree list/inspector) and **Git** (checkout/worktree selector and branch context). `GET /api/worktrees` returns `{ path, branch, projectId, projectName, attached, sessionId, sessionName, dirty, ahead, behind }`, orphans (`attached: false`) first.

- **Create**: `POST /api/sessions` with `useWorktree: true` (`featureName?`, `baseBranch?`) creates a linked worktree under Stoa's worktrees root on its own branch, persists `worktrees.owned = 1`, binds `worktree_id`/`worktree_path`, and spawns with the worktree path as cwd. Branch/base resolution, Git creation, row persistence, or binding failure fails session creation, cleans partial owned state where safe, and **never falls back** to the source checkout or an unverified directory (zero source-checkout spawns).
- **Attach existing**: `existingWorktreePath` verifies canonical realpath, live `git worktree list --porcelain` registration as a linked worktree, and a matching Git common dir of the expected repository; the main checkout is rejected and the branch comes from Git. External worktrees are allowed and recorded as `owned = 0`. It never auto-registers projects and runs with that worktree as cwd.
- **Explicit removal only** (`DELETE /api/worktrees`): requires `confirm: true`, `confirmation` equal to `path` exactly, an `owned = 1` record (unknown or `owned = 0` refused `409`), containment in Stoa's worktree root, and zero referencing sessions (`worktree_id`, `worktree_path`, `working_directory`, `current_directory` including subdirectories → `409`). Session deletion never removes a worktree.
- Removal runs non-force `git worktree remove` (never `--force` or recursive `rm`) after revalidating safety and **refuses fail-closed** on:
  - **dirty** tracked/staged changes, **untracked** files, or **ignored** files (`git status --porcelain=v1 -z --untracked-files=all --ignored` non-empty);
  - **nested** repos/submodules (any inner `.git`), special non-file/non-dir entries, walk-entry overflow, **symlink**/**junction** links that are broken or escape/redirect outside the canonical root, mismatched `.git` gitfile or common dir, or unregistered/prunable target;
  - **ahead**/unmerged commits (HEAD not proven ancestor of a base ref), detached/unborn HEAD, unsafe branch name, locked worktree, missing main checkout, main/source checkout path, server cwd inside target, or **uncertain** Git checks (`merge-base --is-ancestor` exit other than 0/1, `git status`/`rev-parse` failure, or no resolvable base branch).
    Optional branch cleanup uses non-force `git branch -d` only for merged Stoa-created `feature/` branches.

## Focused Git

- Git operates on one checkout `path` (session cwd or worktree path) inside allowed roots. Linked worktrees have independent branch, HEAD, index, working tree, and history; base-checkout uncommitted changes appear only as informational `baseWorktree { path, branch, count }`, never mixed into lists.
- Features: `GET /api/git/status` (`branch`, `ahead`, `behind`, `staged`, `unstaged`, `untracked`, per-file `?file=&staged=` diff), branch list (`GET /api/git/branch`) and create/switch branch (`POST /api/git/branch` via `git checkout -b`, never resetting existing branches), stage (`POST /api/git/stage`), unstage (`POST /api/git/unstage`), commit staged files (`POST /api/git/commit`, optional new branch on main/master), history and commit/file diffs (`/api/git/history`, `/history/[hash]`, `/history/[hash]/diff`), and explicit single-file discard (`POST /api/git/discard`, literal single `file` path only, `confirm` refused `400` when provided unless literal `true`; UI passes `confirm: true` explicitly). `GET /api/git/root`, `POST /api/git/check`, and `GET /api/sessions/[id]/diff` cover root/repo discovery and cumulative session diff.
- All Git runs through structured `runGit`/`execFile` argv (`shell: false`, `windowsHide`, bounded timeout/buffers, `--` before pathspecs/revisions, `-z` porcelain parsing for spaces/non-ASCII/newlines, leading `-` option-shaped refs and NUL rejected). Non-zero exits return structured 4xx/5xx errors — never fake or partial success; non-git `path` returns `400`.

## Durable Tasks

- Fire **only while the Stoa server process is running**. Rules (`schedule.kind`): `once` (`runAt` future ISO instant with offset/`Z`), `interval` (`everyMinutes` integer 5–43,200 + `anchorAt`), `daily` (`hour`, `minute`), `weekly` (non-empty ISO `weekdays` 1–7 + `hour`, `minute`). `daily`/`weekly` require a valid IANA `timezone` resolved by calendar day across DST. `missedPolicy` is `skip` (default) or `catchup_once`; unknown fields rejected.
- Exactly two action kinds; unknown kinds or extra fields (`autoApprove`, `approvalMode`) rejected `422`:
  - `queue_prompt` (`{ kind: "queue_prompt", sessionId, prompt }`): queues prompt (≤20,000 chars, non-blank after control stripping) for an **existing live session** (`status !== "dead"`). Delivery uses the idle prompt queue at an `idle` rendered-screen boundary with no open permission/trust prompt, one prompt per idle period, dequeued only after paste succeeds.
  - `create_session` (`{ kind: "create_session", projectId, agentType, model, name, prompt }`): creates a session in a **registered project** (`projectId` required) with one of the nine agents (never `shell`), safe model, name ≤80 chars, and one seed prompt (launch flag if supported, else idle queue). Auto-approve is **hard-wired off** (`auto_approve = 0`, `approval_mode = 'prompt'`) on the server, enforced by session service and DB insert/update guards. (General HTTP per-session queue adds allow up to 100,000 chars with optional `clientId` idempotency.)
- Lifecycle and history:
  - `POST /api/tasks/[id]/pause` stops future timer fires without killing sessions, in-flight turns, or active `dispatching` occurrences.
  - `POST /api/tasks/[id]/resume` re-arms future cadence from now without backlog replay; a spent `once` stays disabled with `nextRunAt: null`.
  - `POST /api/tasks/[id]/run` creates a manual occurrence (works while paused, leaves `enabled` and cadence unchanged), refuses overlap with an active occurrence (`409 OVERLAP_CONFLICT` with `activeOccurrenceId`), and honors `idempotencyKey` replay dedupe.
  - `DELETE /api/tasks/[id]` permanently deletes the task and cascades its occurrences. `GET /api/tasks` and `GET /api/tasks/[id]/occurrences` paginate (`limit` default 50 max 100, `nextOffset`) immutable history.
  - At most one `dispatching` occurrence per task (partial unique index); overlapping timer instants record `skipped_overlap`. Statuses: `dispatching`, `delivered`, `failed`, `interrupted`, `missed`, `skipped_overlap`, `canceled`. Rows store version, kind, scheduled instant, timestamps, `sessionId` when known, `failureCode`, and bounded `errorSummary` without prompt bodies/secrets. Material edits (`action`, `schedule`, `timezone`) bump `version` (`409 REVISION_CONFLICT` on stale writes); `actionHash` mismatch fails closed before side effects.
- **Conservative startup recovery** runs before the scheduler's first fire and never auto-retries failed/interrupted rows:
  - Unfinished `queue_prompt` whose queue delivery cannot be proven becomes `interrupted` (never blindly re-sent).
  - Ambiguous `create_session` whose session identity cannot be established becomes `failed` (`RECOVERY_BLOCKED`) **and pauses the task** (`enabled = false`); proven identity reconciles to that session without creating a duplicate.
  - Missed downtime instants: `skip` writes one bounded `missed` record and jumps to the next future instant; `catchup_once` fires only the latest missed instant if ≤15 minutes old and coalesces older ones into one `missed` record.

## Search

- Deterministic bounded search (never a model chat) across five tabs (`aria-label="Search scope"`): **Content** (bundled `@vscode/ripgrep` via `buildSearchArgs` with `--` before query, `maxResults` 1–1000 default 100 / UI cap 100, query ≤500 chars and UI min 3, `contextLines` 0–10, case/fixed-string/glob options, line/column fields), **File names** (bounded recursive listing, default depth 2 / max 8 / UI depth 4, entry- and limit-bounded), **Sessions**, **Projects**, and **Tasks** (bounded matching over loaded entities).
- Roots are chosen from approved project, session, or worktree roots and must `realpath` inside allowed roots (`403` on `..`, sibling-prefix traps like `workspace` vs `workspace-sibling`, or escaping symlink/junction targets). Results are realpath-filtered inside the root, filename recursion never traverses link escapes, and content search never returns binary bytes past NUL cutoff. Opened results stay inside contained Files/Git routes.

## Files

- **Lazy tree**: `GET /api/files?path=...` returns direct children only with no preloaded `children` arrays; expanding a directory fetches that level. Only `node_modules`, `.git`, `.venv`, and `venv` are excluded — dotfiles, `.env`, and gitignored/build files remain visible. Bounded recursion is for filename search only and never follows directory symlinks/junctions (lists link nodes without enumerating targets; cycle-safe). Admin `browse=true` is a shallow folder-picker listing and never returns file contents.
- **Text editor and honest binary**: Files includes a CodeMirror text editor backed by `GET`/`POST /api/files/content` (admin). Reads return UTF-8 text up to 1 MiB with byte `size`. Binary files return `isBinary: true` and a placeholder notice rather than raw bytes; files >1 MiB return a size-limit notice instead of partial text; directory or missing-file reads return errors.
- **Contained text create-save and terminal image upload only**: `POST /api/files/content` (admin) is the only workspace file mutation — creates or saves UTF-8 string content ≤1 MiB inside allowed roots via `resolveRealSandboxedWritePath` (nearest existing realpath ancestor inside a root, no link escapes, no auto-created parent directories, no partial writes on invalid/oversize input). No rename, delete, mkdir, or binary-write route. `POST /api/files/upload-temp` (admin) accepts allowlisted image MIME types ≤5 MiB decoded (`413` above) with exclusive-create into OS temp `stoa-screenshots` and returns `{ path }`. DB files/sidecars, master token, and Stoa state files are refused even under broad roots.

## Explicit exclusions

None of these surfaces, routes, or navigation entries exist:

- Workflows, workflow designers, DAGs, or pipelines.
- Dispatch, Fleet, conductors, workers, or background multi-agent supervision.
- Verdicts or verdict inboxes; Live Wall; Agent Monitor; Notes.
- Custom commands or command-generation tooling.
- MCP orchestration of agents, MCP elicitation brokers, or cross-agent tool servers.
- Shared memory or inter-agent messaging/channels.
- Usage, token-cost, or spend dashboards/telemetry.
- Sharing dialogs, public tunneling, or public network exposure.
- Other orchestration/admin consoles, dev-server managers, or push notification systems; and never any seventh top-level navigation item (including a separate Worktrees destination).
