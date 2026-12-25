# 21 · App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `app-shell`
- **Scope:** App shell: app/page.tsx, panes and tab bars, pane context, stores, desktop/mobile views.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −80 lines

## Task index

| ID             | Type     | Severity | Title                                                                                 | Lines removed |
| -------------- | -------- | -------- | ------------------------------------------------------------------------------------- | ------------: |
| `app-shell-S3` | simplify | medium   | Pane renders its content (tabs, Files, Workers) twice, once per layout; build it once |            80 |

## Bug fixes

## Simplifications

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
