# 16 · Sessions: API routes (app/api/sessions, tmux, backend)

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `session-api`
- **Scope:** Sessions: API routes (app/api/sessions, tmux, backend).
- **Tasks:** 9 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −685 lines

## Task index

| ID               | Type      | Severity | Title                                                                                                  | Lines removed |
| ---------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------ | ------------: |
| `session-api-B1` | bug       | critical | Deleting a session force-removes its worktree while another session still works in it                  |             5 |
| `session-api-B2` | bug       | high     | Status poll stores another session's Claude conversation id when two sessions share a folder           |            60 |
| `session-api-B3` | bug       | high     | "Fresh start" opens the new session without the summary unless Claude shows an auto-accept status line |            40 |
| `session-api-B4` | bug       | high     | Renaming a worktree session deletes its pushed branch and leaves branch_name stale                     |            20 |
| `session-api-B5` | bug       | high     | Prompts queued through the API are never delivered: the routes and server.ts hold two separate queues  |             0 |
| `session-api-B6` | bug       | high     | A renamed live session disappears from status, notifications, the queue and the auto features          |             0 |
| `session-api-B7` | bug       | medium   | Session summaries never read the Claude transcript, only the last 500 screen lines                     |            45 |
| `session-api-B8` | bug       | medium   | Kill all leaves renamed agents running but deletes their rows, and can skip parents of forks           |             0 |
| `session-api-B9` | bug       | medium   | The "Stop the agent before rewinding" check can never fire                                             |             0 |
| `session-api-D1` | dead-code | high     | Three session routes nothing calls: /pr, /preview and /events                                          |           515 |

## Bug fixes

### `session-api-B1` · Deleting a session force-removes its worktree while another session still works in it

- **Severity:** critical · **Confidence:** high
- **Files:** `app/api/sessions/[id]/route.ts`, `lib/worktrees.ts`, `app/api/sessions/[id]/summarize/route.ts`, `app/api/worktrees/route.ts`, `test/session-delete-route.test.ts`
- **Find:** in `app/api/sessions/[id]/route.ts`, the line `if (claimedSession.worktree_paths) {`
- **Symbol:** `DELETE`

**Problem.** Lines 681-694: `if (claimedSession.worktree_path && isStoaWorktree(claimedSession.worktree_path))` leads straight to `await deleteWorktree(worktreePath, mainRepoPath ?? path.dirname(worktreePath), false)`. Nothing checks other sessions. The worker loop (697-712) and `removeWorkspace(workspaceDir, stoaChildren)` (670-675) behave the same. deleteWorktree runs `git worktree remove <path> --force`, then falls back to `fs.promises.rm(worktreePath, { recursive: true, force: true })` (lib/worktrees.ts:181-206).

A second session in the same folder is easy to get. "Fresh start" (components/SessionCard.tsx:499-512) inserts the new row with the original's pane cwd, `null, // no parent - fresh start`, and no worktree_path (summarize/route.ts:378-390). The 409 that protects sessions with forks therefore does not apply.

The sibling reclaim route already refuses this case: `Worktree is in use by a session — delete the session first` (app/api/worktrees/route.ts:162-171). No test pins the removal: test/session-delete-route.test.ts mocks `isStoaWorktree: () => false`.

**Failure scenario.** 1) Session S has its own worktree W. 2) The user picks "Fresh start" on S, which creates "S (fresh)" running in W. 3) The user deletes the old S. DELETE force-removes W under the running fresh session, so every uncommitted change is lost and the agent sits in a deleted directory. The same happens to any session whose working directory is W or a folder inside it, and to multi-repo workspaces.

**Change.**

1. Import `normalizeWorktreePath` from "@/lib/worktrees".

2. Just above line 655 (after commitConductorSessionDeletion, so the deleted rows are already gone) add:

```ts
// Keep a folder that a remaining session still works in (a "Fresh start", or
// a session started there). It stays reclaimable from the Worktrees view.
const stillUsed = (dir: string) => {
  const root = normalizeWorktreePath(dir);
  return (queries.getAllSessions(db).all() as Session[]).some((s) => {
    const cwd = normalizeWorktreePath(s.working_directory);
    return cwd === root || cwd.startsWith(root + path.sep);
  });
};
```

3. Line 670 becomes `if (stoaChildren.length > 0 && !stillUsed(workspaceDir)) {`.

4. Replace the two duplicated cleanup blocks (678-712) with one loop:

```ts
for (const owner of [claimedSession, ...deletionPlan.interactiveWorkers]) {
  const worktreePath = owner.worktree_path;
  if (!worktreePath || !isStoaWorktree(worktreePath) || stillUsed(worktreePath))
    continue;
  runInBackground(async () => {
    const mainRepoPath = await getMainRepoPath(worktreePath);
    await deleteWorktree(
      worktreePath,
      mainRepoPath ?? path.dirname(worktreePath),
      false
    );
  }, `cleanup-worktree-${owner.id}`);
}
```

**Regression test.** In test/session-delete-route.test.ts make the mocks usable: `isStoaWorktree: (p) => p.startsWith("/wt/")`, `normalizeWorktreePath: (p) => p`, `getMainRepoPath: async () => "/repo"`, `deleteWorktree: state.deleteWorktree`, and `runInBackground: (task) => task()`. Case 1: S has worktree_path and working_directory `/wt/feat`, and a second row has working_directory `/wt/feat`. DELETE S returns 200 and deleteWorktree is NOT called. Case 2: only S exists, and deleteWorktree is called with (`/wt/feat`, `/repo`, false).

**Verify.** `npm run test:unit -- test/session-delete-route.test.ts` · `npx tsc --noEmit`

**Risk.** Low. A kept worktree is not removed later when the second session is deleted, because that row has no worktree_path. It then shows as an orphan in the Worktrees view and can be reclaimed there. `stillUsed` is only called for Stoa worktrees, so the existing mocks in the two test files that import this route are unaffected.

**Commit.** `fix(session-api): Deleting a session force-removes its worktree while another session still works in it`

### `session-api-B2` · Status poll stores another session's Claude conversation id when two sessions share a folder

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/sessions/status/route.ts`, `app/api/sessions/[id]/last-reply/route.ts`, `lib/fork.ts`, `lib/providers.ts`, `test/status-route-cwd.test.ts`, `test/status-route-kimi.test.ts`
- **Find:** in `app/api/sessions/status/route.ts`, the line `function getClaudeSessionIdFromFiles(projectPath: string): string | null {`
- **Symbol:** `getClaudeSessionIdFromFiles`

**Problem.** For Claude the id is the newest `<uuid>.jsonl` in the folder's project dir: `if (mostRecent && Date.now() - mostRecentTime < 5 * 60 * 1000) return mostRecent;` (185-187). It never checks whether another session owns that id. The result is cached in `resolvedSessionIds` (356) and written with `UPDATE sessions SET claude_session_id = ? WHERE id = ? AND (claude_session_id IS NULL OR claude_session_id != ?)` (443), so it also overwrites a correct stored id.

A session has no transcript of its own before its first turn (lib/fork.ts:39-40: "has not had its first turn yet (so it has no own `claude_session_id`)"). The same file names this hazard for Kimi (252-253): "a cwd-keyed on-disk fallback could resolve a stale same-cwd id".

buildAgentArgs prefers `--resume <claude_session_id>` over `--resume <parent> --fork-session` (lib/providers.ts:236-241). It never passes a chosen session id. No test pins the Claude path: the status-route tests cover Kimi and Codex only.

**Failure scenario.** Claude session A is active in /repo and the user forks it, or starts a second Claude session B there. The next status poll runs before B's first turn, finds A's transcript as the newest file, and stores A's id on B.

- If B reconnects before its first turn, it runs `claude --resume <A>` without --fork-session, so two processes write to one conversation.
- After a reboot B reopens A's conversation, and B's own is never recorded.
- B's cost and "Copy last reply" show A's.

After a Stoa restart the cache is empty, so every live Claude session in the same folder is rewritten to the newest file's id.

**Change.**

In status/route.ts:

1. Once per poll build `const takenClaudeIds = new Set((queries.getAllSessions(db).all() as Session[]).map((s) => s.claude_session_id).filter((v): v is string => Boolean(v)));`.

2. Line 329, start from the stored id for Claude:

```ts
let claudeSessionId =
  resolvedSessionIds.get(id) ??
  (agentType === "claude" ? sessionRow?.claude_session_id : null) ??
  null;
```

3. Pass the set through getProviderSessionId into getClaudeSessionIdFromFiles. Inside the file loop skip any file whose id is in the set. Right before `return mostRecent`, call `taken.add(mostRecent)`. Both steps are synchronous, so two sessions in one poll cannot pick the same file.

4. Delete the `.claude.json` lastSessionId fallback (189-206, 484-490). It is keyed by folder alone and has the same defect.

5. Delete getClaudeSessionIdFromEnv and getClaudeSessionId (138-147, 214-228) and call getClaudeSessionIdFromFiles directly when panePath is set. Nothing sets CLAUDE_SESSION_ID: git grep and `git log -S` show readers only.

In last-reply/route.ts use `session.claude_session_id` as the only source. Delete resolveClaudeSessionId, findMostRecentSessionId and UUID_JSONL (22-62), which make the same folder-keyed guess.

**Regression test.** New status-route test with CLAUDE_CONFIG_DIR pointing at a temp dir. Two live Claude keys A and B report the same pane path. A's row has claude_session_id = uuidA, B's is null, and only `<uuidA>.jsonl` exists with a fresh mtime. GET returns null for B and runs no claude_session_id update for B. Then create `<uuidB>.jsonl`, and the next GET returns uuidB for B. Second case: A stores uuidA and B stores uuidB, with uuidA the newer file. B must keep uuidB on the first poll.

**Verify.** `npm run test:unit -- test/status-route-cwd.test.ts test/status-route-kimi.test.ts` · `npx tsc --noEmit`

**Risk.** After `/clear` inside a session Stoa keeps the first id. The comment at 269-274 already accepts that; today it is only refreshed by a server restart. Rows that already hold a wrong id keep it. Two sessions started together in one folder, both still without an id, can still be swapped (see the redesign note). The `@/lib/db` mocks in test/status-route-cwd.test.ts and test/status-route-kimi.test.ts need `getAllSessions: () => ({ all: () => [...state.dbSessions.values()] })`.

**Commit.** `fix(session-api): Status poll stores another session's Claude conversation id when two sessions share a fold`

### `session-api-B3` · "Fresh start" opens the new session without the summary unless Claude shows an auto-accept status line

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/sessions/[id]/summarize/route.ts`, `lib/prompt-queue.ts`, `lib/providers/registry.ts`, `app/api/sessions/[id]/fork/route.ts`, `test/session-create-settings-file.test.ts`
- **Find:** in `app/api/sessions/[id]/summarize/route.ts`, the line `async function waitForClaudeReady(`
- **Symbol:** `waitForClaudeReady`

**Problem.** The summary is sent only if the screen shows an accept-edits or bypass status line: `if (stdout.includes("⏵⏵") || stdout.includes("accept edits"))` (183). Otherwise the route logs `[summarize] WARNING: Claude not ready, skipping context send` (444) and still returns 200.

The registry says Claude is ready on `readyPatterns: [/\? for shortcuts/i, /\?>/]` (lib/providers/registry.ts:138-139). This route also starts Codex, Hermes and other agents (buildForkSpawn), which have a different screen.

The summary is also stored in `system_prompt` (385), but no launch path reads that column: git grep shows only writes and copies between forks, and resolveSessionLaunchOptions ignores it.

Separately, the row is inserted at 378 before `await backend.create(...)` at 418. A rejected create returns 500 and leaves the "(fresh)" row behind.

**Failure scenario.** A Claude session in the default permission mode, or any non-Claude session: the user picks "Fresh start". The request waits about 11 seconds (2 s plus 30 polls of 300 ms) and opens "X (fresh)" with an empty conversation and no error. If the agent cannot be started, the user gets an error plus a dead "X (fresh)" session that opens blank later.

**Change.**

Apply after the shared-queue fix ("Prompts queued through the API are never delivered"); this relies on it.

1. Replace lines 427-447 with the delivery that fork/route.ts:108 uses:

```ts
if (sendContext) {
  // The status ticker delivers it at the session's first idle turn.
  enqueuePrompt(
    newId,
    `Here's a summary of the previous session to continue from:\n\n${summary}\n\nPlease acknowledge you've received this context and are ready to continue.`
  );
}
```

Import enqueuePrompt from "@/lib/prompt-queue".

2. Delete waitForClaudeReady and sendToTmux (174-201).

3. Put the `backend.create` call (418-424) in try/catch. In the catch run `queries.deleteSession(db).run(newId);` and rethrow.

**Regression test.** In test/session-create-settings-file.test.ts style. (a) capture resolves a long scrollback ending in "? for shortcuts" and runClaudeOneshot resolves "A summary of the work.". POST { createFork: true } returns 200, and `listQueue(newSession.id)` holds one prompt containing that summary. (b) `mocks.backend.create.mockRejectedValueOnce(new Error("boom"))` gives status 500 and an unchanged sessionCount().

**Verify.** `npm run test:unit -- test/session-create-settings-file.test.ts` · `npx tsc --noEmit`

**Risk.** The summary now arrives a tick or two after the agent is idle instead of during the request, and it waits behind a trust or permission prompt. The request returns about 2 to 11 s sooner. Existing tests send `sendContext: false`, so they are unaffected.

**Commit.** `fix(session-api): "Fresh start" opens the new session without the summary unless Claude shows an auto-accept`

### `session-api-B4` · Renaming a worktree session deletes its pushed branch and leaves branch_name stale

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/sessions/[id]/route.ts`, `lib/git.ts`, `app/api/sessions/[id]/ceremony/route.ts`, `lib/dispatch/session-ceremony.ts`, `components/SessionCard.tsx`, `test/backend-key-boundary.test.ts`
- **Find:** in `app/api/sessions/[id]/route.ts`, the line `if (existing.worktree_path && isStoaWorktree(existing.worktree_path)) {`
- **Symbol:** `PATCH`

**Problem.** For a Stoa worktree the name change also runs `renameBranch(existing.worktree_path, currentBranch, newBranchName)` (282-286). When the old branch exists on the remote, that function runs `git push origin <new> -u` and then `git push origin --delete <old>` (lib/git.ts:282-301). GitHub closes an open pull request when its head branch is deleted.

The route then only does `updates.push("name = ?")` (298). No PATCH path writes branch_name (git grep: only updateSessionWorktree and the worker insert do). Readers of the stale value include ceremony/route.ts:92-99 (`No open PR found for branch "${session.branch_name}"`), lib/dispatch/session-ceremony.ts:104 and 317, and the branch label in SessionCard.tsx:443-446.

There is also no guard for a worktree switched to another branch. deleteWorktree has one (`branchName.startsWith("feature/")`, lib/worktrees.ts:262). renameBranch has this one caller, and no test covers its remote half.

**Failure scenario.** A worktree session has pushed `feature/login` and opened a PR. The user renames the session to "Login v2" in the sidebar. Stoa pushes `feature/login-v2`, deletes `feature/login` on origin, and the open PR closes with its review state. The row still says `feature/login`, so "Auto mode" answers that no open PR was found even after a new PR is opened.

**Change.**

1. In [id]/route.ts replace the body of the `try` at 278-291 (import `remoteBranchExists` from "@/lib/git"):

```ts
const currentBranch = await getCurrentBranch(existing.worktree_path);
const newBranchName = generateBranchName(body.name);
// Only a branch Stoa created and never pushed: renaming a pushed branch
// means deleting it on the remote, which closes its pull request.
if (
  currentBranch !== newBranchName &&
  currentBranch.startsWith("feature/") &&
  !(await remoteBranchExists(existing.worktree_path, currentBranch))
) {
  await renameBranch(existing.worktree_path, currentBranch, newBranchName);
  updates.push("branch_name = ?");
  values.push(newBranchName);
}
```

2. In lib/git.ts delete the remote half of renameBranch (282-303) and the `renamed` / `remoteRenamed` variables. It becomes a local `git branch -m` returning Promise<void>. Update its comment.

**Regression test.** Drive PATCH { name } on a row with a worktree_path, with isStoaWorktree true, getCurrentBranch "feature/old" and generateBranchName "feature/new". With remoteBranchExists true, renameBranch is not called and the UPDATE has no branch_name. With it false, renameBranch is called and the UPDATE contains `branch_name = ?` with "feature/new". With current branch "fix/other", nothing is renamed.

**Verify.** `npm run test:unit -- test/backend-key-boundary.test.ts` · `npx tsc --noEmit`

**Risk.** A pushed branch keeps its old name after a session rename; the display name still changes. The two tests that mock `@/lib/git` for this route never reach this block, because isStoaWorktree is false there.

**Commit.** `fix(session-api): Renaming a worktree session deletes its pushed branch and leaves branch_name stale`

### `session-api-B5` · Prompts queued through the API are never delivered: the routes and server.ts hold two separate queues

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/sessions/[id]/queue/route.ts`, `lib/prompt-queue.ts`, `server.ts`, `app/api/sessions/[id]/fork/route.ts`, `app/api/sessions/[id]/snapshots/[seq]/fork/route.ts`, `lib/schedule-manual.ts`, `lib/fleet/recovery-gate.ts`, `test/prompt-queue.test.ts`
- **Find:** in `app/api/sessions/[id]/queue/route.ts`, the line `export async function POST(`
- **Symbol:** `POST`

**Problem.** POST calls `enqueuePromptIdempotent(id, text, id_)`, which pushes into a module-level `const queues = new Map<string, string[]>();` (lib/prompt-queue.ts:9). The only dispatcher is the status ticker in server.ts (`hasAnyQueued()` at 586, `peekPrompt` at 736), which reads the Map in its OWN copy of that module.

server.ts runs as `tsx server.ts` and is not bundled, while route handlers run from the Next build. Next's docs say: "`server.js` does not run through the Next.js Compiler or bundling process" (node_modules/next/dist/docs/01-app/02-guides/custom-server.md). next.config.ts externalizes npm packages only. I checked an installed production build of Stoa: the route chunks contain their own copy of the module, `615245,e=>{"use strict";let t=new Map;function r(e,r){...}...e.s(["clearQueue",0,...,"enqueuePrompt",0,r,...`.

The repo already works around this in two places: lib/agent-updates-server.ts:66-68 ("Process-wide state lives on globalThis: route bundles can each hold their own copy of a module") and lib/fleet/recovery-gate.ts:3-9. The header comment in prompt-queue.ts ("shared by the Next API routes and the status ticker (same process)") is wrong: same process, different module instances. Unit tests import a single copy, so they cannot see it.

**Failure scenario.** The user opens "Queue tasks" on a working session and adds a prompt. The dialog lists it, because GET reads the same route-side Map. The agent goes idle, the ticker's Map is empty, and the prompt is never pasted. The same applies to offline replay of queued prompts, the "continue from here" seed of a Codex/Hermes/Kilo/Kimi fork (fork/route.ts:108), snapshot fork seeds, and "Run now" on a scheduled task (lib/schedule-manual.ts:43-45). Timer-fired schedules do work, because server.ts passes in its own enqueuePrompt (server.ts:1395-1399).

**Change.**

In lib/prompt-queue.ts replace line 9 with the pattern from lib/fleet/recovery-gate.ts:

```ts
// On globalThis: the route bundles and server.ts each load their own copy of
// this module, and the ticker must see what the routes queued
// (pattern: lib/fleet/recovery-gate.ts).
const shared = globalThis as typeof globalThis & {
  __stoaPromptQueues?: Map<string, string[]>;
};
const queues = (shared.__stoaPromptQueues ??= new Map<string, string[]>());
```

Correct the header comment to match. Nothing else changes. `seenClientKeys` is used only by the queue route, so it can stay module-local.

**Regression test.** In test/prompt-queue.test.ts: `vi.resetModules(); const routeCopy = await import("../lib/prompt-queue"); vi.resetModules(); const serverCopy = await import("../lib/prompt-queue"); routeCopy.enqueuePrompt("a", "from a route"); expect(serverCopy.hasAnyQueued()).toBe(true); expect(serverCopy.dequeuePrompt("a")).toBe("from a route"); expect(routeCopy.listQueue("a")).toEqual([]);`. It fails before the fix because the second copy is empty.

**Verify.** `npm run test:unit -- test/prompt-queue.test.ts` · `npx tsc --noEmit`

**Risk.** Queued prompts and fork seeds will start reaching terminals. That is the documented behavior, but it is new in practice. The ticker still sends only to an idle session with no open prompt.

**Commit.** `fix(session-api): Prompts queued through the API are never delivered: the routes and server.ts hold two sepa`

### `session-api-B6` · A renamed live session disappears from status, notifications, the queue and the auto features

- **Severity:** high · **Confidence:** high
- **Files:** `app/api/sessions/status/route.ts`, `lib/session-status.ts`, `app/api/sessions/[id]/route.ts`, `lib/agent-updates-server.ts`, `test/internal-session-status.test.ts`, `test/status-route-cwd.test.ts`, `test/status-route-kimi.test.ts`
- **Find:** in `app/api/sessions/status/route.ts`, the line `export async function GET() {`
- **Symbol:** `GET`

**Problem.** Renaming a live session changes its backend key to a slug of the name: `await backend.rename(oldTmuxName, newTmuxName); updates.push("tmux_name = ?")` ([id]/route.ts:252-254).

The status route only accepts keys shaped `{provider}-{uuid}` and reads the id out of the key: `sessions.filter((s) => UUID_PATTERN.test(s))` (290) and `const id = getSessionIdFromName(sessionName)` (308). The server tick does the same: `(name) => MANAGED.test(name) && !protectedBackendKeys.has(name)` and `id: getSessionIdFromName(name)` (lib/session-status.ts:53-55, 66). So a renamed key is dropped in both places, and the client shows the session as dead: `status: (statuses[s.id]?.status || "dead")` (data/statuses/queries.ts:81).

The repo already handles this elsewhere. lib/agent-updates-server.ts:152-153: "Rows first: a renamed session's key is its sanitized name, which no pattern recognises." No test pins the current behavior.

**Failure scenario.** The user renames a running session "My feature" from the session menu. Its tmux session becomes `my-feature`. From the next poll the card shows no running/waiting state. No push is sent when it needs input. Queued prompts, rate-limit resume, auto-answer, channel messages, verify runs and automatic snapshots all skip it, and its conversation id is never captured.

**Change.**

status/route.ts: import `backendKeyForSession`, move `const db = getDb();` above line 290, and resolve rows first:

```ts
const rowsByKey = new Map(
  (queries.getAllSessions(db).all() as Session[]).map(
    (s) => [backendKeyForSession(s), s] as const
  )
);
const managedSessions = sessions.filter(
  (s) => rowsByKey.has(s) || UUID_PATTERN.test(s)
);
// inside the map callback, replacing lines 307-310:
const keyRow = rowsByKey.get(sessionName);
const id = keyRow?.id ?? getSessionIdFromName(sessionName);
const sessionRow =
  keyRow ?? (getSessionStmt.get(id) as Session | undefined) ?? null;
const agentType =
  sessionRow?.agent_type ?? getAgentTypeFromSessionName(sessionName);
```

The isGenericSessionLaunchAllowed check below stays, so internal rows stay hidden. The row's agent_type must win over the name: a Claude session renamed "codex fix" would otherwise read as Codex.

lib/session-status.ts: keep the rows it already reads. Build `const idByKey = new Map(rows.map((s) => [backendKeyForSession(s), s.id]))`, filter with `(idByKey.has(name) || MANAGED.test(name)) && !protectedBackendKeys.has(name)`, and use `id: idByKey.get(name) ?? getSessionIdFromName(name)`.

**Regression test.** test/internal-session-status.test.ts: add an interactive row with tmux_name "my-feature" and let list() also return "my-feature" and an unrelated "notes". Expect an entry `{ id: <row id>, name: "my-feature" }` and no capture of "notes". Status route test: a live key "my-feature" whose row has agent_type "kimi" gives `body.statuses[ID]` with agentType "kimi".

**Verify.** `npm run test:unit -- test/internal-session-status.test.ts test/status-route-cwd.test.ts test/status-route-kimi.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Keys without a row still need the managed pattern, so a user's own tmux sessions stay ignored. The `@/lib/db` mocks in test/status-route-cwd.test.ts and test/status-route-kimi.test.ts need `getAllSessions`. If the conversation-id fix is applied too, share one getAllSessions read per poll.

**Commit.** `fix(session-api): A renamed live session disappears from status, notifications, the queue and the auto featu`

### `session-api-B7` · Session summaries never read the Claude transcript, only the last 500 screen lines

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/sessions/[id]/summarize/route.ts`, `lib/claude-transcript.ts`, `lib/summarize.ts`
- **Find:** in `app/api/sessions/[id]/summarize/route.ts`, the line `async function getClaudeSessionId(tmuxSession: string): Promise<string | null> {`
- **Symbol:** `readConversation`

**Problem.** readConversation reads the JSONL only when `getClaudeSessionId(tmuxSessionName)` returns an id, and that is `backend.getEnv(tmuxSession, "CLAUDE_SESSION_ID")` (117). Nothing sets that variable: git grep finds only three readers plus tests, `git log -S` finds no setter in the whole history, and PtyBackend.getEnv returns null. So every call falls through to `backend.capture(sessionName, { lines: 500 })` (154).

The comments promise otherwise (203: "Claude's JSONL when available, else the terminal scrollback"). The id is on the row as `session.claude_session_id`, and lib/claude-transcript.ts:14 calls readClaudeTranscriptRaw "the single place that resolves" that path. readClaudeSessionHistory here duplicates it without its path guard.

**Failure scenario.** After a long autonomous Claude run the user opens "Summarize (read-only)" or "Fresh start". The digest covers only what is in the last 500 terminal lines, so earlier decisions and changes are missing from the summary and from the context handed to the fresh session. No error or hint is shown.

**Change.**

Replace the Claude branch of readConversation (210-221) with:

```ts
let conversation: string | null = null;
if (session.agent_type === "claude" && session.claude_session_id) {
  const raw = await readClaudeTranscriptRaw(
    cwdExpanded,
    session.claude_session_id
  );
  // Keep the most recent part: a long run's transcript does not fit one prompt.
  if (raw) conversation = parseClaudeTranscript(raw).slice(-200_000);
}
```

Keep the scrollback fallback below it. Delete getClaudeSessionId, encodeProjectPath and readClaudeSessionHistory (115-150) and the imports they leave unused: readFileSync/existsSync, join, homedir, claudeProjectDirName and findClaudeProjectDir. The `.slice` cap is required, because parseClaudeTranscript has no size limit.

**Regression test.** GET summarize with a Claude row whose claude_session_id is set, `readClaudeTranscriptRaw` mocked to return a small JSONL, and `backend.capture` returning different text. Expect runClaudeOneshot to receive the transcript text and capture not to be called. Second case: readClaudeTranscriptRaw returns null, and the capture text is used.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Apply after the conversation-id fix ("Status poll stores another session's Claude conversation id"). Otherwise a wrong stored id would summarize another session. Each digest can now send up to 200,000 characters to `claude -p`; lower the cap if that costs too much.

**Commit.** `fix(session-api): Session summaries never read the Claude transcript, only the last 500 screen lines`

### `session-api-B8` · Kill all leaves renamed agents running but deletes their rows, and can skip parents of forks

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/tmux/kill-all/route.ts`, `app/api/sessions/[id]/route.ts`, `lib/db/schema.ts`, `test/internal-session-global-routes.test.ts`
- **Find:** in `app/api/tmux/kill-all/route.ts`, the line `const managedPattern = getManagedSessionPattern();`
- **Symbol:** `POST`

**Problem.** Processes are chosen by key shape only: `(s) => s && managedPattern.test(s) && !protectedBackendKeys.has(s)` (37), where managedPattern is `{provider}-{uuid}`. A renamed session's key is a slug ([id]/route.ts:252-254), so it is not killed. Its row is still deleted by the loop over `genericSessions` (54-60).

That loop runs in `ORDER BY updated_at DESC` order and swallows errors (`// Continue on error`). `parent_session_id` and `conductor_session_id` reference sessions(id) with no ON DELETE action (lib/db/schema.ts:750, 784), and better-sqlite3 enables foreign keys by default. A parent deleted before its fork therefore fails and stays listed.

**Failure scenario.** The user renames a running agent "my feature", then uses Kill all as an emergency stop. The agent keeps running under `my-feature`, but its row is gone, so nothing in Stoa can show or stop it. Second case: a parent session was used more recently than its fork. The parent's delete hits the foreign key and is swallowed, so it stays in the list as a dead session.

**Change.**

1. Accept keys owned by the interactive rows:

```ts
const genericKeys = new Set(genericSessions.map(backendKeyForSession));
const tmuxSessions = sessions.filter(
  (s) =>
    s &&
    (managedPattern.test(s) || genericKeys.has(s)) &&
    !protectedBackendKeys.has(s)
);
```

2. Replace the delete loop (53-60) with passes that repeat while they make progress:

```ts
let deletedFromDb = 0;
let remaining = genericSessions;
while (remaining.length > 0) {
  const failed: Session[] = [];
  for (const session of remaining) {
    try {
      deletedFromDb += queries.deleteSession(db).run(session.id).changes;
    } catch {
      failed.push(session); // e.g. a fork or worker still points at it
    }
  }
  if (failed.length === remaining.length) break;
  remaining = failed;
}
```

**Regression test.** test/internal-session-global-routes.test.ts: (a) add an interactive row with tmux_name "renamed-agent" and return that key from list(). Expect kill to be called with "renamed-agent" and never with the internal key. (b) Make deleteSession throw for the parent id until the fork id has been deleted. Expect both ids deleted and `deletedFromDb: 2`.

**Verify.** `npm run test:unit -- test/internal-session-global-routes.test.ts` · `npx tsc --noEmit`

**Risk.** Low. The existing expectations (one kill, one row deleted, internal session untouched) still hold. The loop stops as soon as a pass deletes nothing.

**Commit.** `fix(session-api): Kill all leaves renamed agents running but deletes their rows, and can skip parents of for`

### `session-api-B9` · The "Stop the agent before rewinding" check can never fire

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/sessions/[id]/snapshots/[seq]/restore/route.ts`, `lib/status-detector.ts`, `lib/db/queries/sessions.ts`, `components/SnapshotTimeline.tsx`
- **Find:** in `app/api/sessions/[id]/snapshots/[seq]/restore/route.ts`, the line `if (session.status === "running") {`
- **Symbol:** `POST`

**Problem.** The guard is `if (session.status === "running")`, using the DB column. Nothing in the app sets that column to running. `git grep "UPDATE sessions"` shows only `updateSessionStatus` (lib/db/queries/sessions.ts:25-28), which has no callers, and the optional `status` field of PATCH, which no client sends. Live status comes from statusDetector and is never stored; the status route updates only updated_at and claude_session_id.

The UI relies on this check: "block it (the route enforces this too)" (components/SnapshotTimeline.tsx:93-94). The only test touching this route is a source-text check for the access guard.

**Failure scenario.** The UI disables Rewind only from its polled status. If that status is a few seconds old, or the session was renamed and reads as dead, or the call comes from another client, POST restore runs `git read-tree -u --reset` while the agent is mid-turn. Files it is editing are replaced underneath it.

**Change.**

Ask the live status instead of the column:

```ts
const { status } = await statusDetector.getStatusDetail(
  backendKeyForSession(session)
);
if (status === "running") {
```

Import `statusDetector` from "@/lib/status-detector" and `backendKeyForSession` from "@/lib/providers/registry". The rest of the block stays the same.

**Regression test.** New route test with statusDetector and restoreSnapshot mocked, and the row's status left at the default "idle". getStatusDetail returning "running" gives 409 and restoreSnapshot is not called. "idle" and "dead" give 200 and call restoreSnapshot.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. It adds one screen capture per rewind. A session that is not running reads as "dead", which still allows the rewind.

**Commit.** `fix(session-api): The "Stop the agent before rewinding" check can never fire`

## Dead code

### `session-api-D1` · Three session routes nothing calls: /pr, /preview and /events

- **Payoff:** high (≈ −515 lines) · **Confidence:** high
- **Files:** `app/api/sessions/[id]/pr/route.ts`, `app/api/sessions/[id]/preview/route.ts`, `app/api/sessions/[id]/events/route.ts`, `test/bugfix-b025.test.ts`, `test/internal-session-route-guards.test.ts`, `test/audit-routes.test.ts`, `lib/audit/response.ts`
- **Find:** in `app/api/sessions/[id]/pr/route.ts`, the line `export async function GET(request: NextRequest, { params }: RouteParams) {`
- **Symbol:** `GET, POST, parsePRCreateOutput`

**What is dead.** Three session routes nothing calls: /pr, /preview and /events.

**Proof.** `git grep -nE "sessions/.*/(pr|preview|events)"` over every tracked file returns only one comment (lib/audit/response.ts:3) and tests: audit-routes.test.ts:17,83; bugfix-b025.test.ts:22; internal-session-route-guards.test.ts:85,220.

A search for template-literal paths ending in /pr, /preview or /events in app, components, data, hooks, lib, mcp, public, scripts and server.ts finds only the Fleet approvals preview and the /ws/events socket. docs/ and README.md do not mention the three routes, while docs/api.md does document /read, /wait and /send-keys.

Replacements in use:

- PRs go through /api/git/pr (PRCreationModal.tsx:83, data/git/queries.ts:180).
- The activity view uses /api/audit, which supports `?session=` (data/audit/queries.ts:41,71).

`parsePRCreateOutput` is used only inside the pr route and by its own test. `updateSessionPR` stays, because ceremony/route.ts uses it.

**Change.**

Delete app/api/sessions/[id]/pr/route.ts (277 lines), preview/route.ts (50) and events/route.ts (72). Then:

- Delete test/bugfix-b025.test.ts (it tests only parsePRCreateOutput).
- In test/internal-session-route-guards.test.ts remove the preview import (85), the `preview(...)` call (198), one of the four `409`s (201) and the `"app/api/sessions/[id]/pr/route.ts"` entry (220). Drop "and preview" from the test name (190).
- In test/audit-routes.test.ts remove the sessionEvents import (17), the now-unused `ctx` helper (22) and the `GET /api/sessions/[id]/events` describe (83-131).
- In lib/audit/response.ts reword the header comment so it names only /api/audit.

**Verify.** `npm run test:unit -- test/bugfix-b025.test.ts test/internal-session-route-guards.test.ts test/audit-routes.test.ts` · `npx tsc --noEmit`

**Risk.** Only a caller outside the repo using these undocumented URLs would notice (404). Before deleting, check that `ctx` in audit-routes.test.ts has no other use.

**Commit.** `chore(session-api): Three session routes nothing calls: /pr, /preview and /events`
