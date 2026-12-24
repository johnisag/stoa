# 21 · App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `app-shell`
- **Scope:** App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 3 simplifications · ≈ −375 lines

## Task index

| ID             | Type     | Severity | Title                                                                                     | Lines removed |
| -------------- | -------- | -------- | ----------------------------------------------------------------------------------------- | ------------: |
| `app-shell-S1` | simplify | high     | Delete useDrawerAnimation and the always-true `open` prop of the three drawers            |           155 |
| `app-shell-S2` | simplify | high     | Replace the 111-line SessionRegistry class with a module-level Map in Pane, its only user |           140 |
| `app-shell-S3` | simplify | medium   | Pane renders its content (tabs, Files, Workers) twice, once per layout; build it once     |            80 |

## Bug fixes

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
