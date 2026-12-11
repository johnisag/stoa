# Stream `shell`: header removed, sidebar top, one needs-you source

Read first: `contract.md` sections 0, 1 (D1 to D5, D10 to D14, D21, D22, D24), 2.1, 2.2 (R-HEADER, R-ICON, R-ACTION-BLOCK, R-ACTION, R-ROW-ACTION, R-FOOTER), 2.3 (R-PANE-MENU, R-DEFER and the two paragraphs after it), 3.1, 3.2 (FleetBar props), 3.4, 3.5 (`SidebarFooter`, `SidebarRail`, `QuickSwitcher`), 3.6 (DOM attributes), 4 (files no stream may touch), 5.1, 5.2, 6.1, 6.2, 7 (R1, R2, R8, R12). Maps: `maps/desktop-shell.md` (3a, 3d, 3f, 4, 5, 7: R1 to R14 and R19 to R21, 8) and `maps/sidebar.md` (sections 0, 3.5, 3.6, 4.1).

Today the desktop has a second bar above the terminal, the global header (`components/views/DesktopView.tsx:427-701`), with about twenty controls. The sidebar opens with a three-robot logo, an amber attention pill and a cost badge (`components/SessionList/SessionListHeader.tsx`). Separately, "waiting" lights up every session that merely finished its turn (`lib/status-detector.ts:408-410`). You do four things:

- delete the header;
- give the sidebar a new top: wordmark, collapse, New session with its "Projects and sessions" menu, Search, Ask Stoa, Workflows;
- build the one `nav` object that both views spread into the footer, the rail and the palette;
- map the polled statuses once in `app/page.tsx`, so the whole shell agrees on what "needs you" means.

You merge last (contract 5.1). Every other stream's component is already in place when your change lands.

## Files you own

| File                                           | State                               |
| ---------------------------------------------- | ----------------------------------- |
| `components/views/DesktopView.tsx`             | edit                                |
| `components/views/MobileView.tsx`              | edit                                |
| `components/views/types.ts`                    | edit (remove two props)             |
| `app/page.tsx`                                 | edit (five small places)            |
| `components/SessionList/index.tsx`             | edit                                |
| `components/SessionList/SessionList.types.ts`  | edit (add only)                     |
| `components/SessionList/SelectionToolbar.tsx`  | edit (one class literal, `:93`)     |
| `components/SessionList/KillAllConfirm.tsx`    | edit (two class literals, `:29-30`) |
| `test/desktop-view-sidebar-resize.test.tsx`    | edit                                |
| `test/mobile-view-wiring.test.tsx`             | edit                                |
| `components/SessionList/SessionListHeader.tsx` | delete                              |
| `components/CostIndicator.tsx`                 | delete                              |
| `components/SessionList/SidebarTop.tsx`        | new                                 |
| `components/views/nav-handlers.ts`             | new                                 |
| `lib/session-display-status.ts`                | new                                 |
| `test/session-display-status.test.ts`          | new                                 |
| `test/nav-handlers.test.ts`                    | new                                 |
| `test/sidebar-top.test.tsx`                    | new                                 |

## Do not touch

Files owned by other streams:

- Stream menu:
  - `components/SidebarFooter.tsx`, `components/SidebarRail.tsx`, `components/QuickSwitcher.tsx`, `components/NotificationSettings.tsx`, `lib/quick-switcher-commands.ts`, `components/nav/*`. (`components/nav/fleet-nav.tsx` itself is in no stream; nobody edits it.)
  - Do not import anything stream menu creates (`components/nav/settings-menu.ts`, `SettingsMenu`, `NavHandlerProps`). It does not exist in your worktree (rule 2).
- Stream calm: `components/FleetBar/*`, `lib/session-attention.ts`, `components/status-glyph.tsx`, `components/StoaGuide.tsx`.
- Stream row: `components/SessionCard.tsx`.
- Stream tree: `components/Projects/*`. Keep passing it today's props.
- Stream pane: `components/Pane/*`, `components/ContextMeter.tsx`.
- Stream mobile: `components/mobile/SwipeSidebar.tsx`.

Files that stay as they are (contract section 4, plus files no stream owns):

- `components/SessionList/GroupSection.tsx`, `components/SessionList/hooks/*`. (`SelectionToolbar.tsx` and `KillAllConfirm.tsx` are yours now, for one class swap each; nothing else in them changes.)
- `components/a/*`. `ADropdownMenu` loses its only caller but stays exported from `components/a/index.ts:37`.
- `components/PaneLayout.tsx`, `components/ui/*`, `components/OnboardingChecklist.tsx`.
- `lib/keybindings.ts`, `lib/desktop-sidebar-width.ts`, `lib/status-detector.ts`.
- `hooks/*`, `data/*`, `package.json`.

Regions of `app/page.tsx` you must not edit:

- `:73-220` and `:711-745`: the binding table and its dispatch (contract rule 5).
- `:341-589`: the attach code (pinned by `test/panes-attach-target.test.ts:263-end`).
- `:780-814`: `renderPane` (pinned by `test/pane-ui-wiring.test.ts:31-51`, `:100-106`).

Pinned tests you keep green without editing: `test/pane-ui-wiring.test.ts`, `test/panes-attach-target.test.ts`, `test/a11y-wiring.test.ts`, `test/session-attention.test.ts`, `test/fleet-nav.test.ts`. None of their strings is in a region you edit (checked on `386c4bc`).

Do not run `npm install` or `npm run build` in your worktree (R12).

## What you provide (frozen)

Copied from contract 3.4:

```ts
// lib/session-display-status.ts  (new, pure)
/**
 * The status the shell shows. A finished turn polls as "waiting" until the next input
 * (lib/status-detector.ts:408-410); only a prompt on screen (hasPrompt) means the agent is
 * blocked on the user. So: waiting without hasPrompt becomes idle. Everything else is unchanged.
 * Returns the same object when nothing changed, and reuses every unchanged entry.
 */
export function toDisplayStatuses<
  T extends { status: "idle" | "running" | "waiting" | "error" | "dead"; hasPrompt?: boolean },
>(statuses: Record<string, T>): Record<string, T>;

// components/views/nav-handlers.ts  (new)
export type NavSource = Pick<
  ViewProps,
  | "onOpenAnalytics" | "onOpenDispatch" | "onOpenWorkflows" | "onOpenVerdictInbox"
  | "onOpenFleetBoard" | "onOpenFleetManagement" | "onOpenLiveWall" | "onOpenAgentMonitor"
  | "onOpenActivity" | "onOpenAsk" | "onShowNotes" | "onShowCommands" | "onShowSharing"
  | "onShowShortcuts" | "onShowGuide" | "setShowNotificationSettings" | "setShowQuickSwitcher"
>;
/** The one nav object both views spread into SidebarFooter, SidebarRail and QuickSwitcher.
 *  `after` (phones: close the drawer) runs after every handler. Exactly the 17 keys of 3.1. */
export function buildNavHandlers(source: NavSource, after?: () => void): {
  onShowAnalytics: () => void;      // source.onOpenAnalytics
  onShowDispatch: () => void;       // source.onOpenDispatch
  onShowWorkflows: () => void;      // source.onOpenWorkflows
  onShowVerdictInbox: () => void;   // source.onOpenVerdictInbox
  onShowFleetBoard: () => void;     // source.onOpenFleetBoard
  onShowFleetManagement: () => void;// source.onOpenFleetManagement
  onShowLiveWall: () => void;       // source.onOpenLiveWall
  onShowAgentMonitor: () => void;   // source.onOpenAgentMonitor
  onShowActivity: () => void;       // source.onOpenActivity
  onShowChat: () => void;           // source.onOpenAsk
  onShowNotes: () => void;          // source.onShowNotes
  onShowCommands: () => void;       // source.onShowCommands
  onShowSharing: () => void;        // source.onShowSharing
  onShowNotifications: () => void;  // source.setShowNotificationSettings(true)
  onShowShortcuts: () => void;      // source.onShowShortcuts
  onShowGuide: () => void;          // source.onShowGuide
  onQuickSwitch: () => void;        // source.setShowQuickSwitcher(true)
};
export type NavHandlers = ReturnType<typeof buildNavHandlers>;

// components/views/types.ts: ViewProps loses `copiedSessionId` and `setCopiedSessionId` (:41-42). Nothing is added.

// components/SessionList/SessionList.types.ts: SessionListProps gains (all optional, only to keep the change
// additive; both views always pass onCollapse and onNewSession, and the view tests pin that)
onCollapse?: () => void;
collapseLabel?: string;      // default "Collapse sidebar"; phones pass "Close sidebar"
onNewSession?: () => void;
onQuickSwitch?: () => void;
onOpenAsk?: () => void;
onOpenWorkflows?: () => void;

// components/SessionList/SidebarTop.tsx  (new; rendered by SessionList in place of SessionListHeader)
export interface SidebarTopProps {
  onCollapse?: () => void;
  collapseLabel?: string;
  onNewSession?: () => void;
  onQuickSwitch?: () => void;
  onOpenAsk?: () => void;
  onOpenWorkflows?: () => void;
  onNewProject: () => void;
  onOpenProject: () => void;
  onCloneFromGithub: () => void;
  onKillAll: () => void;
}
export function SidebarTop(props: SidebarTopProps): React.ReactElement;
// Its collapse button carries data-sidebar-toggle (3.6). The New project, Open project, Clone from GitHub
// and Kill all items hang off the New session row, so they need onNewSession; the only two mounts
// (DesktopView.tsx:374, MobileView.tsx:89) always pass it.

// components/views/DesktopView.tsx: the sidebar's collapse button and the rail's Expand button keep focus.
const setSidebarOpenKeepFocus = (open: boolean) => {
  const fromToggle = document.activeElement?.closest("[data-sidebar-toggle]") != null && document.activeElement.matches(":focus-visible"); // keyboard only
  setSidebarOpen(open);
  if (fromToggle) setTimeout(() => document.querySelector<HTMLElement>("[data-sidebar-toggle]")?.focus(), 0);
};
// used as onCollapse={() => setSidebarOpenKeepFocus(false)} and onExpand={() => setSidebarOpenKeepFocus(true)}.
// Ctrl/Cmd+B keeps calling setSidebarOpen directly (focus stays where it is, e.g. in the terminal).
```

Behaviour other streams rely on: after your merge, every status map the shell passes down holds display statuses (D10). Consumers read `status` as it is. None of them needs `hasPrompt` to tell a finished turn from a prompt; `calm.md` says the same for the attention bar.

## What you consume

Seams from contract 3.1 (verbatim):

| Seam                         | Provider                                                                                                                     | Consumer | How both sides compile alone                                                                                                                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FleetBar` props             | calm (unchanged)                                                                                                             | shell    | unchanged                                                                                                                                                                                                                       |
| Nav handler keys             | shell builds one `nav` object; menu's `SidebarFooter`, `SidebarRail`, `QuickSwitcher` accept the same keys as optional props | both     | shell passes `{...nav}` as a JSX spread. TypeScript does not flag extra keys that arrive through a spread, so shell compiles against today's components; menu's new props are optional, so menu compiles against today's views. |
| `NotificationSettings` props | menu (unchanged; `hideTrigger` already exists, `components/NotificationSettings.tsx:39`)                                     | shell    | unchanged                                                                                                                                                                                                                       |

```
onShowAnalytics   onShowDispatch     onShowWorkflows   onShowVerdictInbox
onShowFleetBoard  onShowFleetManagement  onShowLiveWall  onShowAgentMonitor
onShowActivity    onShowChat         onShowNotes       onShowCommands
onShowSharing     onShowNotifications  onShowShortcuts  onShowGuide
onQuickSwitch
```

From contract 3.2 and 3.5 (verbatim):

```ts
// components/FleetBar/FleetBar.tsx  (props unchanged)
interface FleetBarProps {
  sessions: Session[];
  sessionStatuses: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelect: (id: string) => void;
}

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
```

`NAV_HANDLER_KEYS` and `NavHandlerKey` (contract 3.5, stream menu) list the same 17 names. You never import them. The integrator's `test/lean-shell-contract.test.ts` (contract 5.2) fails if `keyof NavHandlers` and `NavHandlerKey` ever differ.

From contract 3.6: the DOM attribute `data-settings-trigger` is set on menu's Settings & tools trigger in both variants. On desktop the notification panel you mount returns focus to it (menu step 8). The DOM attribute `data-sidebar-toggle` is set by you on the sidebar's collapse button and by menu on the rail's Expand button; your `setSidebarOpenKeepFocus` (step 9) moves focus between them.

In your worktree these components are still today's versions, and the spread compiles against all three:

- `SidebarFooter` has 13 optional props, all named like nav keys (`components/SidebarFooter.tsx:14-41`). So `{...nav}` shares keys with it and does not trip TS2559.
- `SidebarRail` has 7 props (`components/SidebarRail.tsx:17-25`).
- `QuickSwitcher` has none of the 17 names (`components/QuickSwitcher.tsx:108-144`).

Helpers:

- `formatChord(chord, isMac)` and `isMacPlatform()` (`lib/keybindings.ts:182-192`, `:152-156`; no imports, so client-safe). In jsdom `isMacPlatform()` is false, which gives `Ctrl+K` and `Ctrl+B`.
- `cn` from `@/lib/utils`.
- `nextAttentionSession` (`lib/session-attention.ts:46-58`), in tests only.
- `DropdownMenu*` from `components/ui/dropdown-menu.tsx`:
  - `DropdownMenuItem` takes `variant="destructive"` (`:62-83`).
  - The content already has `max-h` and `overflow-y-auto` (`:45`).
- `Tooltip*` from `components/ui/tooltip.tsx:8-12`. The app mounts the provider at `components/Providers.tsx:45`.

## Steps

### 1. `lib/session-display-status.ts` (new, pure, no imports)

```ts
export function toDisplayStatuses<
  T extends {
    status: "idle" | "running" | "waiting" | "error" | "dead";
    hasPrompt?: boolean;
  },
>(statuses: Record<string, T>): Record<string, T> {
  let out: Record<string, T> | null = null;
  for (const id of Object.keys(statuses)) {
    const entry = statuses[id];
    if (entry.status === "waiting" && !entry.hasPrompt) {
      if (!out) out = { ...statuses };
      out[id] = { ...entry, status: "idle" };
    }
  }
  return out ?? statuses;
}
```

Put the frozen doc comment above it. Why each part matters:

- The frozen empty map `EMPTY_STATUSES` (`data/statuses/queries.ts:14`) comes back as it is.
- Unchanged entries keep their identity. Consumers read primitives off each entry (`components/Projects/ProjectsSection.tsx:305-341`), so `SessionCard`'s memo is unaffected.
- `hasPrompt` reaches the client from the poll (`app/api/sessions/status/route.ts:384`) and from pushed deltas (`data/statuses/apply-deltas.ts`, which defaults it to false).

### 2. `app/page.tsx`

Five places, nothing else.

1. `:3`: add `useMemo` to the react import.
2. After `:58` add `import { toDisplayStatuses } from "@/lib/session-display-status";`.
3. Replace the status block `:614-619` with:

   ```ts
   // Session statuses. The poll and the notifications (checkStateChanges, inside
   // the hook) keep the raw statuses. The shell gets display statuses: a finished
   // turn reads idle, and only a prompt on screen reads waiting.
   const { sessionStatuses: rawSessionStatuses } = useSessionStatuses({
     sessions,
     activeSessionId: focusedActiveTab?.sessionId,
     checkStateChanges,
   });
   const sessionStatuses = useMemo(
     () => toDisplayStatuses(rawSessionStatuses),
     [rawSessionStatuses]
   );
   ```

   The three lines that read `sessionStatuses` keep their text and now get the display map:
   - `jumpToNextAttention` (`:693`, `:706`), the Ctrl/Cmd+Shift+A chord;
   - `viewProps.sessionStatuses` (`:912`).

   The raw map still drives two things inside `data/statuses/queries.ts`, unchanged:
   - the poll interval (`:35-49`): a finished turn still polls every 5 s;
   - `checkStateChanges` (`:73-86`): the tab badge still counts `waiting && hasPrompt` (`hooks/useNotifications.ts:254-256`), and the in-app notifications still see raw statuses.

   Server push is computed on the server and never sees this client-side map.

4. Delete `const [copiedSessionId, setCopiedSessionId] = useState(false);` (`:272`) and the two `viewProps` lines `copiedSessionId,` and `setCopiedSessionId,` (`:917-918`).
5. `:980`: the comment becomes `{/* Plain-English feature tour (opened from Settings & tools and Ctrl/Cmd+K). */}`.

`:169` still says "the header icons". It is inside the frozen table, so leave it (see contract issues).

### 3. `components/views/types.ts`

Delete `copiedSessionId: boolean;` and `setCopiedSessionId: (copied: boolean) => void;` (`:41-42`). Nothing else changes. `SessionStatus` (`:7-31`, `hasPrompt` at `:14-16`) stays as it is.

### 4. `components/views/nav-handlers.ts` (new)

```ts
import type { ViewProps } from "./types";

// NavSource exactly as frozen.

export function buildNavHandlers(
  source: NavSource,
  after?: () => void
): { /* the 17 members as frozen */ } {
  const run = (action: () => void) => () => {
    action();
    after?.();
  };
  return {
    onShowAnalytics: run(source.onOpenAnalytics),
    onShowDispatch: run(source.onOpenDispatch),
    onShowWorkflows: run(source.onOpenWorkflows),
    onShowVerdictInbox: run(source.onOpenVerdictInbox),
    onShowFleetBoard: run(source.onOpenFleetBoard),
    onShowFleetManagement: run(source.onOpenFleetManagement),
    onShowLiveWall: run(source.onOpenLiveWall),
    onShowAgentMonitor: run(source.onOpenAgentMonitor),
    onShowActivity: run(source.onOpenActivity),
    onShowChat: run(source.onOpenAsk),
    onShowNotes: run(source.onShowNotes),
    onShowCommands: run(source.onShowCommands),
    onShowSharing: run(source.onShowSharing),
    onShowNotifications: run(() => source.setShowNotificationSettings(true)),
    onShowShortcuts: run(source.onShowShortcuts),
    onShowGuide: run(source.onShowGuide),
    onQuickSwitch: run(() => source.setShowQuickSwitcher(true)),
  };
}
export type NavHandlers = ReturnType<typeof buildNavHandlers>;
```

Write the explicit return type as frozen, so a missing or extra key is a compile error. The action runs first and `after` second, the same order as today's phone wrappers (`components/views/MobileView.tsx:100-153`). The module has a type-only import, so a node test can load it.

### 5. `components/SessionList/SessionList.types.ts`

Append the six optional props to `SessionListProps` (`:15-31`), exactly as frozen, each with a one-line doc comment:

- `onCollapse`: collapse the desktop sidebar, or close the phone drawer;
- `collapseLabel`: the collapse button's name;
- `onNewSession`: open the New Session dialog;
- `onQuickSwitch`: open the Ctrl/Cmd+K palette;
- `onOpenAsk`: open Ask Stoa;
- `onOpenWorkflows`: open Workflows.

The narrow `SessionStatus` (`:1-13`) stays.

### 6. `components/SessionList/SidebarTop.tsx` (new)

`"use client"`. Imports:

- lucide: `FolderOpen`, `FolderPlus`, `GitBranch`, `MoreHorizontal`, `PanelLeftClose`, `Plus`, `Search`, `Sparkles`, `Trash2`, `Workflow`, `type LucideIcon`. `Sparkles` and `Workflow` are the icons `fleet-nav` uses for ask-stoa and workflows. Import them directly; `fleet-nav` is a component module.
- `DropdownMenu`, `DropdownMenuContent`, `DropdownMenuItem`, `DropdownMenuSeparator`, `DropdownMenuTrigger` from `@/components/ui/dropdown-menu`.
- `Tooltip`, `TooltipContent`, `TooltipTrigger` from `@/components/ui/tooltip`.
- `formatChord`, `isMacPlatform` from `@/lib/keybindings`.
- `useRef` from react.

Use plain `<button type="button">` everywhere. Do not use `components/ui/button`, whose svg size rule would override the icon sizes (contract section 2), and do not use `components/a/*`.

```tsx
// R-ACTION (contract 2.2): one row, 32 px on desktop, 44 px on phones.
const ROW =
  "text-foreground hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8";

function ActionRow({ icon: Icon, label, hint, onClick }: { icon: LucideIcon; label: string; hint?: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <Icon className="text-muted-foreground h-4 w-4 shrink-0" />
      {label}
      {hint && (
        <span aria-hidden="true" className="text-muted-foreground ml-auto hidden text-xs md:inline">
          {hint}
        </span>
      )}
    </button>
  );
}

export function SidebarTop({ onCollapse, collapseLabel = "Collapse sidebar", onNewSession, onQuickSwitch, onOpenAsk, onOpenWorkflows, onNewProject, onOpenProject, onCloneFromGithub, onKillAll }: SidebarTopProps) {
  // R-DEFER: an item only records its action. It runs once the menu has closed,
  // so Radix's late focus return to the trigger cannot pull focus out of the
  // dialog the action opens.
  const pending = useRef<(() => void) | null>(null);
  const defer = (fn: () => void) => () => {
    pending.current = fn;
  };
  // The views render only after hydration, so reading the platform here is safe.
  const isMac = isMacPlatform();
  return (
    <div className="shrink-0">
      {/* R-HEADER */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b pr-1.5 pl-3.5">
        <span className="text-[15px] font-bold tracking-[-0.01em]">Stoa</span>
        {onCollapse && (/* Tooltip > TooltipTrigger asChild > collapse button, see below */)}
      </div>
      {/* R-ACTION-BLOCK */}
      <div className="flex flex-col gap-px px-1.5 py-1.5">
        {onNewSession && (
          <div className="group relative">
            <ActionRow icon={Plus} label="New session" onClick={onNewSession} />
            {/* "Projects and sessions" menu, see below */}
          </div>
        )}
        {onQuickSwitch && <ActionRow icon={Search} label="Search" hint={formatChord("mod+k", isMac)} onClick={onQuickSwitch} />}
        {onOpenAsk && <ActionRow icon={Sparkles} label="Ask Stoa" onClick={onOpenAsk} />}
        {onOpenWorkflows && <ActionRow icon={Workflow} label="Workflows" onClick={onOpenWorkflows} />}
      </div>
    </div>
  );
}
```

`isMacPlatform()` at render is safe because `app/page.tsx:965-973` renders the views only once hydrated. Neither server markup nor a hydration mismatch is possible.

Collapse button. It uses R-ICON in its touch-safe variant (44 px on phones, 28 px on desktop) and replaces the header's hard-coded `⌘B` (`DesktopView.tsx:448`):

```tsx
<Tooltip>
  <TooltipTrigger asChild>
    <button
      type="button"
      aria-label={collapseLabel}
      onClick={onCollapse}
      data-sidebar-toggle=""
      className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50 md:h-7 md:w-7"
    >
      <PanelLeftClose className="h-4 w-4" />
    </button>
  </TooltipTrigger>
  <TooltipContent side="bottom">
    <p>{collapseLabel}</p>
    <p className="text-muted-foreground text-xs">
      {formatChord("mod+b", isMac)}
    </p>
  </TooltipContent>
</Tooltip>
```

"Projects and sessions" menu (R-PANE-MENU with R-DEFER). Its trigger is R-ROW-ACTION plus absolute positioning. The trigger is a sibling of the row button, never inside it:

```tsx
<DropdownMenu modal={false}>
  <DropdownMenuTrigger asChild>
    <button
      type="button"
      aria-label="Projects and sessions"
      className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 absolute top-1/2 right-1 inline-flex h-11 w-11 shrink-0 -translate-y-1/2 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100"
    >
      <MoreHorizontal className="h-3.5 w-3.5" />
    </button>
  </DropdownMenuTrigger>
  <DropdownMenuContent
    align="end"
    className="w-56 rounded-lg"
    onCloseAutoFocus={() => {
      const fn = pending.current;
      pending.current = null;
      fn?.(); // runs just before Radix focuses the trigger. Do NOT call preventDefault.
    }}
  >
    <DropdownMenuItem
      className="min-h-11 md:min-h-7 md:py-1"
      onSelect={defer(onNewProject)}
    >
      <FolderPlus className="h-4 w-4" />
      New project
    </DropdownMenuItem>
    <DropdownMenuItem
      className="min-h-11 md:min-h-7 md:py-1"
      onSelect={defer(onOpenProject)}
    >
      <FolderOpen className="h-4 w-4" />
      Open project
    </DropdownMenuItem>
    <DropdownMenuItem
      className="min-h-11 md:min-h-7 md:py-1"
      onSelect={defer(onCloneFromGithub)}
    >
      <GitBranch className="h-4 w-4" />
      Clone from GitHub
    </DropdownMenuItem>
    <DropdownMenuSeparator />
    <DropdownMenuItem
      variant="destructive"
      className="min-h-11 md:min-h-7 md:py-1"
      onSelect={defer(onKillAll)}
    >
      <Trash2 className="h-4 w-4" />
      Kill all sessions
    </DropdownMenuItem>
  </DropdownMenuContent>
</DropdownMenu>
```

Why R-DEFER here:

- New project and Clone open the Radix `Dialog` in `NewProjectDialog` (`components/Projects/NewProjectDialog.tsx:70`).
- Open project mounts the Radix `Dialog` in `FolderPicker` (`components/FolderPicker.tsx:75`).
- Kill all shows the inline `KillAllConfirm`, and focus simply returns to the trigger.

Checked in `node_modules`:

- The consumer's `onCloseAutoFocus` runs first; then Radix focuses the trigger unless the user clicked outside (`@radix-ui/react-dropdown-menu/dist/index.mjs:104-122`).
- The non-modal menu uses the same `FocusScope` `onUnmountAutoFocus` path as the modal one (`@radix-ui/react-menu/dist/index.mjs:137-138`, `:157-158`, `:262`), so `modal={false}` changes nothing here.
- Escape or a click outside leaves `pending` empty, so nothing runs.

None of these four items closes the phone drawer, as today. The confirm box renders inside the drawer (`components/SessionList/index.tsx:189-194`, inside `components/mobile/SwipeSidebar.tsx:121-130`). The two dialogs portal above it, and when they close the user is back where they started.

### 7. `components/SessionList/index.tsx`

1. `:12`: `import { SessionListHeader } from "./SessionListHeader";` becomes `import { SidebarTop } from "./SidebarTop";`.
2. `:3`: drop `useCallback`. It is only used by the handler you delete; `useMemo` stays in use at `:126`, `:133`, `:149`.
3. Delete the `countNeedsAttention, nextAttentionSessionId` import (`:32-35`). The count now lives only in the attention bar (D11), and the jump only in Ctrl/Cmd+Shift+A.
4. Destructure the six new props after `onCreateDevServer` (`:47-56`).
5. Delete `attentionCount` and `handleJumpToAttention` with their comment (`:78-91`).
6. Replace `{/* Header */}` and `<SessionListHeader ... />` (`:172-186`) with:
   ```tsx
   {
     /* Sidebar top: wordmark, collapse, pinned actions, projects menu */
   }
   <SidebarTop
     onCollapse={onCollapse}
     collapseLabel={collapseLabel}
     onNewSession={onNewSession}
     onQuickSwitch={onQuickSwitch}
     onOpenAsk={onOpenAsk}
     onOpenWorkflows={onOpenWorkflows}
     onNewProject={() => {
       setNewProjectMode("new");
       setShowNewProjectDialog(true);
     }}
     onOpenProject={() => setShowFolderPicker(true)}
     onCloneFromGithub={() => {
       setNewProjectMode("clone");
       setShowNewProjectDialog(true);
     }}
     onKillAll={() => setShowKillAllConfirm(true)}
   />;
   ```
   The four project bodies are today's (`:174-183`).
7. Summarizing banner (`:202-208`), colour only. It is transient, but blue there says nothing about state (rule 4; tokens map item 6):
   - `:204`: `bg-primary/10` becomes `bg-muted`;
   - `:205`: `text-primary` on `Loader2` becomes `text-muted-foreground`;
   - `:206`: `text-primary` on the span becomes `text-muted-foreground`.
8. Leave everything else as it is: the `KillAllConfirm` mount (`:189-194`), the `SelectionToolbar` mount (`:197-200`), the pull to refresh (`:99-108`, `:219-241`), skeleton, error, empty state (`:266-284`), and the `ProjectsSection` and `GroupSection` props (`:287-343`; stream tree relies on today's props). The dialogs (`:356-399`) stay too.

### 7b. `SelectionToolbar.tsx` and `KillAllConfirm.tsx`: one class swap each

The plan names the "blue selection tint" as a problem and promises a neutral grey selection; rule 4 bans `primary` and raw palette classes. Change only these literals (`test/selection-toolbar-keys.test.tsx` pins no class):

- `components/SessionList/SelectionToolbar.tsx:93`: `bg-primary/10 border-primary/20 flex items-center gap-2 border-b px-3 py-2` becomes `bg-sidebar-accent flex items-center gap-2 border-b px-3 py-2`.
- `components/SessionList/KillAllConfirm.tsx:29`: `mx-4 mb-3 rounded-lg border border-red-500/20 bg-red-500/10 p-3` becomes `border-destructive/30 bg-destructive/10 mx-4 mb-3 rounded-lg border p-3`.
- `components/SessionList/KillAllConfirm.tsx:30`: `mb-2 text-sm text-red-400` becomes `text-destructive mb-2 text-sm`.

The `destructive` utilities exist today (`app/globals.css:51`). Add no test for these three literals; acceptance 6 covers them.

### 8. Delete two files

- `components/SessionList/SessionListHeader.tsx`. Its only importer is `components/SessionList/index.tsx:12`.
- `components/CostIndicator.tsx`. Its only importer is `components/SessionList/SessionListHeader.tsx:17`.
  - The cost poll stays alive through `components/ContextMeter.tsx:25` and stream menu's Spend item.
  - The mentions in comments at `components/ContextMeter.tsx:20,22` are not yours. Leave them.

`git grep -n "SessionListHeader\|CostIndicator" -- components app lib hooks test` then shows only those two comment lines and `components/nav/fleet-nav.tsx:162` (a comment; no-touch).

### 9. `components/views/DesktopView.tsx`

1. Imports:
   - Delete `Button` (`:18`), the lucide block (`:19-26`), the tooltip import (`:30-34`), the dropdown-menu import (`:35-40`), the fleet-nav import (`:41-45`) and `useAttentionCount` (`:47`).
   - Add `import { cn } from "@/lib/utils";` and `import { buildNavHandlers } from "./nav-handlers";`.
2. Props: delete `copiedSessionId,` and `setCopiedSessionId,` (`:80-81`). Every other destructured name stays in use.
3. Delete `copyTimeoutRef` (`:125`) and its clean-up (`:168-170`). The unmount effect keeps `resizeCleanupRef.current?.();` (`:171`).
4. Replace the `attentionCount` block (`:233-236`) with:

   ```ts
   // One nav object for the footer, the rail and the palette. Rebuilt each
   // render; none of it reaches SessionCard, so its identity does not matter.
   const nav = buildNavHandlers({
     onOpenAnalytics,
     onOpenDispatch,
     onOpenWorkflows,
     onOpenVerdictInbox,
     onOpenFleetBoard,
     onOpenFleetManagement,
     onOpenLiveWall,
     onOpenAgentMonitor,
     onOpenActivity,
     onOpenAsk,
     onShowNotes,
     onShowCommands,
     onShowSharing,
     onShowShortcuts,
     onShowGuide,
     setShowNotificationSettings,
     setShowQuickSwitcher,
   });
   ```

   Desktop has no `after`. Prettier will put one member per line.

   Directly below, the focus keeper for the two sidebar toggles (contract 3.4, 3.6). The collapse button (yours, in `SidebarTop`) and the rail's Expand button (stream menu) both carry `data-sidebar-toggle`; each unmounts when used, which would drop keyboard focus to `<body>`:

   ```ts
   // Collapsing or expanding with the button unmounts that button. If focus was on it,
   // move focus to the other toggle once React has rendered. Ctrl/Cmd+B does not come here.
   const setSidebarOpenKeepFocus = (open: boolean) => {
     const fromToggle =
       document.activeElement?.closest("[data-sidebar-toggle]") != null &&
       document.activeElement.matches(":focus-visible"); // keyboard only
     setSidebarOpen(open);
     if (fromToggle)
       setTimeout(
         () =>
           document
             .querySelector<HTMLElement>("[data-sidebar-toggle]")
             ?.focus(),
         0
       );
   };
   ```

   Before menu merges the rail's Expand button has no attribute, so expanding finds nothing to focus and leaves focus alone; that is fine.

5. Sidebar container (`:360-365`). D5 removes the tint and the shadow:
   ```tsx
   className={cn(
     "bg-background flex-shrink-0 overflow-hidden",
     // Open, the resize handle draws the 1 px edge; collapsed, the container does.
     !sidebarOpen && "border-r",
     !isResizingSidebar && sidebarWidthReady && "transition-[width] duration-200"
   )}
   ```
   The `style` (`:366-368`) and the comment at `:357-359` stay.
6. Open branch:
   - `SessionList` (`:374-383`) keeps its eight attributes and gains five:
     ```tsx
     onCollapse={() => setSidebarOpenKeepFocus(false)}
     onNewSession={() => setShowNewSessionDialog(true)}
     onQuickSwitch={nav.onQuickSwitch}
     onOpenAsk={nav.onShowChat}
     onOpenWorkflows={nav.onShowWorkflows}
     ```
     No `collapseLabel`: the default "Collapse sidebar" is the desktop name.
   - `<SidebarFooter ... />` (`:386-392`) becomes `<SidebarFooter {...nav} />`.
7. Collapsed branch: `SidebarRail` (`:395-403`) keeps its seven attributes, except that `onExpand` (`:401`) becomes `onExpand={() => setSidebarOpenKeepFocus(true)}`, and gains `{...nav}` as the last attribute.
8. The resize separator (`:407-422`) does not change: role, aria, `tabIndex`, handlers, `w-2` and classes. Tokens map item 50 says it stays. Per tokens map note 8 and desktop-shell map R5 (`lib/desktop-sidebar-width.ts` itself not re-read), `SIDEBAR_RESIZE_HANDLE_WIDTH` mirrors its width in the max-width maths that the resize tests pin.
9. Delete `{/* Header */}` and the whole `<header>...</header>` (`:426-701`). The main column (`:425`) then holds only `FleetBar`, the onboarding checklist and `PaneLayout`.
10. The `FleetBar` comment (`:703-704`) becomes `{/* Attention bar (#15): shows only while a session other than the one in view needs you; it hides itself otherwise. Reads the same display statuses as the sidebar. */}`. The mount (`:705-710`) does not change.
11. Dialogs (`:728`). Directly after `{/* Dialogs */}`, before `NewSessionDialog`, mount the panel the header's bell used to own, with the same props as `:681-695` plus `hideTrigger`:
    ```tsx
    {
      /* Notification settings, opened from Settings & tools and Ctrl/Cmd+K. Always
        mounted, even closed: its push hook re-checks the subscription on mount and
        whenever the app regains focus. */
    }
    <NotificationSettings
      hideTrigger
      open={showNotificationSettings}
      onOpenChange={setShowNotificationSettings}
      settings={notificationSettings}
      permissionGranted={permissionGranted}
      waitingSessions={sessions
        .filter((s) => sessionStatuses[s.id]?.status === "waiting")
        .map((s) => ({ id: s.id, name: s.name }))}
      onUpdateSettings={updateSettings}
      onRequestPermission={requestPermission}
      onSelectSession={(id) => {
        const session = sessions.find((s) => s.id === id);
        if (session) attachToSession(session);
      }}
    />;
    ```
    Why the panel must stay mounted: `useWebPush()` runs at `components/NotificationSettings.tsx:54`, before the `hideTrigger && !open` early return (`:289-290`), and it self-heals the subscription (`hooks/useWebPush.ts:40-49`). The header instance did the same job by always being mounted. Stream menu anchors the hidden branch bottom-left on desktop and returns focus to `[data-settings-trigger]` (menu step 8).
12. `QuickSwitcher` (`:738-770`) keeps every attribute and gains `{...nav}` as the last one.

### 10. `components/views/MobileView.tsx`

1. `import { buildNavHandlers } from "./nav-handlers";`.
2. After `handleSelect` (`:66-73`):
   ```ts
   // Phones: every destination also closes the drawer, as the old footer did.
   const nav = buildNavHandlers(
     {
       onOpenAnalytics,
       onOpenDispatch,
       onOpenWorkflows,
       onOpenVerdictInbox,
       onOpenFleetBoard,
       onOpenFleetManagement,
       onOpenLiveWall,
       onOpenAgentMonitor,
       onOpenActivity,
       onOpenAsk,
       onShowNotes,
       onShowCommands,
       onShowSharing,
       onShowShortcuts,
       onShowGuide,
       setShowNotificationSettings,
       setShowQuickSwitcher,
     },
     () => setSidebarOpen(false)
   );
   ```
   All 17 source names are already destructured (`:30-52`).
3. `SessionList` (`:89-97`) keeps its seven attributes and gains:
   ```tsx
   onCollapse={() => setSidebarOpen(false)}
   collapseLabel="Close sidebar"
   onNewSession={() => {
     setShowNewSessionDialog(true);
     setSidebarOpen(false);
   }}
   onQuickSwitch={nav.onQuickSwitch}
   onOpenAsk={nav.onShowChat}
   onOpenWorkflows={nav.onShowWorkflows}
   ```
   `SwipeSidebar` has no close button of its own (`components/mobile/SwipeSidebar.tsx:109-135`), so "Close sidebar" is the drawer's first visible close control.
4. The hand-written footer wrappers (`:100-153`) become `<SidebarFooter {...nav} />`.
5. The `FleetBar` comment (`:157-158`) becomes `{/* Attention bar (#15): shows only while another session needs you. A single 44 px row, so it costs little terminal height. */}`. The mount does not change.
6. The notification comment (`:182-184`) becomes `{/* Notification settings: opened from Settings & tools and the Search palette. hideTrigger presents the controls as a bottom sheet; there is no bell. */}`. The mount (`:185-200`) does not change.
7. `QuickSwitcher` (`:210-242`) keeps every attribute and gains `{...nav}` as the last one.

## Must keep

Contract 6.1. Every header control (`DesktopView.tsx:427-701`) has a home:

| Today (line on `386c4bc`)                                 | New home                                                                                                                                                            | Who                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Collapse / expand (`:429-450`, hard-coded `⌘B` at `:448`) | SidebarTop collapse with `formatChord("mod+b")`; rail Expand; Ctrl/Cmd+B (`app/page.tsx:103-104`, `:716`, untouched)                                                | shell, menu        |
| Session name (`:452-459`)                                 | Active tab label                                                                                                                                                    | pane               |
| tmux name, Copy session ID (`:460-515`)                   | Pane More > Session                                                                                                                                                 | pane               |
| Eight fleet icons and the narrow More menu (`:530-643`)   | Settings & tools > Fleet; Ctrl/Cmd+K; chords untouched                                                                                                              | menu               |
| Review badges (`:545-550`, `:595-635`)                    | A dot on the Settings & tools row (the number is in its accessible name); the number beside Verdict Inbox and Fleet Board in the open menu (D13)                    | menu               |
| Workflows, Ask Stoa (`:647-658`)                          | SidebarTop rows; rail; menu; palette; chords                                                                                                                        | shell, menu        |
| Notes, Commands, Guide (`:659-675`)                       | Menu and palette, through `nav`                                                                                                                                     | menu (shell wires) |
| Quick switch (`:676-680`)                                 | SidebarTop Search row; rail Search; Ctrl/Cmd+K                                                                                                                      | shell, menu        |
| Bell with waiting count (`:681-695`)                      | Menu > Notifications opens the panel that shell mounts with `hideTrigger`. The count is the attention bar's. The "Waiting for input" list stays (display statuses). | menu, shell, calm  |
| New Session (`:696-699`)                                  | New session row; rail New session (today); palette "New Session" (today)                                                                                            | shell              |

Contract 6.2, the rows that are yours:

| Today                                                                         | New home                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Bot trio logo (`SessionListHeader.tsx:41-69`)                                 | Wordmark "Stoa"                                                                             |
| Attention pill and jump (`SessionListHeader.tsx:70-92`)                       | Attention bar (calm); Ctrl/Cmd+Shift+A (`app/page.tsx:94-95`, `:715`, untouched)            |
| Cost badge (`SessionListHeader.tsx:93`, `CostIndicator.tsx`)                  | Settings & tools > Spend, which opens Insight; the breakdown is on its Cost tab (menu; D14) |
| New Project, Open Project, Clone from GitHub (`SessionListHeader.tsx:96-106`) | "Projects and sessions" menu on the New session row                                         |
| Kill all sessions (`SessionListHeader.tsx:107-116`)                           | Same menu, last item, destructive                                                           |
| Pull to refresh, resize, collapse, width persistence                          | Unchanged (`SessionList/index.tsx:99-108`; `DesktopView.tsx:59-70`, `:166-353`, `:407-422`) |

Behaviour that must not change:

- **Resize.**
  - Storage key `stoa:desktop-sidebar-width` and the clamping maths.
  - Keyboard resize, and drag clean-up on pointerup, mouseup, blur and collapse (`DesktopView.tsx:214-216`, `:238-353`).
- **Stable handlers.** `handleSelect` and `handleOpenInTab` (`:218-231`) still feed `SessionList`, the rail and `FleetBar`. `nav` never reaches `SessionCard`.
- **Mounts and props.**
  - `FleetBar` mount and props on both layouts.
  - The onboarding checklist and `PaneLayout`.
  - Every explicit `QuickSwitcher` prop, including `sessionStatuses` passed through by identity (`test/mobile-view-wiring.test.tsx:106-112`).
- **Phone drawer.**
  - Selecting a session closes the drawer (`MobileView.tsx:66-73`); every one of the 17 destinations closes it too.
  - The four project actions do not close it.
- **Page.**
  - The hydration gate (`app/page.tsx:965-973`).
  - The root dialogs (`:975-984`); they keep today's focus behaviour (contract 2.3).
  - Every chord.
- **Notifications.** They keep the raw statuses (step 2).

## Tests

None of the tests can use jest-dom; it is not installed. Assert with `getAttribute`, `className`, `textContent`, `document.activeElement` and `queryBy*(...) === null`. Component tests start with `// @vitest-environment jsdom` and use `afterEach(cleanup)` (rule 7).

### `test/session-display-status.test.ts` (node)

- **"a finished turn shows as idle".** Input `{ a: { status: "waiting" } }` gives `out.a.status === "idle"`.
- **"hasPrompt false is a finished turn too".**
- **"a prompt on screen stays waiting and nothing is copied".** For `{ a: { status: "waiting", hasPrompt: true } }`, the result `toBe` the input and `out.a` `toBe` `input.a`.
- **"running, error, idle and dead pass through".** The same map comes back, and every entry is the same reference.
- **"reuses every unchanged entry".** Input `{ a: waiting without prompt, b: running, c: waiting with prompt, d: error }`:
  - `out` is not `input`;
  - `out.b`, `out.c` and `out.d` are `toBe` the input entries;
  - `out.a` is a new object.
- **"keeps every other field of a mapped entry".** `{ sessionName: "s", status: "waiting", hasPrompt: false, lastLine: "Done.", verifyStatus: "pass" }` maps to `toEqual({ ...entry, status: "idle" })`.
- **"never mutates its input".** Freeze the map and each entry with `Object.freeze`. The call does not throw, and `input.a.status` is still `"waiting"`.
- **"the frozen empty map comes back as is".** `const empty = Object.freeze({})` gives `toBe(empty)`.
- **"waiting means what the tab badge counts".** Cases: each of the five statuses, plus waiting with `hasPrompt` true, false and undefined. `out.x.status === "waiting"` equals `raw.status === "waiting" && raw.hasPrompt === true`, the predicate of `hooks/useNotifications.ts:256`.
- **"the next-attention jump skips a finished turn".** For `raw = { a: waiting without prompt, b: waiting with prompt, c: error, d: running }`, `nextAttentionSession(["a", "b", "c", "d"], current, toDisplayStatuses(raw))` gives:
  - `"b"` from `undefined`;
  - `"c"` from `"b"`;
  - `"b"` from `"c"`.

### `test/nav-handlers.test.ts` (node)

Type out `NAV_SOURCE`, the 17 pairs of handler key and source member, as frozen (`onShowChat: "onOpenAsk"`, `onShowNotifications: "setShowNotificationSettings"`, `onQuickSwitch: "setShowQuickSwitcher"`, and so on). Write a `source()` factory that returns all 17 members as `vi.fn()`. Do not import `components/nav/settings-menu` (stream menu; contract 5.2 compares the two lists).

- **"builds exactly the 17 nav keys".**
  - `Object.keys(buildNavHandlers(source())).sort()` equals `Object.keys(NAV_SOURCE).sort()`.
  - Add a compile-time check: `const exact: Same<keyof NavHandlers, keyof typeof NAV_SOURCE> = true;`, where `Same` is defined as in contract 5.2.
- **"each handler runs only its own source member".** For every key, with a fresh `source()`: call the handler, then check that the paired member was called once and every other member not at all.
- **"Notifications and Search open their panels".** `setShowNotificationSettings` and `setShowQuickSwitcher` are called with `true`.
- **"after runs once, after the action".** For every key, with a fresh source and `after = vi.fn()`:
  - `after` is called once;
  - the member's `mock.invocationCallOrder[0]` is lower than `after`'s.
- **"without after nothing else runs".** Call every handler: each member is called exactly once, and nothing throws.

### `test/sidebar-top.test.tsx` (jsdom)

Setup:

- `ResizeObserver` stub in `beforeAll` (copy `test/mobile-tab-bar.test.tsx:16-26`).
- `renderTop(overrides)` renders `<TooltipProvider><SidebarTop {...props} /></TooltipProvider>`. The nine handler props are `vi.fn()` unless overridden; `collapseLabel` is left unset.
- Open the menu with `fireEvent.keyDown(trigger, { key: "Enter" })`, read items with `screen.getAllByRole("menuitem")`, choose with `fireEvent.click`. Clear mocks between iterations.

Cases:

- **"a 44 px header with the wordmark".** `getByText("Stoa")` exists; its parent has `h-11` and `border-b`.
- **"collapse: named, touch-sized, calls onCollapse".** The button named `Collapse sidebar`:
  - has `h-11`, `w-11`, `md:h-7`, `md:w-7`;
  - has the attribute `data-sidebar-toggle` (contract 3.6);
  - one click calls `onCollapse` once.
- **"no collapse button without onCollapse".**
- **"collapseLabel names it".** `collapseLabel: "Close sidebar"` gives a button with that name.
- **"four rows in this order, one fixed height".**
  - The buttons named `New session`, `Search`, `Ask Stoa` and `Workflows` follow each other in that order (`compareDocumentPosition`).
  - Each has `h-11` and `md:h-8`.
- **"each row calls only its handler".**
- **"a row without a handler is not rendered".** Override `onCollapse`, `onNewSession`, `onOpenAsk` and `onOpenWorkflows` with `undefined`, so only `onQuickSwitch` and the four project props remain:
  - only `Search` is rendered;
  - there is no button named `Projects and sessions`.
- **"Search shows the shortcut hint outside its name".** The button's accessible name is exactly `Search`. Its `aria-hidden="true"` span:
  - has the text `formatChord("mod+k", isMacPlatform())`;
  - has `hidden` and `md:inline`.
- **"the projects menu lists four actions".** After Enter on `Projects and sessions`:
  - item texts are `["New project", "Open project", "Clone from GitHub", "Kill all sessions"]`;
  - the last has `data-variant="destructive"`;
  - a `separator` is inside the menu;
  - every item has `min-h-11` and `md:min-h-7`.
- **"each action runs after the menu closes, and only its own".** For each of the four: open, click, `await waitFor(() => expect(fn).toHaveBeenCalledTimes(1))`. The other three are not called, and `queryByRole("menu")` is null.
- **"Escape runs nothing and gives focus back to the trigger".**
  - Open, then `fireEvent.keyDown(menu, { key: "Escape" })`.
  - `await waitFor(() => expect(document.activeElement).toBe(trigger))`.
  - No project callback was called.
- **"the trigger is revealed without moving the row".**
  - The trigger has `absolute`, `md:opacity-0`, `md:group-hover:opacity-100`, `md:group-has-[:focus-visible]:opacity-100`, `md:focus-visible:opacity-100`, `md:data-[state=open]:opacity-100` and `md:pointer-coarse:opacity-100`.
  - Its parent has `group` and `relative`.
- **"calm at rest".** With the menu closed, `container.innerHTML` contains none of: `primary`, `amber-`, `yellow-`, `blue-`, `green-`, `emerald-`, `violet-`, `red-`, `rose-`, `shadow-`, `bg-sidebar-background`, `animate-`.

### `test/desktop-view-sidebar-resize.test.tsx` (edit)

Mocks:

- Add the `vi.hoisted` capture helper of `test/mobile-view-wiring.test.tsx:9-16`.
- Mock `@/components/SessionList`, `@/components/NotificationSettings`, `@/components/SidebarFooter`, `@/components/SidebarRail` and `@/components/QuickSwitcher` with `capture(<name>)`.
- Delete the mocks of `@/data/verdict-inbox/useAttentionCount` (`:45-47`), `@/components/nav/fleet-nav` (`:51-62`), `@/components/ui/tooltip` (`:63-73`) and `@/components/ui/dropdown-menu` (`:74-85`): DesktopView no longer imports them. Drop `ReactNode` from the react import if it is now unused.
- Keep the other mocks.

Fixture (`:89-139`):

- Delete `copiedSessionId` and `setCopiedSessionId` (`:98-99`).
- Give `viewProps` an `overrides: Partial<ViewProps> = {}` parameter, spread last, as `test/mobile-view-wiring.test.tsx:52-103` does.

The four resize tests (`:175-291`) keep every assertion byte for byte.

Add `describe("DesktopView shell", ...)`. Its `afterEach` runs `cleanup()` and deletes every key of `captured`. Type out the same 17-pair `NAV_SOURCE` table. Cases:

- **"renders no global header".** `container.querySelector("header")` is null, and `screen.queryByRole("button", { name: /new session/i })` is null.
- **"gives the footer exactly the 17 nav keys, each wired to its action".**
  - `Object.keys(captured.SidebarFooter).sort()` equals the 17 keys, sorted.
  - For each key: `vi.clearAllMocks()`, call the handler, check that the paired member was called once (with `true` for the two setters) and that `setSidebarOpen` was not called.
- **"the palette gets the same nav object".**
  - For each key, `captured.QuickSwitcher[key]` is `toBe(captured.SidebarFooter[key])`.
  - `captured.QuickSwitcher.onOpenInsight` is `props.onOpenAnalytics`.
  - `captured.QuickSwitcher.sessionStatuses` is `props.sessionStatuses`.
- **"gives the rail the same keys when collapsed".** With `sidebarOpen: false`:
  - `captured.SidebarFooter` is undefined;
  - all 17 keys on `captured.SidebarRail` are functions;
  - `onExpand()` calls `setSidebarOpen(true)`, and `onNewSession()` calls `setShowNewSessionDialog(true)`;
  - `queryByRole("separator")` is null.
- **"the sidebar top gets its actions".** On `captured.SessionList`:
  - `collapseLabel` is undefined;
  - `onCollapse()` calls `setSidebarOpen(false)`;
  - `onNewSession()` calls `setShowNewSessionDialog(true)`;
  - `onQuickSwitch()` calls `setShowQuickSwitcher(true)`;
  - `onOpenAsk()` calls `onOpenAsk`, and `onOpenWorkflows()` calls `onOpenWorkflows`;
  - `onOpenInTab` is still a function.
- **"mounts notifications without a trigger, with the needs-you list".** Sessions `s1 "one"` and `s2 "two"`, cast as `ViewProps["sessions"]`, with statuses `{ s1: waiting, s2: idle }`. On `captured.NotificationSettings`:
  - `hideTrigger === true` and `open === false`;
  - `onOpenChange` is `props.setShowNotificationSettings`;
  - `waitingSessions` `toEqual([{ id: "s1", name: "one" }])`;
  - `onSelectSession("s1")` calls `attachToSession` with the first session;
  - with `showNotificationSettings: true`, `open` is true.
- **"the sidebar toggles keep keyboard focus".** The child components are mocked, so stand in for the real buttons by hand:
  - append a `<button data-sidebar-toggle>` to `document.body`, focus it, call `captured.SessionList.onCollapse()`; `setSidebarOpen` was called with `false`; remove that button, append a second `<button data-sidebar-toggle>`, then `await waitFor(() => expect(document.activeElement).toBe(second))`;
  - the same with `sidebarOpen: false` and `captured.SidebarRail.onExpand()` (`setSidebarOpen(true)`);
  - negative: focus a plain `<button>` with no attribute, call `onCollapse()`, append a `<button data-sidebar-toggle>`; after `await new Promise((r) => setTimeout(r, 0))` the active element is still the plain button.
  - Remove the appended buttons in `afterEach`.
- **"the sidebar surface is calm".** Read `container.firstElementChild!.firstElementChild!` (the sidebar container).
  - Its class has `bg-background`, and no `shadow-` or `bg-sidebar-background`.
  - No `border-r` while open; `border-r` when rendered collapsed.

### `test/mobile-view-wiring.test.tsx` (edit)

- Fixture: delete `copiedSessionId` and `setCopiedSessionId` (`:61-62`).
- `:18`: `vi.mock("@/components/SessionList", () => ({ SessionList: capture("SessionList") }));`.
- Keep both existing tests unchanged (`:106-120`).
- Add **"every footer handler runs its action and closes the drawer"**. Use a typed 17-pair table and render once. For each key:
  - `vi.clearAllMocks()`, call `captured.SidebarFooter[key]`;
  - the paired member was called once (`true` for the two setters);
  - `setSidebarOpen` was called once, with `false`;
  - `captured.QuickSwitcher[key]` is `toBe(captured.SidebarFooter[key])`.
- Add **"the sidebar top closes the drawer"**:
  - `collapseLabel` is `"Close sidebar"`;
  - `onCollapse()` calls `setSidebarOpen(false)`;
  - `onNewSession()` calls `setShowNewSessionDialog(true)`, then `setSidebarOpen(false)`;
  - `onQuickSwitch()`, `onOpenAsk()` and `onOpenWorkflows()` each run their action and `setSidebarOpen(false)`.

## Acceptance

1. **Type-check and tests.**
   - `tsc --noEmit` exits 0 in your worktree. Run the binaries by absolute path; no install and no build (R12).
   - The three new test files and the two edited view tests pass. The four resize tests pass with unchanged assertions.
   - These pass unchanged: `test/pane-ui-wiring.test.ts`, `test/panes-attach-target.test.ts`, `test/a11y-wiring.test.ts`, `test/session-attention.test.ts`, `test/fleet-nav.test.ts`.
   - The whole unit project passes (`vitest.cmd run --project unit`, rule 8). Run it from PowerShell with an upper-case drive letter: a lower-case `c:/` cwd from Git Bash fails every suite at `describe()`.
2. **DesktopView.** `components/views/DesktopView.tsx` contains none of: `<header`, `shadow-`, `bg-sidebar-background`, `useAttentionCount`, `copiedSessionId`, `⌘`. Its only `primary` classes are the separator's hover, focus and drag states (`:416`, `:420`, unchanged). The sidebar container has `border-r` only while collapsed.
3. **Deletions.**
   - `SessionListHeader.tsx` and `CostIndicator.tsx` are deleted, and nothing imports them.
   - `copiedSessionId` appears nowhere in the repository.
4. **One nav object per view.**
   - Each view builds `nav` once with `buildNavHandlers` and spreads it into `SidebarFooter` and `QuickSwitcher`; desktop also spreads it into `SidebarRail`.
   - MobileView passes `() => setSidebarOpen(false)` as `after`. No hand-written footer wrapper remains.
5. **page.tsx stays small.** The diff of `app/page.tsx` touches only:
   - the react import;
   - one new import line;
   - the status block (`:614-619` plus the memo);
   - the deleted lines `:272` and `:917-918`;
   - the comment at `:980`.

   `git diff -U0 -- app/page.tsx` has no hunk inside `:73-220`, `:341-589`, `:711-745` or `:780-814`.

6. **Calm at rest.** `components/SessionList/SidebarTop.tsx`, `components/SessionList/index.tsx`, `components/SessionList/SelectionToolbar.tsx`, `components/SessionList/KillAllConfirm.tsx` and `components/views/MobileView.tsx` contain none of: `primary`, `amber-`, `yellow-`, `blue-`, `green-`, `emerald-`, `violet-`, `red-`, `rose-`, `shadow-`, `bg-sidebar-background`.
7. **Diff scope.** `git diff --stat` shows exactly the eighteen files above. Prettier is clean on them.
8. **Browser.** After the gate, contract smoke steps 1, 2, 4, 10, 13, 15 and 16 exercise this stream.

## Contract issues (all resolved in the final contract)

The six issues this spec reported are settled in `contract.md`; build to the contract text:

1. **D24 vs the projects menu.** Resolved in D24: navigation choices close the drawer; the four "Projects and sessions" items (Kill all's confirm renders inside the drawer, `components/SessionList/index.tsx:189-194`, within `components/mobile/SwipeSidebar.tsx:121-130`) and the Theme and Worktrees dialogs leave it open.
2. **The optional `onNewSession`.** Resolved in 3.4: optional only to keep the change additive; both mounts (`DesktopView.tsx:374`, `MobileView.tsx:89`) always pass it, and the view tests pin that.
3. **Rule 4 vs the observer banner** (`app/page.tsx:987-993`). Resolved in rule 4: the banner is exempt (a read-only state signal, `pointer-events-none`) and stays as it is.
4. **Stale comments no stream may fix.** Resolved in 5.2 step 3: the integrator fixes `app/page.tsx:169`, `components/nav/fleet-nav.tsx:27-31` and `:162`, `test/fleet-nav.test.ts:22` and `components/OnboardingChecklist.tsx:11`, `:31`. You leave them.
5. **D3 alignment.** Resolved in D3: both bars are 44 px, so with no attention bar the two bottom hairlines sit at the same height, with the 8 px resize handle between them; no extra layout.
6. **Line anchors.** Corrected in D2, 6.1 and 6.2 (`:647-658`, `:659-675`, `:676-680`, `:454-459`, `:460-464`, `:465-515`; `SessionListHeader.tsx:41-69`, `:70-92`, `:107-116`). This spec uses the real lines.

Two more contract changes reach this stream: the `data-sidebar-toggle` focus keeper (step 9, contract 3.4 and 3.6) and the two class swaps of step 7b (contract section 4: you now own 18 files).

## Risks

- **D10 changes what "waiting" means in the shell (contract R1).**
  - An agent blocked on a prompt that `detectPrompt` does not recognise reads idle.
  - The map is one function and one `useMemo` in `app/page.tsx`. Replacing `toDisplayStatuses(rawSessionStatuses)` with `rawSessionStatuses` restores the old meaning everywhere.
- **The attention bar now comes and goes (contract R2).** Each time it does, every visible terminal refits.
  - You keep its mount where it is today (top of the main column; below the drawer on phones).
  - Smoke step 5 watches a full-screen agent while this happens. If it fails, the integrator moves the desktop mount into the sidebar (contract 5.2 step 6); you do nothing for it.
- **Collapse or expand by button.** Each button unmounts when used; the focus keeper of step 9 moves focus to the other toggle through the `data-sidebar-toggle` attribute (no label coupling with menu). Ctrl/Cmd+B is unaffected.
- **Your worktree alone, before menu merges, shows an in-between state.** Merge order 5.1 puts shell last, after menu; menu replaces both of these.
  - Today's footer receives all 13 of its keys on desktop, so it shows 13 icons.
  - The desktop notification panel opens as today's bottom-centred sheet.
- **The header's plain-HTTP copy fallback goes with it** (`DesktopView.tsx:478-488`). Pane's Copy session ID should use `copyText` (`lib/clipboard.ts`; desktop-shell map R10). Not verifiable from this stream.
- **Spend at rest.**
  - The cost poll continues through `ContextMeter` (`components/ContextMeter.tsx:25`) and menu's Spend item.
  - The always-visible budget tint of the old badge is gone (D14 accepted this).
- **The sticky project preselect carries over** (`newSessionProjectId`, `app/page.tsx:818`, `:826`; desktop-shell map R19). After a cancelled per-project dialog, the New session row inherits it. This is pre-existing and stays unchanged.
- **The observer banner** (`app/page.tsx:987-993`, `fixed bottom-0 z-[60]`, `pointer-events-none`) covers the bottom of the window for observer links, now including the Settings & tools row. Clicks pass through. This is pre-existing and left as is (contract rule 4 exempts it).
- **The first-run empty state keeps its default (primary) `Button`** (`components/SessionList/index.tsx:276-282`). It is a call to action on an empty screen, not chrome at rest; left as is.
- **A mapped status entry is a new object each time the raw map changes.**
  - Rows read primitives, so `SessionCard`'s memo holds.
  - `FleetBar`, the rail and the palette get a new map only when the raw map's identity changes (React Query structural sharing plus `useMemo`).

## Verified on `386c4bc` for this spec

Read with `git show 386c4bc:<path>`:

| Area                  | Files and lines                                                                                                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Views, page and list  | `components/views/DesktopView.tsx` (whole); `MobileView.tsx` (whole); `types.ts` (whole); `components/SessionList/index.tsx` (whole); `SessionList.types.ts`; `SessionListHeader.tsx` (whole); `components/CostIndicator.tsx` (whole); `app/page.tsx:1-72, 73-100, 160-172, 218-280, 596-712, 776-830, 890-1019` |
| Menu-owned components | `components/NotificationSettings.tsx:1-80, 270-338`; `components/SidebarFooter.tsx:1-45`; `components/SidebarRail.tsx:1-45`; `components/QuickSwitcher.tsx:106-146`                                                                                                                                              |
| Hooks and data        | `hooks/useWebPush.ts:1-80`; `hooks/useSessionStatuses.ts`; `data/statuses/queries.ts:1-95`; `hooks/useNotifications.ts:244-262`                                                                                                                                                                                  |
| Status and helpers    | `lib/session-attention.ts` (whole); `lib/status-detector.ts:400-440`; `lib/keybindings.ts:1-12, 145-192`                                                                                                                                                                                                         |
| UI primitives         | `components/ui/dropdown-menu.tsx:1-100`; `components/ui/tooltip.tsx`; `components/a/ADropdownMenu.tsx:1-120`                                                                                                                                                                                                     |
| Other components      | `components/mobile/SwipeSidebar.tsx:1-20, 100-137`; `components/PaneLayout.tsx`; `components/SessionList/KillAllConfirm.tsx`; the `Dialog` mounts in `FolderPicker.tsx` and `NewProjectDialog.tsx`; `components/Projects/ProjectsSection.tsx:305-341` (grep)                                                     |
| Tests                 | `test/desktop-view-sidebar-resize.test.tsx` (whole); `test/mobile-view-wiring.test.tsx` (whole); `test/a11y-wiring.test.ts`; `test/pane-ui-wiring.test.ts`; `test/panes-attach-target.test.ts:260-335`; `test/mobile-tab-bar.test.tsx:1-30`                                                                      |
| Config                | `vitest.config.ts`; `tsconfig.json` (no `noUnusedLocals`); `.prettierrc`                                                                                                                                                                                                                                         |

Also checked in `node_modules`: the Radix dropdown and menu close-focus code (cited in step 6).

Not verified:

- Stream pane's spec. It was not on disk when this was written, so whether its Copy session ID keeps the plain-HTTP fallback is unknown.
- Whether lucide-react 0.556 sets `aria-hidden` on icons by default. Tests match names that do not depend on it.
- No test, type-check or build was run; the repository was not changed.
