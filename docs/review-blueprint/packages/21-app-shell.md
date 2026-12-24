# 21 · App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `app-shell`
- **Scope:** App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views.
- **Tasks:** 6 bug fixes · 0 dead-code removals · 3 simplifications · ≈ −375 lines

## Task index

| ID             | Type     | Severity | Title                                                                                                                                        | Lines removed |
| -------------- | -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `app-shell-B1` | bug      | high     | Launch deep links never work: ?session= always says "Session not found", and ?action=board/live-wall/tasks is overwritten by the saved panes |             0 |
| `app-shell-B2` | bug      | high     | Unsaved edits in the Files view are discarded silently when the pane switches tab or session                                                 |             0 |
| `app-shell-B3` | bug      | medium   | Shell drawer stays in the previous session's folder while its header shows the new one                                                       |             0 |
| `app-shell-B4` | bug      | medium   | Phone: an edge swipe that opens the sidebar, or a slanted vertical scroll, also switches session                                             |             0 |
| `app-shell-B5` | bug      | medium   | Paste, Snippets, Select text and Attach file in the tab bar do nothing after a terminal mounts, until something else re-renders the pane     |             0 |
| `app-shell-B6` | bug      | medium   | Detach does not detach on the native pty backend (Windows default): the tab says New Tab but still drives the agent                          |             0 |
| `app-shell-S1` | simplify | high     | Delete useDrawerAnimation and the always-true `open` prop of the three drawers                                                               |           155 |
| `app-shell-S2` | simplify | high     | Replace the 111-line SessionRegistry class with a module-level Map in Pane, its only user                                                    |           140 |
| `app-shell-S3` | simplify | medium   | Pane renders its content (tabs, Files, Workers) twice, once per layout; build it once                                                        |            80 |

## Bug fixes

### `app-shell-B1` · Launch deep links never work: ?session= always says "Session not found", and ?action=board/live-wall/tasks is overwritten by the saved panes

- **Severity:** high · **Confidence:** high
- **Files:** `app/page.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `app/page.tsx`, the line `const appActionHandledRef = useRef(false);`
- **Symbol:** `HomeContent (launch deep-link effect, appActionHandledRef)`

**Problem.** The effect is mount-only: `if (appActionHandledRef.current) return; appActionHandledRef.current = true; ... }, []);`.
(1) open-session: `const session = sessions.find((s) => s.id === parsed.sessionId); if (session) {...} else { toast.error("Session not found"); }`. At mount `sessions` is always empty: line 287 `const sessions = sessionsData?.sessions ?? EMPTY_SESSIONS;`, and the QueryClient is created per page load (components/Providers.tsx:33 `useState(() => createQueryClient())`). rg for HydrationBoundary|dehydrate|prefetchQuery|persistQueryClient|initialData|placeholderData finds only data/git/queries.ts:85. So every link fails.
(2) view actions: `addViewTab(focusedPaneId, "fleet-board")` runs in the CHILD's mount effect. PaneProvider is the parent (page.tsx:1005) and its mount effect (contexts/PaneContext.tsx:77-104) runs afterwards with `setState({ ...saved, panes: migratedPanes })`, a full replacement that drops the tab just added. `stoa-pane-state` exists for everyone who has opened Stoa once.
The query is then stripped with history.replaceState, so a reload does not help. Producers of these URLs: components/SessionCard.tsx:349 (copy link, `sessionDeepLinkPath`), public/manifest.json:45 and :58 (PWA shortcuts), lib/schedule-notifications.ts:49 (`/?action=tasks&schedule=...`, opened by app/sw.ts openWindow). Tests cover only the parsers (test/session-deep-link.test.ts, test/share-intake.test.ts).

**Failure scenario.** Copy a session's link from its card and open it in a new tab: toast "Session not found" although the session exists, and the URL is stripped. Or, as a returning user, launch the PWA shortcut "Board" or tap a scheduled-task notification while Stoa is closed: the app opens on the previous layout and the Fleet Board / Tasks view never appears.

**Change.**

In the effect at 757-786:

1. Replace `if (appActionHandledRef.current) return;` with `if (!sessionsLoaded || appActionHandledRef.current) return;` (`sessionsLoaded` is defined at line 290; by the time the async session list arrives, PaneProvider has restored the saved panes, so `focusedPaneId` is the pane on screen).
2. Replace the body of the `parsed.action === "open-session"` branch with:
   `const session = sessions.find((s) => s.id === parsed.sessionId); if (!session) { toast.error("Session not found"); } else { const target = viewOpenTarget(getPaneData(focusedPaneId), session.id, false); if (target.kind === "show") switchTab(focusedPaneId, target.tab.id); else void openSessionInNewTab(session); }`
   (all of these are already in scope). Do NOT call handleSelectSession/attachToSession here: the restored tab's terminal registers only when its socket connects, so attachToSession would just toast "Terminal still connecting", and it would race the tab's own `tmux attach`. openSessionInNewTab waits up to 5 s for its own tab's terminal.
3. Replace the dependency array `[]` with `[sessionsLoaded]`, keep the eslint-disable line, and update the comment at 751-755 ("mount-only, no deps" becomes "once, when the first session list is in").

**Regression test.** test/pane-ui-wiring.test.ts (source contracts, uses its `source`/`squash` helpers): add a test that app/page.tsx contains squash("if (!sessionsLoaded || appActionHandledRef.current) return;") and squash("}, [sessionsLoaded]);"). Both fail today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Low. ?action=new-session now also waits for the first /api/sessions response. On a phone a session link adds a tab instead of reusing the restored one; that is deliberate (see step 2).

**Commit.** `fix(app-shell): Launch deep links never work: ?session= always says "Session not found", and ?action=board`

### `app-shell-B2` · Unsaved edits in the Files view are discarded silently when the pane switches tab or session

- **Severity:** high · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `fileEditor.reset();`
- **Symbol:** `Pane (reset effect on session?.id)`

**Problem.** `useEffect(() => { setViewMode("terminal"); fileEditor.reset(); }, [session?.id]);`. hooks/useFileEditor.ts:207-212 `reset` does `setOpenFiles([])`, which drops `currentContent`. A view tab or a scratch-shell tab has no session, so `session?.id` also changes when the user only looks at another tab. Every other way to discard asks first: FileExplorer/index.tsx:172-180 (`if (isDirty(path)) setPendingClose(path)`), FileExplorerDrawer.tsx:105-137 ("Discard unsaved changes?"). There is no autosave or beforeunload guard for the editor: rg `beforeunload|autosave|autoSave|hasUnsavedChanges` finds only lib/undoable-action.ts, FileExplorerDrawer.tsx and useFileEditor.ts itself. No test references the Pane reset (rg `fileEditor|useFileEditor` test: only hooks-file-editor.test.ts and file-explorer-root-switch.test.tsx).

**Failure scenario.** In a pane, open a file in the Files view (terminal file link, code search, or a file in the Git drawer), type an edit, then click another tab, for example Live Wall or a second session, and come back. The open files are gone and the edit is lost, without any prompt.

**Change.**

In that effect replace `fileEditor.reset();` with `if (!fileEditor.hasUnsavedChanges) fileEditor.reset();`. Leave `setViewMode("terminal")` and the dependency array as they are. Open files keep absolute paths, so they stay visible in the Files view with their unsaved marker and can still be saved. Put any explanatory comment above the effect, not between the two statements.

**Regression test.** test/pane-ui-wiring.test.ts: assert components/Pane/index.tsx contains squash('setViewMode("terminal"); if (!fileEditor.hasUnsavedChanges) fileEditor.reset();'). Fails today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Low. After a switch to a session in another folder, the Files view still lists the dirty files of the previous session until they are saved or closed (closing asks for confirmation).

**Commit.** `fix(app-shell): Unsaved edits in the Files view are discarded silently when the pane switches tab or sessi`

### `app-shell-B3` · Shell drawer stays in the previous session's folder while its header shows the new one

- **Severity:** medium · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `<ResizablePanelHandle className="bg-border/30 hover:bg-primary/30 active:bg-primary/50 h-px cursor-row-resize transition-colors" />`
- **Symbol:** `Pane (ShellDrawer usage)`

**Problem.** `<ShellDrawer open={true} onOpenChange={setShellDrawerOpen} workingDirectory={session.working_directory} />` has no `key`, so it stays mounted when the pane's active session changes. components/ShellDrawer/index.tsx:37-39 starts the shell only when the socket connects and only once: `if (!terminalRef.current || hasInitialized.current) return; hasInitialized.current = true;`. Its header (line 85) and copy button (line 88) render the current `workingDirectory` prop. The sibling Git surfaces already remount for this reason: Pane 900-902 and 1049-1050 (`// Remount on a repo switch`, `key={gitRoot}`).

**Failure scenario.** Desktop, shell drawer open on session A (/work/a). Click the tab of session B (/work/b) in the same pane. The drawer header now reads /work/b, but the shell is still in /work/a, so a command such as `git reset --hard` or `rm` typed there runs in the wrong repository.

**Change.**

Add `key={session.working_directory}` as the FIRST prop of `<ShellDrawer` (line 1031), with no comment between the tag name and the key.

**Regression test.** test/pane-ui-wiring.test.ts: assert components/Pane/index.tsx contains squash('<ShellDrawer key={session.working_directory}'). Fails today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** On the tmux backend the drawer shell lives with its socket, so a program running in it ends when the user switches to a session in a different folder (closing the drawer or going to a view tab already does that). On the pty backend the shell is keyed `shell:<cwd>` and survives. Sessions in the same folder keep sharing the drawer.

**Commit.** `fix(app-shell): Shell drawer stays in the previous session's folder while its header shows the new one`

### `app-shell-B4` · Phone: an edge swipe that opens the sidebar, or a slanted vertical scroll, also switches session

- **Severity:** medium · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `components/mobile/SwipeSidebar.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `const touchStartX = useRef<number | null>(null);`
- **Symbol:** `Pane (handleTouchStart / handleTouchEnd)`

**Problem.** `touchStartX.current = e.touches[0].clientX;` and on touchend `const diff = e.changedTouches[0].clientX - touchStartX.current; ... if (Math.abs(diff) <= SWIPE_THRESHOLD) return; ... onSelectSession?.(switchOrder[nextIndex]);`. No vertical distance is recorded and no left-edge check exists. SwipeSidebar listens on `document` for the same touch: it opens on a start with `touch.clientX < EDGE_ZONE` (20) that travels more than 50 px, and it ignores mostly vertical drags with `if (Math.abs(dy) >= Math.abs(diff))` (SwipeSidebar.tsx:57, 78, 103). The terminal's own touch scroll does not stop touchend, and useTerminalGestures only swallows an active long-press drag or pinch, so a normal scroll reaches this handler. No test mentions these handlers (rg `handleTouchStart|SWIPE_THRESHOLD` test: none).

**Failure scenario.** Phone, second session of the list on screen. Swipe 150 px right from the left edge to open the sidebar: the sidebar opens and the pane also attaches the previous session. Or scroll the terminal 400 px down while the thumb drifts 130 px sideways: the pane jumps to another session.

**Change.**

1. In components/mobile/SwipeSidebar.tsx line 14 change `const EDGE_ZONE = 20;` to `export const EDGE_ZONE = 20;`.
2. In Pane import it (`import { EDGE_ZONE } from "@/components/mobile/SwipeSidebar";`), replace `touchStartX` with `const touchStart = useRef<{ x: number; y: number } | null>(null);`.
3. handleTouchStart: after the viewMode check, `const { clientX: x, clientY: y } = e.touches[0]; touchStart.current = x < EDGE_ZONE ? null : { x, y };`.
4. handleTouchEnd: `const start = touchStart.current; if (viewMode !== "terminal" || !start) return; touchStart.current = null; const dx = e.changedTouches[0].clientX - start.x; const dy = e.changedTouches[0].clientY - start.y; if (Math.abs(dx) <= SWIPE_THRESHOLD || Math.abs(dy) >= Math.abs(dx)) return;` and use `dx` instead of `diff` below. Nothing else changes.

**Regression test.** test/pane-ui-wiring.test.ts: assert components/Pane/index.tsx contains squash("touchStart.current = x < EDGE_ZONE ? null : { x, y };") and squash("if (Math.abs(dx) <= SWIPE_THRESHOLD || Math.abs(dy) >= Math.abs(dx)) return;"). Fails today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Low. A session swipe that starts in the leftmost 20 px no longer switches session; that zone already belongs to the sidebar.

**Commit.** `fix(app-shell): Phone: an edge swipe that opens the sidebar, or a slanted vertical scroll, also switches s`

### `app-shell-B5` · Paste, Snippets, Select text and Attach file in the tab bar do nothing after a terminal mounts, until something else re-renders the pane

- **Severity:** medium · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `const paneData = getPaneData(paneId);`
- **Symbol:** `Pane (terminalRef, getTerminalConnectedHandler)`

**Problem.** `const terminalRef = activeTab ? (terminalRefs.current.get(activeTab.id) ?? null) : null;` is read while rendering, but the Map is filled later, in the commit, by the ref callback (434-443). Nothing then re-renders Pane: `getTerminalConnectedHandler` (446-) only calls `onRegisterTerminal`, which writes another ref Map (app/page.tsx:319-335). So after a mount the closure stays null and these are silent no-ops: `onTerminalCopy={() => terminalRef?.enterSelectMode()}`, `terminalRef?.pasteFromClipboard()`, `terminalRef?.openFilePicker()`, `terminalRef?.attachSelectionToAgent()` (806-811), handleSnippetInsert, handleAddToAgent, the compose onSend (1084-1085) and the jump-block commands. The menu items are shown at that moment (`showTerminalActions`, 800-802, needs no session). Focusing the already focused pane does not re-render either (PaneContext.tsx:113-119 returns the same state).

**Failure scenario.** Desktop, agents idle. Click "+" to open a new tab, wait for the prompt, then use Pane actions > Paste from clipboard (or Snippets, or Select text to copy): nothing happens and there is no message. It starts to work only after an unrelated re-render, such as a session or status poll that returns changed data.

**Change.**

Render the pane once more when a terminal connects. Next to `terminalRefs` (line 252) add `const [, bumpTerminals] = useState(0);`. In `getTerminalConnectedHandler`, directly after `onRegisterTerminal(paneId, tab.id, handle);`, add `bumpTerminals((n) => n + 1);`. `useState` is already imported and the setter is stable, so no dependency array changes. Do not put the setState in the ref callback `getTerminalRef`: it is re-created on every render and would loop.

**Regression test.** test/pane-ui-wiring.test.ts: assert components/Pane/index.tsx contains squash("onRegisterTerminal(paneId, tab.id, handle); bumpTerminals((n) => n + 1);"). Fails today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Very low: one extra Pane render per terminal connect or reconnect.

**Commit.** `fix(app-shell): Paste, Snippets, Select text and Attach file in the tab bar do nothing after a terminal mo`

### `app-shell-B6` · Detach does not detach on the native pty backend (Windows default): the tab says New Tab but still drives the agent

- **Severity:** medium · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `const handleDetach = useCallback(() => {`
- **Symbol:** `Pane.handleDetach`

**Problem.** `if (backend === "tmux" && terminalRef) { terminalRef.sendInput("\x02d"); } detachSession(paneId);`. On pty only the tab record is cleared (PaneContext.tsx:257-276 sets sessionId and attachedTmux to null). The Terminal stays mounted (`key={tab.id}`) with its socket open, and the server drops a subscription only on a new attach or on socket close: lib/session-backend/pty/attach-session.ts:84-94 (`this.handle?.detach()` inside `attach`) and server.ts `ws.on("close", () => session.detach())`. The menu item is offered whenever `attachedTmux` is set (DesktopTabBar.tsx:464), which page.tsx also records on pty. A blank tab on pty gets a scratch shell instead (Pane 464-477). The client clears the screen when the key changes (useTerminalConnection.ts:147-156 `if (prev?.key !== payload.key) { ... term?.reset();`). test/desktop-tab-bar.test.tsx only checks that the item calls onDetach.

**Failure scenario.** On Windows (or with STOA_BACKEND=pty) attach a session, then Pane actions > Detach from tmux. The tab title changes to New Tab and the Session group disappears, but the terminal still shows the agent, and anything typed, meant for a shell, is sent to the agent.

**Change.**

On pty, give the tab the same scratch shell a blank tab gets. Replace the callback with: `const handleDetach = useCallback(() => { const tabId = activeTab?.id; const handle = tabId ? terminalRefs.current.get(tabId) : null; void getActiveBackend().then((backend) => { if (backend === "tmux") { handle?.sendInput("\x02d"); } else if (tabId) { handle?.attachSession({ key: sessionKey({ kind: "shell", id: tabId }), spawn: { binary: "", args: [], cwd: "~" } }); } detachSession(paneId); }); }, [activeTab?.id, detachSession, paneId]);`. Keep the existing comment about not sending the keystroke to a pty. `sessionKey` is already imported. The tmux branch sends exactly the same keys as today.

**Regression test.** test/pane-ui-wiring.test.ts: assert components/Pane/index.tsx contains squash('else if (tabId) { handle?.attachSession({ key: sessionKey({ kind: "shell", id: tabId })'). Fails today.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Uses the key and spawn the blank-tab path already uses, so a reconnect lands in the same shell. The agent keeps running, as on tmux.

**Commit.** `fix(app-shell): Detach does not detach on the native pty backend (Windows default): the tab says New Tab b`

## Simplifications

### `app-shell-S1` · Delete useDrawerAnimation and the always-true `open` prop of the three drawers

- **Payoff:** high (≈ −155 lines) · **Confidence:** high
- **Files:** `hooks/useDrawerAnimation.ts`, `components/GitDrawer/index.tsx`, `components/ShellDrawer/index.tsx`, `components/FileExplorer/FileExplorerDrawer.tsx`, `components/Pane/index.tsx`, `test/hooks-drawer-animation.test.ts`
- **Find:** in `hooks/useDrawerAnimation.ts`, the line `export function useDrawerAnimation(open: boolean, exitDurationMs = 200) {`
- **Symbol:** `useDrawerAnimation`

**Today.** rg `useDrawerAnimation|<GitDrawer|<ShellDrawer|<FileExplorerDrawer` (whole repo, no node_modules/.next): the hook is used only by the three drawers and its own test, and each drawer is rendered only in components/Pane/index.tsx (1031, 1048, 1062), always with `open={true}` inside a conditional that unmounts it on close. So the exit half (`isClosing`, `exitDurationMs`, `openRef`, the `else` branch) and every `!open` branch in the drawers can never run. FileExplorerDrawer.tsx:40 even misuses the hook: `const isAnimatingIn = useDrawerAnimation(open);` is an object, always truthy, so that drawer never animates. What is left is an enter fade/slide, which `tw-animate-css` (imported in app/globals.css:2, already used in components/ui/tooltip.tsx and dropdown-menu.tsx) does with classes; the reduced-motion rule at app/globals.css:96 covers animations too.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. Delete hooks/useDrawerAnimation.ts and test/hooks-drawer-animation.test.ts.
2. components/GitDrawer/index.tsx: remove the import (32), `open: boolean;` (63), `open,` (75), lines 178-179 and line 324; `enabled: open && !isMultiRepo` becomes `enabled: !isMultiRepo` and `enabled: open && isMultiRepo` becomes `enabled: isMultiRepo` (90, 95); replace the `cn(...)` at 329-334 with the string "bg-muted/30 animate-in fade-in-0 slide-in-from-right-4 flex h-full flex-col duration-200 ease-out". Keep the `cn` import (still used at 350 and 371).
3. components/ShellDrawer/index.tsx: remove the hook import (8), the `cn` import (7), `useEffect` from the react import (3), `open` (19, 25), lines 33-34, the effect at 60-65 and line 67; replace the `cn(...)` at 71-76 with "bg-muted/30 animate-in fade-in-0 slide-in-from-bottom-4 flex h-full flex-col duration-200 ease-out". Keep `hasInitialized`.
4. components/FileExplorer/FileExplorerDrawer.tsx: remove the hook import (13), `open` (19, 32), line 40, both `if (!open) return;` (85, 97), `open` from both dependency arrays (87, 101), the comment part about `open` (91-94) and line 149; replace the `cn(...)` at 154-159 with "bg-muted/30 flex h-full flex-col" (exactly today's rendering). Keep the `cn` import (used at 190).
5. components/Pane/index.tsx: remove the three `open={true}` lines (1032, 1051, 1063). Leave the `onOpenChange` props alone.

**Verify.** `npm run test:unit -- test/hooks-drawer-animation.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Git and Shell drawers keep the same 200 ms ease-out fade with a 1rem slide; the Files drawer stays un-animated as today. No other test renders these drawers.

**Commit.** `refactor(app-shell): Delete useDrawerAnimation and the always-true open prop of the three drawers`

### `app-shell-S2` · Replace the 111-line SessionRegistry class with a module-level Map in Pane, its only user

- **Payoff:** high (≈ −140 lines) · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `lib/client/session-registry.ts`
- **Find:** in `components/Pane/index.tsx`, the line `const savedState = sessionRegistry.getTerminalState(paneId, tab.id);`
- **Symbol:** `sessionRegistry (getTerminalState / saveTerminalState)`

**Today.** rg `sessionRegistry|session-registry` (whole repo): only components/Pane/index.tsx uses it (import at 21, `getTerminalState` at 838 and 953, `saveTerminalState` at 852 and 970). `register`, `get`, `remove`, `clearPane`, `clear`, `size` and the fields `sessionId` / `attachedTmux` have no caller; no test references the file. The saved object is padded with values nobody reads: `scrollHeight: 0, lastActivity: Date.now()`, and on the way back `baseY: 0`. The only consumer of the restored state reads one field: useTerminalConnection.ts:449-457 `viewport.scrollTop = initialScrollStateRef.current!.scrollTop`. `onBeforeUnmount` already hands over a complete `TerminalScrollState`, the type of `initialScrollState`, and Pane line 14 imports that type without using it.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. In components/Pane/index.tsx remove the import at line 21 and add at module level, below the dynamic imports: `// Terminal scroll positions, kept while a pane remounts. Key: paneId:tabId.` and `const savedScroll = new Map<string, TerminalScrollState>();`.
2. In both tab maps delete the `const savedState = sessionRegistry.getTerminalState(...)` statement (838; 953-956) and replace the two props with `onBeforeUnmount={(state) => { savedScroll.set(`${paneId}:${tab.id}`, state); }}` and `initialScrollState={savedScroll.get(`${paneId}:${tab.id}`)}`.
3. Delete lib/client/session-registry.ts.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Very low: same key, same module lifetime (survives Pane remounts, cleared on reload), same value restored. The two tab maps are merged by another finding ("Pane renders its content twice"); do this one first, then merge.

**Commit.** `refactor(app-shell): Replace the 111-line SessionRegistry class with a module-level Map in Pane, its only user`

### `app-shell-S3` · Pane renders its content (tabs, Files, Workers) twice, once per layout; build it once

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `components/Pane/index.tsx`, `test/pane-ui-wiring.test.ts`
- **Find:** in `components/Pane/index.tsx`, the line `<ResizablePanel defaultSize={rightDrawer ? 70 : 100} minSize={20}>`
- **Symbol:** `Pane (render, isMobile ? ... : ...)`

**Today.** The mobile branch (824-923) and the desktop branch (939-1022) contain the same three blocks with the same props: `paneData.tabs.map(...)` with the view-tab gate and `<Terminal ref={getTerminalRef(tab.id)} onConnected=... onBeforeUnmount=... initialScrollState=... showImageButton=... floatingActions={false} filePickerInitialPath=... />`, `<FileExplorer workingDirectory={filesRoot} fileEditor={fileEditor} onAddToAgent={handleAddToAgent} active={viewMode === "files"} />`, and `<ConductorPanel ... />`. The only differences are `"h-full w-full"` on mobile versus `"h-full"` on desktop (the same thing for a block-level div) and the mobile-only `<GitPanel>` block (897-912).

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. Just before the component's `return (` add `// The pane's content, shared by both layouts; only the container differs.` and `const content = (<> ... </>);`, whose children are lines 824-923 moved verbatim (tabs map, Files, Git, Workers), with the Git condition changed from `{gitRoot && (` to `{isMobile && gitRoot && (`.
2. Mobile container (819-924): keep the div with `className="relative min-h-0 w-full flex-1"`, onTouchStart and onTouchEnd, with `{content}` as its only child.
3. Desktop container: keep `<div className="relative h-full">` (938-1023) with `{content}` as its only child. The panels, the ShellDrawer and the right drawer stay unchanged.
4. test/pane-ui-wiring.test.ts: lines 22-29, both expected counts go from 2 to 1 and "(both layouts)" leaves the title; lines 94-98, the count of `onSelectSession?.(workerId);` goes from 2 to 1.

**Verify.** `npm run test:unit -- test/pane-ui-wiring.test.ts` · `npx tsc --noEmit`

**Risk.** Low. Same elements, keys and props; crossing the 768 px breakpoint already remounts this content because the parents differ. The two count assertions must be updated in the same change.

**Commit.** `refactor(app-shell): Pane renders its content (tabs, Files, Workers) twice, once per layout; build it once`
