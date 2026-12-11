# Stream `mobile`: phone bar with an overflow menu; drawer gesture guard

Read first: `contract.md` sections 0, 1 (D5, D11, D13, D23, D24, D25), 2.1, 2.2 (R-ICON), 2.3 (R-MENU, R-PANE-MENU, and the paragraph "Scope" under R-DEFER), 2.6 (R-PHONE-BAR), 3.1, 3.3 (`AutoApproveBadge`), 3.6, 5.4 (smoke steps 14 and 15), 6.5, 7 (R7, R12). Map: `maps/mobile.md` (sections 3.2, 3.6 "Why the hidden ones are effectively unreachable", 3.8, 4.1, 4.2, 5.3, 5.6, 5.8, 5.9, and gotchas 1 to 6 of section 7).

Today the bar above a phone's terminal holds nine controls and a context indicator in one 44 px row, eleven controls with the shield and the Workers toggle. Its targets are 18 to 32 px. At 360 px the session name keeps 40 px, and once the context meter, the shield or the Workers toggle show, the controls overlap and the pane clips the rest (`maps/mobile.md` 3.2, 3.8). The drawer starts its close swipe for any touch within 280 px of the left edge, whatever was touched (`components/mobile/SwipeSidebar.tsx:37-42`), so a menu or dialog opened over it (the new Settings & tools menu sits exactly there) drags it away. You turn the bar into one 48 px row of at most five 44 px controls (drawer, session picker, shield when on, Compose or Back to terminal, More), move everything else into one More menu, and make the drawer's swipe start only on the drawer itself.

Every repository path:line below was read at `386c4bc` with `git show`; the `node_modules` facts come from the main checkout's installed packages.

## Files you own

| File                                 | State                 |
| ------------------------------------ | --------------------- |
| `components/Pane/MobileTabBar.tsx`   | edit                  |
| `components/mobile/SwipeSidebar.tsx` | edit                  |
| `test/mobile-tab-bar.test.tsx`       | edit (rewritten)      |
| `test/bugfix-b016.test.ts`           | edit (the click only) |
| `test/swipe-sidebar.test.tsx`        | new                   |

## Do not touch

- `components/Pane/index.tsx`, `components/Pane/DesktopTabBar.tsx`, `components/ContextMeter.tsx` (stream pane). The call site `components/Pane/index.tsx:719-742` keeps passing today's props. You only render `<ContextMeter sessionId={...} />`.
- `components/AutoApproveBadge.tsx` (stream row). Pass `label={false}` and nothing else: `className` does not exist in your worktree.
- `components/views/MobileView.tsx` and `test/mobile-view-wiring.test.tsx` (stream shell). That test mocks `SwipeSidebar` by its export name and props (`:33-39`).
- `components/nav/fleet-nav.tsx` and `test/fleet-nav.test.ts` (nobody's; you read `FLEET_NAV`).
- `components/ui/*`, `app/page.tsx`, `app/layout.tsx` (D25: pinch zoom stays as it is).
- `components/Terminal/*`. The key bar (`components/Terminal/TerminalToolbar.tsx:231-461`) and the snippet strip (`components/Terminal/SnippetChipBar.tsx:74-93`) scroll sideways by design and stay exempt from the 360 px rule, as all three designs decided (`designs/parallel.md:95`, `designs/risk.md:141`, `designs/fidelity.md:126`). The contract does not say so; that gap is reported as a contract issue.
- `lib/session-navigation.ts`, `lib/client/backend.ts`, `hooks/*` (including `hooks/useEscapeToClose.ts`), `data/*`.
- Pinned tests you keep green without editing: `test/pane-ui-wiring.test.ts` (its phone-handler strings live in `app/page.tsx:789-799`, which you do not touch) and `test/a11y-wiring.test.ts` (it pins nothing in your files).

## What you provide (frozen)

From contract 3.6, verbatim:

```ts
// components/Pane/MobileTabBar.tsx: MobileTabBarProps UNCHANGED (:87-121).
// components/mobile/SwipeSidebar.tsx: SwipeSidebarProps UNCHANGED (:6-11).
```

From contract 3.1, verbatim:

| Seam                                  | Provider                      | Consumer                           | How both sides compile alone |
| ------------------------------------- | ----------------------------- | ---------------------------------- | ---------------------------- |
| `MobileTabBar`, `DesktopTabBar` props | mobile, pane (both unchanged) | `components/Pane/index.tsx` (pane) | unchanged                    |

Both interfaces stay byte-identical, doc comments included. `MobileTabBarProps` is `components/Pane/MobileTabBar.tsx:87-122` (the brace closes on `:122`): `session`, `sessions`, `projects`, `viewMode`, `isConductor`, `workerCount`, the optional `onMenuClick`, the ten fleet handlers (`onInsightClick`, `onDispatchClick`, `onWorkflowsClick`, `onVerdictInboxClick`, `onFleetBoardClick`, `onFleetManagementClick`, `onLiveWallClick`, `onAgentMonitorClick`, `onActivityClick`, `onAskStoaClick`), `onQuickSwitchClick`, `onComposeClick`, `onViewModeChange`, `onSelectSession`. `SwipeSidebarProps` is `{ isOpen: boolean; onClose: () => void; onOpen: () => void; children: ReactNode }` (`components/mobile/SwipeSidebar.tsx:6-11`). Export names stay `MobileTabBar` and `SwipeSidebar`.

## What you consume

From contract 3.1, verbatim:

| Seam                        | Provider                        | Consumer                              | How both sides compile alone |
| --------------------------- | ------------------------------- | ------------------------------------- | ---------------------------- |
| `status-*` colour utilities | calm                            | row, tree, menu, pane, mobile         | plain class strings          |
| `AutoApproveBadge` props    | row (adds optional `className`) | pane, mobile use only `label={false}` | additive                     |
| `ContextMeter` props        | pane (unchanged)                | mobile                                | unchanged                    |

From contract 3.3 and 3.6, verbatim:

```ts
// components/AutoApproveBadge.tsx
export function AutoApproveBadge(props: {
  label?: boolean;
  className?: string;
}): React.ReactElement;

// components/ContextMeter.tsx: props UNCHANGED ({ sessionId: string }).
```

- The utilities `bg-status-waiting`, `text-status-waiting`, `text-status-error` compile to nothing in your worktree until calm merges. That is expected (contract 2.1).
- After row merges, `<AutoApproveBadge label={false} />` is the 44 px R-SHIELD (contract 2.2) on phones. In your worktree it is still today's 18 px icon (`components/AutoApproveBadge.tsx:41`). Do not assert its size.
- `ContextMeter` returns `null` for an untracked agent or before the first reading (`components/ContextMeter.tsx:27`, `:51`). Stream pane restyles it; its props do not change.

Existing modules that no stream changes:

- `FLEET_NAV: readonly FleetNavEntry[]` with `{ id, label, icon, ariaLabel, tooltipHint? }` (`components/nav/fleet-nav.tsx:37-48`, `:50-151`).
- `useAttentionCount(enabled = true): number` (`data/verdict-inbox/useAttentionCount.ts:31`). It shares its query keys, and so its cache, with every other caller, so the count agrees everywhere; each enabled caller keeps its own 30 s refetch timer, and `enabled = false` stops it (`:16-29`).
- `getSwitchableSessionOrder(sessions, projects): string[]` (`lib/session-navigation.ts:23`), the one order shared by this bar, the pane swipe and Alt+arrows.
- `getActiveBackend(): Promise<"pty" | "tmux">` (`lib/client/backend.ts:19`).
- `DropdownMenuGroup`, `DropdownMenuLabel`, `DropdownMenuRadioGroup`, `DropdownMenuRadioItem` from `components/ui/dropdown-menu.tsx` (exported at `:241-257`). The content already caps its height to the space available and scrolls (`:45`).

## Steps

### 1. `components/Pane/MobileTabBar.tsx`: imports and module constants

1. `:4`: delete `import { Button } from "@/components/ui/button";`. Every bar button becomes a plain `<button type="button">`. Contract section 2 says "these recipes use plain `<button type="button">`": inside `<Button>` an svg sized `h-* w-*` is forced to 16 px.
2. `:5-11`: add `DropdownMenuGroup`, `DropdownMenuLabel`, `DropdownMenuRadioGroup`, `DropdownMenuRadioItem`.
3. `:12-26`: remove `Boxes`; add `MoreHorizontal`.
4. `:28`: `import { FLEET_NAV } from "@/components/nav/fleet-nav";` (`CountBadge` goes).
5. `:35`: delete `import type { LucideIcon } from "lucide-react";` (only `ViewModeButtonProps` used it).
6. Keep `type ViewMode` (`:37`) byte-identical. The same alias is declared at `components/Pane/index.tsx:170` and `components/Pane/DesktopTabBar.tsx:35`. Keep `VIEW_MODE_LABEL` (`:39-44`): the radio items use it.
7. Delete `ViewModeButtonProps` and `ViewModeButton` (`:46-85`).
8. After `VIEW_MODE_LABEL`, add three module constants, each one complete literal (contract rule 3):

```ts
/** 44 px icon button of the phone bar (contract R-ICON, touch size). */
const BAR_BUTTON =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
/** Menu row: 44 px on a phone (contract R-MENU). */
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";
/** Menu group label (contract R-MENU). */
const MENU_LABEL = "text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal";
```

### 2. `components/Pane/MobileTabBar.tsx`: logic (`:147-238`)

- Keep `order`, `currentIndex`, `projectName`, `hasPrev`, `hasNext` (`:149-160`), `fleetHandlers` and `fleetItems` (`:164-176`), and `hasFleetNav` (`:179`) as they are. Reword their two comments (`:162-163`, `:178`): the entries now feed More > Go to, and `hasFleetNav` gates that group.
- Keep `:186-222` byte-identical: `isNavigating`, `debounceRef`, `mountedRef`, `handleNavigate` with its 150 ms (pty) or 500 ms (tmux) lock, and the unmount cleanup. `test/bugfix-b016.test.ts` locks the cleanup.
- Replace `:181-184` (the review count) with:

```ts
// Reviews (verdict inbox, agent questions, fleet runs) are a different source
// from "needs you" (contract D13). They are resolved in Verdict Inbox and
// Fleet Board, so the count shows, and polls, only when one of them is wired:
// in More's name, as a dot on More, and beside both items in Go to.
const hasReviewTarget = Boolean(onVerdictInboxClick || onFleetBoardClick);
const attentionCount = useAttentionCount(hasReviewTarget);
const reviews = hasReviewTarget ? attentionCount : 0;
const moreLabel = reviews > 0 ? `More, ${reviews} to review` : "More";
// The view switch needs a working directory, as today's toggle did.
const showView = Boolean(session?.working_directory);
```

`reviews` stays 0 when the hook is disabled, because a disabled React Query observer can still return another caller's cached count.

- Replace `handlePrev` and `handleNext` (`:224-238`) with plain functions:

```ts
const handlePrev = () => {
  if (hasPrev && !isNavigating) handleNavigate(order[currentIndex - 1]);
};
const handleNext = () => {
  if (hasNext && !isNavigating) handleNavigate(order[currentIndex + 1]);
};
```

They now run from a Radix `onSelect`. Do not call `preventDefault()` there: Radix then keeps the menu open (`MenuItem` closes only when the select event was not prevented).

### 3. `components/Pane/MobileTabBar.tsx`: the bar (`:240-473`)

Target, left to right (D23, R-PHONE-BAR):

```tsx
<div
  className="bg-background flex h-12 items-center gap-1 border-b px-1.5"
  onClick={(e) => e.stopPropagation()}
  onTouchStart={(e) => e.stopPropagation()}
  onTouchEnd={(e) => e.stopPropagation()}
>
  {onMenuClick && (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onMenuClick();
      }}
      aria-label="Open sessions sidebar"
      className={BAR_BUTTON}
    >
      <Menu className="h-4 w-4" />
    </button>
  )}

  {/* Session picker: the phone's tab strip (step 4). */}
  <DropdownMenu modal={false}>...</DropdownMenu>

  {/* Danger signal (keep today's comment, :429-430). */}
  {session && Boolean(session.auto_approve) && (
    <AutoApproveBadge label={false} />
  )}

  {viewMode !== "terminal" ? (
    <button
      type="button"
      aria-label="Back to terminal"
      className={BAR_BUTTON}
      onClick={(e) => {
        e.stopPropagation();
        onViewModeChange("terminal");
      }}
    >
      <TerminalIcon className="h-4 w-4" />
    </button>
  ) : (
    onComposeClick && (
      <button
        type="button"
        aria-label="Compose prompt"
        className={BAR_BUTTON}
        onClick={(e) => {
          e.stopPropagation();
          onComposeClick();
        }}
      >
        <PenLine className="h-4 w-4" />
      </button>
    )
  )}

  {(session || hasFleetNav) && (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={moreLabel}
          className={cn(BAR_BUTTON, "relative")}
        >
          <MoreHorizontal className="h-4 w-4" />
          {reviews > 0 && (
            <span
              aria-hidden="true"
              className="bg-status-waiting absolute top-2 right-2 h-1.5 w-1.5 rounded-full"
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 rounded-lg">
        ...step 5...
      </DropdownMenuContent>
    </DropdownMenu>
  )}
</div>
```

Rules:

1. **Root.** Keep the three `stopPropagation` handlers (`:243-245`); they also stop touches that start in the bar's portaled menus, because React passes portal events up the component tree. The class is R-PHONE-BAR; `bg-muted` and `py-1.5` go.
2. **Delete:** the Fleet launcher with its count pill (`:263-304`); the wrapper `div` and both chevron buttons (`:323-335`, `:414-424`); the inline `ContextMeter` (`:426-427`; it moves into More); the view toggle group (`:435-471`).
3. **Compose** (`:306-321`) moves after the shield and shares its slot with "Back to terminal". "Back to terminal" shows whenever `viewMode !== "terminal"` (contract 6.5). Otherwise Compose shows under today's condition, `onComposeClick` (the pane passes it only with a session, `components/Pane/index.tsx:739`).
4. **More** renders when `session || hasFleetNav`, so it never opens empty. On a view tab (`session` undefined) it holds Go to only.
5. **Width** (R-PHONE-BAR): 6 + 44 + 4 + picker + 4 + 44 (shield) + 4 + 44 + 4 + 44 + 6, so the picker keeps at least 156 px at 360 px (204 px without the shield). No `overflow-x-auto` anywhere in the bar.
6. No tooltip on any bar button (touch never shows one); every icon-only button carries an `aria-label`.

### 4. `components/Pane/MobileTabBar.tsx`: the session picker (`:336-412`)

Same items, same order and same handlers. Only the classes change.

- Trigger (`:339-342`): `className="hover:bg-sidebar-accent/60 flex h-11 min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"`. Its children (`:343-352`: name, `[project]` suffix, `ChevronDown`) are unchanged. It has no `aria-label`: its name is its text, for example "session b".
- Content (`:355-358`): `align="center" className="max-h-[300px] max-w-[calc(100vw-1rem)] min-w-[200px] overflow-y-auto rounded-lg"`.
- "Search sessions, code & output" stays the first item, only when `onQuickSwitchClick` is set (`:359-367`). Add `className={MENU_ITEM}`.
- Session items (`:377-408`): `className={cn(MENU_ITEM, isActive && "bg-sidebar-accent")}`. The `Circle` marker (`:385-392`) becomes `className={cn("size-2", isActive ? "fill-foreground text-foreground" : "text-muted-foreground")}`. Write `size-2`, not `h-2 w-2`: the item forces `size-4` on any svg whose class lacks `size-` (`components/ui/dropdown-menu.tsx:77`). The `ShieldAlert` mark (`:394-401`) keeps its `aria-label="Auto-approve on"` and its comment; its class becomes `text-status-error size-3 shrink-0` (same reason: today's `h-3 w-3` renders at 16 px).
- Picks stay undebounced: `onSelect={() => onSelectSession?.(s.id)}` (`:379`).

### 5. `components/Pane/MobileTabBar.tsx`: the More menu (D23, R-PANE-MENU)

Three groups, each a `DropdownMenuGroup` with an `aria-label` equal to its visible label. A `DropdownMenuSeparator` goes between two rendered groups. No `onCloseAutoFocus`: every item runs directly in `onSelect` (contract 2.3, the paragraph "Scope" under R-DEFER), and Radix returns focus to More when the menu closes.

```tsx
{
  showView && (
    <DropdownMenuGroup aria-label="View">
      <DropdownMenuLabel className={MENU_LABEL}>View</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={viewMode}
        // The values are the four ViewMode literals written below.
        onValueChange={(value) => onViewModeChange(value as ViewMode)}
      >
        <DropdownMenuRadioItem value="terminal" className={MENU_ITEM}>
          <TerminalIcon className="h-4 w-4" />
          {VIEW_MODE_LABEL.terminal}
        </DropdownMenuRadioItem>
        {/* files: FolderOpen, VIEW_MODE_LABEL.files; git: GitBranch, VIEW_MODE_LABEL.git */}
        {isConductor && (
          <DropdownMenuRadioItem value="workers" className={MENU_ITEM}>
            <Users className="h-4 w-4" />
            {`Workers (${workerCount})`}
          </DropdownMenuRadioItem>
        )}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  );
}

{
  session && (
    <>
      {showView && <DropdownMenuSeparator />}
      <DropdownMenuGroup aria-label="Session">
        <DropdownMenuLabel className={MENU_LABEL}>Session</DropdownMenuLabel>
        <DropdownMenuItem
          className={MENU_ITEM}
          disabled={!hasPrev || isNavigating}
          onSelect={handlePrev}
        >
          <ChevronLeft className="h-4 w-4" />
          Previous session
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ITEM}
          disabled={!hasNext || isNavigating}
          onSelect={handleNext}
        >
          <ChevronRight className="h-4 w-4" />
          Next session
        </DropdownMenuItem>
        {/* The context meter as a line. It renders nothing for an untracked agent;
          empty:hidden then drops the empty padding. */}
        <div className="px-2 py-1.5 empty:hidden">
          <ContextMeter sessionId={session.id} />
        </div>
      </DropdownMenuGroup>
    </>
  );
}

{
  hasFleetNav && (
    <>
      {session && <DropdownMenuSeparator />}
      <DropdownMenuGroup aria-label="Go to">
        <DropdownMenuLabel className={MENU_LABEL}>Go to</DropdownMenuLabel>
        {fleetItems.map((entry) => {
          const Icon = entry.icon;
          const showsReviews =
            reviews > 0 &&
            (entry.id === "verdict-inbox" || entry.id === "fleet-board");
          return (
            <DropdownMenuItem
              key={entry.id}
              className={MENU_ITEM}
              onSelect={() => fleetHandlers[entry.id]?.()}
            >
              <Icon className="h-4 w-4" />
              {entry.label}
              {showsReviews && (
                <span className="text-status-waiting ml-auto text-xs tabular-nums">
                  {reviews}
                </span>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuGroup>
    </>
  );
}
```

- The group name "Go to" must be exactly that: stream calm's guide sends phone users to "More > Go to" (`streams/calm.md` step 5).
- The count sits beside Verdict Inbox and Fleet Board, the same two items the Settings & tools menu marks (D13) and today's desktop header badges (`components/views/DesktopView.tsx:543-551`). Contract 6.5 names only Verdict Inbox; showing it on both is additive, and the mismatch is reported as a contract issue.
- Write the count as the plain number, as the Settings & tools menu does; the "9+" of today's pill (`:296`) goes.

### 6. `components/mobile/SwipeSidebar.tsx`: the gesture guard

Keep the props, `EDGE_ZONE` (`:14`), `COMMIT_THRESHOLD` (`:16`), the 280 px width, z-indexes, backdrop, the 300 ms slide, the scroll lock (`:97-107`) and the safe-area spacer (`:133`). Four changes:

1. **A close swipe starts only on the drawer** (replaces the positional `touch.clientX <= sidebar.offsetWidth`, `:37-42`). Menus and dialogs opened from the drawer are portaled to `<body>` (`components/ui/dropdown-menu.tsx:40`), so `sidebar.contains(e.target)` is false for them. This also makes the gesture testable: `offsetWidth` is 0 in jsdom (verified), so today's close swipe can never start in a unit test.
2. **A mostly vertical drag is a scroll, not a swipe.** Today only X is compared (`:49-76`), so scrolling the session list with a leftward drift shifts the drawer sideways and can close it. Use the same 8 px direction lock as the terminal's touch scroll (`components/Terminal/hooks/touch-scroll.ts:88-98`).
3. **`touchcancel` resets** without committing. Today a cancelled touch never reaches `handleTouchEnd`, so the inline transform is left behind.
4. **Markup:** the closed drawer gets `inert`, the aside gets `border-r`, and the content wrapper gets `overflow-x-hidden`.

Replace `:13-95` with:

```tsx
/** px from the left screen edge that starts an open-swipe when closed. */
const EDGE_ZONE = 20;
/** px a drag must travel to commit (open or close). */
const COMMIT_THRESHOLD = 50;
/** px a drag travels before it picks an axis. A mostly vertical drag is a
 * scroll, not a swipe (the terminal's touch scroll uses the same 8px rule). */
const AXIS_SLOP = 8;

/**
 * Mobile sidebar with swipe gestures
 * Slides in from left, backdrop dismissal. Swipe left to close; swipe right
 * from the left screen edge to open (the only other open path is the hamburger).
 * A close swipe must start on the drawer itself: menus and dialogs opened from
 * it are portaled to <body>, and swiping inside them must not drag the drawer.
 */
export function SwipeSidebar({ isOpen, onClose, onOpen, children }: SwipeSidebarProps) {
  const sidebarRef = useRef<HTMLDivElement>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const touchCurrentX = useRef<number | null>(null);
  // True once the drag has proved horizontal (past AXIS_SLOP).
  const isSwipe = useRef(false);

  useEffect(() => {
    // Drop the gesture; the open/closed CSS class takes over again.
    const reset = () => {
      touchStart.current = null;
      touchCurrentX.current = null;
      isSwipe.current = false;
      if (sidebarRef.current) sidebarRef.current.style.transform = "";
    };

    const handleTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      const sidebar = sidebarRef.current;
      const starts = isOpen
        ? !!sidebar && e.target instanceof Node && sidebar.contains(e.target)
        : touch.clientX < EDGE_ZONE;
      if (!starts) return;
      touchStart.current = { x: touch.clientX, y: touch.clientY };
      touchCurrentX.current = null;
      isSwipe.current = false;
    };

    const handleTouchMove = (e: TouchEvent) => {
      const start = touchStart.current;
      const sidebar = sidebarRef.current;
      if (!start || !sidebar) return;
      const touch = e.touches[0];
      const diff = touch.clientX - start.x;
      if (!isSwipe.current) {
        const dy = touch.clientY - start.y;
        if (Math.abs(diff) <= AXIS_SLOP && Math.abs(dy) <= AXIS_SLOP) return;
        if (Math.abs(dy) >= Math.abs(diff)) {
          reset(); // a scroll of the list, not a swipe
          return;
        }
        isSwipe.current = true;
      }
      touchCurrentX.current = touch.clientX;
      if (isOpen) {
        // Drag left to peel the open sidebar off-screen (rubber-band).
        if (diff < 0) sidebar.style.transform = `translateX(${diff}px)`;
      } else if (diff > 0) {
        // Drag right to pull the closed sidebar in from -100% (clamped).
        const w = sidebar.offsetWidth || 280;
        const shown = Math.min(diff, w);
        sidebar.style.transform = `translateX(${shown - w}px)`;
      }
    };

    const handleTouchEnd = () => {
      const start = touchStart.current;
      if (!start) return;
      const current = touchCurrentX.current;
      if (current !== null) {
        const diff = current - start.x;
        if (isOpen && diff < -COMMIT_THRESHOLD) onClose();
        else if (!isOpen && diff > COMMIT_THRESHOLD) onOpen();
      }
      reset();
    };

    // The OS can take a touch over (a system gesture). It then never ends, so
    // reset here without committing, or the inline transform is left behind.
    const handleTouchCancel = () => {
      if (touchStart.current) reset();
    };

    document.addEventListener("touchstart", handleTouchStart, { passive: true });
    document.addEventListener("touchmove", handleTouchMove, { passive: true });
    document.addEventListener("touchend", handleTouchEnd);
    document.addEventListener("touchcancel", handleTouchCancel);

    return () => {
      document.removeEventListener("touchstart", handleTouchStart);
      document.removeEventListener("touchmove", handleTouchMove);
      document.removeEventListener("touchend", handleTouchEnd);
      document.removeEventListener("touchcancel", handleTouchCancel);
    };
  }, [isOpen, onClose, onOpen]);
```

Markup (`:121-130`):

- `<aside ref={sidebarRef} inert={!isOpen} className={cn(...)}>`, with a one-line comment: the closed drawer sits off-screen, so keep it out of the tab order and the accessibility tree. React 19 writes `inert=""` for `true` and removes the attribute for `false` (checked in `node_modules/react-dom`); `@types/react` 19 types `inert?: boolean`.
- First class string (`:124`): `"bg-background fixed top-0 bottom-0 left-0 z-50 w-[280px] border-r transition-transform duration-300 md:hidden"`. This is the page background with a hairline and no shadow, as on desktop (D5).
- Content wrapper (`:130`): `<div className="flex-1 overflow-x-hidden overflow-y-auto">`. Nothing inside may pan the drawer sideways against its own close swipe (`maps/mobile.md` 3.6).

No Escape handler and no focus trap: the contract asks for neither, and an Escape here would interact with the Escape ownership of #434 (`hooks/useEscapeToClose.ts:16-31`) and with the selection toolbar's Escape. The backdrop, a swipe, Ctrl/Cmd+B and every choice still close the drawer.

## Must keep

From contract 6.5 (phone bar), every row:

| Today                                            | Where it is after this stream                                                                                                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drawer button "Open sessions sidebar"            | Same, first on the bar                                                                                                                                                                  |
| Fleet launcher (ten destinations, review count)  | More > Go to: same `FLEET_NAV` order, only wired entries, each calling only its own handler (PR #427); count beside Verdict Inbox and Fleet Board, in More's name, and as a dot on More |
| Compose                                          | Same slot; "Back to terminal" takes it while off the terminal                                                                                                                           |
| Previous and Next chevrons                       | More > Session > Previous session, Next session, through the same debounced `handleNavigate`; the pane swipe is unchanged (`components/Pane/index.tsx:563-598`)                         |
| Session picker with search item and shield marks | Same items, order and handlers; search first; undebounced picks                                                                                                                         |
| Context meter                                    | More > Session, as a line                                                                                                                                                               |
| Shield                                           | Same, on the bar, icon only (`label={false}`)                                                                                                                                           |
| Terminal, Files, Git, Workers (N) toggles        | More > View as radio items, the current one checked, same working-directory gate (`:436`) and conductor gate (`:456`)                                                                   |

Also keep:

- The B016 fix: the debounce timer is cleared on unmount (`:213-222`), and so is the `mountedRef` guard on the async backend probe (`:189-192`, `:204-205`).
- The bar root's `onClick`, `onTouchStart` and `onTouchEnd` guards (`:243-245`). Per the map's invariant, any bar inside the pane needs this guard, or a sideways swipe on the bar switches session (`maps/mobile.md` 5.3).
- `modal={false}` on both menus, as today (`:267`, `:337`), so a tap outside reaches the terminal instead of only closing the menu.
- The drawer: edge-swipe open (under 20 px from the edge, more than 50 px of travel), swipe-left close (more than 50 px), backdrop tap, body scroll lock while open, and the `offsetWidth || 280` fallback (`:61`).
- D24, D25: the drawer body is shell's (`components/views/MobileView.tsx:86-154`); pinch zoom is not touched.

## Tests

`test/mobile-tab-bar.test.tsx` (jsdom; rewrite). Keep `// @vitest-environment jsdom` on line 1, the `@/lib/client/backend` mock (`:11-13`), the `ResizeObserver` stub (`:16-26`), `afterEach(cleanup)`, `Props`, `FLEET_PROPS` (`:33-44`), `REACHED_ELSEWHERE_ON_MOBILE` (`:48-55`), the `session` helper and `sessions` (`:57-66`). Change:

- `useAttentionCount` mock: a `vi.hoisted` `reviews = { count: 0, enabled: [] as boolean[] }`; the mock pushes its `enabled` argument (default `true`) and returns `reviews.count`. Reset both in `afterEach`.
- `ContextMeter` mock: an async factory with `createElement` (as `test/mobile-view-wiring.test.tsx:33-39` does), rendering `<span data-testid="context-meter">{sessionId}</span>`.
- `renderBar` wraps the bar in `TooltipProvider` (from `@/components/ui/tooltip`): the real `AutoApproveBadge` renders a tooltip, and `Tooltip` throws without a provider.
- Helpers: `openMore = () => fireEvent.keyDown(screen.getByRole("button", { name: /^More/ }), { key: "Enter" })`; `group = (name: string) => screen.getByRole("group", { name })`; `barNames = () => screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)` (call it only while no menu is open).
- Update the comment above `REACHED_ELSEWHERE_ON_MOBILE`: notes, commands, sharing, notifications and guide are in the drawer's Settings & tools menu; quick-switch is the search item atop the session menu.

Cases ("all wired" means `onMenuClick`, `onComposeClick`, `onQuickSwitchClick` and every `FLEET_PROPS` handler):

- "one row at rest": all wired, `isConductor: true`, `workerCount: 3`, `viewMode: "terminal"`: `barNames()` equals `["Open sessions sidebar", "session b", "Compose prompt", "More"]`; no button named "Previous session", "Next session", "Fleet", "Terminal", "Files", "Git" or "Workers (3)".
- "every bar control is a 44 px target and the row cannot overflow": same render; each button with an `aria-label` has the class tokens `h-11` and `w-11`; the picker has `h-11`, `min-w-0`, `flex-1`; the bar root (`container.firstElementChild`) has `h-12`; `container.querySelector('[class~="overflow-x-auto"]')` is null. Leave auto-approve off here: the shield's 44 px comes from stream row.
- "the auto-approve shield stays on the bar, icon only": all wired, and the session in view has `auto_approve: 1`; the third bar name matches `/^Auto-approve is on/`, that button's `textContent` is empty, and the bar has exactly five buttons.
- "Back to terminal replaces Compose off the terminal view": `viewMode: "git"`: a button named "Back to terminal", none named "Compose prompt"; clicking it calls `onViewModeChange("terminal")` once.
- "More > View lists the views as radio items and checks the current one": `viewMode: "git"`, conductor with 3 workers: `within(group("View")).getAllByRole("menuitemradio")` texts are `["Terminal", "Files", "Git", "Workers (3)"]`, `aria-checked` is `"true"` on Git only; clicking "Files" calls `onViewModeChange("files")` once. With `working_directory: null` there is no group "View" but there is a group "Session".
- "More > Session moves through the switchable order": from session b, "Next session" calls `onSelectSession("c")`; in a fresh render, "Previous session" calls `onSelectSession("a")`; on session a "Previous session" has `aria-disabled="true"`; on session c "Next session" has it.
- "More > Session carries the context meter line": `within(group("Session")).getByTestId("context-meter").textContent` is `"b"`.
- "More > Go to lists every wired destination in FLEET_NAV order, each firing only its own handler": today's loop (`:116-139`), opened with `openMore()` and scoped with `within(group("Go to"))`; the label list equals the `FLEET_NAV` labels of the `FLEET_PROPS` ids, in order; Escape on the menu between rounds.
- "Go to shows only wired destinations, and More never opens empty": `onDispatchClick` and `onLiveWallClick` give Go to items `["Dispatch", "Live Wall"]`; `session: null` with no handler renders no button matching `/^More/`; `session: null` with `onDispatchClick` renders More with the group "Go to" only (no "View", no "Session").
- "the review count is on More and beside Verdict Inbox and Fleet Board, and polls only when one is wired": `reviews.count = 3`, all wired: a button named "More, 3 to review" holding an element with class `bg-status-waiting`; in Go to, the items matching `/^Verdict Inbox/` and `/^Fleet Board/` contain `3`, and "Dispatch" has the text `Dispatch` exactly. Then, after `cleanup()` and clearing `reviews.enabled`, only `onDispatchClick` wired: every recorded `enabled` is `false` and the button is named "More".
- "puts the Quick switcher search atop the session menu": today's case (`:152-161`), unchanged.
- "session menu rows are 44 px and mark the current session without colour": open "session b"; every `menuitem` has `min-h-11`; the "session b" item has `bg-sidebar-accent`; the open menu's HTML does not contain `primary`.
- "no hue at rest": all wired, with `reviews.count` 0 and again with 3: `container.innerHTML` matches none of `/(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/` and does not contain `primary`.
- "touches and clicks stay inside the bar": render inside `<div onClick={outerClick} onTouchStart={outerStart} onTouchEnd={outerEnd}>`; `touchStart`, `touchEnd` and `click` on "Open sessions sidebar" call `onMenuClick` once and none of the outer spies; after `openMore()`, a `touchStart` on a Go to item does not call `outerStart`.
- "covers every FLEET_NAV destination on mobile (no silent drift)": today's case (`:163-170`), unchanged.

`test/bugfix-b016.test.ts` (edit the trigger only; the assertion stays):

- Imports: add `beforeAll` (vitest) and `screen` (`@testing-library/react`).
- Add the `ResizeObserver` stub of `test/mobile-tab-bar.test.tsx:16-26` in a `beforeAll`: the menu's popper measures its anchor.
- `:70`: `const { unmount } = render(...)` (`container` is no longer used).
- Replace `:88-104` with: open More with `fireEvent.keyDown(screen.getByRole("button", { name: "More" }), { key: "Enter" })`; take `screen.getByRole("menuitem", { name: "Next session" })` and expect it has no `aria-disabled` (index 0 of 2); then `await act(async () => { fireEvent.click(next); await Promise.resolve(); await Promise.resolve(); })`.
- Keep `:106-119` as they are: find the `setTimeout` call with delay 150, unmount, expect `clearTimeout` called with that id. The spies now also see the timers Radix schedules while the menu opens and closes. Those use other delays (reasoned from the Radix sources, not run), so the lookup by delay still finds only the navigation timer.
- Update the header comment (`:11-14`): the test reaches navigation through More > Next session.
- Vitest 4.1.12 fakes every timer except `nextTick` and `queueMicrotask` (`node_modules/vitest/dist/chunks/test.DNmyFkvJ.js:3299`). Opening a Radix menu needs no timer, so `vi.useFakeTimers()` can stay in `beforeEach`. If the menu does not open under fake timers, move `vi.useFakeTimers()` to just after the menu opens and install the two spies after it.

`test/swipe-sidebar.test.tsx` (new, jsdom). Render `<SwipeSidebar isOpen={...} onClose={onClose} onOpen={onOpen}><button type="button">Inside</button></SwipeSidebar>`. `aside = container.querySelector("aside")!`. In `beforeEach`, append an `outside` div to `document.body` (it stands in for a portaled menu); in `afterEach`, `cleanup()` and remove it. Drive touches with `fireEvent.touchStart(el, { touches: [{ clientX, clientY }] })`, `fireEvent.touchMove(...)`, `fireEvent.touchEnd(el)`, `fireEvent.touchCancel(el)`. jsdom 29.1.1 accepts plain objects in `touches` (verified: a `document` listener sees `e.touches[0].clientX` and the real `e.target`).

- "a left swipe that starts on the drawer drags it and closes it": open; start on Inside at (200, 100), move to (150, 100): `aside.style.transform` is `translateX(-50px)`; move to (120, 104), end: `onClose` once, `onOpen` never, transform `""`.
- "a short swipe snaps back": (200, 100) to (170, 100), end: `onClose` not called, transform `""`.
- "a swipe that starts on a portaled menu never moves or closes the drawer": open; start on `outside` at (100, 100) (inside the old 280 px band), move to (10, 100): transform `""`; end: `onClose` not called.
- "a mostly vertical drag is a scroll, not a swipe": open; start on Inside at (200, 100), move to (195, 140), then to (120, 200): transform stays `""`; end: `onClose` not called. Closed; start on `outside` at (5, 100), move to (8, 160), then (100, 220), end: `onOpen` not called.
- "an edge swipe opens the closed drawer": closed; start on `outside` at (5, 300), move to (80, 302): transform `translateX(-205px)` (jsdom `offsetWidth` is 0, so the 280 fallback applies); end: `onOpen` once, `onClose` never, transform `""`.
- "a swipe that starts away from the edge does not open it": closed; (40, 300) to (200, 300), end: `onOpen` not called.
- "a tap does nothing": open; touchStart and touchEnd on Inside with no move: `onClose` not called.
- "touchcancel resets without committing": open; (200, 100) to (100, 100) gives `translateX(-100px)`; `touchCancel`: transform `""`; a later `touchEnd`: `onClose` not called.
- "the closed drawer is inert": closed, `aside.hasAttribute("inert")` is true; after `rerender` with `isOpen` true it is false.
- "the drawer body never scrolls sideways": `aside.firstElementChild` has the class tokens `overflow-x-hidden` and `overflow-y-auto`.
- "a calm surface": `aside` has `bg-background` and `border-r`, and no class token starting with `shadow`.
- "locks the page scroll only while open": open: `document.body.style.overflow` is `"hidden"`; after `rerender` closed: `""`.
- "stops listening when unmounted": render closed, `unmount()`, then an edge swipe on `outside` (5 to 80): `onOpen` not called.

## Acceptance

1. `tsc --noEmit` exits 0 in your worktree. The three test files pass. The whole unit project passes (`vitest.cmd run --project unit`), run from PowerShell at `C:\my-projects\...` with a capital drive letter: under Git Bash's lowercase `c:/` every suite fails at `describe()`. `test/pane-ui-wiring.test.ts`, `test/a11y-wiring.test.ts`, `test/fleet-nav.test.ts` and `test/mobile-view-wiring.test.tsx` pass unchanged.
2. `MobileTabBarProps` (`:87-122`) and `SwipeSidebarProps` (`:6-11`) are byte-identical to `main`; `components/Pane/index.tsx` is untouched.
3. At rest the bar holds at most five controls: drawer, picker, shield (when on), Compose or Back to terminal, More. Every button is `h-11`; icon buttons are `w-11`; the root is `h-12`; nothing in it is `overflow-x-auto`.
4. Every one of the ten fleet destinations wired through the props is a More > Go to item, in `FLEET_NAV` order. Previous and Next run through `handleNavigate`; the debounce and its unmount cleanup are unchanged.
5. `MobileTabBar.tsx` contains no `-primary` class (the kept comment at `:395`, "the primary session list", may stay), no `<Button`, no `CountBadge`, no `Boxes`, no `animate-`, and nothing matching `/(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/`.
6. `SwipeSidebar.tsx`: a close swipe starts only from a touch inside the `aside`; a drag that is mostly vertical at 8 px is dropped; `touchcancel` clears the transform without committing; the closed `aside` carries `inert`; the aside has `border-r`; the wrapper has `overflow-x-hidden`. `EDGE_ZONE`, `COMMIT_THRESHOLD`, the width, the z-indexes, the backdrop and the scroll lock are unchanged.
7. `git diff --stat` shows exactly the five files above. Prettier is clean on them.
8. Manual, with contract smoke steps 14 and 15 (360 px wide, touch emulation): the bar fits; More switches views, steps sessions and opens each destination; a vertical scroll of the drawer's session list with a sideways drift does not move the drawer; scrolling or swiping inside the Settings & tools menu does not drag the drawer; with a hardware keyboard, Tab skips the closed drawer.

## Risks

1. **Two taps where there was one.** Files, Git, Workers and Previous/Next are now More > item (D23). Compose and "Back to terminal" stay one tap; the pane swipe and the picker still switch sessions. Fleet destinations stay two taps (they were Fleet > item).
2. **The context meter is not visible at rest on a phone.** Its warn and full tones show only inside More (D23). A tinted More button would mean copying `ContextMeter`'s logic or adding a prop, so it is not done.
3. **Two seams compile to placeholders in this worktree.** The shield stays 18 px until row merges, and the status utilities compile to nothing until calm merges (merge order 5.1 puts both before mobile). No test may assert either.
4. **Radix under fake timers (B016).** The fallback is in the test steps.
5. **A steep diagonal swipe no longer closes the drawer.** If the first 8 px of travel are more vertical than horizontal, the drag counts as a scroll. Backdrop tap, a flatter swipe and Ctrl/Cmd+B still close it. This is the same rule the terminal applies (`components/Terminal/hooks/touch-scroll.ts:96-98`).
6. **`inert` drops focus to `<body>` when the drawer closes with focus inside it** (a session pick, a Settings & tools item, Ctrl/Cmd+B). Today that focus stays on an element that is off-screen; no flow relies on it. Theme and Worktrees dialogs keep the drawer open (`streams/menu.md` step 5), so their focus return to the Settings & tools row still works.
7. **Pre-existing, not fixed here.** An edge swipe longer than 120 px in terminal view both opens the drawer and switches session (`components/mobile/SwipeSidebar.tsx:43-46` against `components/Pane/index.tsx:572-598`). A fix needs `components/Pane/index.tsx` (stream pane). The axis lock does not change it.
8. **The drawer has no Escape and no focus trap** (not in the contract). Adding them would touch the Escape ownership of #434. The drawer width stays 280 px (the desktop default is 240 px); on a 320 px phone the backdrop strip is 40 px.
9. **Stale wording elsewhere.** The doc comment of `components/nav/fleet-nav.tsx:27-31` and a comment in `test/fleet-nav.test.ts:22` still mention "the phone's Fleet menu". Both files are frozen. The separate fleet-nav cleanup that contract 5.2 step 2 leaves for later can fix both comments.
