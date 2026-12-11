# Stream `menu`: Settings & tools menu, rail, every destination in Ctrl/Cmd+K

Read first: `contract.md` sections 0, 1 (D2, D4, D13, D14, D21, D22, D24), 2.1, 2.2 (R-ICON, R-ACTION, R-FOOTER, R-RAIL), 2.3 (R-MENU, R-DEFER and the two paragraphs after it), 3.1, 3.5, 7 (R3, R4, R6, R8). Map: `maps/nav.md` (sections 3, 3b, 4 for `SidebarFooter` :347, `SidebarRail` :368, `QuickSwitcher` :383, 4b menu primitives :524, 5, 7 gotchas :720, 8).

Today the sidebar footer is a strip of up to 15 icon buttons plus Worktrees and Theme, the rail ends in a theme button, and Theme, Worktrees and Keyboard shortcuts cannot be reached from Ctrl/Cmd+K. You replace the footer with one "Settings & tools" row that opens one grouped menu (Fleet, Workspace, App, then spend and credits), give the collapsed rail the pinned actions, turn Theme into a dialog, and make every destination a palette command.

## Files you own

| File                                        | State                |
| ------------------------------------------- | -------------------- |
| `components/SidebarFooter.tsx`              | edit (body replaced) |
| `components/SidebarRail.tsx`                | edit                 |
| `components/QuickSwitcher.tsx`              | edit                 |
| `lib/quick-switcher-commands.ts`            | edit (add only)      |
| `components/NotificationSettings.tsx`       | edit                 |
| `components/Worktrees/WorktreesButton.tsx`  | edit                 |
| `components/ThemeToggle.tsx`                | delete               |
| `components/nav/settings-menu.ts`           | new                  |
| `components/nav/SettingsMenu.tsx`           | new                  |
| `components/nav/local-dialogs.tsx`          | new                  |
| `components/ThemeDialog.tsx`                | new                  |
| `test/settings-menu.test.ts`                | new                  |
| `test/settings-menu-ui.test.tsx`            | new                  |
| `test/nav-reachability.test.ts`             | new                  |
| `test/notification-settings-panel.test.tsx` | new                  |

## Do not touch

`components/nav/fleet-nav.tsx` and `test/fleet-nav.test.ts` (you read the descriptor; you do not change it), `components/views/*` and `app/page.tsx` (stream shell spreads one `nav` object into your three components), `components/SessionList/*` (shell), `components/status-glyph.tsx` (calm), `components/ui/*`, `lib/keybindings.ts`, `lib/theme-config.ts`, `hooks/*`, `data/*`, `lib/notifications.ts`, `components/Agents/*` (does not exist in your worktree; integration registers it, contract 5.3). Pinned tests you keep green without editing: `test/a11y-wiring.test.ts`, `test/bugfix-b011.test.ts`, `test/quick-switcher-commands.test.ts`, `test/fleet-nav.test.ts`. The two view tests (`test/desktop-view-sidebar-resize.test.tsx`, `test/mobile-view-wiring.test.tsx`) belong to shell.

## What you provide (frozen)

```ts
// components/nav/settings-menu.ts  (new, pure: imports only lucide icons and types)
export const NAV_HANDLER_KEYS = [
  "onShowAnalytics",
  "onShowDispatch",
  "onShowWorkflows",
  "onShowVerdictInbox",
  "onShowFleetBoard",
  "onShowFleetManagement",
  "onShowLiveWall",
  "onShowAgentMonitor",
  "onShowActivity",
  "onShowChat",
  "onShowNotes",
  "onShowCommands",
  "onShowSharing",
  "onShowNotifications",
  "onShowShortcuts",
  "onShowGuide",
  "onQuickSwitch",
] as const;
export type NavHandlerKey = (typeof NAV_HANDLER_KEYS)[number];
export type NavHandlerProps = Partial<Record<NavHandlerKey, () => void>>;

export type LocalDialogId = "theme" | "worktrees" | "agents";

export interface SettingsMenuItem {
  /** Destination id: the FLEET_NAV id where one exists, else "theme" | "shortcuts" | "worktrees" | "agents". */
  id: string;
  label: string;
  icon: LucideIcon;
  /** Exactly one of handler / dialog is set. */
  handler?: NavHandlerKey;
  dialog?: LocalDialogId;
  /** Shortcut as written in app/page.tsx, e.g. "mod+shift+x". Display only. */
  chord?: string;
  /** Shows the review count (useAttentionCount) beside the label. */
  showsReviewCount?: true;
}
export interface SettingsMenuGroup {
  label: "Fleet" | "Workspace" | "App";
  items: readonly SettingsMenuItem[];
}

/** The 19 items in the order of the table below. */
export const SETTINGS_MENU: readonly SettingsMenuGroup[];
export const SETTINGS_MENU_ITEMS: readonly SettingsMenuItem[]; // SETTINGS_MENU flattened
/** FLEET_NAV ids that are deliberately not menu items. */
export const NOT_IN_MENU: readonly string[]; // ["quick-switch"]

/** Drops every item that cannot run: a handler item whose handler is missing, a dialog item whose dialog is not registered. Drops a group left empty. */
export function visibleSettingsMenu(
  handlers: NavHandlerProps,
  hasDialog: (id: LocalDialogId) => boolean
): SettingsMenuGroup[];

/** The spend line. Same rule as components/CostIndicator.tsx:62-83 today. */
export interface SpendData {
  totalUsd: number;
  sessions: Record<string, { trackable?: boolean; supported?: boolean }>;
  levels?: Record<string, string>; // "ok" | "soft" | "hard"
}
export function spendLine(
  data: SpendData | undefined
): { text: string; tone: "ok" | "warn" | "danger"; untracked: number } | null;
// null when data is missing, or totalUsd <= 0 and nothing is untracked.
// text: "<$0.01" for 0 < total < 0.01, else "$12.34"; plus " · N untracked" when untracked > 0.
// tone: "danger" if any level is "hard"; else "warn" if any level is "soft" or untracked > 0; else "ok".
```

| Group     | id                 | label              | icon           | opens                   | chord         | review count |
| --------- | ------------------ | ------------------ | -------------- | ----------------------- | ------------- | ------------ |
| Fleet     | `insight`          | Insight            | BarChart3      | `onShowAnalytics`       | `mod+shift+u` |              |
| Fleet     | `dispatch`         | Dispatch           | Rocket         | `onShowDispatch`        | `mod+shift+x` |              |
| Fleet     | `workflows`        | Workflows          | Workflow       | `onShowWorkflows`       | `mod+shift+z` |              |
| Fleet     | `verdict-inbox`    | Verdict Inbox      | Inbox          | `onShowVerdictInbox`    | `mod+shift+y` | yes          |
| Fleet     | `fleet-board`      | Fleet Board        | Columns3       | `onShowFleetBoard`      | `mod+shift+l` | yes          |
| Fleet     | `fleet-management` | Fleet Management   | Network        | `onShowFleetManagement` |               |              |
| Fleet     | `live-wall`        | Live Wall          | LayoutGrid     | `onShowLiveWall`        | `mod+shift+m` |              |
| Fleet     | `agent-monitor`    | Agent Monitor      | Gauge          | `onShowAgentMonitor`    |               |              |
| Fleet     | `activity`         | Activity           | History        | `onShowActivity`        |               |              |
| Workspace | `ask-stoa`         | Ask Stoa           | Sparkles       | `onShowChat`            | `mod+shift+c` |              |
| Workspace | `notes`            | Notes              | NotebookPen    | `onShowNotes`           |               |              |
| Workspace | `commands`         | Commands           | TerminalSquare | `onShowCommands`        |               |              |
| App       | `sharing`          | Sharing            | KeyRound       | `onShowSharing`         |               |              |
| App       | `notifications`    | Notifications      | Bell           | `onShowNotifications`   |               |              |
| App       | `theme`            | Theme              | Palette        | dialog `theme`          |               |              |
| App       | `shortcuts`        | Keyboard shortcuts | Keyboard       | `onShowShortcuts`       | `shift+?`     |              |
| App       | `guide`            | Guide              | Compass        | `onShowGuide`           |               |              |
| App       | `worktrees`        | Worktrees          | GitBranch      | dialog `worktrees`      |               |              |
| App       | `agents`           | Agents             | Bot            | dialog `agents`         |               |              |

```tsx
// components/nav/local-dialogs.tsx  (new)
export const LOCAL_DIALOGS: Partial<
  Record<
    LocalDialogId,
    React.ComponentType<{
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }>
  >
>; // { theme: ThemeDialog, worktrees: WorktreesDialog }
export function hasLocalDialog(id: LocalDialogId): boolean;
/** Renders every registered dialog, each with open={id === its key}, so a closing dialog keeps its exit
 *  animation. Calls onClose when the open one asks to close. The caller decides where focus goes. */
export function LocalDialogHost(props: {
  id: LocalDialogId | null;
  onClose: () => void;
}): React.ReactElement | null;

// components/nav/SettingsMenu.tsx  (new)
export function SettingsMenu(
  props: { variant: "row" | "rail" } & NavHandlerProps
): React.ReactElement;

// components/ThemeDialog.tsx  (new; replaces components/ThemeToggle.tsx, which is deleted)
export function ThemeDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.ReactElement;

// components/Worktrees/WorktreesButton.tsx: the existing internal WorktreesModal (:94) is exported as
export function WorktreesDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.ReactElement;
// and the WorktreesButton export (:207) is removed.

// components/SidebarFooter.tsx
export function SidebarFooter(props?: NavHandlerProps): React.ReactElement;

// components/SidebarRail.tsx
interface SidebarRailProps extends NavHandlerProps {
  sessions: Session[];
  projects: ProjectWithDevServers[];
  sessionStatuses: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelect: (id: string) => void;
  onExpand: () => void;
  onNewSession: () => void;
}

// components/QuickSwitcher.tsx: QuickSwitcherProps (:108-144) keeps every prop and gains four optional ones:
// onShowSharing?, onShowNotifications?, onShowShortcuts?, onShowGuide? (all `() => void`).
// The views pass `{...nav}` (17 keys); the other 13 keys arrive through the spread and are ignored.

// lib/quick-switcher-commands.ts  (added; QuickCommand, scoreCommand and filterCommands unchanged)
export interface NavCommandSpec {
  id: string; // palette command id, e.g. "open-dispatch"
  label: string;
  keywords: readonly string[];
  /** What it opens: "new-session", a FLEET_NAV id, or "theme" | "shortcuts" | "worktrees" | "agents". */
  target: string;
}
/** The 13 commands of today, same ids, labels, keywords and order (components/QuickSwitcher.tsx:200-290), then the 7 new ones.
 *  Declared `as const satisfies readonly NavCommandSpec[]` so the target union below is exact. */
export const NAV_COMMANDS: readonly NavCommandSpec[];
/** Every target of NAV_COMMANDS. QuickSwitcher maps each one to a handler in a Record keyed by this type,
 *  so a target without a handler is a compile error. */
export type NavCommandTarget = (typeof NAV_COMMANDS)[number]["target"];
```

DOM attribute other code relies on: `data-settings-trigger` on the Settings & tools trigger, in both variants (the notification panel focuses it on close, step 8; shell's desktop smoke step 8 depends on it).

## What you consume

- The 17 nav keys of contract 3.1, as optional props. Stream shell builds them once per view (`buildNavHandlers`) and spreads `{...nav}` into `SidebarFooter`, `SidebarRail` and `QuickSwitcher`. Until shell merges, today's views pass a subset (desktop: 5 footer keys; phone: 13), so every key must stay optional and every component must work with any subset:
  ```
  onShowAnalytics   onShowDispatch     onShowWorkflows   onShowVerdictInbox
  onShowFleetBoard  onShowFleetManagement  onShowLiveWall  onShowAgentMonitor
  onShowActivity    onShowChat         onShowNotes       onShowCommands
  onShowSharing     onShowNotifications  onShowShortcuts  onShowGuide
  onQuickSwitch
  ```
- `useAttentionCount(enabled = true): number` (`data/verdict-inbox/useAttentionCount.ts:31`; inbox + MCP questions + fleet runs, 30 s poll, one shared query key).
- `useSessionCosts()` (`hooks/useSessionCosts.ts`): `data?: { sessions: Record<string, SessionCost>; totalUsd: number; budget; levels: Record<string, "ok" | "soft" | "hard"> }`, assignable to `SpendData`. Calling it in the menu keeps the 30 s cost poll alive now that `CostIndicator` is gone (nav map gotcha 5).
- `formatChord(chord: string, isMac: boolean): string` and `isMacPlatform(): boolean` (`lib/keybindings.ts:182`, `:152`). In jsdom `isMacPlatform()` is false, so tests see `Ctrl+Shift+X`, `Shift+?`.
- `statusGlyph(status: StatusValue | undefined): React.ReactElement` (`components/status-glyph.tsx:11`, signature unchanged; calm restyles it).
- `getSwitchableSessionOrder(sessions, projects)` (`lib/session-navigation.ts`), `DARK_THEMES` (`lib/theme-config.ts:53`), `LIGHT_THEMES` (`:166`), `parseTheme` (`:260`), `buildTheme` (`:292`), `useTheme` (next-themes), `useViewport()` (`hooks/useViewport.ts`: `{ isMobile, isDesktop, isHydrated }`).
- Colour utilities `text-status-waiting`, `bg-status-waiting`, `text-status-error` (stream calm). They compile to nothing in your worktree; that is expected.
- `aria-pressed:` is a built-in Tailwind 4.1.18 variant (contract R6).

## Steps

### 1. `components/nav/settings-menu.ts`

Pure module. Import the 19 lucide icons of the table and `type LucideIcon`, nothing else. Do not import `fleet-nav.tsx` (it is a component module); `test/settings-menu.test.ts` compares the two lists instead, so they cannot drift silently.

- `NAV_HANDLER_KEYS`, the types and `SETTINGS_MENU` exactly as above, in table order. Write each item as an object literal (`{ id: "insight", label: "Insight", icon: BarChart3, handler: "onShowAnalytics", chord: "mod+shift+u" }`), `showsReviewCount: true` on `verdict-inbox` and `fleet-board`.
- `SETTINGS_MENU_ITEMS = SETTINGS_MENU.flatMap((group) => group.items)`; `NOT_IN_MENU = ["quick-switch"]`.
- `visibleSettingsMenu`:
  ```ts
  return SETTINGS_MENU.map((group) => ({
    label: group.label,
    items: group.items.filter((item) =>
      item.handler
        ? typeof handlers[item.handler] === "function"
        : item.dialog
          ? hasDialog(item.dialog)
          : false
    ),
  })).filter((group) => group.items.length > 0);
  ```
- `spendLine`:
  ```ts
  if (!data) return null;
  const untracked = Object.values(data.sessions).filter(
    (s) => s.trackable && !s.supported
  ).length;
  if (data.totalUsd <= 0 && untracked === 0) return null;
  const amount =
    data.totalUsd > 0 && data.totalUsd < 0.01
      ? "<$0.01"
      : `$${data.totalUsd.toFixed(2)}`;
  const levels = Object.values(data.levels ?? {});
  const tone = levels.includes("hard")
    ? "danger"
    : levels.includes("soft") || untracked > 0
      ? "warn"
      : "ok";
  return {
    text: untracked > 0 ? `${amount} · ${untracked} untracked` : amount,
    tone,
    untracked,
  };
  ```
  Type the middle dot `·` as the character itself (rule 10).

### 2. `components/ThemeDialog.tsx` (new) and delete `components/ThemeToggle.tsx`

Same theme values as the deleted dropdown (`ThemeToggle.tsx:57-61`, `:115-119`, `:156`), now in a dialog that opens from the menu and from Ctrl/Cmd+K.

```tsx
"use client";
export function ThemeDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { theme, setTheme } = useTheme();
  const { mode, variant } = parseTheme(theme || "system");
  const { isMobile } = useViewport();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        sheet={isMobile}
        className="flex max-h-[85vh] flex-col gap-4 overflow-hidden sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Theme</DialogTitle>
          <DialogDescription>
            Pick a light or dark palette, or follow your system. It applies at
            once.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-2 min-h-0 flex-1 space-y-3 overflow-y-auto px-2">
          <button
            type="button"
            aria-pressed={mode === "system"}
            onClick={() => setTheme("system")}
            className={CHOICE}
          >
            <Monitor className="text-muted-foreground h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">Match the system</span>
            {mode === "system" && <Check className="h-4 w-4 shrink-0" />}
          </button>
          {/* one block per mode: role="group" aria-label="Light themes" / "Dark themes" */}
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

- `CHOICE` (module constant, one literal): `hover:bg-sidebar-accent/60 aria-pressed:bg-sidebar-accent focus-visible:ring-ring/60 flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset`.
- Each block: `<div role="group" aria-label="Light themes">` (and `"Dark themes"`), a visible caption `<div aria-hidden="true" className="text-muted-foreground px-2 pb-1 text-xs">Light</div>` (and `Dark`), then one `CHOICE` button per entry of `LIGHT_THEMES` (`DARK_THEMES`): `aria-pressed={mode === "light" && variant === option.id}`, `onClick={() => setTheme(buildTheme("light", option.id))}`. Content: two swatches `<span aria-hidden="true" className="border-border/50 h-4 w-4 shrink-0 rounded-sm border" style={{ backgroundColor: option.preview.background }} />` and the same with `option.preview.accent`; `<span className="min-w-0 flex-1"><span className="block">{option.label}</span><span className="text-muted-foreground block truncate text-xs">{option.description}</span></span>`; `Check` (`h-4 w-4 shrink-0`, no colour class) when pressed. The swatch colours are data from `lib/theme-config.ts`, so they stay inline styles as today.
- Choosing a theme does not close the dialog. No `primary` anywhere in the file.
- Delete `components/ThemeToggle.tsx`. Its only importers are `SidebarFooter.tsx:3` and `SidebarRail.tsx:9`, which you rewrite.

### 3. `components/Worktrees/WorktreesButton.tsx`

The file keeps its name (contract 3.5).

1. `function WorktreesModal(` (`:94`) becomes `export function WorktreesDialog(`; body unchanged.
2. Delete the doc comment and `export function WorktreesButton()` (`:203-229`), then the imports that become unused: `useState` (`:3`) and the `Tooltip` import (`:13-17`). `GitBranch` stays (row icon, `:46`).
3. Colour swaps (state colours only):
   - `:52` `rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500` becomes `rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-status-waiting` (keep `inline-flex items-center gap-0.5`);
   - `:68` `text-primary` becomes `text-foreground`;
   - `:70` `text-amber-500/80` and `:138` `text-amber-500` become `text-status-waiting`;
   - `:174` and `:185` `text-red-500` become `text-status-error`.
4. The two `animate-spin` loaders (`:83`, `:170`) show only while work runs; they stay.

### 4. `components/nav/local-dialogs.tsx` (new)

```tsx
"use client";
import type { ComponentType } from "react";
import { ThemeDialog } from "@/components/ThemeDialog";
import { WorktreesDialog } from "@/components/Worktrees/WorktreesButton";
import type { LocalDialogId } from "./settings-menu";

type LocalDialog = ComponentType<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>;
export const LOCAL_DIALOGS: Partial<Record<LocalDialogId, LocalDialog>> = {
  theme: ThemeDialog,
  worktrees: WorktreesDialog,
};
export function hasLocalDialog(id: LocalDialogId): boolean {
  return Object.prototype.hasOwnProperty.call(LOCAL_DIALOGS, id);
}
export function LocalDialogHost({
  id,
  onClose,
}: {
  id: LocalDialogId | null;
  onClose: () => void;
}) {
  const entries = Object.entries(LOCAL_DIALOGS) as [
    LocalDialogId,
    LocalDialog,
  ][];
  return (
    <>
      {entries.map(([key, Dialog]) => (
        <Dialog
          key={key}
          open={id === key}
          onOpenChange={(open) => {
            if (!open) onClose();
          }}
        />
      ))}
    </>
  );
}
```

Integration adds `agents: AgentsDialog` here later (contract 5.3); nothing else changes then.

### 5. `components/nav/SettingsMenu.tsx` (new)

```tsx
"use client";
export function SettingsMenu({ variant, ...handlers }: { variant: "row" | "rail" } & NavHandlerProps) {
  const reviews = useAttentionCount(!!(handlers.onShowVerdictInbox || handlers.onShowFleetBoard));
  const { data: costs } = useSessionCosts();
  const spend = spendLine(costs);
  const [dialog, setDialog] = useState<LocalDialogId | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<(() => void) | null>(null);                 // R-DEFER
  const defer = (fn?: () => void) => () => { pending.current = fn ?? null; };
  const isMac = isMacPlatform();
  const groups = visibleSettingsMenu(handlers, hasLocalDialog);
  const label = reviews > 0 ? `Settings & tools, ${reviews} to review` : "Settings & tools";
  ...
}
```

Trigger, variant `row` (R-FOOTER; R-ACTION as one literal):

```tsx
<button
  ref={triggerRef}
  type="button"
  data-settings-trigger
  aria-label={label}
  className="text-foreground hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
>
  <Settings2 className="text-muted-foreground h-4 w-4 shrink-0" />
  <span className="min-w-0 flex-1 truncate">Settings &amp; tools</span>
  {reviews > 0 && (
    <span
      aria-hidden="true"
      className="bg-status-waiting ml-auto h-1.5 w-1.5 rounded-full"
    />
  )}
</button>
```

At rest the closed trigger shows a dot, never the number (contract D13, R-FOOTER: needs you is shown once, in the attention bar). The number is in the `aria-label` and beside Verdict Inbox and Fleet Board inside the open menu.

Trigger, variant `rail`: `<Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild><button ...>` with the same `ref`, `data-settings-trigger` and `aria-label`, class R-ICON rail variant plus `relative`, with the Tooltip-wrapped open state (contract R-ICON: the TooltipTrigger's `data-state` overrides the menu's, so the open fill keys off `aria-expanded`):
`text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 aria-expanded:bg-sidebar-accent aria-expanded:text-foreground relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50`,
`<Settings2 className="h-4 w-4" />`, and when `reviews > 0` a dot `<span aria-hidden="true" className="bg-status-waiting absolute top-1 right-1 h-1.5 w-1.5 rounded-full" />`. `TooltipContent side="right"` shows `label`.

Content (R-MENU): modal default (do not pass `modal`).

```tsx
<DropdownMenuContent
  side={variant === "row" ? "top" : "right"}
  align={variant === "row" ? "start" : "end"}
  sideOffset={6}
  className="w-60 rounded-lg"
  onCloseAutoFocus={() => {
    const fn = pending.current;
    pending.current = null;
    fn?.(); // runs just before Radix focuses the trigger; the state set here renders after that. Do NOT call preventDefault.
  }}
>
```

- Groups: for each visible group (index `i`): `{i > 0 && <DropdownMenuSeparator />}`, then `<DropdownMenuGroup aria-label={group.label}>` holding `<DropdownMenuLabel className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal">{group.label}</DropdownMenuLabel>` and the items. Wrap each pair in a `Fragment` keyed by the label.
- Item: `const dialogId = item.dialog; const run = item.handler ? handlers[item.handler] : dialogId ? () => setDialog(dialogId) : undefined;`
  ```tsx
  <DropdownMenuItem
    key={item.id}
    className="min-h-11 md:min-h-7 md:py-1"
    onSelect={defer(run)}
  >
    <item.icon className="h-4 w-4" />{" "}
    {/* assign to a capitalised const first */}
    {item.label}
    {item.showsReviewCount && reviews > 0 ? (
      <span className="text-status-waiting ml-auto text-xs tabular-nums">
        {reviews}
      </span>
    ) : item.chord ? (
      <DropdownMenuShortcut className="hidden tracking-normal md:inline">
        {formatChord(item.chord, isMac)}
      </DropdownMenuShortcut>
    ) : null}
  </DropdownMenuItem>
  ```
  Every item, handler or dialog, goes through `defer`: a view opened inside `onSelect` would lose focus to the trigger the same way a dialog does (contract 2.3).
- After the groups, when `groups.length > 0`: `<DropdownMenuSeparator />`.
- Spend (contract D14), only when `spend && handlers.onShowAnalytics`:
  ```tsx
  <DropdownMenuItem
    className="min-h-11 md:min-h-7 md:py-1"
    onSelect={defer(handlers.onShowAnalytics)}
  >
    <DollarSign className="h-4 w-4" />
    Spend
    <span className={cn("ml-auto text-xs tabular-nums", TONE[spend.tone])}>
      {spend.text}
    </span>
  </DropdownMenuItem>
  ```
  with the module constant `const TONE = { ok: "text-muted-foreground", warn: "text-status-waiting", danger: "text-status-error" } as const;`.
- Credits, always, last (today `SidebarFooter.tsx:185-205`, without the rose colour):
  ```tsx
  <div className="text-muted-foreground flex flex-wrap items-center gap-1 px-2 py-1.5 text-[11px]">
    Made with{" "}
    <span role="img" aria-label="love">
      ♥
    </span>{" "}
    using
    <DropdownMenuItem
      asChild
      className="inline-flex min-h-0 rounded-sm px-0.5 py-0 text-[11px] underline-offset-2 hover:underline focus:underline"
    >
      <a
        href="https://claude.com/claude-code"
        target="_blank"
        rel="noopener noreferrer"
      >
        Claude
      </a>
    </DropdownMenuItem>
    &amp;
    <DropdownMenuItem
      asChild
      className="inline-flex min-h-0 rounded-sm px-0.5 py-0 text-[11px] underline-offset-2 hover:underline focus:underline"
    >
      <a
        href="https://github.com/nousresearch/hermes-agent"
        target="_blank"
        rel="noopener noreferrer"
      >
        Hermes
      </a>
    </DropdownMenuItem>
  </div>
  ```
  Type the heart `♥` as the character itself.
- Return `<><DropdownMenu>...</DropdownMenu><LocalDialogHost id={dialog} onClose={closeDialog} /></>` with
  ```ts
  // A Radix Dialog with no DialogTrigger sends focus to <body> on close (contract 2.3); bring it back to the row.
  // The timeout runs before the dialog's own unmount focus step, and that step focuses nothing.
  const closeDialog = () => {
    setDialog(null);
    setTimeout(() => triggerRef.current?.focus(), 0);
  };
  ```
- In the phone drawer a Theme or Worktrees dialog opens over the open drawer and returns to it when closed; only the nav handlers close the drawer (shell wraps them). That is intended.

### 6. `components/SidebarFooter.tsx`

Replace the whole file body (the 13 icon buttons, Keyboard, `WorktreesButton`, `ThemeToggle`, credits; `:1-208`):

```tsx
"use client";
import { SettingsMenu } from "@/components/nav/SettingsMenu";
import type { NavHandlerProps } from "@/components/nav/settings-menu";

/** The sidebar's last row: one "Settings & tools" menu that holds every destination (contract D13, D14). */
export function SidebarFooter(props: NavHandlerProps = {}) {
  return (
    <div className="border-t p-1.5">
      <SettingsMenu variant="row" {...props} />
    </div>
  );
}
```

No `mt-auto`: both views give the session list `min-h-0 flex-1` above the footer (`DesktopView.tsx:373`, `MobileView.tsx:88`).

### 7. `components/SidebarRail.tsx`

Keep the order logic (`:42-43`), `statusGlyph`, `aria-current` and the per-dot tooltip. Layout per R-RAIL:

```tsx
export function SidebarRail({ sessions, projects, sessionStatuses, activeSessionId, onSelect, onExpand, onNewSession, ...nav }: SidebarRailProps) {
  ...
  const actions = [
    { label: "New session", icon: Plus, onClick: onNewSession },
    { label: "Search", icon: Search, onClick: nav.onQuickSwitch, chord: "mod+k" },
    { label: "Ask Stoa", icon: Sparkles, onClick: nav.onShowChat, chord: "mod+shift+c" },
    { label: "Workflows", icon: Workflow, onClick: nav.onShowWorkflows, chord: "mod+shift+z" },
  ];
  return (
    <div className="flex h-full w-12 flex-col items-center">
      <div className="flex h-11 w-full shrink-0 items-center justify-center border-b">
        <RailButton label="Expand sidebar" chord="mod+b" onClick={onExpand} sidebarToggle><PanelLeft className="h-4 w-4" /></RailButton>
      </div>
      <div className="flex flex-col items-center gap-0.5 py-1.5">{/* actions with an onClick, as RailButton */}</div>
      <div className="bg-border my-1 h-px w-6 shrink-0" />
      <ScrollArea className="min-h-0 w-full flex-1">{/* session dots, gap-1 column as today */}</ScrollArea>
      <div className="mt-auto py-1.5"><SettingsMenu variant="rail" {...nav} /></div>
    </div>
  );
}
```

- `RailButton` (local): `Tooltip` > `TooltipTrigger asChild` > `<button type="button" aria-label={label} onClick={onClick} data-sidebar-toggle={sidebarToggle ? "" : undefined}>` with the R-ICON rail class (step 5, without `relative`); `TooltipContent side="right"` shows the label and, when `chord`, `<p className="text-muted-foreground text-xs">{formatChord(chord, isMacPlatform())}</p>` (replaces the hard-coded `⌘B`, `:60`). Its props: `label`, `onClick`, `chord?`, `sidebarToggle?: boolean`, `children`. Only Expand passes `sidebarToggle`: `data-sidebar-toggle` is the DOM seam with shell (contract 3.1, 3.6), whose `DesktopView` moves focus to the sidebar's collapse button after Expand. You do not write that focus code.
- Session dot button: `className={cn("relative flex h-8 w-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60", isActive ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60")}`, `aria-current={isActive ? "true" : undefined}` as today (`:94`). Keep the bar but make it neutral: replace the `bg-primary` span (`:100-102`) with `{isActive && <span aria-hidden="true" className="bg-foreground absolute top-1/2 left-0 h-4 w-0.5 -translate-y-1/2 rounded-r" />}` (contract R-RAIL: the fill alone is 1.10-1.36:1 against `background`, and the rail shows no name). `aria-label` becomes `` `${session.name}${status === "waiting" ? ", needs you" : status === "error" ? ", failed" : ""}` `` so the state does not rest on the dot's shape alone.
- Remove the `ThemeToggle` import and mount (`:9`, `:115-117`) and `ChevronRight`. Add `cn` from `@/lib/utils`.

### 8. `components/NotificationSettings.tsx`

Only the `hideTrigger` branch (`:289-308`), one label, one hook.

1. `import { useViewport } from "@/hooks/useViewport";` and `const { isMobile } = useViewport();` directly after `const webPush = useWebPush();` (`:54`), above every early return. `useWebPush()` stays where it is (it must run while the panel is closed).
2. `:63` `text-yellow-500` becomes `text-status-waiting`.
3. Hidden trigger class: append `md:bottom-12 md:left-2 md:translate-x-0` (on desktop the panel opens bottom-left, above the Settings & tools row).
4. Content: `align={isMobile ? "center" : "start"}` and
   ```tsx
   onCloseAutoFocus={(e) => {
     // Desktop: return focus to the Settings & tools row (Radix would aim at the hidden 0 px trigger).
     // Phones keep Radix's default: the row sits in the closed drawer.
     if (isMobile) return;
     e.preventDefault();
     document.querySelector<HTMLElement>("[data-settings-trigger]")?.focus();
   }}
   ```
   This runs even when the parent closes the panel by passing `open={false}` (the early return unmounts the menu; Radix dispatches the event from its unmount timer).
5. Leave the bell branch (`:311-337`) as it is. After shell merges no view mounts it; removing it is a separate cleanup, not part of this work.

### 9. `lib/quick-switcher-commands.ts`

Append `NavCommandSpec`, `NAV_COMMANDS` and `NavCommandTarget` exactly as frozen. Declare without a type annotation: `export const NAV_COMMANDS = [ ... ] as const satisfies readonly NavCommandSpec[];` (an annotation would widen `target` to `string`). Content, in this order (the first 13 are copied from `components/QuickSwitcher.tsx:200-290`):

| id                      | label                 | keywords                                                 | target             |
| ----------------------- | --------------------- | -------------------------------------------------------- | ------------------ |
| `new-session`           | New Session           | create, start, agent                                     | `new-session`      |
| `open-dispatch`         | Open Dispatch         | fleet, issues, github, agents, control                   | `dispatch`         |
| `open-verdict-inbox`    | Open Verdict Inbox    | review, queue, verdict, approve                          | `verdict-inbox`    |
| `open-fleet-board`      | Open Fleet Board      | kanban, lifecycle, board, stages                         | `fleet-board`      |
| `open-fleet-management` | Open Fleet Management | fleet, management, plan, agents, orchestration           | `fleet-management` |
| `open-insight`          | Open Insight          | analytics, ledger, metrics, stats, cost                  | `insight`          |
| `open-workflows`        | Open Workflows        | pipeline, template, run                                  | `workflows`        |
| `open-ask-stoa`         | Open Ask Stoa         | chat, ask, question, help, ai, assistant                 | `ask-stoa`         |
| `open-notes`            | Open Notes            | note, notes, knowledge, doc, markdown, scratchpad        | `notes`            |
| `open-commands`         | Open Commands         | command, skill, slash, macro, snippet                    | `commands`         |
| `open-live-wall`        | Open Live Wall        | wall, grid, terminals, monitor, live, fleet, watch       | `live-wall`        |
| `open-agent-monitor`    | Open Agent Monitor    | monitor, telemetry, metrics, tokens, context, cost, htop | `agent-monitor`    |
| `open-activity`         | Open Activity         | activity, audit, timeline, events, log, history, trail   | `activity`         |
| `open-sharing`          | Open Sharing          | share, devices, link, access, token                      | `sharing`          |
| `open-notifications`    | Open Notifications    | notify, sound, push, bell, quiet                         | `notifications`    |
| `open-shortcuts`        | Keyboard shortcuts    | keys, hotkeys, shortcuts, help                           | `shortcuts`        |
| `open-guide`            | What Stoa can do      | guide, help, features, tour                              | `guide`            |
| `open-theme`            | Change theme          | theme, dark, light, colors, appearance                   | `theme`            |
| `open-worktrees`        | Open Worktrees        | worktree, branch, reclaim, git                           | `worktrees`        |
| `open-agents`           | Agent CLI updates     | agents, update, version, cli, upgrade                    | `agents`           |

`QuickCommand`, `scoreCommand`, `filterCommands` are unchanged (`test/quick-switcher-commands.test.ts` tests only those).

### 10. `components/QuickSwitcher.tsx`

1. Props (`:108-144`): add `onShowSharing?`, `onShowNotifications?`, `onShowShortcuts?`, `onShowGuide?` with one-line doc comments; destructure them.
2. `const [localDialog, setLocalDialog] = useState<LocalDialogId | null>(null);`
3. Module level, after the imports: `const NAV_COMMAND_ICONS: Record<NavCommandTarget, LucideIcon> = { "new-session": Plus, dispatch: Rocket, "verdict-inbox": Inbox, "fleet-board": Columns3, "fleet-management": Network, insight: BarChart3, workflows: Workflow, "ask-stoa": Sparkles, notes: NotebookPen, commands: TerminalSquare, "live-wall": LayoutGrid, "agent-monitor": Gauge, activity: History, sharing: KeyRound, notifications: Bell, shortcuts: Keyboard, guide: Compass, theme: Palette, worktrees: GitBranch, agents: Bot };` (add the six new lucide names and `type LucideIcon` to the import at `:13-32`).
4. Replace the body of the `commands` memo (`:189-306`), keeping its type and comment:
   ```tsx
   const openDialog = (id: LocalDialogId) =>
     hasLocalDialog(id) ? () => setLocalDialog(id) : undefined;
   const runFor: Record<NavCommandTarget, (() => void) | undefined> = {
     "new-session": onNewSession,
     dispatch: onOpenDispatch,
     "verdict-inbox": onOpenVerdictInbox,
     "fleet-board": onOpenFleetBoard,
     "fleet-management": onOpenFleetManagement,
     insight: onOpenInsight,
     workflows: onOpenWorkflows,
     "ask-stoa": onOpenAskStoa,
     notes: onOpenNotes,
     commands: onOpenCommands,
     "live-wall": onOpenLiveWall,
     "agent-monitor": onOpenAgentMonitor,
     activity: onOpenActivity,
     sharing: onShowSharing,
     notifications: onShowNotifications,
     shortcuts: onShowShortcuts,
     guide: onShowGuide,
     theme: openDialog("theme"),
     worktrees: openDialog("worktrees"),
     agents: openDialog("agents"),
   };
   const list: (QuickCommand & { icon: React.ReactNode })[] = [];
   for (const spec of NAV_COMMANDS) {
     const run = runFor[spec.target];
     if (!run) continue;
     const Icon = NAV_COMMAND_ICONS[spec.target];
     list.push({
       id: spec.id,
       label: spec.label,
       keywords: [...spec.keywords],
       run,
       icon: <Icon className="h-4 w-4" />,
     });
   }
   return list;
   ```
   Dependency list: today's 13 plus the four new props.
5. Return `<><Dialog ...>...</Dialog><LocalDialogHost id={localDialog} onClose={() => setLocalDialog(null)} /></>`. Activation stays `onOpenChange(false); command.run();` (`:415-416`, `:741-742`): the palette closes and the theme dialog opens in the same batch. Focus after it closes lands on `<body>`, like every other palette command (contract 2.3).
6. Keep the highlighted row on screen (the list grows from 13 to 20 commands; today nothing scrolls it, nav gotcha 9): a `listRef` on the content box (`:579`, `max-h-[300px] overflow-y-auto py-2`), `data-palette-index={index}` on every session button (`:607`) and command button (`:738`, where `index = filteredSessions.length + i`), and
   ```ts
   useEffect(() => {
     listRef.current
       ?.querySelector<HTMLElement>(`[data-palette-index="${selectedIndex}"]`)
       ?.scrollIntoView?.({ block: "nearest" }); // jsdom has no scrollIntoView
   }, [selectedIndex]);
   ```
7. Colour: mode buttons `:516`, `:537`, `:552` `"bg-primary text-primary-foreground"` become `"bg-sidebar-accent text-foreground"`. Session row (`:612-617`): `cn("group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors", isCurrent && "bg-sidebar-accent/60", index === selectedIndex ? "bg-accent" : "hover:bg-accent/50")` (the current session's tint now comes first, so the keyboard highlight is visible on it; today `bg-primary/10` hid it). Icon tile (`:621-626`): one literal `flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground` (the GitBranch and Terminal glyphs still tell worktree from checkout). `:645` `text-primary` and `:710` `"text-primary"` become `text-foreground`. Command tile `:751` `bg-primary/10 text-primary` becomes `bg-muted text-muted-foreground`.
8. Keep byte-identical: the three `aria-pressed={mode === "sessions"}`, `{mode === "code"}`, `{mode === "output"}` (`:511`, `:532`, `:546`; pinned by `test/a11y-wiring.test.ts`), `export function parseDbTimestamp` (`:103-106`; imported by `test/bugfix-b011.test.ts`), `onSelectFile`, `statusGlyph`, the footer hints.

## Tests

`test/settings-menu.test.ts` (node):

- "three groups in the frozen order": labels `["Fleet", "Workspace", "App"]`; ids per group equal the typed lists of the table (9, 3, 7).
- "19 unique ids, each item has exactly one of handler or dialog".
- "NAV_HANDLER_KEYS is the frozen list and every handler is one of them" (the 17 names typed out in the test).
- "icons and labels match FLEET_NAV, except Guide": for every item whose id is a `FLEET_NAV` id, `icon` is the same object and `label` equals the entry's label; the one exception is `guide` (`"Guide"` vs `"What Stoa can do"`).
- "NOT_IN_MENU is the search row only": equals `["quick-switch"]`; every `FLEET_NAV` id is a menu id or in `NOT_IN_MENU`.
- "SETTINGS_MENU_ITEMS is the flattened menu".
- "visibleSettingsMenu keeps only what can run": all 17 handlers and `hasDialog = (id) => id !== "agents"` give 18 items without `agents`; `{ onShowNotes }` and no dialogs give one group `Workspace` with `notes`; `{}` and no dialogs give `[]`.
- "Agents appears once its dialog is registered": all handlers and `hasDialog = () => true` give 19 items, the last `agents`.
- "spendLine": `undefined` is null; `{ totalUsd: 0, sessions: {} }` is null; `12.3` gives `{ text: "$12.30", tone: "ok", untracked: 0 }`; `0.004` gives `"<$0.01"`; one session `{ trackable: true, supported: false }` with total 0 gives `{ text: "$0.00 · 1 untracked", tone: "warn", untracked: 1 }`; a `soft` level gives `warn`; `soft` and `hard` give `danger`.
- "chords are the frozen ones": `{ insight: "mod+shift+u", dispatch: "mod+shift+x", workflows: "mod+shift+z", "verdict-inbox": "mod+shift+y", "fleet-board": "mod+shift+l", "live-wall": "mod+shift+m", "ask-stoa": "mod+shift+c", shortcuts: "shift+?" }` and no chord on any other item.

`test/nav-reachability.test.ts` (node):

- "every FLEET_NAV destination is in the menu or is the search row".
- "every menu destination is a Ctrl/Cmd+K command": the set of `NAV_COMMANDS` targets contains every `SETTINGS_MENU_ITEMS` id. Build it as `new Set<string>(NAV_COMMANDS.map((c) => c.target))`: the targets are a literal union, so a plain `new Set(...)` rejects `.has(item.id)` (a `string`) at type-check.
- "today's thirteen commands are unchanged, in order": the first 13 `{ id, label, keywords }` equal the table of step 9, typed out.
- "the seven new commands follow with their targets".
- "Theme, Keyboard shortcuts and Worktrees are reachable from the menu and the palette".
- "command ids and targets are unique".
- "every chord the menu shows is in the binding table": `readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8")` contains `` `chord: "${item.chord}"` `` for each item with a chord.
- "NAV_COMMANDS works with filterCommands": map to `QuickCommand` (`keywords: [...c.keywords]`, `run: () => {}`); query `theme` ranks `open-theme` first; `worktree` ranks `open-worktrees` first; `update` includes `open-agents`.

`test/settings-menu-ui.test.tsx` (jsdom). `vi.hoisted` state `{ reviews: 0, costs: undefined }`; mock `@/data/verdict-inbox/useAttentionCount` (returns `state.reviews`), `@/hooks/useSessionCosts` (returns `{ data: state.costs }`), and `@/components/nav/local-dialogs` (async factory with `createElement`): `hasLocalDialog: (id) => id === "theme"`, `LocalDialogHost: ({ id, onClose }) => id ? <div role="dialog" aria-label={"dialog " + id}><button onClick={onClose}>close dialog</button></div> : null`. Wrap renders in `TooltipProvider`; `ResizeObserver` stub; reset state in `afterEach`. Pass all 17 handlers as `vi.fn()` unless a case says otherwise.

- "the row trigger is one labelled button": name `Settings & tools`, attribute `data-settings-trigger`, class tokens `h-11` and `md:h-8`.
- "opens three labelled groups": after Enter, `getAllByRole("group")` names are `Fleet`, `Workspace`, `App`; `within(App)` menuitems are Sharing, Notifications, Theme, Keyboard shortcuts, Guide (Worktrees and Agents are not registered in this mock).
- "each item runs only its own handler, after the menu closes": for each of the 16 handler items, open, click, `await waitFor` its handler called once, every other handler not called.
- "Escape runs nothing and returns focus to the trigger" (`await waitFor` on `document.activeElement`).
- "Theme opens after the menu closes; closing it puts focus back on the row": click `Theme`, `await screen.findByRole("dialog", { name: "dialog theme" })`, click `close dialog`, `await waitFor(() => expect(document.activeElement).toBe(trigger))`.
- "reviews show as a dot on the row and as a number beside Verdict Inbox and Fleet Board": `state.reviews = 3` gives the name `Settings & tools, 3 to review`; the closed trigger contains an element with the class token `bg-status-waiting`, and its `textContent` has no digit (`/\d/` does not match); after opening, both items contain `3`.
- "the spend item shows the figure and opens Insight": `state.costs = { totalUsd: 12.3, sessions: {}, levels: {} }`; a menuitem containing `Spend` and `$12.30`; click, `await waitFor` `onShowAnalytics` called.
- "no spend item without cost data".
- "credits link out safely": links `Claude` and `Hermes` with the two hrefs, `target="_blank"`, `rel="noopener noreferrer"`; an `img` named `love`.
- "the rail variant": `variant="rail"` gives a button named `Settings & tools` with `data-settings-trigger` and `h-8`; with `state.reviews = 2` it contains an element with class `bg-status-waiting`; its class has the token `aria-expanded:bg-sidebar-accent` and not `data-[state=open]:bg-sidebar-accent`; after Enter it has `aria-expanded="true"`.
- SidebarRail block (same file; real `SidebarRail`, which renders the mocked-dependency `SettingsMenu`): three sessions, the second active. The active dot button has `aria-current="true"` and contains a span with the class tokens `bg-foreground` and `w-0.5`; the others have neither. The button named `Expand sidebar` has the attribute `data-sidebar-toggle`; clicking it calls `onExpand`. Do not assert on the dot's own classes (`statusGlyph` belongs to calm and still draws the old palette in your worktree; contract 3.1).
- "only wired items show": only `onShowNotes` passed gives the groups `Workspace` (Notes) and `App` (Theme).
- "no hue at rest": the trigger's class has none of `primary`, `amber-`, `yellow-`, `rose-`, `blue-`, `green-`, `emerald-`, `red-`.
- ThemeDialog block (same file; real `ThemeDialog`; mock `next-themes` with a hoisted `{ theme: "dark-ocean", setTheme: vi.fn() }`): "marks the current theme" (`within(group "Dark themes")` the `Ocean` button is `aria-pressed="true"`, `Match the system` is `"false"`); "choosing calls setTheme with the old values and keeps the dialog open" (Light `Warm` gives `"light-warm"`, Light `Default` gives `"light"`, Dark `Deep Black` gives `"dark"`, `Match the system` gives `"system"`; `onOpenChange` not called).

`test/notification-settings-panel.test.tsx` (jsdom). Hoisted `vp = { isMobile: false }`; mock `@/hooks/useViewport` (from `vp`) and `@/hooks/useWebPush` (`{ supported: false, subscribed: false, busy: false, subscribe: vi.fn(), unsubscribe: vi.fn(), sendTest: vi.fn() }`); `ResizeObserver` stub; settings `defaultSettings` from `@/lib/notifications`. Render a sibling `<button data-settings-trigger>Settings & tools</button>` and `<NotificationSettings hideTrigger open ... />`.

- "desktop: opens bottom-left, aligned to the start": the `[data-slot="dropdown-menu-content"]` element has `data-align="start"` and `data-side="top"`; the hidden trigger has the class tokens `md:bottom-12`, `md:left-2`, `md:translate-x-0`.
- "desktop: closing returns focus to the Settings & tools row": rerender with `open={false}`, `await waitFor(() => expect(document.activeElement).toBe(settingsButton))`.
- "phone: stays centred and leaves focus alone": `vp.isMobile = true`; `data-align="center"`; after closing, the active element is not the settings button.
- "the waiting list uses the needs-you colour": with one waiting session, the `Waiting for input` label has `text-status-waiting` and no class containing `yellow-`.

The palette's new commands are covered by the type of `runFor` (a missing target does not compile) and by `test/nav-reachability.test.ts`; contract smoke step 9 checks them in the browser.

## Acceptance

1. `tsc --noEmit` exits 0; the four new test files pass; `test/a11y-wiring.test.ts`, `test/bugfix-b011.test.ts`, `test/quick-switcher-commands.test.ts`, `test/fleet-nav.test.ts` pass unchanged; the whole unit project passes.
2. With all 17 keys and only `theme` and `worktrees` registered, the open menu shows 18 items in three labelled groups, then Spend (when there is cost data) and the credits. Nothing else is in `SidebarFooter`.
3. Every item's action runs after the menu has closed; Escape runs nothing; focus is back on the trigger after Escape, after Theme and after Worktrees. The trigger carries `data-settings-trigger` in both variants.
4. Ctrl/Cmd+K lists `Change theme`, `Open Worktrees`, `Keyboard shortcuts`, `Open Sharing`, `Open Notifications`, `What Stoa can do` when their handlers are wired; `Agent CLI updates` appears only once `agents` is registered.
5. `SidebarFooter.tsx`, `SidebarRail.tsx`, `nav/SettingsMenu.tsx`, `nav/settings-menu.ts`, `ThemeDialog.tsx`, `Worktrees/WorktreesButton.tsx` and `QuickSwitcher.tsx` contain no `primary` and no raw palette class (`amber-`, `yellow-`, `rose-`, `blue-`, `green-`, `emerald-`, `violet-`, `purple-`, `red-`). `NotificationSettings.tsx` keeps its switch colours and its unused bell branch.
6. Nothing imports `ThemeToggle` or `WorktreesButton` (the function); `components/ThemeToggle.tsx` is deleted.
7. `git diff --stat` shows exactly the fifteen files above. Prettier is clean on them.
