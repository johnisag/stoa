# Lean UI contract (final)

Baseline: `main` at `386c4bc`. Every `path:line` below was read on that commit unless marked "from the map" or "not read".
Source designs: `designs/fidelity.md` (base), `designs/risk.md`, `designs/parallel.md`. Maps: `maps/*.md`.

Builders read three things: this file, their own `streams/<id>.md`, and the map their stream names. Nothing else is binding.

Contents: 0 Rules for every builder. 1 Shell decisions. 2 Shared UI recipes. 3 Frozen interfaces. 4 Streams and ownership (the specs are in `streams/`). 5 Integration. 6 Feature preservation. 7 Risks. 8 What was not verified.

---

## 0. Rules for every builder

1. Nine streams, built at the same time, each in its own worktree. No file belongs to two streams (table in section 4). If you need a change in a file you do not own, do not make it: report it under `asks`.
2. **Every stream type-checks alone.** No stream imports a module, export or prop that another stream creates. The only cross-stream seams are listed in section 3.1 and are built so that both sides compile before the merge. `tsc --noEmit` must exit 0 in your worktree.
3. Copy the class strings of section 2 as complete literals. Tailwind 4 drops any class it cannot see as a whole string, so never build a class name by concatenation. `prettier-plugin-tailwindcss` reorders classes: tests assert single class tokens (`toContain("md:h-8")`), never a whole string.
4. Colour means state only: green running, amber needs you, red failed or danger. At rest the shell never uses `primary`, a raw palette class (`amber-*`, `yellow-*`, `blue-*`, `green-*`, `emerald-*`, `violet-*`, `red-*`, `rose-*`), a `shadow-*` on a shell surface, or `bg-sidebar-background`. Menus, dialogs and tooltips keep the shadow their primitive already has.
5. Presentation only for streams calm, row, tree, menu, shell, pane, mobile: no database change, no API change, no change to `components/ui/*`, `components/nav/fleet-nav.tsx`, `lib/keybindings.ts`, the key-binding table and dispatch in `app/page.tsx:73-220` and `:711-745`, or `package.json`.
6. Do not edit these test files (they pin source strings; keep them green by keeping the strings): `test/a11y-wiring.test.ts`, `test/pane-ui-wiring.test.ts`, `test/fleet-nav.test.ts`, `test/theme-token-mapping.test.ts`, `test/terminal-scrollbar-css.test.ts`, `test/pane-focus-guard.test.ts`, `test/bugfix-b011.test.ts`, `test/bugfix-b017.test.ts`, `test/session-attention.test.ts`, `test/quick-switcher-commands.test.ts`. The strings they pin are repeated in the stream that owns the pinned file.
7. Tests: `// @vitest-environment jsdom` on the first line of a component test; `afterEach(cleanup)`. A Radix menu in jsdom needs a `ResizeObserver` stub (copy `test/mobile-tab-bar.test.tsx:16-26`); open it with `fireEvent.keyDown(trigger, { key: "Enter" })`; read items with `screen.getAllByRole("menuitem")`; choose with `fireEvent.click(item)`. `Tooltip` throws without a provider (`components/ui/tooltip.tsx:8-10`): wrap in `TooltipProvider` or mock `@/components/ui/tooltip`. A hook that uses React Query needs a mock or a `QueryClientProvider`. An action that runs from `onCloseAutoFocus` (recipe R-DEFER) is asynchronous in a test: `await waitFor(...)`.
8. Before the last commit run the whole unit project once (`vitest.cmd run --project unit`), not only your own files: several suites scan source text and route files.
9. Windows and POSIX both matter. Client components never import a server-only module (`lib/platform.ts` and anything that pulls node builtins). No shell strings.
10. Do not type backslash-u or backslash-x escape sequences through the Write or Edit tools. If code needs a control character, build it with `String.fromCharCode(n)`.
11. Keep the diff surgical: do not reformat, rename or "clean up" code you were not asked to change. Comments explain why, in plain words.

---

## 1. Shell decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                            | Reason (one line)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | The desktop global header (`components/views/DesktopView.tsx:427-701`) is deleted. Nothing replaces it.                                                                                                                                                                                                                                                                                                                             | The approved target is exactly one bar above the terminal; every control in it has a new home (section 6.1).                                                                                                                                                                                                                                                                                                                                                 |
| D2  | Ask Stoa and Workflows are pinned as sidebar action rows under New session and Search. They are also in the menu.                                                                                                                                                                                                                                                                                                                   | Approved default; rows cost no icon button, and the code shows no better spot (the header was their only home, `DesktopView.tsx:645-656`).                                                                                                                                                                                                                                                                                                                   |
| D3  | Sidebar header = wordmark "Stoa" + one collapse button, 44 px, with a bottom hairline that lines up with the pane bar's hairline.                                                                                                                                                                                                                                                                                                   | Matches the mock; the two 44 px bars read as one line across the window.                                                                                                                                                                                                                                                                                                                                                                                     |
| D4  | Collapsed rail (48 px): Expand, New session, Search, Ask Stoa, Workflows, one status dot per session, Settings & tools. No theme button.                                                                                                                                                                                                                                                                                            | Every pinned action stays one click away when collapsed; Theme lives in the menu.                                                                                                                                                                                                                                                                                                                                                                            |
| D5  | Sidebar surface = `bg-background`, no tint, no shadow. Open: the existing resize handle draws the 1 px line. Collapsed: the container gets `border-r`.                                                                                                                                                                                                                                                                              | Approved; the handle (`DesktopView.tsx:407-422`) already draws a hairline, a second border would double it.                                                                                                                                                                                                                                                                                                                                                  |
| D6  | Pane bar, visible: tabs, New tab, context meter, auto-approve shield (only when on), Back to terminal (only when the pane shows Files or Workers), Files, Git, Compose, Split right, More.                                                                                                                                                                                                                                          | "A few primary actions plus one overflow". Files and Git stay visible because their chords do not fire while the terminal has focus (`app/page.tsx:112-131`, not `allowInInput`) and the Git drawer now starts closed, so the menu would make Git two clicks from the normal working state. Total at rest: 7 icon buttons in the whole shell (target was about 12).                                                                                          |
| D7  | Pane More menu holds: Shell drawer, Workers (N); Snippets, Select text to copy, Add selection to agent, Paste, Attach file; tmux name, Copy session ID, Detach from tmux; Split down, Close pane.                                                                                                                                                                                                                                   | The approved "rare" list, plus the header's session name tools, which need a home.                                                                                                                                                                                                                                                                                                                                                                           |
| D8  | The pane is flat: no radius, no shadow; bar is `bg-background` with a bottom hairline. Focus between split panes shows as the stronger fill of the active tab.                                                                                                                                                                                                                                                                      | "No shell-level shadows"; the only two shell shadows are `DesktopView.tsx:361` and `Pane/index.tsx:712` (tokens map 4.4).                                                                                                                                                                                                                                                                                                                                    |
| D9  | Git drawer starts closed. The storage key changes from `rightDrawer:<paneId>` to `rightDrawer.v2:<paneId>`; old keys are neither read nor written.                                                                                                                                                                                                                                                                                  | The default is at `components/Pane/index.tsx:220-226` and every pane has already persisted `"git"` (`:317-319`); without a new key the approved default would never be seen.                                                                                                                                                                                                                                                                                 |
| D10 | **One needs-you source.** `app/page.tsx` maps the polled statuses once with `toDisplayStatuses` (section 3.4): a session reads "waiting" only when a real prompt is on screen (`hasPrompt`); a finished turn reads "idle". Everything in the shell (rows, cap, rail, attention bar, quick switcher, the notification panel's waiting list, the next-attention chord) receives the mapped statuses. Notifications keep the raw ones. | Verified: a finished turn polls as "waiting" until the next input (`lib/status-detector.ts:408-410`; the only acknowledge call is the queue dispatcher, `lib/status-tick.ts:245-246`). Without the map almost every live row would be amber, the cap would never engage and the attention bar would never hide. The tab title and app badge already count `waiting && hasPrompt` (`hooks/useNotifications.ts:256`), so this makes the shell agree with them. |
| D11 | Needs you = display status `waiting` (a prompt is on screen) or `error`. The count is computed in one function (`attentionBarState`, section 3.4) and shown once: in the attention bar.                                                                                                                                                                                                                                             | One definition, one place.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D12 | The attention bar (`FleetBar`) renders only while at least one session other than the one in view needs you. It never says "All caught up" and shows no idle or running totals. On phones it is a single 44 px button.                                                                                                                                                                                                              | Approved rule; a bar that points at the session you are already looking at is noise.                                                                                                                                                                                                                                                                                                                                                                         |
| D13 | Reviews (`useAttentionCount`: verdict inbox, MCP questions, fleet runs) are a different source. They show as one amber number on the Settings & tools row and as the number beside Verdict Inbox and Fleet Board inside the menu. They are not in the attention bar.                                                                                                                                                                | Keeps `FleetBarProps` unchanged (no cross-stream seam) and the bar strictly about sessions. Open question Q2 offers the alternative.                                                                                                                                                                                                                                                                                                                         |
| D14 | Spend: one "Spend" item at the bottom of the menu with the figure; selecting it opens Insight, which already has the per-model breakdown and the 14-day curve (`components/views/AnalyticsView/CostPanel.tsx:6`). `components/CostIndicator.tsx` is deleted. The credits line stays, at the very bottom of the menu.                                                                                                                | Approved default ("cost onto Insight and the settings menu"); nothing is lost because Insight shows more than the old tooltip.                                                                                                                                                                                                                                                                                                                               |
| D15 | Session row: one line, 32 px on desktop and 44 px on phones, in every state. Status dot, name, one quiet detail (relative time, or "needs you", or "failed").                                                                                                                                                                                                                                                                       | Approved. 44 px on phones is the touch-target rule.                                                                                                                                                                                                                                                                                                                                                                                                          |
| D16 | Row actions: Stop, Rename, More. Desktop: revealed on hover and on keyboard focus without changing the row height (zero-width wrapper). Touch: More is always visible; Stop and Rename are inside More.                                                                                                                                                                                                                             | Approved.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D17 | Stop is offered for every session whose status is not "stopped" (`dead`).                                                                                                                                                                                                                                                                                                                                                           | Today it is offered for waiting, running and error (`lib/notification-actions.ts:108-119`), which in practice is every live row because a finished turn reads waiting. With D10 a finished turn reads idle; keeping the old rule would silently remove Stop from most rows. The server accepts stop for any live session (`app/api/sessions/[id]/respond/route.ts`).                                                                                         |
| D18 | Up to eight badges fold into one signal icon with a tooltip; the same lines head the row's More menu (touch and keyboard path). The auto-approve shield stays on the row, always visible. A pull request gets an "Open pull request" item in More.                                                                                                                                                                                  | Approved; the PR badge is today the only link to the PR from the sidebar (`components/SessionCard.tsx:683-716`; `onCreatePR` is never passed, `components/SessionList/index.tsx:286-314`).                                                                                                                                                                                                                                                                   |
| D19 | At most 5 idle sessions per project, then "Show N more". Running, needs-you, failed, the active session, and a conductor with such a worker always show. The cap is off while multi-select is active and for a project the user expanded. Not persisted.                                                                                                                                                                            | Approved, literal ("at most 5").                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D20 | Dev servers: one collapsed "Servers (N)" row per project that expands in place to today's cards.                                                                                                                                                                                                                                                                                                                                    | Approved.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D21 | Theme, Worktrees and (later) Agents open as dialogs from the menu and from Ctrl/Cmd+K. Their state lives in the component that opened them (`LocalDialogHost`).                                                                                                                                                                                                                                                                     | No change to `app/page.tsx` or `ViewProps` is needed, so the Agents pull request wires itself with one line.                                                                                                                                                                                                                                                                                                                                                 |
| D22 | Notifications: the panel opens from the menu on both layouts (the bell button in the header is gone). On desktop it is anchored bottom-left near the Settings & tools row and, when it closes, returns focus to that row (today it would land on its hidden 0 px trigger).                                                                                                                                                          | Its trigger lived in the header.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D23 | Phone bar (48 px): drawer button, session picker, shield (when on), Compose (or Back to terminal), More. More holds: View (Terminal, Files, Git, Workers), Previous and Next session, the context meter line, and "Go to" with every fleet destination.                                                                                                                                                                             | Fixes the row that overflows 360 px; the ten fleet props of `MobileTabBar` are source-pinned in `app/page.tsx` (`test/pane-ui-wiring.test.ts`), so they must stay in use.                                                                                                                                                                                                                                                                                    |
| D24 | The phone drawer reuses the new sidebar top and the new Settings & tools row; every choice closes the drawer.                                                                                                                                                                                                                                                                                                                       | Approved; replaces the 15-control footer.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D25 | Pinch zoom: left as it is.                                                                                                                                                                                                                                                                                                                                                                                                          | Approved default.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D26 | `--radius` 0.625rem to 0.5rem. Three new status colour tokens. No other token changes.                                                                                                                                                                                                                                                                                                                                              | Approved; the values were contrast-checked against all 18 themes by two of the designs.                                                                                                                                                                                                                                                                                                                                                                      |
| D27 | Agents panel = two new-file-only streams. Gate: admin scope + same-origin + JSON content type. Skip an agent with live sessions on every OS. No scheduler, no rollback.                                                                                                                                                                                                                                                             | Approved scope; an admin can already type into terminals, so a localhost gate adds nothing (agents map, open question 1).                                                                                                                                                                                                                                                                                                                                    |

Shortcuts: no stream edits the binding table or its dispatch, so every chord keeps working exactly as today.

---

## 2. Shared UI recipes

Icons are lucide. Sizes: 16 px (`h-4 w-4`) for buttons and action rows, 14 px (`h-3.5 w-3.5`) inside session rows, 12 px (`h-3 w-3`) for chevrons. Inside a `<Button>` from `components/ui/button.tsx` an svg sized with `h-* w-*` is forced to 16 px (`components/ui/button.tsx:8`); these recipes use plain `<button type="button">`, so the sizes hold.

Transitions: `transition-colors` (150 ms default) on hover fills; `duration-200` on chevrons and row fills. No animation at rest (no `animate-spin`, no `animate-pulse` in the shell).

### 2.1 Colour vocabulary

| Purpose                   | Class                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Shell and sidebar surface | `bg-background`                                                                                                     |
| Hairline                  | `border-b`, `border-t`, `border-r` (default border colour)                                                          |
| Text                      | `text-foreground`                                                                                                   |
| Quiet text                | `text-muted-foreground`                                                                                             |
| Hover fill                | `hover:bg-sidebar-accent/60`                                                                                        |
| Selected, current, open   | `bg-sidebar-accent`                                                                                                 |
| Running                   | `bg-status-running`                                                                                                 |
| Needs you                 | `bg-status-waiting`, `text-status-waiting`                                                                          |
| Failed, danger            | `bg-status-error`, `text-status-error`                                                                              |
| Idle                      | `bg-muted-foreground/50`                                                                                            |
| Stopped                   | `border border-muted-foreground/50`                                                                                 |
| Neutral tag               | `bg-muted text-muted-foreground`                                                                                    |
| Focus                     | `outline-none focus-visible:ring-2 focus-visible:ring-ring/60` (add `focus-visible:ring-inset` on a full-width row) |

The three `status-*` utilities exist once stream calm has merged. Until then they compile to nothing; that is expected and is not an error.

### 2.2 Sidebar

**R-HEADER** (44 px): `flex h-11 shrink-0 items-center justify-between border-b pr-1.5 pl-3.5`
Wordmark: `text-[15px] font-bold tracking-[-0.01em]`

**R-ICON** (28 px icon button, 16 px icon):
`text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50`

- Touch-safe variant (44 px below `md`): replace `h-7 w-7` with `h-11 w-11 md:h-7 md:w-7`.
- Rail variant (32 px): replace `h-7 w-7` with `h-8 w-8`.
- Toggle variant: add `aria-pressed:bg-sidebar-accent aria-pressed:text-foreground` and set `aria-pressed`.

**R-ACTION-BLOCK**: `flex flex-col gap-px px-1.5 py-1.5`

**R-ACTION** (action row and the Settings & tools row; 32 px desktop, 44 px phone):
`text-foreground hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8`

- Leading icon: `text-muted-foreground h-4 w-4 shrink-0`
- Trailing hint (shortcut): `text-muted-foreground ml-auto hidden text-xs md:inline`

**R-LABEL** (project section label; 28 px desktop, 44 px phone):

- Container: `mt-2 first:mt-0`
- Row: `group flex h-11 w-full items-center gap-1 rounded-md px-2 md:h-7`
- Toggle button: `text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex h-full min-w-0 flex-1 items-center gap-1 rounded-md text-left text-xs outline-none transition-colors focus-visible:ring-2`
- Chevron (`ChevronRight`): `h-3 w-3 shrink-0 transition-[transform,opacity] duration-200`; expanded adds `rotate-90 opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100`; collapsed adds `opacity-100`
- Name: `min-w-0 flex-1 truncate`
- Count (only when collapsed): `shrink-0 tabular-nums`

**R-ROW** (session row root; 32 px desktop, 44 px phone, never taller):
`group relative flex h-11 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-sm transition-colors duration-200 has-[[data-row-primary]:focus-visible]:ring-2 has-[[data-row-primary]:focus-visible]:ring-ring/60 has-[[data-row-primary]:focus-visible]:ring-inset md:h-8`

- At rest add `hover:bg-sidebar-accent/60`
- Active (the session in view) or checked in multi-select: add `bg-sidebar-accent` instead. Never blue, never a tint for needs-you or failed.

**R-ROW-PRIMARY** (the row's own button; carries `data-row-primary`, `aria-current`, `title`):
`flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none`

- Name: `min-w-0 flex-1 truncate`; add `font-medium` when active.

**R-DOT** (8 px; comes only from `statusGlyph(status)`, section 3.2):

- running: `bg-status-running ring-status-running/25 block size-2 shrink-0 rounded-full ring-2`
- waiting (needs you): `bg-status-waiting block size-2 shrink-0 rounded-full`
- error (failed): `bg-status-error block size-2 shrink-0 rotate-45 rounded-[1px]`
- idle: `bg-muted-foreground/50 block size-2 shrink-0 rounded-full`
- dead (stopped) and unknown: `border-muted-foreground/50 block size-2 shrink-0 rounded-full border`
  The shapes differ (halo, plain, diamond, hollow) so the state does not depend on colour alone.

**R-DETAIL** (the one quiet detail; hidden while the row's actions show):
`shrink-0 text-xs tabular-nums md:group-hover:hidden md:group-has-[:focus-visible]:hidden md:group-has-[[data-state=open]]:hidden`

- time: add `text-muted-foreground`
- "needs you": add `text-status-waiting font-medium`
- "failed": add `text-status-error font-medium`

**R-SIGNAL** (the one signal icon; a button with a tooltip; 14 px icon; carries `data-row-signal`):
`focus-visible:ring-ring/60 inline-flex h-full w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset max-md:pointer-events-none md:h-6 md:w-6`

- Icon tone: danger `text-status-error`, warn `text-status-waiting`, info `text-muted-foreground`.

**R-SHIELD** (auto-approve, icon only): default class of `AutoApproveBadge` with `label={false}`:
`text-status-error focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 md:h-7 md:w-7`

- Inside a session row pass `className="h-full w-5 max-md:pointer-events-none md:h-6 md:w-6"`.

**R-ROW-ACTIONS** (wrapper of the hover actions; zero width at rest on desktop so the row height and the name width do not jump):
`flex shrink-0 items-center overflow-hidden md:w-0 md:group-hover:w-auto md:group-has-[:focus-visible]:w-auto md:group-has-[[data-state=open]]:w-auto md:pointer-coarse:w-auto`

**R-ROW-ACTION** (More, and "Project actions"; 24 px desktop, 44 px phone; 14 px icon):
`text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none transition-[color,background-color,opacity] focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100`

**R-ROW-ACTION-MD** (Stop, Rename; desktop pointer only; on touch they live in More):
`text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 hidden h-6 w-6 shrink-0 items-center justify-center rounded-md outline-none transition-[color,background-color,opacity] focus-visible:ring-2 focus-visible:ring-inset md:inline-flex md:pointer-coarse:hidden md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100`

- Stop adds `hover:text-status-error`. Icons: `Square`, `Pencil`, `MoreHorizontal`.

Other row parts:

- Rename input: `bg-background ring-ring/60 h-6 min-w-0 flex-1 rounded-sm px-1 text-sm ring-1 outline-none`
- Multi-select checkbox: `text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex h-full w-4 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset`
- Worker agent tag and the workers count: `bg-muted text-muted-foreground shrink-0 rounded px-1 text-[10px]`
- Worker rows container: `pl-4`

**R-QUIET-ROW** ("Show N more", "Show less", "Servers (N)", the empty project's "New session"; 32 px desktop, 44 px phone):
`text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8`

- Servers chevron: `h-3 w-3 shrink-0 transition-transform duration-200`, open adds `rotate-90`
- Servers dot: `ml-auto h-1.5 w-1.5 rounded-full` plus `bg-status-error` (any failed) or `bg-status-running` (any running, none failed); no dot otherwise
- Expanded servers container: `space-y-1 py-1 pl-2`

**R-FOOTER**: wrapper `border-t p-1.5`; the trigger is R-ACTION with `data-settings-trigger`, icon `Settings2`, label "Settings & tools"; review count on the right: `text-status-waiting ml-auto text-xs tabular-nums`

**R-RAIL** (collapsed, 48 px):

- Root: `flex h-full w-12 flex-col items-center` (the container in `DesktopView` owns the right border)
- Header zone: `flex h-11 w-full shrink-0 items-center justify-center border-b`
- Actions: `flex flex-col items-center gap-0.5 py-1.5` with R-ICON rail variant
- Divider: `bg-border my-1 h-px w-6 shrink-0`
- Session button: `relative flex h-8 w-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60`; current adds `bg-sidebar-accent`, others add `hover:bg-sidebar-accent/60`
- Bottom: `mt-auto py-1.5`

### 2.3 Menus

**R-MENU** (Settings & tools): `DropdownMenuContent` with `className="w-60 rounded-lg"`, `sideOffset={6}`; from the footer `side="top" align="start"`; from the rail `side="right" align="end"`.

- Group label (`DropdownMenuLabel`): `text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal`
- Item (`DropdownMenuItem`): `min-h-11 md:min-h-7 md:py-1` (28 px desktop, 44 px phone); icon 16 px
- Shortcut (`DropdownMenuShortcut`): `hidden tracking-normal md:inline`
- Review count on an item: `text-status-waiting ml-auto text-xs tabular-nums`
- Spend figure: `ml-auto text-xs tabular-nums` plus `text-muted-foreground` (ok), `text-status-waiting` (warn) or `text-status-error` (danger)
- Credits line: `text-muted-foreground flex flex-wrap items-center gap-1 px-2 py-1.5 text-[11px]`; each link is a `DropdownMenuItem asChild` around an `<a>` with `inline-flex min-h-0 rounded-sm px-0.5 py-0 text-[11px] underline-offset-2 hover:underline focus:underline`

**R-PANE-MENU** (pane More, phone More, sidebar "Projects and sessions"): `<DropdownMenu modal={false}>`; content `align="end" className="w-56 rounded-lg"`; labels and items as R-MENU; a toggle is a `DropdownMenuCheckboxItem`; a single choice is a `DropdownMenuRadioGroup`.

**R-DEFER** (how a menu item opens a Radix dialog or another Radix menu). When a menu closes, Radix returns focus to its trigger after the exit animation. A dialog opened inside `onSelect` mounts first, then that late return pulls focus out of it, and the dialog's focus trap pulls it back. So the item only records what to do, and it runs when the menu has closed:

```tsx
const pending = useRef<(() => void) | null>(null);
const defer = (fn?: () => void) => () => { pending.current = fn ?? null; };
// ...
<DropdownMenuContent
  onCloseAutoFocus={() => {
    const fn = pending.current;
    pending.current = null;
    fn?.(); // runs just before Radix focuses the trigger; the state set here renders after that. Do NOT call preventDefault.
  }}
>
  <DropdownMenuItem onSelect={defer(onShowNotes)}>Notes</DropdownMenuItem>
```

Escape or a click outside leaves `pending` empty, so nothing runs. Verified in `node_modules/@radix-ui/react-dropdown-menu` and `react-focus-scope`: the consumer's `onCloseAutoFocus` runs first, then Radix focuses the trigger unless the event was prevented, and FocusScope dispatches the event in a `setTimeout(0)` after unmount (so tests `await waitFor(...)`).

Scope: use R-DEFER in the Settings & tools menu and the sidebar's "Projects and sessions" menu (their items open dialogs). Do NOT use it in the pane More menu or the phone More menu: none of their items opens a Radix dialog (Snippets and Attach file are plain overlays, `components/Terminal/SnippetsModal.tsx:160`, `components/FilePicker.tsx:189`), and Paste needs the click's user gesture (`components/Terminal/index.tsx:287`). Those items run directly in `onSelect`. The existing session-row and project menus keep their current `onClick` items.

Focus after a dialog closes: a Radix `Dialog` with no `DialogTrigger` sends focus nowhere when it closes (`node_modules/@radix-ui/react-dialog/dist/index.mjs:146-149`: it prevents the default and focuses `triggerRef`, which is null), so focus lands on `<body>`. That is today's behaviour for Notes, Commands, Sharing, Shortcuts and Guide, which `app/page.tsx:974-982` owns; no stream changes it. The two dialogs this redesign owns (Theme, Worktrees, later Agents) return focus to the Settings & tools trigger through `LocalDialogHost` (section 3.5).

### 2.4 Pane bar (desktop)

**R-PANE-BAR** (44 px): `bg-background flex h-11 shrink-0 items-center gap-1 border-b px-2`

- Tab strip: `flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`
- Tab: `group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors` plus one of
  - active tab, focused pane: `bg-sidebar-accent text-foreground font-medium`
  - active tab, unfocused pane: `bg-sidebar-accent/50 text-foreground`
  - inactive tab: `text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground`
- Tab label: `max-w-[160px] truncate` with a `title` of the full name
- Close-tab button (unchanged from today): `hover:text-foreground focus-visible:ring-ring/60 rounded opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2`
- Right cluster: `flex shrink-0 items-center gap-0.5`; every button is R-ICON; Files and Git use the toggle variant.
- Context meter (quiet text): `text-muted-foreground shrink-0 px-1 text-[11px] tabular-nums`; tone only when it matters: warn `text-status-waiting`, full `text-status-error`.

### 2.5 Attention bar

**R-ATTENTION** (desktop, 32 px): `bg-background hidden h-8 shrink-0 items-center gap-1.5 overflow-x-auto border-b px-2 text-xs md:flex`

- Count ("1 needs you" / "N need you"): `text-status-waiting shrink-0 px-1 font-medium`
- Chip: `text-foreground hover:bg-sidebar-accent flex h-6 max-w-[16ch] shrink-0 items-center gap-1.5 rounded-md px-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60`; the chip of the session in view adds `bg-sidebar-accent`; name `truncate`

**R-ATTENTION-PHONE** (one 44 px button): `bg-background flex h-11 w-full shrink-0 items-center gap-2 border-b px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset md:hidden`

### 2.6 Phone bar

**R-PHONE-BAR** (48 px): `bg-background flex h-12 items-center gap-1 border-b px-1.5`

- Buttons: R-ICON with `h-11 w-11` (44 px) in place of `h-7 w-7`
- Session picker trigger: `hover:bg-sidebar-accent/60 flex h-11 min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60`
- Width at 360 px: 6 + 44 + 4 + picker + 4 + 44 (shield, when on) + 4 + 44 + 4 + 44 + 6 = picker gets at least 156 px. No row is wider than 360 px.

---

## 3. Frozen interfaces

### 3.1 The only cross-stream seams

| Seam                                  | Provider                                                                                                                     | Consumer                                         | How both sides compile alone                                                                                                                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status-*` colour utilities           | calm                                                                                                                         | row, tree, menu, pane, mobile                    | plain class strings                                                                                                                                                                                                             |
| `statusGlyph(status)`                 | calm (signature unchanged)                                                                                                   | row, menu                                        | exists today (`components/status-glyph.tsx:11`)                                                                                                                                                                                 |
| `FleetBar` props                      | calm (unchanged)                                                                                                             | shell                                            | unchanged                                                                                                                                                                                                                       |
| `SessionCard` props                   | row (unchanged)                                                                                                              | tree                                             | unchanged                                                                                                                                                                                                                       |
| `AutoApproveBadge` props              | row (adds optional `className`)                                                                                              | pane, mobile use only `label={false}`            | additive                                                                                                                                                                                                                        |
| `ContextMeter` props                  | pane (unchanged)                                                                                                             | mobile                                           | unchanged                                                                                                                                                                                                                       |
| Nav handler keys                      | shell builds one `nav` object; menu's `SidebarFooter`, `SidebarRail`, `QuickSwitcher` accept the same keys as optional props | both                                             | shell passes `{...nav}` as a JSX spread. TypeScript does not flag extra keys that arrive through a spread, so shell compiles against today's components; menu's new props are optional, so menu compiles against today's views. |
| `NotificationSettings` props          | menu (unchanged; `hideTrigger` already exists, `components/NotificationSettings.tsx:39`)                                     | shell                                            | unchanged                                                                                                                                                                                                                       |
| `MobileTabBar`, `DesktopTabBar` props | mobile, pane (both unchanged)                                                                                                | `components/Pane/index.tsx` (pane)               | unchanged                                                                                                                                                                                                                       |
| Agents wire types                     | agents-api (`lib/agent-updates.ts`)                                                                                          | agents-ui mirrors them in `data/agents/types.ts` | mirror now, re-export at integration (section 5.3)                                                                                                                                                                              |

The 17 nav keys, identical in both streams (order is not significant):

```
onShowAnalytics   onShowDispatch     onShowWorkflows   onShowVerdictInbox
onShowFleetBoard  onShowFleetManagement  onShowLiveWall  onShowAgentMonitor
onShowActivity    onShowChat         onShowNotes       onShowCommands
onShowSharing     onShowNotifications  onShowShortcuts  onShowGuide
onQuickSwitch
```

Thirteen are today's `SidebarFooter` props (`components/SidebarFooter.tsx:14-41`); new are `onShowLiveWall`, `onShowAgentMonitor`, `onShowActivity`, `onQuickSwitch`.

### 3.2 Stream calm

```css
/* app/globals.css, inside `@theme inline { }`, after the --color-card line (:63) */
--color-status-running: hsl(var(--status-running));
--color-status-waiting: hsl(var(--status-waiting));
--color-status-error: hsl(var(--status-error));

/* app/globals.css:72 */
--radius: 0.5rem;

/* styles/themes.css, first `:root {` block (:25) */
--status-running: 152 74% 25%;
--status-waiting: 36 100% 28%;
--status-error: 3 70% 42%;

/* styles/themes.css, `.dark {` block (:285) */
--status-running: 153 60% 53%;
--status-waiting: 38 90% 61%;
--status-error: 4 100% 69%;
```

The other 16 theme blocks inherit these (`:root[data-theme-variant=...]` from `:root`, `.dark[data-theme-variant=...]` from `.dark`). `test/theme-token-mapping.test.ts` requires the exact mapping line `--color-<t>: hsl(var(--<t>));` for every token of the first `:root {` block.

```ts
// components/status-glyph.tsx  (signature unchanged)
export function statusGlyph(
  status: StatusValue | undefined
): React.ReactElement;
// returns <span aria-hidden="true" className={R-DOT for that status} />

// lib/session-attention.ts  (added; everything already exported stays)
export interface AttentionBarState<T> {
  /** Sessions that need you, most urgent first (order of rankSessionsByAttention). */
  chips: T[];
  /** chips.length */
  count: number;
  /** true when at least one chip is not the session in view */
  visible: boolean;
}
export function attentionBarState<T extends { id: string }>(
  sessions: T[],
  statuses: Record<string, { status: SessionStatusValue }> | undefined,
  activeSessionId?: string | null
): AttentionBarState<T>;

// components/FleetBar/FleetBar.tsx  (props unchanged)
interface FleetBarProps {
  sessions: Session[];
  sessionStatuses: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelect: (id: string) => void;
}
```

### 3.3 Stream row and stream tree

```ts
// components/SessionCard.tsx: SessionCardProps is UNCHANGED (components/SessionCard.tsx:76-131).
// components/AutoApproveBadge.tsx
export function AutoApproveBadge(props: {
  label?: boolean;
  className?: string;
}): React.ReactElement;

// lib/session-row.ts  (new, pure; used only by the row stream)
export type RowSignalTone = "danger" | "warn" | "info";
export interface RowSignal {
  id: string;
  tone: RowSignalTone;
  text: string;
  detail?: string;
}
export interface RowSignalInput {
  verifyStatus?: string | null;
  verifyOutput?: string | null;
  verifyRanAt?: string | null;
  budgetStage?: string;
  budgetParked?: boolean;
  rateLimited?: boolean;
  rateLimitResetAt?: number | null;
  conflictCount?: number;
  prNumber?: number | null;
  prStatus?: string | null;
  isFork?: boolean;
  muted?: boolean;
}
/** Every signal that applies, most severe first (danger, warn, info; table in streams/row.md). */
export function rowSignals(input: RowSignalInput, now: number): RowSignal[];
/** Tone of the first signal, or null when there is none. */
export function worstTone(signals: readonly RowSignal[]): RowSignalTone | null;
export type RowStatus = "idle" | "running" | "waiting" | "error" | "dead";
/** "needs you" for waiting, "failed" for error, null otherwise (the row then shows the time). */
export function rowDetailLabel(
  status: RowStatus
): "needs you" | "failed" | null;
/** "now" under 1 min, then "Nm", "Nh", "Nd" (under 7 days), else a local date. Same rule as today (SessionCard.tsx:924-940). */
export function formatRowTime(updatedAt: string, now: number): string;
/** Words for the status, used in the row's title and aria: "running", "needs you", "failed", "idle", "stopped". */
export function statusWords(status: RowStatus): string;

// lib/session-list-cap.ts  (new, pure; used only by the tree stream)
export const IDLE_SESSION_CAP = 5;
export interface CappedSessions<T> {
  visible: T[];
  hiddenCount: number;
}
/**
 * Keeps order. A pinned session is always visible. Unpinned sessions are visible until `cap` of them
 * have been shown; the rest are hidden. cap < 0 is treated as 0; a fractional cap is floored.
 */
export function capIdleSessions<T>(
  sessions: readonly T[],
  isPinned: (session: T) => boolean,
  cap?: number
): CappedSessions<T>;

// components/DevServers/ProjectServersRow.tsx  (new; used only by the tree stream)
export function ProjectServersRow(props: {
  servers: readonly { status: DevServerStatus }[];
  children: React.ReactNode; // the DevServerCards, rendered only while expanded
}): React.ReactElement | null; // null when servers is empty

// components/Projects/ProjectsSection.tsx and ProjectCard.tsx: props UNCHANGED.
```

### 3.4 Stream shell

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

// components/SessionList/SessionList.types.ts: SessionListProps gains (all optional)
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
```

### 3.5 Stream menu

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

Chords are those of `app/page.tsx:165-217`. Icons and labels are those of `components/nav/fleet-nav.tsx:50-152` for the ids that exist there; the one deliberate difference is the label "Guide" (fleet-nav says "What Stoa can do", which `test/fleet-nav.test.ts:117` pins, so fleet-nav is not edited). `agents` stays hidden until the Agents pull request registers its dialog.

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

New palette commands, appended after today's thirteen:

| id                   | label              | keywords                               | target          |
| -------------------- | ------------------ | -------------------------------------- | --------------- |
| `open-sharing`       | Open Sharing       | share, devices, link, access, token    | `sharing`       |
| `open-notifications` | Open Notifications | notify, sound, push, bell, quiet       | `notifications` |
| `open-shortcuts`     | Keyboard shortcuts | keys, hotkeys, shortcuts, help         | `shortcuts`     |
| `open-guide`         | What Stoa can do   | guide, help, features, tour            | `guide`         |
| `open-theme`         | Change theme       | theme, dark, light, colors, appearance | `theme`         |
| `open-worktrees`     | Open Worktrees     | worktree, branch, reclaim, git         | `worktrees`     |
| `open-agents`        | Agent CLI updates  | agents, update, version, cli, upgrade  | `agents`        |

### 3.6 Stream pane and stream mobile

```ts
// lib/pane-drawer.ts  (new, pure)
export type RightDrawer = "git" | "files" | null;
export const RIGHT_DRAWER_KEY_PREFIX = "rightDrawer.v2:";
/** "git" and "files" map to themselves; anything else (null, "none", garbage) is null (closed). */
export function parseRightDrawer(
  stored: string | null | undefined
): RightDrawer;

// components/Pane/DesktopTabBar.tsx: DesktopTabBarProps UNCHANGED (:37-78).
// components/Pane/MobileTabBar.tsx: MobileTabBarProps UNCHANGED (:87-121).
// components/mobile/SwipeSidebar.tsx: SwipeSidebarProps UNCHANGED (:6-11).
// components/ContextMeter.tsx: props UNCHANGED ({ sessionId: string }).
```

DOM attributes other code relies on: `data-row-primary` (row), `data-row-signal` (row), `data-settings-trigger` (menu; the notification panel falls back to it for focus), `data-no-pane-focus` (pane; `components/Pane/index.tsx` focus guard, pinned by `test/pane-ui-wiring.test.ts`).

### 3.7 Streams agents-api and agents-ui

```ts
// lib/agent-updates.ts  (new; pure and client-safe: no node builtins)
import type { ProviderId } from "@/lib/providers/registry";
export type AgentId = Exclude<ProviderId, "shell">;
/** argv after the binary that makes the CLI update itself; null = no known updater. */
export const AGENT_UPDATERS: Record<AgentId, readonly string[] | null>;
export interface AgentInfo {
  id: AgentId;
  name: string; // registry display name
  cli: string; // binary name, e.g. "prime-agent"
  installed: boolean;
  version: string | null;
  starts: boolean | null; // false = the version command failed; null = not installed or updating
  versionError: string | null;
  canUpdate: boolean; // AGENT_UPDATERS[id] !== null
  liveSessions: string[]; // names of live Stoa sessions running this agent
}
export interface AgentsPayload {
  agents: AgentInfo[];
  running: AgentId | null;
}
export type AgentUpdateStatus =
  "updated" | "unchanged" | "failed" | "broken" | "skipped";
export interface AgentUpdateResult {
  agent: AgentId;
  status: AgentUpdateStatus;
  before: string | null;
  after: string | null;
  liveSessions?: string[]; // present when skipped
  exitCode: number | null;
  error?: string; // one line, for failed and broken
  output: string; // cleaned tail of the updater's output
}
export function isAgentId(value: unknown): value is AgentId;
export function parseAgentVersion(stdout: string): string | null;
export function classifyUpdate(input: {
  beforeVersion: string | null;
  afterVersion: string | null;
  afterStarts: boolean;
  exitOk: boolean;
}): Exclude<AgentUpdateStatus, "skipped">;
// !afterStarts -> "broken"; afterVersion !== null && afterVersion !== beforeVersion -> "updated";
// else exitOk -> "unchanged"; else "failed". (An unreadable version after a good run is "unchanged", never "updated".)
export function formatExitCode(code: number | null): string;
export function cleanOutput(text: string, maxChars?: number): string;
```

Routes: `GET /api/agents` returns `AgentsPayload` (403 for a non-admin). `POST /api/agents/update` with `{ "agent": "<AgentId>" }` returns `AgentUpdateResult` with HTTP 200 for every handled outcome including skipped, failed and broken; 400 unknown, not installed or not updatable; 403 non-admin or cross-origin; 415 body is not JSON; 409 `{ error, running }` while another update runs.

`data/agents/types.ts` (agents-ui) declares `AgentId` as `string` and copies `AgentInfo`, `AgentsPayload`, `AgentUpdateStatus`, `AgentUpdateResult` field for field. `components/Agents/AgentsDialog.tsx` exports `AgentsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void })`.

---

## 4. Streams and ownership

Specs: `streams/<id>.md`. E = edited, N = new, D = deleted.

| Stream       | Title                                                                  | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calm`       | Calm tokens, status dot, attention bar, guide                          | E `app/globals.css`, E `styles/themes.css`, E `components/status-glyph.tsx`, E `components/FleetBar/FleetBar.tsx`, E `lib/session-attention.ts`, E `components/StoaGuide.tsx`, N `test/calm-tokens.test.ts`, N `test/status-glyph.test.tsx`, N `test/attention-bar.test.tsx`                                                                                                                                                                                                                                                                                                                                          |
| `row`        | Session row: one line, one signal, hover actions                       | E `components/SessionCard.tsx`, E `components/SessionQuickActions.tsx`, E `components/AutoApproveBadge.tsx`, N `lib/session-row.ts`, N `test/session-row.test.ts`, N `test/session-card-row.test.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tree`       | Project labels, five-idle cap, Servers (N) row                         | E `components/Projects/ProjectsSection.tsx`, E `components/Projects/ProjectCard.tsx`, N `lib/session-list-cap.ts`, N `components/DevServers/ProjectServersRow.tsx`, N `test/session-list-cap.test.ts`, N `test/project-servers-row.test.tsx`, N `test/projects-section-cap.test.tsx`                                                                                                                                                                                                                                                                                                                                  |
| `menu`       | Settings & tools menu, rail, every destination in Ctrl/Cmd+K           | E `components/SidebarFooter.tsx`, E `components/SidebarRail.tsx`, E `components/QuickSwitcher.tsx`, E `lib/quick-switcher-commands.ts`, E `components/NotificationSettings.tsx`, E `components/Worktrees/WorktreesButton.tsx`, N `test/notification-settings-panel.test.tsx`, D `components/ThemeToggle.tsx`, N `components/nav/settings-menu.ts`, N `components/nav/SettingsMenu.tsx`, N `components/nav/local-dialogs.tsx`, N `components/ThemeDialog.tsx`, N `test/settings-menu.test.ts`, N `test/settings-menu-ui.test.tsx`, N `test/nav-reachability.test.ts`                                                   |
| `shell`      | Shell: header removed, sidebar top, one needs-you source               | E `components/views/DesktopView.tsx`, E `components/views/MobileView.tsx`, E `components/views/types.ts`, E `app/page.tsx`, E `components/SessionList/index.tsx`, E `components/SessionList/SessionList.types.ts`, E `test/desktop-view-sidebar-resize.test.tsx`, E `test/mobile-view-wiring.test.tsx`, D `components/SessionList/SessionListHeader.tsx`, D `components/CostIndicator.tsx`, N `components/SessionList/SidebarTop.tsx`, N `components/views/nav-handlers.ts`, N `lib/session-display-status.ts`, N `test/session-display-status.test.ts`, N `test/nav-handlers.test.ts`, N `test/sidebar-top.test.tsx` |
| `pane`       | One 44 px pane bar with an overflow menu; Git drawer closed by default | E `components/Pane/DesktopTabBar.tsx`, E `components/Pane/index.tsx`, E `components/ContextMeter.tsx`, N `lib/pane-drawer.ts`, N `test/pane-drawer.test.ts`, N `test/desktop-tab-bar.test.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mobile`     | Phone bar with an overflow menu; drawer gesture guard                  | E `components/Pane/MobileTabBar.tsx`, E `components/mobile/SwipeSidebar.tsx`, E `test/mobile-tab-bar.test.tsx`, E `test/bugfix-b016.test.ts`, N `test/swipe-sidebar.test.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `agents-api` | Agents: version probe and updater (server)                             | N `lib/agent-updates.ts`, N `lib/agent-updates-server.ts`, N `app/api/agents/route.ts`, N `app/api/agents/update/route.ts`, N `test/agent-updates.test.ts`, N `test/agent-updates-server.test.ts`, N `test/agents-route.test.ts`                                                                                                                                                                                                                                                                                                                                                                                      |
| `agents-ui`  | Agents: panel                                                          | N `data/agents/types.ts`, N `data/agents/queries.ts`, N `components/Agents/AgentsDialog.tsx`, N `test/agents-dialog.test.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**Ownership proof.** 75 paths in total: calm 9, row 6, tree 7, menu 15, shell 16, pane 6, mobile 5, agents-api 7, agents-ui 4. Sorted and compared: 75 distinct paths, no path listed twice. The check was run by a script over this table and over the "Files you own" table of every stream spec; both lists are identical (section 8).

Files no stream may touch (they stay as they are): `components/nav/fleet-nav.tsx`, `components/ui/*`, `components/PaneLayout.tsx`, `components/SessionList/GroupSection.tsx`, `components/SessionList/SelectionToolbar.tsx`, `components/SessionList/KillAllConfirm.tsx`, `components/DevServers/DevServerCard.tsx`, `components/DevServers/DevServersSection.tsx`, `lib/notification-actions.ts`, `lib/keybindings.ts`, `hooks/*`, `data/*` (except the new `data/agents/`), `lib/platform.ts`, `lib/startup-commands.ts`, `lib/api-security.ts`, `lib/auth.ts`, `lib/providers/*`, `scripts/*`, `security/*`, `.github/*`, `.husky/*`, `package.json`, `package-lock.json`, `README.md`, `docs/*`.

---

## 5. Integration

### 5.1 Merge order (lean UI pull request)

The seven UI streams are file-disjoint, so they merge without conflicts in any order. Use this order so every intermediate state still runs: `calm`, `row`, `tree`, `pane`, `mobile`, `menu`, `shell`. (`shell` is last because it removes the header that still hosts the old controls.)

### 5.2 After the seven are merged (integrator, about 20 lines)

1. Add `test/lean-shell-contract.test.ts`:

```ts
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { FLEET_NAV } from "@/components/nav/fleet-nav";
import {
  NAV_HANDLER_KEYS,
  NOT_IN_MENU,
  SETTINGS_MENU_ITEMS,
  type NavHandlerKey,
} from "@/components/nav/settings-menu";
import { NAV_COMMANDS } from "@/lib/quick-switcher-commands";
import {
  buildNavHandlers,
  type NavHandlers,
} from "@/components/views/nav-handlers";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameKeys: Same<keyof NavHandlers, NavHandlerKey> = true;

const read = (...p: string[]) =>
  readFileSync(join(process.cwd(), ...p), "utf8");

describe("lean shell contract", () => {
  it("the views build exactly the nav keys the menu accepts", () => {
    expect(sameKeys).toBe(true);
    const noop = () => {};
    const built = buildNavHandlers({
      onOpenAnalytics: noop,
      onOpenDispatch: noop,
      onOpenWorkflows: noop,
      onOpenVerdictInbox: noop,
      onOpenFleetBoard: noop,
      onOpenFleetManagement: noop,
      onOpenLiveWall: noop,
      onOpenAgentMonitor: noop,
      onOpenActivity: noop,
      onOpenAsk: noop,
      onShowNotes: noop,
      onShowCommands: noop,
      onShowSharing: noop,
      onShowShortcuts: noop,
      onShowGuide: noop,
      setShowNotificationSettings: noop,
      setShowQuickSwitcher: noop,
    });
    expect(Object.keys(built).sort()).toEqual([...NAV_HANDLER_KEYS].sort());
  });
  it("every fleet-nav destination is in the menu or is the search row", () => {
    const inMenu = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    for (const e of FLEET_NAV)
      expect(inMenu.has(e.id) || NOT_IN_MENU.includes(e.id)).toBe(true);
  });
  it("every menu destination is also a Ctrl/Cmd+K command", () => {
    const targets = new Set(NAV_COMMANDS.map((c) => c.target));
    for (const item of SETTINGS_MENU_ITEMS)
      expect(targets.has(item.id)).toBe(true);
  });
  it("the desktop view has no global header and no shell shadow", () => {
    const src = read("components", "views", "DesktopView.tsx");
    expect(src).not.toContain("<header");
    expect(src).not.toContain("shadow-xl");
    expect(read("components", "Pane", "index.tsx")).not.toContain("shadow-lg");
  });
});
```

2. `components/nav/fleet-nav.tsx`: `NavIconButton` and `CountBadge` have no caller left. Leave them (a separate cleanup); `test/fleet-nav.test.ts` stays green.
3. Gate, from PowerShell at `C:\my-projects\stoa-clean`: `npx tsc --noEmit`, `npm test`, `npm run build`, `npx prettier --check .`.
4. One read-only review of the whole diff (four lenses of AGENTS.md), then the smoke list 5.4.

### 5.3 Agents pull request (after the lean UI one)

Merge `agents-api`, then `agents-ui`. Then, integrator:

1. `components/nav/local-dialogs.tsx`: `import { AgentsDialog } from "@/components/Agents/AgentsDialog";` and add `agents: AgentsDialog,` to `LOCAL_DIALOGS`. The "Agents" menu item and the "Agent CLI updates" palette command appear by themselves (both are gated on `hasLocalDialog("agents")`).
2. `data/agents/types.ts`: replace the body with `export type { AgentId, AgentInfo, AgentsPayload, AgentUpdateStatus, AgentUpdateResult } from "@/lib/agent-updates";`.
3. `components/StoaGuide.tsx`: one item, title "Agent updates", blurb "Settings & tools > Agents lists each installed agent CLI with its version. Update runs the CLI's own updater, then starts the new version once to prove it works. Nothing updates by itself."
4. Add to `test/lean-shell-contract.test.ts`: `expect(hasLocalDialog("agents")).toBe(true)`.
5. Same gate and review as 5.2.

### 5.4 Smoke list (real browser, after the gate)

Desktop, light and dark:

1. Window shows one 44 px bar above the terminal; no second bar; sidebar has no tint and no shadow.
2. Count the icon buttons visible at rest with one session open: collapse, new tab, Files, Git, Compose, Split right, More (7; 8 with the shield).
3. Hover a session row: Stop, Rename, More appear; the row does not grow; the name does not jump more than the actions' width. Tab to the row: same. Right-click: context menu.
4. A session with a prompt on screen shows an amber dot and "needs you"; the attention bar appears with one chip; select that session and the bar goes away.
5. Watch a running Claude Code session while the bar appears and disappears: the terminal refits once each time and the screen stays intact (risk R2).
6. A finished session shows a grey dot and a time, and can be stopped from hover and from More.
7. A project with 8 idle sessions shows 5 and "Show 3 more"; the active one always shows.
8. Settings & tools: 18 items in three groups (19 after the Agents PR), spend line, credits. Each opens its destination. Escape returns focus to the row. After closing Theme, Worktrees and the Notifications panel, focus is back on the row. (Notes, Commands, Sharing, Shortcuts and Guide leave focus where they leave it today; section 2.3.)
9. Ctrl/Cmd+K: type "theme", "worktrees", "sharing", "shortcuts", "notifications", "guide": each runs.
10. Collapse the sidebar (Ctrl/Cmd+B and the button): rail shows five buttons, dots, settings. Every rail button works.
11. Pane More: every item works. Select terminal text with the mouse, More > Add selection to agent: the text lands in the prompt (risk R5). Close pane from More with two panes.
12. New pane: Git drawer closed. Open it, reload: still open. Ctrl/Cmd+Shift+G from outside the terminal toggles it.
13. Resize the sidebar by drag and by keyboard; width persists.

Phone (or 360 px wide emulation with touch): 14. Bar fits in 360 px; every target is at least 44 px. More: View switches, Previous and Next work, Go to opens each destination. 15. Drawer: sidebar top rows and Settings & tools work and close the drawer. Scrolling the settings menu does not drag the drawer. 16. A session that needs you shows the single 44 px attention button; tapping it switches to that session.

---

## 6. Feature preservation

### 6.1 Desktop global header (`components/views/DesktopView.tsx:427-701`)

| Today                                                                                                                                             | New home                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Collapse / expand sidebar button (`:429-448`)                                                                                                     | Sidebar header collapse button; rail Expand button; Ctrl/Cmd+B unchanged                                                             |
| Active session name (`:451-456`)                                                                                                                  | The active tab's label (full name in its `title`)                                                                                    |
| tmux name (`:457-461`)                                                                                                                            | Pane More > Session, first line                                                                                                      |
| Copy session ID (`:462-514`)                                                                                                                      | Pane More > Session > Copy session ID                                                                                                |
| Insight, Dispatch, Verdict Inbox, Fleet Board, Fleet Management, Live Wall, Agent Monitor, Activity icons and the narrow "More" menu (`:530-640`) | Settings & tools > Fleet; Ctrl/Cmd+K; chords unchanged                                                                               |
| Review count badges on Verdict Inbox, Fleet Board and "More" (`:545-552`, `:589-631`)                                                             | Number on the Settings & tools row; number beside both items in the menu                                                             |
| Workflows, Ask Stoa labelled buttons (`:645-656`)                                                                                                 | Sidebar rows; rail buttons; menu; Ctrl/Cmd+K; chords                                                                                 |
| Notes, Commands, Guide (`:657-673`)                                                                                                               | Settings & tools > Workspace and App; Ctrl/Cmd+K                                                                                     |
| Quick switch (`:674-678`)                                                                                                                         | Sidebar Search row; rail Search; Ctrl/Cmd+K                                                                                          |
| Notifications bell with waiting count (`:681-695`)                                                                                                | Settings & tools > Notifications; Ctrl/Cmd+K. The count is the attention bar's. The "Waiting for input" list inside the panel stays. |
| New Session button (`:696-699`)                                                                                                                   | Sidebar New session row; rail New session; Ctrl/Cmd+K "New Session"                                                                  |

### 6.2 Sidebar

| Today                                                                                                           | New home                                                                                                          |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Bot trio logo (`SessionListHeader.tsx:41-66`)                                                                   | Wordmark "Stoa"                                                                                                   |
| Attention pill with count and jump (`SessionListHeader.tsx:67-91`)                                              | Attention bar (count and chips); Ctrl/Cmd+Shift+A jump unchanged                                                  |
| Cost badge, per-session tooltip, 14-day curve (`CostIndicator.tsx`)                                             | Settings & tools > Spend (figure), which opens Insight > cost panel (breakdown and curve)                         |
| New project, Open project, Clone from GitHub (`SessionListHeader.tsx:96-106`)                                   | "Projects and sessions" menu on the New session row                                                               |
| Kill all sessions (`SessionListHeader.tsx:107-117`)                                                             | Same menu, last item                                                                                              |
| Project row: chevron, name, count, running-servers icon, actions menu, context menu, rename (`ProjectCard.tsx`) | Section label: same toggle, same menus, same rename; count shown when collapsed; servers moved to the Servers row |
| Dev server cards in the tree (`ProjectsSection.tsx:262-285`)                                                    | "Servers (N)" row, expands to the same cards                                                                      |
| Session status glyph with tooltip                                                                               | Status dot; the status word is in the row's `title` and accessible name                                           |
| Live one-line preview under the name (`SessionCard.tsx:644-651`)                                                | Row `title` (hover)                                                                                               |
| Auto-approve shield                                                                                             | Stays on the row                                                                                                  |
| Muted, fork, shared-checkout, PR, rate limit, budget, verify badges (`SessionCard.tsx:660-808`)                 | One signal icon: tooltip on hover and focus; the same lines head the More menu                                    |
| PR badge link                                                                                                   | More > Open pull request                                                                                          |
| Relative time (hover only today, `:813-817`)                                                                    | Always visible as the quiet detail                                                                                |
| Stop quick action                                                                                               | Hover and focus on desktop; More > Stop session on touch                                                          |
| Rename (menu)                                                                                                   | Hover button, More, and the context menu                                                                          |
| Session actions menu and context menu (`:357-560`)                                                              | Unchanged items, plus Stop session, Open pull request and the signal lines                                        |
| Workers count pill, nested worker rows, live-output toggle (`ProjectsSection.tsx:346-446`)                      | Same, neutral colours                                                                                             |
| Multi-select (shift-click, checkbox, toolbar)                                                                   | Unchanged                                                                                                         |
| Footer: 13 fleet and app icons, Keyboard shortcuts, Worktrees, Theme (`SidebarFooter.tsx:66-183`)               | Settings & tools menu                                                                                             |
| Credits line (`SidebarFooter.tsx:185-205`)                                                                      | Bottom of the menu                                                                                                |
| Rail: expand, new session, dots, theme (`SidebarRail.tsx`)                                                      | Rail: expand, new session, search, Ask Stoa, Workflows, dots, Settings & tools (Theme inside)                     |
| Pull to refresh, resize, collapse, width persistence                                                            | Unchanged                                                                                                         |

### 6.3 Attention bar (`components/FleetBar/FleetBar.tsx`)

| Today                                  | New home                                                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "N need you" pill                      | Count text, shown only when the bar is                                                                                                                     |
| "All caught up" pill                   | Removed (the bar is hidden)                                                                                                                                |
| Chips for waiting and errored sessions | Same chips (desktop); one button on phones                                                                                                                 |
| Idle and running totals (`:139-148`)   | Not shown at rest. The sidebar dots show each session's state; Agent Monitor and Live Wall show the fleet. This is the one passive readout that goes away. |

### 6.4 Desktop pane bar (`components/Pane/DesktopTabBar.tsx`)

| Today                                                                         | New home                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Tabs, close tab, New tab                                                      | Same                                                                   |
| Context meter                                                                 | Same place, quiet text                                                 |
| Auto-approve pill with text                                                   | Icon-only shield, red, same tooltip and warning toast                  |
| Terminal toggle (`:255-261`)                                                  | "Back to terminal" button, shown only off-terminal                     |
| Files, Git toggles                                                            | Visible toggles                                                        |
| Shell toggle                                                                  | More > Shell drawer (Ctrl/Cmd+Shift+S unchanged)                       |
| Workers toggle with count                                                     | More > Workers (N)                                                     |
| Compose                                                                       | Visible                                                                |
| Snippets, Select text to copy, Add selected text to agent, Paste, Attach file | More > Terminal                                                        |
| Detach from tmux                                                              | More > Session                                                         |
| Split horizontal                                                              | Visible, named "Split right"                                           |
| Split vertical                                                                | More > Split down                                                      |
| Close pane                                                                    | More > Close pane (keeps `aria-label="Close pane" data-no-pane-focus`) |

### 6.5 Phone bar (`components/Pane/MobileTabBar.tsx`)

| Today                                                              | New home                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Drawer button                                                      | Same                                                                                                   |
| Fleet launcher with ten destinations and review count (`:268-312`) | More > Go to (same order, same handlers); the count beside Verdict Inbox and on the More button's name |
| Compose                                                            | Same                                                                                                   |
| Previous, Next session chevrons                                    | More > Previous session, Next session; pane swipe unchanged                                            |
| Session picker with search item and shield marks                   | Same                                                                                                   |
| Context meter                                                      | More, as a line                                                                                        |
| Shield                                                             | Same                                                                                                   |
| Terminal, Files, Git, Workers toggles                              | More > View; a "Back to terminal" button replaces Compose while off-terminal                           |

### 6.6 Destinations and shortcuts

Every `FLEET_NAV` id (`components/nav/fleet-nav.tsx:50-152`): `insight`, `dispatch`, `workflows`, `verdict-inbox`, `fleet-board`, `fleet-management`, `live-wall`, `agent-monitor`, `activity`, `ask-stoa`, `notes`, `commands`, `sharing`, `notifications`, `guide` are menu items and palette commands; `quick-switch` is the Search row. Theme, Keyboard shortcuts and Worktrees (footer-only today) are menu items and palette commands. Agents is new.

Chords: unchanged, because `app/page.tsx:73-220` and `:711-745` are not edited. Read in this pass: `mod+b`, `mod+\`, `mod+shift+g/e/s`, `mod+shift+arrow` keys, `shift+?`, `mod+shift+x/z/y/l/u/m/c` (`app/page.tsx:100-217`). Lines 73-99 (the switcher, next-attention and session-switch chords) were not read in this pass; they are untouched too.

---

## 7. Risks and mitigations

| #   | Risk                                                                                                                                                 | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | D10 changes what "waiting" means in the shell. An agent blocked on something `detectPrompt` does not recognise would read idle.                      | `detectPrompt` returns a prompt whenever any hint matches, and its hints are a superset of the waiting patterns (`lib/auto-steer.ts:51-65`, `:172-237` against `lib/status-detector.ts:149-164`), so a waiting-pattern match nearly always carries `hasPrompt`. The map is one function and one line in `app/page.tsx`; removing that line restores the old meaning everywhere. Tested in `test/session-display-status.test.ts`. Open question Q1.         |
| R2  | The attention bar now appears and disappears, which changes the terminal's height by 32 px (44 px on phones) and makes every visible terminal refit. | It changes only when another session starts or stops needing you. Smoke step 5 watches a full-screen agent during the change. If it disturbs, the fallback is to move the same component into the sidebar (one mount line per view); open question Q3.                                                                                                                                                                                                     |
| R3  | A dialog opened from the Settings menu is owned by the footer or the rail; collapsing the sidebar while it is open closes it.                        | Rare and harmless (nothing is lost). Noted; not engineered around.                                                                                                                                                                                                                                                                                                                                                                                         |
| R4  | The menu is 19 items tall (about 680 px on desktop). On a short window it scrolls.                                                                   | Items are 28 px on desktop; the content already has `max-h` from Radix and `overflow-y-auto` (`components/ui/dropdown-menu.tsx:45`).                                                                                                                                                                                                                                                                                                                       |
| R5  | "Add selection to agent" moved into a menu. Opening the menu moves focus; a DOM selection made in select mode can collapse.                          | Select mode has its own "Add to agent" button in its overlay (`components/Terminal/index.tsx:563-571`). Outside select mode the selection is xterm's own (`:364-366`) and does not depend on focus. Smoke step 11 checks it.                                                                                                                                                                                                                               |
| R6  | Hover actions use `group-has-[...]`, `has-[...]`, `pointer-coarse:` and `aria-pressed:` variants.                                                    | The reveal recipes were compiled against Tailwind 4.1.18 by the fidelity design (rule order included). `aria-pressed:` was not in that run, but it is one of Tailwind's built-in ARIA variants: `node_modules/tailwindcss/dist/lib.js` lists busy, checked, disabled, expanded, hidden, pressed, readonly, required and selected, and maps `pressed` to `[aria-pressed="true"]` (checked by the architect in the second pass). No builder check is needed. |
| R7  | Source-pinned strings (`test/a11y-wiring.test.ts`, `test/pane-ui-wiring.test.ts`).                                                                   | Each pinned string is repeated in the owning stream's spec with the test that pins it.                                                                                                                                                                                                                                                                                                                                                                     |
| R8  | Two declarations of the 17 nav keys (shell and menu) could drift.                                                                                    | `test/lean-shell-contract.test.ts` (5.2) fails on any difference, by type and by value.                                                                                                                                                                                                                                                                                                                                                                    |
| R9  | The old `rightDrawer:<paneId>` keys stay in localStorage forever.                                                                                    | A few bytes per pane; not worth a migration. Mentioned in the PR text.                                                                                                                                                                                                                                                                                                                                                                                     |
| R10 | Stop now shows on idle rows too (D17).                                                                                                               | It is the same request as today and the route refuses a session that is not live with 409, which the client already treats as success (`lib/notification-actions.ts:127-130`).                                                                                                                                                                                                                                                                             |
| R11 | Rail and quick switcher call `statusGlyph`, which changes shape and size.                                                                            | Signature unchanged; the rail's button stays 32 px with the 8 px dot centred.                                                                                                                                                                                                                                                                                                                                                                              |
| R12 | Builder worktrees must not touch the shared `node_modules` (it has broken the main checkout before).                                                 | Rule in the build workflow: binaries by absolute path, no install, no build.                                                                                                                                                                                                                                                                                                                                                                               |
| R13 | Agents: an updater can replace a CLI with a version that does not start (the Cline 3.0.76 incident).                                                 | The server starts the new version once (`--version`) and reports "broken" with the exit code. No rollback is attempted; the message says so.                                                                                                                                                                                                                                                                                                               |
| R14 | Agents: cross-site POST to a mutating route (the HTTP API has no origin check, agents map fact 7).                                                   | The update route requires admin scope, a same-origin `Origin`, and `Content-Type: application/json`.                                                                                                                                                                                                                                                                                                                                                       |
| R15 | Agents: Windows `.cmd` shims throw `EINVAL` under `execFile`.                                                                                        | `resolveStartupSpawn` (`lib/startup-commands.ts:48-60`) routes them through `cmd.exe /c`; argv arrays only; `windowsHide: true` literally in the options (`test/windows-hide-coverage.test.ts` scans for it).                                                                                                                                                                                                                                              |

---

## 8. What was verified and what was not

Read on `386c4bc` in this pass: `components/views/DesktopView.tsx` (whole), `MobileView.tsx` (whole), `components/views/types.ts`, `components/SessionList/index.tsx`, `SessionListHeader.tsx`, `SessionList.types.ts`, `components/SidebarFooter.tsx`, `SidebarRail.tsx`, `components/ThemeToggle.tsx`, `components/Worktrees/WorktreesButton.tsx` (top and bottom), `components/CostIndicator.tsx`, `hooks/useSessionCosts.ts`, `components/NotificationSettings.tsx` (props, wrappers), `components/QuickSwitcher.tsx:96-320`, `lib/quick-switcher-commands.ts`, `components/nav/fleet-nav.tsx` (descriptor), `components/Pane/DesktopTabBar.tsx` (whole), `MobileTabBar.tsx` (whole), `components/Pane/index.tsx:60-135, 205-330, 690-850, 936-1069`, `components/PaneLayout.tsx`, `components/SessionCard.tsx:72-262, 327-402, 478-512, 562-940`, `components/SessionQuickActions.tsx`, `components/AutoApproveBadge.tsx`, `components/status-glyph.tsx`, `components/Projects/ProjectsSection.tsx` (whole), `ProjectCard.tsx` (props, render), `components/DevServers/DevServersSection.tsx`, `components/mobile/SwipeSidebar.tsx`, `components/FleetBar/FleetBar.tsx`, `lib/session-attention.ts`, `data/verdict-inbox/useAttentionCount.ts`, `lib/status-detector.ts` (status rules), `lib/status-tick.ts:230-255`, `lib/auto-steer.ts:51-65, 120-262`, `app/api/sessions/status/route.ts:36-50, 372-440`, `lib/notification-actions.ts:1-140`, `hooks/useGlobalKeybindings.ts`, `app/page.tsx:100-225, 606-625, 686-745, 776-818, 896-1020`, `components/Terminal/index.tsx:340-382, 520-600`, `components/ConfirmProvider.tsx` (focus return), `components/ui/dropdown-menu.tsx` (content, item, shortcut), `app/globals.css` (token block), `styles/themes.css` (block selectors), `components/StoaGuide.tsx` (structure and the four lines that name moved controls), the pinned strings in `test/a11y-wiring.test.ts`, `test/pane-ui-wiring.test.ts:1-110`, `test/theme-token-mapping.test.ts`, `test/mobile-tab-bar.test.tsx:1-60`, `test/desktop-view-sidebar-resize.test.tsx:12-90`.

Taken from the maps and the three designs, not re-read: the contrast figures of the status tokens; the Tailwind compile check of the recipes; `lib/platform.ts`, `lib/startup-commands.ts`, `lib/api-security.ts`, `lib/auth.ts`, `lib/providers/registry.ts` (signatures in the agents map); what each agent CLI's updater does (help text only, never run).

Second pass (the one that wrote the six remaining specs), read on `386c4bc` with `git show`: `lib/providers/registry.ts` (ids, `cli` names, helpers), `lib/startup-commands.ts:1-70`, `lib/platform.ts` (`isWindows`, `homeDir`, `resolveBinary`), `lib/api-security.ts:1-175`, `lib/auth.ts:95-135, 235-275`, `test/windows-hide-coverage.test.ts`, `app/api/tmux/kill-all/route.ts`, `app/api/readiness/route.ts`, `test/sensitive-read-route-security.test.ts:1-100`, `data/worktrees/{keys,queries}.ts`, `components/Sharing/SharingDialog.tsx:1-80`, `components/ui/dialog.tsx:45-100`, `components/ui/dropdown-menu.tsx` (exports, content, item, shortcut), `components/Pane/DesktopTabBar.tsx` (whole), `components/Pane/MobileTabBar.tsx` (whole), `components/Pane/index.tsx:205-240, 310-392, 700-800` and the drawer handles, `contexts/PaneContext.tsx:112-130`, `components/mobile/SwipeSidebar.tsx` (whole), `components/ContextMeter.tsx` (whole), `components/NotificationSettings.tsx:1-75, 270-338`, `components/QuickSwitcher.tsx` (whole), `lib/quick-switcher-commands.ts` (whole), `components/SidebarFooter.tsx` (whole), `components/SidebarRail.tsx` (whole), `components/ThemeToggle.tsx`, `lib/theme-config.ts:20-60, 255-310`, `components/Worktrees/WorktreesButton.tsx` (whole), `components/CostIndicator.tsx:1-110`, `components/views/AnalyticsView/CostPanel.tsx:1-40`, `components/views/DesktopView.tsx` (whole), `components/views/MobileView.tsx` (whole), `components/views/types.ts` (whole), `components/SessionList/index.tsx` (whole), `SessionListHeader.tsx`, `SessionList.types.ts`, `app/page.tsx:1-8, 268-276, 610-625, 684-712, 900-1019` and the binding table's chord lines, `lib/keybindings.ts:140-200`, `hooks/useViewport.ts`, `lib/clipboard.ts`, `data/verdict-inbox/useAttentionCount.ts:1-60`, `test/a11y-wiring.test.ts`, `test/pane-ui-wiring.test.ts`, `test/fleet-nav.test.ts`, `test/quick-switcher-commands.test.ts:1-60`, `test/bugfix-b011.test.ts:1-40`, `test/mobile-tab-bar.test.tsx`, `test/bugfix-b016.test.ts`, `test/desktop-view-sidebar-resize.test.tsx`, `test/mobile-view-wiring.test.tsx`, `test/pane-focus-guard.test.ts`. Also read: the Radix dialog, dropdown-menu and focus-scope builds in `node_modules` (focus return, `onCloseAutoFocus` order) and Tailwind's variant list (R6).

Fixed in the second pass: the R-DEFER comment and its scope (section 2.3; the old text said the deferred action runs after focus is back on the trigger, and applied the recipe to every menu); focus after a dialog closes (section 2.3, D22, smoke step 8: a dialog with no trigger closes to `<body>`; only the dialogs this redesign owns return focus); the QuickSwitcher prop wording and the compile-time exhaustiveness of `NAV_COMMANDS` (section 3.5); the menu row of section 4 (`test/notification-settings-sync.test.tsx` tests the hook, which no stream changes, so it was replaced by the new `test/notification-settings-panel.test.tsx`; the counts did not change); `classifyUpdate` now states its rule (section 3.7); R6.

Not run by the architect: tests, type-check, build, browser. The repository was not changed. The ownership check was run again at the end of the second pass, with a script outside the repository, over the table in section 4 and over the nine stream specs: 75 paths, 75 distinct, and the two lists match.
