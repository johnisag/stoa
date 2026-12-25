# 22 · New Session dialog, quick switcher, settings menu/nav, commands, guide, keybindings

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `new-session-nav`
- **Scope:** New Session dialog, quick switcher, settings menu/nav, commands, guide, keybindings.
- **Tasks:** 2 bug fixes · 0 dead-code removals · 2 simplifications · ≈ −190 lines

## Task index

| ID                   | Type     | Severity | Title                                                                                                  | Lines removed |
| -------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------ | ------------: |
| `new-session-nav-B3` | bug      | medium   | New Session: Create is live again for 300 ms after success, so a double-click creates a second session |             0 |
| `new-session-nav-B4` | bug      | medium   | New Session: a late git check for a previous folder overwrites the current folder's git state          |             0 |
| `new-session-nav-S1` | simplify | medium   | The settings menu's 'only wired items show' filter can never filter anything                           |           110 |
| `new-session-nav-S2` | simplify | medium   | QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spread into it   |            80 |

## Bug fixes

### `new-session-nav-B3` · New Session: Create is live again for 300 ms after success, so a double-click creates a second session

- **Severity:** medium · **Confidence:** high
- **Files:** `components/NewSessionDialog/hooks/useNewSessionForm.ts`, `components/NewSessionDialog/index.tsx`, `test/new-session-project.test.tsx`
- **Find:** in `components/NewSessionDialog/hooks/useNewSessionForm.ts`, the line `onSuccess: (data) => {`
- **Symbol:** `useNewSessionForm`

**Problem.** The hook returns `isLoading: createSession.isPending` (497). The mutate-level onSuccess does `setCreationStep("done")` and then `// Small delay to show "done" state before closing` `setTimeout(() => { resetForm(); onCreated(data.session.id); }, 300)`. In the installed @tanstack/query-core, `onMutationUpdate` calls `#updateResult()` before `#notify(action)` runs that onSuccess (mutationObserver.ts:102-107), so isPending is already false during the 300 ms. index.tsx shows the overlay only while `form.isLoading` (66), disables Create with `form.isLoading || !form.worktreeSelectionValid` (203) and guards Shift+Enter with `!form.isLoading` (59). `handleSubmit` has no other guard. The "done" step the delay exists for is therefore never visible.

**Failure scenario.** In a plain folder POST /api/sessions answers in tens of milliseconds. The second click of a double-click on Create (or a second Enter) lands in the 300 ms window, the button is enabled and the overlay is gone, so a second POST runs. The user gets two sessions. Expected: the form stays locked until the dialog closes.

**Change.**

Line 497 only: `isLoading: createSession.isPending || createSession.isSuccess,`. `resetForm()` already calls `createSession.reset()` (445), which clears isSuccess when the 300 ms end and on every close, so the next open starts unlocked.

**Regression test.** test/new-session-project.test.tsx: add `isSuccess: false` to the hoisted `mocks` and return `isSuccess: mocks.isSuccess` from the mocked useCreateSession. New test: set mocks.isSuccess = true, renderHook, expect `result.current.isLoading` to be true (false today). Set it back to false in beforeEach.

**Verify.** `npm run test:unit -- test/new-session-project.test.tsx` · `npx tsc --noEmit`

**Risk.** If a later change stops calling `createSession.reset()` on close, the dialog would open locked. Keep that call in resetForm.

**Commit.** `fix(new-session-nav): New Session: Create is live again for 300 ms after success, so a double-click creates a se`

### `new-session-nav-B4` · New Session: a late git check for a previous folder overwrites the current folder's git state

- **Severity:** medium · **Confidence:** high
- **Files:** `components/NewSessionDialog/hooks/useNewSessionForm.ts`, `components/NewSessionDialog/WorkingDirectoryInput.tsx`, `test/new-session-project.test.tsx`
- **Find:** in `components/NewSessionDialog/hooks/useNewSessionForm.ts`, the line `const checkGitRepo = useCallback(async (path: string) => {`
- **Symbol:** `checkGitRepo`

**Problem.** The debounce effect only clears its timer (`return () => clearTimeout(timer)`, 193). A `fetch("/api/git/check")` already in flight is never cancelled, and its answer is applied unconditionally: `setGitInfo(data)`, `setBaseBranch`, `setUseWorktree(...)`, `setFeatureName(...)` (161-177). Answer times differ a lot by folder: for a non-git folder the route scans two levels with `findGitReposUnder(resolved, 2)` (app/api/git/check/route.ts:81). The sibling secret scan on the same field already does this correctly with an AbortController (WorkingDirectoryInput.tsx:31-48).

**Failure scenario.** The user types a big parent folder, pauses for more than 500 ms, then finishes typing the path of a git repo inside it. The repo's answer arrives first, the parent's slower answer second. The dialog now shows the parent's repo list and `useWorktree` is false, so Create runs the agent in the main checkout instead of a new worktree. In the other order a non-repo folder shows worktree options and Create fails with "Failed to create worktree". Expected: only the answer for the folder in the field counts.

**Change.**

1. Signature: `const checkGitRepo = useCallback(async (path: string, signal: AbortSignal) => {`. 2) Add `signal,` to the fetch options. 3) Directly after `const data = await res.json();` add `if (signal.aborted) return;`. 4) As the first line inside `catch {` add `if (signal.aborted) return;`. 5) Leave `finally { setCheckingGit(false); }` as it is. 6) Effect body: `const controller = new AbortController(); const timer = setTimeout(() => { checkGitRepo(trimmedDirectory, controller.signal); }, 500); return () => { clearTimeout(timer); controller.abort(); };`.

**Regression test.** test/new-session-project.test.tsx with vi.useFakeTimers() and a fetch stub that returns one deferred response per body.path. Set the directory to /work/parent, advance 500 ms, set it to /work/parent/repo, advance 500 ms. Resolve the repo first ({ isGitRepo: true, branches: ["main"], defaultBranch: "main" }), then the parent ({ isGitRepo: false, subRepos: [{ path: "/work/parent/repo", name: "repo" }] }). Expect gitInfo.isGitRepo and useWorktree to stay true (both false today).

**Verify.** `npm run test:unit -- test/new-session-project.test.tsx` · `npx tsc --noEmit`

**Risk.** The `finally` must stay unconditional. If it is skipped for aborted requests, the spinner sticks when the next folder is "~", because that path returns before touching checkingGit.

**Commit.** `fix(new-session-nav): New Session: a late git check for a previous folder overwrites the current folder's git st`

## Simplifications

### `new-session-nav-S1` · The settings menu's 'only wired items show' filter can never filter anything

- **Payoff:** medium (≈ −110 lines) · **Confidence:** high
- **Files:** `components/nav/settings-menu.ts`, `components/nav/local-dialogs.tsx`, `components/nav/SettingsMenu.tsx`, `components/QuickSwitcher.tsx`, `test/settings-menu.test.ts`, `test/settings-menu-ui.test.tsx`, `test/local-dialogs.test.tsx`, `test/palette-handoff.test.tsx`
- **Find:** in `components/nav/settings-menu.ts`, the line `export function visibleSettingsMenu(`
- **Symbol:** `visibleSettingsMenu`

**Today.** SettingsMenu is rendered only by SidebarFooter.tsx:10 and SidebarRail.tsx:198, and both views always hand them the full `{...nav}` (DesktopView.tsx:404 and 414, MobileView.tsx:136), whose type in nav-handlers.ts requires all 18 keys. LOCAL_DIALOGS registers all three LocalDialogId values (local-dialogs.tsx:23-27), so `hasLocalDialog` is always true. The check was for a staged rollout that has finished: settings-menu-ui.test.tsx:727 says "The Agents pull request registers its dialog (contract 5.3); then the command shows". Only tests reach the filtered cases.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

settings-menu.ts: delete visibleSettingsMenu and its comment (197-216). local-dialogs.tsx: type LOCAL_DIALOGS as `Record<LocalDialogId, LocalDialog>`, delete hasLocalDialog (29-31) and the last sentence of the comment above. SettingsMenu.tsx: import SETTINGS_MENU instead of visibleSettingsMenu and drop hasLocalDialog; `const reviews = useAttentionCount();` (49-51); delete line 64 and map over SETTINGS_MENU at 154; line 192 becomes `<DropdownMenuSeparator />`; line 193 becomes `{spend && (`; drop "Only wired items show." from the comment. QuickSwitcher.tsx: drop the hasLocalDialog import and use `const openDialog = (id: LocalDialogId) => () => setLocalDialog(id);`; keep `if (!run) continue;`, because the handler props stay optional. Tests: settings-menu.test.ts delete the describe at 204-245, allHandlers (43-44) and the two unused imports; settings-menu-ui.test.tsx remove hasLocalDialog and state.dialogs, add "Worktrees" and "Agents" to the App group list (226-232), delete 339-345 and the test at 416-426, and turn 707-733 into one table with a third row ["Agent CLI updates", "agents", "theme"]; local-dialogs.test.tsx delete the test at 81-85 and its import; palette-handoff.test.tsx drop hasLocalDialog from the mock.

**Verify.** `npm run test:unit -- test/settings-menu.test.ts test/settings-menu-ui.test.tsx test/local-dialogs.test.tsx test/palette-handoff.test.tsx` · `npx tsc --noEmit`

**Risk.** Existing tests pin the filter on purpose, so this removes tested but unreachable behavior (about 35 lines are production code). Leave NavHandlerProps optional so SidebarFooter and SidebarRail stay untouched. palette-handoff.test.tsx will now also see the theme, worktrees and agents commands; its two no-match queries must still match nothing.

**Commit.** `refactor(new-session-nav): The settings menu's 'only wired items show' filter can never filter anything`

### `new-session-nav-S2` · QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spread into it

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `components/QuickSwitcher.tsx`, `components/views/DesktopView.tsx`, `components/views/MobileView.tsx`, `test/settings-menu-ui.test.tsx`, `test/desktop-view-sidebar-resize.test.tsx`, `test/palette-handoff.test.tsx`
- **Find:** in `components/QuickSwitcher.tsx`, the line `onOpenDispatch?: () => void;`
- **Symbol:** `QuickSwitcher`

**Today.** DesktopView.tsx:498-508 and MobileView.tsx:198-208 pass onOpenDispatch, onOpenWorkflows, onOpenVerdictInbox, onOpenFleetBoard, onOpenFleetManagement, onOpenInsight, onOpenNotes, onOpenCommands, onOpenLiveWall, onOpenAgentMonitor and onOpenActivity, and then also `{...nav}` (522 and 222), which holds the same actions as onShowDispatch, onShowWorkflows and so on. nav-handlers.ts:26 calls it "The one nav object both views spread into SidebarFooter, SidebarRail and QuickSwitcher". The palette reads only four keys from it and drops the rest. The `commands` useMemo lists 16 dependencies and only avoids rebuilding a 19-item list; no effect depends on it (the effects at 319-360 depend on open, ripgrepAvailable, mode, query, totalResults and selectedIndex).

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

QuickSwitcher.tsx: import `type NavHandlerProps` from "@/components/nav/settings-menu" and declare `interface QuickSwitcherProps extends NavHandlerProps`. Delete all callback props at 156-186 except `onNewSession?: () => void`. In the parameters replace 202-217 with `onNewSession, ...nav`. In `runFor` use: dispatch nav.onShowDispatch, verdict-inbox nav.onShowVerdictInbox, fleet-board nav.onShowFleetBoard, fleet-management nav.onShowFleetManagement, insight nav.onShowAnalytics, workflows nav.onShowWorkflows, notes nav.onShowNotes, commands nav.onShowCommands, live-wall nav.onShowLiveWall, agent-monitor nav.onShowAgentMonitor, activity nav.onShowActivity, sharing nav.onShowSharing, notifications nav.onShowNotifications, shortcuts nav.onShowShortcuts, guide nav.onShowGuide. Build `commands` and `filteredCommands` as plain constants instead of useMemo. DesktopView.tsx: delete 498-508. MobileView.tsx: delete 198-208. Keep the destructured onOpen*/onShow* props in both views, buildNavHandlers uses them. Tests: in settings-menu-ui.test.tsx (649-666) rename the 11 onOpen* values of PROP_FOR to the onShow* names above (insight is onShowAnalytics); delete the onOpenInsight assertion at desktop-view-sidebar-resize.test.tsx:366; in palette-handoff.test.tsx:29 use onShowDispatch.

**Verify.** `npm run test:unit -- test/settings-menu-ui.test.tsx test/desktop-view-sidebar-resize.test.tsx test/palette-handoff.test.tsx` · `npx tsc --noEmit`

**Risk.** On phones the nav handlers also close the sidebar drawer after the action. That already happens for the palette's Sharing, Notifications, Shortcuts and Guide commands, so all commands become consistent. Desktop behavior is identical.

**Commit.** `refactor(new-session-nav): QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spre`
