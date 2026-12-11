# Stream `pane`: one 44 px pane bar with an overflow menu; Git drawer closed by default

Read first: `contract.md` sections 0, 1 (D6 to D9), 2.1, 2.2 (R-ICON), 2.3 (R-MENU, R-PANE-MENU, and the paragraph "Scope" under R-DEFER), 2.4 (R-PANE-BAR), 3.1, 3.3 (`AutoApproveBadge`), 3.6, 5.2, 5.4 (smoke steps 1, 2, 11 and 12), 6.1, 6.4, 7 (R5, R9, R12). Map: `maps/pane-bar.md` (sections 3.1, 5 "Focus management", 6, 7 items 1 to 10, 8).

Today a desktop pane has a tinted bar with up to sixteen icon buttons besides the tabs: New tab, a five-way toggle group, six terminal actions, Detach, two Split buttons and Close pane (`components/Pane/DesktopTabBar.tsx:175-494`). The pane itself is a rounded card with a drop shadow (`components/Pane/index.tsx:712`). Every pane also opens with the Git drawer. Git is the default (`:220-226`), and every pane has already stored "git" (`:316-319`).

Your job:

- Turn the bar into one flat 44 px row. In order it holds: the tabs, New tab, the context meter as quiet text, the auto-approve shield (only when on), Back to terminal (only when the pane is not showing the terminal), Files, Git, Compose, Split right and More.
- Move every other control into More.
- Remove the pane's rounded corners and shadow.
- Make the Git drawer start closed, using a new storage key.

Every path:line below was read on `main` at `386c4bc` with `git show`. The Radix behaviour cited was read in `node_modules` (@radix-ui/react-dropdown-menu 2.1.16, react-menu 2.1.16, react-dismissable-layer 1.1.11, react-tooltip 1.2.8). Nothing was run: no tests, no type-check, no browser.

## Files you own

| File                                | State                                                         |
| ----------------------------------- | ------------------------------------------------------------- |
| `components/Pane/DesktopTabBar.tsx` | edit (the render is rewritten; the props stay byte-identical) |
| `components/Pane/index.tsx`         | edit (six small hunks, Edit tool only)                        |
| `components/ContextMeter.tsx`       | edit                                                          |
| `lib/pane-drawer.ts`                | new                                                           |
| `test/pane-drawer.test.ts`          | new                                                           |
| `test/desktop-tab-bar.test.tsx`     | new                                                           |

## Do not touch

**Owned by other streams:**

- `components/Pane/MobileTabBar.tsx`, `components/mobile/*`, `test/mobile-tab-bar.test.tsx`, `test/bugfix-b016.test.ts` (all mobile). The phone call site `components/Pane/index.tsx:719-742` stays exactly as it is.
- `components/AutoApproveBadge.tsx` (row). Pass `label={false}` and nothing else, because `className` does not exist in your worktree.
- `components/views/*` and `app/page.tsx` (shell). The header goes away in that stream.
- `components/StoaGuide.tsx` (calm).

**Owned by nobody (contract rule 5 and section 4):**

- `components/ui/*`
- `components/PaneLayout.tsx`
- `lib/keybindings.ts`: you import from it; you do not edit it
- `hooks/*`, `data/*`
- `package.json`, the lockfile, every `node_modules` folder (R12)

**Unchanged and not yours:**

- `components/Terminal/*`, including `SnippetsModal.tsx`
- `components/FilePicker.tsx`
- `contexts/PaneContext.tsx`
- `lib/panes.ts`, `lib/clipboard.ts`, `lib/context-window.ts`, `lib/utils.ts`
- `components/Pane/focus-guard.ts`, `components/Pane/PaneSkeletons.tsx`
- `components/SessionHeader.tsx` (dead code; leave it)

**Pinned tests (contract rule 6).** Keep them green without editing them:

- `test/pane-ui-wiring.test.ts`
- `test/a11y-wiring.test.ts`
- `test/pane-focus-guard.test.ts`
- `test/fleet-pane-handoff-contract.test.ts`

**Inside `components/Pane/index.tsx`, touch only the hunks of step 2.** In particular, leave these alone:

- `:227-231` and `:321-323`: the shell drawer's global key
- `:340-372`: pane commands, so the chords keep toggling the drawers
- `:374-398`: `handleFocus` and `handleDetach`
- `:531-561`
- `:714-716`
- `:719-789`: both tab-bar call sites, including the pinned `showTerminalActions` expression at `:775-777`
- `:808`, `:923`
- `:1004` and `:1020`: the drawer handles keep `hover:bg-primary/30`, in line with the pane separator's `hover:bg-primary/40` (`PaneLayout.tsx:33`), which no stream may touch. Hover is not "at rest" (rule 4)

**Out of scope even though it is in your file.** An edge swipe longer than 120 px both opens the drawer and switches session (`streams/mobile.md` risk 7, `components/Pane/index.tsx:572-598`). It is pre-existing behaviour, not presentation, so do not fix it here.

## What you provide (frozen)

Verbatim from contract 3.6:

```ts
// lib/pane-drawer.ts  (new, pure)
export type RightDrawer = "git" | "files" | null;
export const RIGHT_DRAWER_KEY_PREFIX = "rightDrawer.v2:";
/** "git" and "files" map to themselves; anything else (null, "none", garbage) is null (closed). */
export function parseRightDrawer(
  stored: string | null | undefined
): RightDrawer;

// components/Pane/DesktopTabBar.tsx: DesktopTabBarProps UNCHANGED (:37-77).
// components/Pane/MobileTabBar.tsx: MobileTabBarProps UNCHANGED (:87-122).
// components/mobile/SwipeSidebar.tsx: SwipeSidebarProps UNCHANGED (:6-11). The <aside> gains inert={!isOpen} (DOM only).
// components/ContextMeter.tsx: props UNCHANGED ({ sessionId: string }).
```

At `386c4bc` the `DesktopTabBarProps` interface spans `:37-77` (`:78` is blank). Keep `:35` (`type ViewMode`) and `:37-77` byte-identical, comments included.

Verbatim from contract 3.6: "DOM attributes other code relies on: `data-row-primary` (row), `data-row-signal` (row), `data-settings-trigger` (menu; the notification panel falls back to it for focus), `data-no-pane-focus` (pane, on the More trigger and on the Close pane item; `components/Pane/index.tsx` focus guard, pinned by `test/pane-ui-wiring.test.ts`), `data-sidebar-toggle` (shell on the sidebar collapse button, menu on the rail Expand button; `DesktopView` moves focus between them, 3.4)."

The rows of contract 3.1 where you are the provider:

| Seam                                  | Provider                      | Consumer                           | How both sides compile alone |
| ------------------------------------- | ----------------------------- | ---------------------------------- | ---------------------------- |
| `ContextMeter` props                  | pane (unchanged)              | mobile                             | unchanged                    |
| `MobileTabBar`, `DesktopTabBar` props | mobile, pane (both unchanged) | `components/Pane/index.tsx` (pane) | unchanged                    |

Mobile renders `<ContextMeter sessionId={...} />` inside its More menu (`streams/mobile.md` step 5). Your restyle must therefore read as a line in a menu as well as in the bar. Quiet text does both.

## What you consume

The rows of contract 3.1 where you are a consumer:

| Seam                        | Provider                        | Consumer                              | How both sides compile alone |
| --------------------------- | ------------------------------- | ------------------------------------- | ---------------------------- |
| `status-*` colour utilities | calm                            | row, tree, menu, pane, mobile         | plain class strings          |
| `AutoApproveBadge` props    | row (adds optional `className`) | pane, mobile use only `label={false}` | additive                     |

From contract 3.3:

```ts
// components/AutoApproveBadge.tsx
export function AutoApproveBadge(props: {
  label?: boolean;
  className?: string;
}): React.ReactElement;
```

Two of these only take effect after other streams merge:

- `text-status-waiting` and `text-status-error` compile to nothing until calm merges (contract 2.1). That is expected; tests assert only the class tokens.
- The shield keeps today's small icon-only style (`components/AutoApproveBadge.tsx:41`) until row merges, then becomes R-SHIELD (28 px on desktop).

Existing modules. All of them are unchanged and client-safe:

- `copyText(text): Promise<boolean>` (`lib/clipboard.ts:8`), with an `execCommand` fallback.
- `formatChord(chord, isMac)` (`lib/keybindings.ts:182`) and `isMacPlatform()` (`:152`). `lib/keybindings.ts` has no imports.
- `toast` from `sonner` (the same import `components/AutoApproveBadge.tsx:4` uses).
- The dropdown primitives (`components/ui/dropdown-menu.tsx:241-257`) and the tooltip (`components/ui/tooltip.tsx:32`).
- `useSessionCosts` (`hooks/useSessionCosts.ts:23`).
- `tokenMeter` and `type ContextTone` (`lib/context-window.ts:59`, `:40`). Do not import that module's `ContextMeter` interface (`:42`): its name clashes with the component.
- lucide icons. All of these exist in lucide-react 0.556: `Terminal` (imported as `TerminalIcon`, the same icon the phone bar uses for Back to terminal, `streams/mobile.md` step 3), `MoreHorizontal` (as on the phone), `Fingerprint`, `SplitSquareHorizontal`, `SplitSquareVertical`.

## Steps

### 1. `lib/pane-drawer.ts` (new, pure, no imports)

```ts
/** Which drawer a desktop pane shows on its right: Git, Files, or none. */
export type RightDrawer = "git" | "files" | null;

/**
 * localStorage key prefix for a pane's right drawer; the pane id follows.
 * Versioned because every pane that ever rendered stored "git" under the old
 * key while Git was the default, so the closed default would never show
 * (contract D9). The old keys are neither read nor written.
 */
export const RIGHT_DRAWER_KEY_PREFIX = "rightDrawer.v2:";

/** "git" and "files" map to themselves; anything else (null, "none", garbage) is null (closed). */
export function parseRightDrawer(
  stored: string | null | undefined
): RightDrawer {
  return stored === "git" || stored === "files" ? stored : null;
}
```

### 2. `components/Pane/index.tsx`

Use the Edit tool only, never Write. The file holds escape sequences at `:394`, `:516` and `:1061` that a rewrite would corrupt (contract rule 10).

a. `:22`: delete `import { cn } from "@/lib/utils";`. Its only use is `:710`, which hunk f removes.

b. After `:27` (`resolveGitSurfacesRoot`), add:

```ts
import {
  parseRightDrawer,
  RIGHT_DRAWER_KEY_PREFIX,
  type RightDrawer,
} from "@/lib/pane-drawer";
```

c. `:157`: change the comment to `/** Mobile-only tab-bar destinations (desktop reaches them from Settings & tools and Ctrl/Cmd+K). */`. The header it named is deleted by stream shell.

d. `:217-226`, the Git default (D9). Keep `:217` as it is. Replace `:218-226` with the code below. The new comment must not contain the word `gitDrawerOpen`, and must not contain the old key text (`rightDrawer:` followed by a template placeholder): `test/pane-drawer.test.ts` forbids both strings in this file.

```ts
// (paneId is stable across reloads). Starts closed; the key is versioned so
// panes saved while Git was the default start closed once (lib/pane-drawer.ts).
const [rightDrawer, setRightDrawer] = useState<RightDrawer>(() =>
  typeof window === "undefined"
    ? null
    : parseRightDrawer(
        localStorage.getItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`)
      )
);
```

This drops the migration from the old global `gitDrawerOpen` key (`:225`). That key is no longer read, which D9 intends.

e. `:316-319`: change only the key of the write:

```ts
// Persist drawer states
useEffect(() => {
  localStorage.setItem(
    `${RIGHT_DRAWER_KEY_PREFIX}${paneId}`,
    rightDrawer ?? "none"
  );
}, [rightDrawer, paneId]);
```

f. `:709-713`, the pane root (D8, flat). Replace the `cn(...)` with a plain string. Keep the comment at `:714-715` and `onClickCapture={handleFocus}` at `:716` exactly:

```tsx
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      // Capture: a click anywhere in the pane focuses it, even one a child
      // stops (a tab in the tab bar).
      onClickCapture={handleFocus}
    >
```

After these hunks the file contains no `shadow-lg`, no `rounded-lg` (`:712` was their only line), no `gitDrawerOpen`, and no old-key template. `isMobile` is still used (`:719`, `:793`).

### 3. `components/ContextMeter.tsx`: quiet text (contract 2.4, rule 4)

Keep the props, the hook and the hide rules:

- `useSessionCosts()` stays the first statement (`:25`). With `components/CostIndicator.tsx` deleted by shell, the meter and the Settings & tools spend line are what keep the cost route polled.
- Keep the early returns at `:27` and `:51`, the window fallback at `:53-57`, both `aria-label`s (`:34`, `:70`) and both tooltips (`:40-45`, `:77-90`) word for word.

Edits:

a. `:3`: import only `Gauge` (drop `AlertTriangle`). `:10`: import `{ contextWindowFor, tokenMeter, type ContextTone }`.

b. After `pctLabel` (`:13`), add the three complete literals:

```ts
// Quiet text on the pane bar; colour only when the window is nearly full
// (amber from 70%, red from 90%). Complete literals: Tailwind only generates
// classes it sees as whole strings.
const TEXT: Record<ContextTone, string> = {
  ok: "text-muted-foreground flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
  warn: "text-status-waiting flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
  full: "text-status-error flex shrink-0 items-center gap-1 px-1 text-[11px] tabular-nums",
};
```

c. `:15-23`, the doc comment. Make three changes and leave the rest:

- "for the pane header" becomes "for the pane bar".
- "tinted muted → amber → red as it fills" becomes "quiet text that turns amber, then red, as it fills".
- The two `CostIndicator` mentions become "the same transcript-token signal as the spend figure" and "Not the fleet spend figure (Settings & tools > Spend)". `CostIndicator` is deleted by shell.

d. `:33-38`, the untracked state. It is not a needs-you state, so it is muted (rule 4: no `amber-*` at rest):

```tsx
<span aria-label="Context window tracking unavailable" className={TEXT.ok}>
  <Gauge className="h-3 w-3" />?
</span>
```

e. Delete the `tint` constant (`:59-64`). At `:69-72` the span becomes `className={TEXT[tone]}`. Keep `<Gauge className="h-3 w-3" />` and `{pctLabel(pct)}`.

The result: no pill, no fill, no raw palette class. The text is muted below 70%, `text-status-waiting` from 70% and `text-status-error` from 90% (`lib/context-window.ts:50-51`).

### 4. `components/Pane/DesktopTabBar.tsx`: one bar plus More

You may rewrite the file with Write (it has no backslash at `386c4bc`). If you do, retype the non-ASCII characters of the kept comments as characters. Either way, keep these exactly:

- `"use client"`
- `type ViewMode` (`:35`)
- `DesktopTabBarProps` (`:37-77`)
- the destructuring (`:121-154`)
- `showSnippets` (`:155`)
- `getTabName` (`:157-166`)
- the `SnippetsModal` mount (`:170-174`)

Delete:

- the `Button` import (`:3`) and the `Users` and `Home` icons (`:12-13`)
- `ViewToggleButton` (`:79-119`)
- the toggle group (`:249-295`)
- the controls block (`:297-493`)

#### 4.1 Imports to add

- lucide: `Fingerprint`, `MoreHorizontal`, `Terminal as TerminalIcon`. Keep the existing icons except `Users` and `Home`.
- `import { toast } from "sonner";`
- From `@/components/ui/dropdown-menu`: `DropdownMenu`, `DropdownMenuCheckboxItem`, `DropdownMenuContent`, `DropdownMenuGroup`, `DropdownMenuItem`, `DropdownMenuLabel`, `DropdownMenuSeparator`, `DropdownMenuShortcut`, `DropdownMenuTrigger`.
- `import { copyText } from "@/lib/clipboard";`
- `import { formatChord, isMacPlatform } from "@/lib/keybindings";`

`cn`, `ReactNode`, `ContextMeter`, `AutoApproveBadge`, `SnippetsModal`, `viewMeta` and `ViewTabIcon` stay.

#### 4.2 Module constants and helpers (after the props interface)

```tsx
// Contract R-ICON (28 px icon button, 16 px icon). Complete literals:
// Tailwind only generates classes it sees as whole strings.
const ICON =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
// R-ICON toggle variant: a pressed toggle gets the same fill as an open menu.
const TOGGLE =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground aria-pressed:bg-sidebar-accent aria-pressed:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
// Contract R-MENU parts for the More menu (28 px items on desktop).
const MENU_LABEL = "text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal";
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";
const MENU_SHORTCUT = "hidden tracking-normal md:inline";

// One icon button of the bar: named for screen readers, with a tooltip that
// adds the chord when there is one. A toggle passes `pressed`.
function BarButton({
  label,
  chord,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  chord?: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={pressed}
          disabled={disabled}
          onClick={() => onClick()}
          className={pressed === undefined ? ICON : TOGGLE}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <p>{label}</p>
        {chord && (
          <p className="text-muted-foreground">
            {formatChord(chord, isMacPlatform())}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

// Copies the id other tools use to address this session (orchestration).
// copyText falls back to execCommand where the Clipboard API is missing.
async function copySessionId(id: string) {
  if (await copyText(id)) toast.success("Session ID copied");
  else toast.error("Could not copy the session ID");
}
```

Rules for these:

- Do not write the word "primary" anywhere in this file, comments included. The source test in `test/desktop-tab-bar.test.tsx` forbids it.
- Split right gets no chord. Its chord is mod+backslash, and a backslash typed through Write or Edit corrupts files (contract rule 10). Today's tooltip has no chord either.

#### 4.3 The bar (R-PANE-BAR as amended in the final contract)

Inside `DesktopTabBar`, after `showSnippets`:

```tsx
const isMac = isMacPlatform();
// Files, Git and the View group follow the drawers' own gate
// (components/Pane/index.tsx:1002, :1018): without a working directory
// they would do nothing.
const hasWorkspace = Boolean(session?.working_directory);
```

Then the render. The `SnippetsModal` mount is unchanged; the outer `div` replaces `:175-494`:

```tsx
<div
  data-pane-bar
  className="bg-background flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b px-2"
>
  {/* Tabs. The strip scrolls sideways without a scrollbar; New tab sits
            outside it so it can never scroll out of reach. */}
  <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
    {tabs.map((tab) => {
      const name = getTabName(tab);
      return (
        <div
          key={tab.id}
          onClick={(e) => {
            e.stopPropagation();
            onTabSwitch(tab.id);
          }}
          className={cn(
            "group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors",
            tab.id !== activeTabId
              ? "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              : isFocused
                ? "bg-sidebar-accent text-foreground font-medium"
                : "bg-sidebar-accent/50 text-foreground"
          )}
        >
          {/* keep today's comment (:197-198) */}
          <button
            type="button"
            aria-current={tab.id === activeTabId ? "true" : undefined}
            className="focus-visible:ring-ring/60 flex items-center gap-1.5 rounded outline-none focus-visible:ring-2"
          >
            <ViewTabIcon view={tab.view} className="h-3.5 w-3.5" />
            <span className="max-w-[160px] truncate" title={name}>
              {name}
            </span>
          </button>
          {tabs.length > 1 && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onTabClose(tab.id);
              }}
              aria-label="Close tab"
              className="hover:text-foreground focus-visible:ring-ring/60 rounded opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      );
    })}
  </div>
  <BarButton label="New tab" onClick={onTabAdd}>
    <Plus className="h-4 w-4" />
  </BarButton>

  <div className="ml-auto flex shrink-0 items-center gap-0.5">
    {/* keep today's comment (:242) */}
    {session && <ContextMeter sessionId={session.id} />}

    {/* keep today's comment (:245-246) */}
    {session && Boolean(session.auto_approve) && (
      <AutoApproveBadge label={false} />
    )}

    {/* The only way back from a full-pane view: files, workers, or the
              phone-only git view a pane keeps after a resize. */}
    {viewMode !== "terminal" && (
      <BarButton
        label="Back to terminal"
        onClick={() => onViewModeChange("terminal")}
      >
        <TerminalIcon className="h-4 w-4" />
      </BarButton>
    )}

    {hasWorkspace && (
      <>
        <BarButton
          label="Files"
          chord="mod+shift+e"
          pressed={rightDrawer === "files"}
          onClick={onFilesDrawerToggle}
        >
          <FolderOpen className="h-4 w-4" />
        </BarButton>
        <BarButton
          label="Git"
          chord="mod+shift+g"
          pressed={rightDrawer === "git"}
          onClick={onGitDrawerToggle}
        >
          <GitBranch className="h-4 w-4" />
        </BarButton>
      </>
    )}

    {showTerminalActions && onCompose && (
      <BarButton label="Compose prompt" onClick={onCompose}>
        <PenLine className="h-4 w-4" />
      </BarButton>
    )}

    <BarButton
      label="Split right"
      disabled={!canSplit}
      onClick={onSplitHorizontal}
    >
      <SplitSquareHorizontal className="h-4 w-4" />
    </BarButton>

    {/* More (4.4). data-no-pane-focus: opening it must not focus this
              pane, or Close pane would hand focus to another pane (#433). */}
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Pane actions"
          data-no-pane-focus
          className={ICON}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 rounded-lg">
        {/* groups, 4.4 */}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
</div>
```

Pinned strings and literals to keep exactly:

- **The tab button (`test/a11y-wiring.test.ts:26-31`).** The test squashes the source and matches `<button`, then no `>` character, then `aria-current={tab.id===activeTabId?"true":undefined}`. Keep `type="button"` and then `aria-current` as the first two attributes of that tag. Never put a handler (its `=>` contains `>`) or a class with `>` before `aria-current`.
- **The tab fill (D8).** Use the three complete literals above: `bg-sidebar-accent` plus `font-medium` on the active tab of the focused pane, `bg-sidebar-accent/50` on the active tab of an unfocused pane, and muted text on inactive tabs. That fill replaces today's `bg-muted` versus `bg-muted/50` bar (`:178`).
- **The close-tab literal** is contract 2.4's. It drops today's `ml-1` (`:216`); the tab's `gap-1.5` spaces it.
- **Bar overflow and New tab (now in contract R-PANE-BAR and D6).** The bar has `overflow-x-auto`, so a narrow pane can still scroll to More. The strip has no `flex-1` and the right cluster has `ml-auto`, so New tab follows the last tab and stays visible when the tabs overflow.
- **`data-pane-bar`** is a test hook only.
- **No tooltip on More.** A Tooltip wrapped around a menu trigger replaces the menu's `data-state` with its own: `TooltipTrigger` passes its `data-state` down, and `DropdownMenuTrigger` spreads incoming props after its own (`node_modules/@radix-ui/react-dropdown-menu/dist/index.mjs:69`, `:72`). R-ICON's `data-[state=open]` fill would then never show. The ellipsis plus the accessible name "Pane actions" are enough, as on the session row ("Session actions") and the phone bar ("More").

The total at rest with one session in the terminal view is New tab, Files, Git, Compose, Split right and More. That makes 7 icon buttons in the shell with the sidebar's collapse button, or 8 with the shield (smoke step 2). The context meter is text, not a button.

#### 4.4 The More menu (D7, R-PANE-MENU)

Groups render in this order, and each one renders only when it has items. Every optional group is followed by a `DropdownMenuSeparator`, and Pane is always last, so a separator never dangles. Every item runs directly in `onSelect` or `onCheckedChange`; do not use R-DEFER here (contract 2.3, "Scope").

```tsx
{
  hasWorkspace && (
    <>
      <DropdownMenuGroup aria-label="View">
        <DropdownMenuLabel className={MENU_LABEL}>View</DropdownMenuLabel>
        <DropdownMenuCheckboxItem
          className={MENU_ITEM}
          checked={shellDrawerOpen}
          onCheckedChange={() => onShellDrawerToggle()}
        >
          Shell drawer
          <DropdownMenuShortcut className={MENU_SHORTCUT}>
            {formatChord("mod+shift+s", isMac)}
          </DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
        {isConductor && (
          <DropdownMenuCheckboxItem
            className={MENU_ITEM}
            checked={viewMode === "workers"}
            onCheckedChange={(checked) =>
              onViewModeChange(checked ? "workers" : "terminal")
            }
          >
            Workers ({workerCount})
          </DropdownMenuCheckboxItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}
{
  showTerminalActions && (
    <>
      <DropdownMenuGroup aria-label="Terminal">
        <DropdownMenuLabel className={MENU_LABEL}>Terminal</DropdownMenuLabel>
        <DropdownMenuItem
          className={MENU_ITEM}
          onSelect={() => setShowSnippets(true)}
        >
          <FileText className="h-4 w-4" />
          Snippets
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ITEM}
          onSelect={() => onTerminalCopy()}
        >
          <Copy className="h-4 w-4" />
          Select text to copy
        </DropdownMenuItem>
        {showTerminalAttach && (
          <DropdownMenuItem
            className={MENU_ITEM}
            // preventDefault on mousedown so the click doesn't collapse
            // the text selection we're about to read.
            onMouseDown={(e) => e.preventDefault()}
            onSelect={() => onTerminalAttachSelection()}
          >
            <MessageSquarePlus className="h-4 w-4" />
            Add selection to agent
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className={MENU_ITEM}
          onSelect={() => onTerminalPaste()}
        >
          <ClipboardPaste className="h-4 w-4" />
          Paste from clipboard
        </DropdownMenuItem>
        {showTerminalAttach && (
          <DropdownMenuItem
            className={MENU_ITEM}
            onSelect={() => onTerminalAttach()}
          >
            <Paperclip className="h-4 w-4" />
            Attach file
          </DropdownMenuItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}
{
  (session || hasAttachedTmux) && (
    <>
      <DropdownMenuGroup aria-label="Session">
        <DropdownMenuLabel className={MENU_LABEL}>Session</DropdownMenuLabel>
        {session?.tmux_name && (
          <DropdownMenuLabel
            title={session.tmux_name}
            className="text-muted-foreground truncate px-2 pt-0 pb-1 font-mono text-xs font-normal"
          >
            {session.tmux_name}
          </DropdownMenuLabel>
        )}
        {session && (
          <DropdownMenuItem
            className={MENU_ITEM}
            onSelect={() => void copySessionId(session.id)}
          >
            <Fingerprint className="h-4 w-4" />
            Copy session ID
            <span
              aria-hidden="true"
              className="text-muted-foreground ml-auto font-mono text-xs"
            >
              {session.id.slice(0, 8)}
            </span>
          </DropdownMenuItem>
        )}
        {hasAttachedTmux && (
          <DropdownMenuItem className={MENU_ITEM} onSelect={() => onDetach()}>
            <Unplug className="h-4 w-4" />
            Detach from tmux
          </DropdownMenuItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}
<DropdownMenuGroup aria-label="Pane">
  <DropdownMenuLabel className={MENU_LABEL}>Pane</DropdownMenuLabel>
  <DropdownMenuItem
    className={MENU_ITEM}
    disabled={!canSplit}
    onSelect={() => onSplitVertical()}
  >
    <SplitSquareVertical className="h-4 w-4" />
    Split down
  </DropdownMenuItem>
  <DropdownMenuItem
    aria-label="Close pane"
    data-no-pane-focus
    className={MENU_ITEM}
    disabled={!canClose}
    onSelect={() => onClose()}
  >
    <X className="h-4 w-4" />
    Close pane
  </DropdownMenuItem>
</DropdownMenuGroup>;
```

Notes:

- **Pinned pair.** `test/pane-ui-wiring.test.ts:81-83` needs `aria-label="Close pane"` immediately followed by `data-no-pane-focus` (compared with whitespace removed). Keep them adjacent and in that order.
- **Close pane and Split down stay disabled items, not hidden ones.** That matches today's disabled buttons (`:447`, `:465`, `:483`). A disabled Radix item never calls `onSelect`.
- **Workers (N) is a checkbox.** Unchecking it returns to the terminal (today the toggle only entered workers). Back to terminal also shows on the bar while in workers.
- **Copy session ID copies this pane's session, not the focused pane's.** The header copied `activeSession.id` (`components/views/DesktopView.tsx:476`). The 8-character id is `aria-hidden`, so the accessible name stays "Copy session ID". TypeScript 5.9 (repo `^5.9.3`) keeps the `session` narrowing inside the arrow because the parameter is never reassigned.
- **Paste needs the click's user gesture.** `onSelect` runs inside the click (`components/Terminal/index.tsx:287`).
- **Focus after an item.** You need no `onCloseAutoFocus` code and no focus flag. This is verified in `node_modules`, and smoke step 11 checks it in a browser.
  - A non-modal menu does not trap focus (`@radix-ui/react-menu/dist/index.mjs:150-162`).
  - When an item moves focus into the terminal while the menu is mounted, the layer's focus-outside listener fires (`@radix-ui/react-dismissable-layer/dist/index.mjs:51-58`, `:179-197`). That calls `onInteractOutside`, which marks the interaction (`@radix-ui/react-dropdown-menu/dist/index.mjs:118-123`), and then `onCloseAutoFocus` does not refocus the trigger (`:113-117`).
  - Add selection to agent focuses the terminal synchronously (`components/Terminal/index.tsx:382`).
  - Paste focuses it after its clipboard await (`:321`, `:335`, `:346`). Whether the menu's focus return or the paste happens first, the terminal ends with focus.
  - Snippets and Attach file open overlays with no autofocus (`components/Terminal/SnippetsModal.tsx`, `components/FilePicker.tsx`: no `autoFocus`), so focus returning to More is harmless, and their Escape is a document listener (`SnippetsModal.tsx:138`).
- **Pane focus (#433).** A click on a portaled item still reaches the pane root's `onClickCapture` (`components/Pane/index.tsx:716`), because React events follow the component tree. `closest("[data-no-pane-focus]")` (`:378`) then runs on the item itself.
  - Opening More and choosing Close pane therefore do not focus the pane.
  - Every other item focuses its pane, as today's buttons did, unless the terminal holds a selection (`:383`, `components/Pane/focus-guard.ts:17-21`).
- **`stopPropagation`.** Keep it on the tab `div` and on the close X (`:186-189`, `:211-214`), so closing a tab does not also switch to it. The new buttons and items do not need it: no ancestor handles clicks in the bubble phase (`maps/pane-bar.md` 5, "Focus management").

## Must keep

Contract 6.4 and the three pane rows of 6.1:

| Today                                                                                      | After this stream                                                                                       |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Tabs, close tab, New tab (`DesktopTabBar.tsx:183-239`)                                     | Same handlers; New tab is a 28 px button right after the strip                                          |
| Context meter (`:243`)                                                                     | Same place, quiet text (step 3)                                                                         |
| Auto-approve pill with text (`:247`)                                                       | Icon-only shield (`label={false}`), same tooltip and warning toast                                      |
| Terminal toggle (`:252-258`)                                                               | "Back to terminal", shown while `viewMode !== "terminal"`                                               |
| Files, Git toggles (`:259-272`)                                                            | Visible toggles with `aria-pressed`; tooltips show Ctrl/Cmd+Shift+E and +G                              |
| Shell toggle (`:273-280`)                                                                  | More > View > Shell drawer, checked when open; Ctrl/Cmd+Shift+S unchanged                               |
| Workers toggle with count (`:281-293`)                                                     | More > View > Workers (N), checked in the workers view; same conductor gate                             |
| Compose (`:303-321`)                                                                       | Visible, same gate (`showTerminalActions && onCompose`)                                                 |
| Snippets, Select text to copy, Add selected text to agent, Paste, Attach file (`:324-415`) | More > Terminal, same gates (`showTerminalActions`; `showTerminalAttach` for Add selection and Attach)  |
| Detach from tmux (`:419-437`)                                                              | More > Session, same gate (`hasAttachedTmux`), same label                                               |
| Split horizontal (`:438-455`)                                                              | Visible, named "Split right", disabled when `!canSplit`                                                 |
| Split vertical (`:456-473`)                                                                | More > Pane > Split down, disabled when `!canSplit`                                                     |
| Close pane (`:474-492`)                                                                    | More > Pane > Close pane, disabled when `!canClose`, keeps `aria-label="Close pane" data-no-pane-focus` |
| Header: active session name (`DesktopView.tsx:454-459`)                                    | The active tab's label, full name in its `title`                                                        |
| Header: tmux name (`DesktopView.tsx:460-464`)                                              | More > Session, first line (`title` holds the full name)                                                |
| Header: Copy session ID (`DesktopView.tsx:465-515`)                                        | More > Session > Copy session ID; a toast replaces the 2-second check icon                              |

Also keep:

- The pinned strings in `components/Pane/index.tsx`:
  - `onClickCapture={handleFocus}` and no `onClick={handleFocus}` (`test/pane-ui-wiring.test.ts:69-73`)
  - the `closest?.("[data-no-pane-focus]")` guard (`:75-80`)
  - the `showTerminalActions` expression (`:14-20`)
  - the view-tab mount gate, twice (`:22-29`)
  - the unregister loops (`:53-67`)
  - the tmux quoting and the worker attach (`:86-98`)
  - `key={tab.bonRunId}` and `addBonRunTab(paneId, runId, isMobile)` (`test/a11y-wiring.test.ts:47-57`)
- The drawers: Git or Files, never both. The chords keep working through `paneCommandStore` (`components/Pane/index.tsx:340-372`). The value written stays `"git"`, `"files"` or `"none"`. The shell drawer keeps its global key (`:227-231`, `:321-323`).
- Snippet insert and Add to agent still return to the terminal view and focus it (`components/Pane/index.tsx:486-496`, `:518-526`; untouched).
- The phone call site and `MobileTabBar` are untouched. `isMobile` still picks the bar (`:719`).

## Tests

### `test/pane-drawer.test.ts` (node environment, no jsdom line)

The whitespace squash needs no regular expression:

```ts
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { parseRightDrawer, RIGHT_DRAWER_KEY_PREFIX } from "@/lib/pane-drawer";

// Whitespace-free source, so prettier reflow cannot break the pins.
const squash = (code: string) =>
  [...code].filter((c) => c.trim() !== "").join("");
const paneSource = () =>
  readFileSync(join(process.cwd(), "components", "Pane", "index.tsx"), "utf8");
```

- **"keeps an open Git or Files drawer":** `parseRightDrawer("git")` is `"git"`, and `parseRightDrawer("files")` is `"files"`.
- **"reads everything else as closed":** for `null`, `undefined`, `""`, `"none"`, `"Git"`, `" git"`, `"true"` and `"false"`, the result is `null`.
- **"uses the versioned key":** `RIGHT_DRAWER_KEY_PREFIX` is `"rightDrawer.v2:"`.
- **"the pane reads and writes only the versioned key":** the squashed source contains:
  - `squash("parseRightDrawer(localStorage.getItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`))")`
  - `squash('localStorage.setItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`, rightDrawer ?? "none")')`

  It does not contain the string `"rightDrawer:${"` and does not contain `"gitDrawerOpen"`. In a plain quoted string, `${` is literal text.

- **"the pane is flat (D8)":** the raw source contains neither `shadow-lg` nor `rounded-lg`. The integrator's check (contract 5.2) adds the same `shadow-lg` assertion later.

### `test/desktop-tab-bar.test.tsx` (jsdom)

Setup:

```tsx
// @vitest-environment jsdom
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DesktopTabBar } from "@/components/Pane/DesktopTabBar";
import { ContextMeter } from "@/components/ContextMeter";
import type { Session } from "@/lib/db";

const state = vi.hoisted(() => ({
  costs: undefined as unknown,
  copyText: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/hooks/useSessionCosts", () => ({
  useSessionCosts: () => ({ data: state.costs }),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: state.copyText }));
vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/components/Terminal/SnippetsModal", async () => {
  const { createElement } = await import("react");
  return {
    SnippetsModal: ({ open }: { open: boolean }) =>
      open ? createElement("div", { "data-testid": "snippets-modal" }) : null,
  };
});
```

Then:

- **`beforeAll`:** the `ResizeObserver` stub copied from `test/mobile-tab-bar.test.tsx:16-26`.
- **`afterEach`:** `cleanup()`, `state.costs = undefined`, `vi.clearAllMocks()`.
- **Types:** `type Props = Parameters<typeof DesktopTabBar>[0]`.
- **`HANDLERS`:** the 17 function props (`onTabSwitch`, `onTabClose`, `onTabAdd`, `onViewModeChange`, `onGitDrawerToggle`, `onFilesDrawerToggle`, `onShellDrawerToggle`, `onSplitHorizontal`, `onSplitVertical`, `onClose`, `onDetach`, `onTerminalCopy`, `onTerminalPaste`, `onTerminalAttach`, `onTerminalAttachSelection`, `onSnippetInsert`, `onCompose`), declared `as const satisfies readonly (keyof Props)[]`.
- **`session(over)` fixture:** `{ id: "0123456789abcdef", name: "session a", tmux_name: "stoa-a", working_directory: "/repo", auto_approve: 0, ...over } as unknown as Session` (the idiom of `test/mobile-tab-bar.test.tsx:57-64`).
- **`renderBar(overrides)`:** renders `<TooltipProvider><DesktopTabBar {...props} /></TooltipProvider>` and returns `props`. Defaults:
  - tabs `[{ id: "t1", sessionId: s.id, attachedTmux: null }, { id: "t2", sessionId: null, attachedTmux: "scratch" }]`, `activeTabId: "t1"`
  - `session: s`, `sessions: [s]`
  - `viewMode: "terminal"`, `isFocused: true`
  - `isConductor: true`, `workerCount: 2`
  - `canSplit: true`, `canClose: true`
  - `hasAttachedTmux: true`
  - `rightDrawer: null`, `shellDrawerOpen: false`
  - `showTerminalActions: true`, `showTerminalAttach: true`
  - every handler `vi.fn()`
- **Helpers:**
  - `openMore = () => fireEvent.keyDown(screen.getByRole("button", { name: "Pane actions" }), { key: "Enter" })`
  - `group = (name: string) => within(screen.getByRole("menu")).getByRole("group", { name })`

Cases. Each asserts exactly this; check classes with `classList.contains` on single tokens (rule 3).

1. **"one flat 44 px bar".** The `[data-pane-bar]` element has `h-11`, `border-b`, `bg-background` and `overflow-x-auto`, and neither `bg-muted` nor `pt-1`. The button named "New tab" is a direct child of that element, not inside the tab strip.
2. **"tabs are buttons that name and mark the current tab".**
   - The button named "session a" has `aria-current="true"`; the button named "scratch" has none.
   - Rendered with `name: "x".repeat(60)`, the label span (the button's `span` child) has that full string as `title`.
   - Clicking "scratch" calls `onTabSwitch("t2")` once.
   - Clicking the second "Close tab" calls `onTabClose("t2")` once and `onTabSwitch` zero times.
3. **"the focused pane shows on its active tab".** With `isFocused: true`, the parent `div` of the "session a" button has `bg-sidebar-accent` and `font-medium`. With `isFocused: false`, it has `bg-sidebar-accent/50`, and neither `bg-sidebar-accent` nor `font-medium`. The "scratch" tab's `div` has `text-muted-foreground` in both cases.
4. **"only the frequent actions are on the bar".**
   - Buttons named "New tab", "Files", "Git", "Compose prompt", "Split right" and "Pane actions" exist.
   - `queryByRole("button", { name })` is `null` for "Snippets", "Select text to copy", "Add selection to agent", "Add selected text to agent", "Paste from clipboard", "Attach file", "Detach from tmux", "Split down", "Split pane vertically", "Close pane", "Terminal", "Shell", "Back to terminal" and `/Workers/`.
   - Every class token inside `[data-pane-bar]`: none contains `primary`, none starts with `shadow`, and none matches `/(amber|yellow|blue|green|emerald|violet|red|rose)-[0-9]/`.
5. **"Files and Git are toggles".** With `rightDrawer: "git"`, Git has `aria-pressed="true"` and Files has `"false"`. Clicking Files calls `onFilesDrawerToggle` once; clicking Git calls `onGitDrawerToggle` once.
6. **"no working directory, no drawers".** With `session({ working_directory: "" })`, there is no Files or Git button. After `openMore()`, there is no group "View".
7. **"Back to terminal only off the terminal".** With `viewMode: "terminal"` the button is absent. For each of `"files"`, `"git"` and `"workers"`, the button is present, and clicking it calls `onViewModeChange("terminal")` once.
8. **"the shield shows only when auto-approve is on".** With `auto_approve: 1` there is a button whose name matches `/Auto-approve is on/`. With `0` there is none.
9. **"splits follow canSplit".** With `canSplit: false`, "Split right" is `disabled`. In More, "Split down" has `aria-disabled="true"`, and clicking it calls `onSplitVertical` zero times. With `canSplit: true`, Split right calls `onSplitHorizontal` once and Split down calls `onSplitVertical` once.
10. **"More holds View, Terminal, Session and Pane, in order".**
    - The groups inside the menu are `["View", "Terminal", "Session", "Pane"]` (by `aria-label`).
    - Terminal's menuitem texts are `["Snippets", "Select text to copy", "Add selection to agent", "Paste from clipboard", "Attach file"]`.
    - Session contains the text `stoa-a` with `title="stoa-a"`, then the menuitems named "Copy session ID" (its text includes `01234567`) and "Detach from tmux".
    - Pane's menuitems are named `["Split down", "Close pane"]`.
    - View holds the menuitemcheckboxes `/^Shell drawer/` and "Workers (2)".
11. **"groups and items follow their gates".**
    - `showTerminalActions: false`: no group "Terminal", and no "Compose prompt" button.
    - `showTerminalAttach: false`: Terminal has Snippets, Select text to copy and Paste from clipboard only.
    - `isConductor: false`: no "Workers" item.
    - `hasAttachedTmux: false`: no "Detach from tmux".
    - `session: null, hasAttachedTmux: false`: no group "Session".
    - `session: null, hasAttachedTmux: true`: group "Session" holds only "Detach from tmux".
    - `canClose: false`: "Close pane" has `aria-disabled="true"`, and clicking it calls `onClose` zero times.
12. **"each control runs only its own handler".** A table loop: render, (open More), click, then assert the expected handler was called once and every other entry of `HANDLERS` zero times; `cleanup()` between rounds. Rows:
    - "Select text to copy" → `onTerminalCopy`
    - "Add selection to agent" → `onTerminalAttachSelection`
    - "Paste from clipboard" → `onTerminalPaste`
    - "Attach file" → `onTerminalAttach`
    - "Detach from tmux" → `onDetach`
    - "Split down" → `onSplitVertical`
    - "Close pane" → `onClose`
    - menuitemcheckbox `/^Shell drawer/` → `onShellDrawerToggle`
    - menuitemcheckbox "Workers (2)" → `onViewModeChange`, with `"workers"`
    - bar buttons: "New tab" → `onTabAdd`, "Files" → `onFilesDrawerToggle`, "Git" → `onGitDrawerToggle`, "Compose prompt" → `onCompose`, "Split right" → `onSplitHorizontal`

    "Snippets" calls no handler and makes `getByTestId("snippets-modal")` appear. With `viewMode: "workers"`, clicking "Workers (2)" (`aria-checked="true"`) calls `onViewModeChange("terminal")`.

13. **"Shell drawer shows its state".** `aria-checked` on `/^Shell drawer/` is `"true"` with `shellDrawerOpen: true` and `"false"` otherwise.
14. **"More shows its open state".** After `openMore()`, the "Pane actions" button has `data-state="open"` and `aria-expanded="true"`. This locks "no tooltip around the trigger".
15. **"the pane-focus guard (#433)".**
    - The "Pane actions" button and the "Close pane" item both carry `data-no-pane-focus`, and the item's `aria-label` is "Close pane".
    - Render the bar inside `<div onClickCapture={(e) => { if ((e.target as Element).closest("[data-no-pane-focus]")) return; focusPane(); }}>`, with `focusPane = vi.fn()`. This mirrors `components/Pane/index.tsx:378`.
    - `fireEvent.click` on the trigger: `focusPane` not called.
    - `openMore()`, then click "Close pane": still not called.
    - `openMore()`, then click "Split down": called once. This proves events from the portaled menu reach the pane's capture handler.
16. **"Copy session ID copies this pane's session".**
    - `state.copyText.mockResolvedValue(true)`, click the item, then `await waitFor(...)`: `copyText` was called with `"0123456789abcdef"`, and `toast.success` with `"Session ID copied"`.
    - With `mockResolvedValue(false)`: `toast.error` with `"Could not copy the session ID"`.
17. **"Add selection to agent keeps the selection".** `fireEvent.mouseDown(item)` returns `false` (default prevented).

Context meter cases (real component, `TooltipProvider`; `state.costs = { sessions: { a: {...} } }`, `sessionId="a"`):

18. **"hidden without a reading".** The container is empty for: `costs` undefined; an empty `sessions`; `{ supported: false, contextTokens: 500, model: null }`; and `{ supported: true, contextTokens: 0, model: null }`.
19. **"quiet below 70%".** `{ supported: true, contextTokens: 40000, contextWindow: 100000, model: null }`: `getByLabelText("Context window 40% full")` has text `40%`, has `text-muted-foreground` and `text-[11px]`, has no `rounded-full`, and has no class starting with `bg-`.
20. **"amber from 70%, red from 90%".** 75000 gives `text-status-waiting`; 95000 gives `text-status-error`.
21. **"untracked is a muted question mark".** `{ trackable: true, supported: false, contextTokens: 0, model: null }`: `getByLabelText("Context window tracking unavailable")` has text `?` and has `text-muted-foreground`.

Source case:

22. **"contract rule 4".** For `components/Pane/DesktopTabBar.tsx` and `components/ContextMeter.tsx`, read as text: no `primary`, no match for `/(amber|yellow|blue|green|emerald|violet|red|rose)-[0-9]/`, no `shadow-` and no `animate-`.

## Acceptance

1. **Checks pass.** Run the commands of your build prompt: PowerShell, an uppercase drive letter, the main checkout's binaries by absolute path.
   - `tsc --noEmit` exits 0 in your worktree.
   - The two new test files pass.
   - These pass unchanged: `test/pane-ui-wiring.test.ts`, `test/a11y-wiring.test.ts`, `test/pane-focus-guard.test.ts`, `test/fleet-pane-handoff-contract.test.ts`, `test/mobile-tab-bar.test.tsx`, `test/bugfix-b016.test.ts`.
   - The whole unit project passes, except the 9 known `test/mcp-config.test.ts` failures your build prompt names for worktrees.
2. **Interfaces unchanged.** `DesktopTabBarProps` (`:37-77`), `type ViewMode` (`:35`), `PaneProps` and the `ContextMeter` props are byte-identical to `main`. `components/Pane/index.tsx:719-789` is unchanged.
3. **No hue or depth at rest in your two components.** Neither `DesktopTabBar.tsx` nor `ContextMeter.tsx` contains `primary`, a raw palette class, `shadow-` or `animate-`.
4. **Pane flat, key versioned.** `components/Pane/index.tsx` contains no `shadow-lg`, no `rounded-lg`, no `gitDrawerOpen` and no old-key template. It reads and writes `RIGHT_DRAWER_KEY_PREFIX`.
5. **The bar at rest.** With one session in the terminal view, the bar's buttons are New tab, Files, Git, Compose prompt, Split right and Pane actions. The shield is added only when auto-approve is on, and Back to terminal only off the terminal.
6. **Diff and formatting.** `git diff --stat` against the base shows exactly the six files above. Prettier is clean on them.
7. **Manual (integrator, contract 5.4):**
   - Steps 1, 2, 11 and 12.
   - With three panes, close the middle one from its own More while the right one is focused: focus stays on the right one.
   - Drag a pane down to its minimum width: the bar scrolls sideways and More is still reachable.
   - With five tabs in a half-width pane, New tab stays visible.

## Risks

1. **Git closes once on every existing pane** after the deploy (D9, intended). The old `rightDrawer:<paneId>` keys stay in localStorage, a few bytes each (R9). Say both in the pull request text.
2. **Overflowing tabs have no visible scrollbar** (the R-PANE-BAR strip). A trackpad, shift plus the wheel, or Tab focus reaches them. A tab switched by chord can sit out of view; scrolling the active tab into view is a follow-up. New tab and More stay visible (step 4.3).
3. **A very narrow pane shows a thin scrollbar under the bar** while the cluster does not fit (the global 10 px bar, `app/globals.css:244-261`). The buttons are 28 px inside 44 px, so they still fit.
4. **R5, selection and the menu.** The mousedown guard is kept, and select mode keeps its own "Add to agent" button (`components/Terminal/index.tsx:564-573`). Whether a DOM selection survives opening the menu is not verified in Chrome, Firefox or Safari; smoke step 11 checks it.
5. **Opening More on an unfocused pane does not focus that pane** until an item other than Close pane runs. This is the price of keeping #433 with a menu.
6. **Focus after Close pane lands on `<body>`** because the trigger unmounts with its pane. That is the same as today, where the button unmounts too.
7. **Two seams are placeholders in your worktree.** The meter's warn and full colours need calm, and the shield's 28 px size needs row (merge order 5.1 puts both before pane). The tests assert class tokens only.
8. **Workers (N) now toggles.** Unchecking returns to the terminal.
9. **"Detach from tmux" stays the label on the pty backend too** (`maps/pane-bar.md` 7.14). It is unchanged on purpose.
10. **`bg-sidebar-accent` may read faint on some themes** as the focused-pane cue. It is the same token as the selected session row, so the two read alike. Smoke step 1 runs in light and dark.

## Asks

None. The final contract adopted this spec's readings: the bar overflow, New tab outside the strip, Back to terminal whenever `viewMode !== "terminal"`, `data-no-pane-focus` on the More trigger, the context meter literals with the Gauge and the muted untracked state, the close-tab literal without `ml-1`, the corrected anchors (D6, D7, R-PANE-BAR, 3.6, 6.4), and the tooltip-wrapped trigger rule for the menu stream (R-ICON).
