# Stream `tree`: project labels, five-idle cap, Servers (N) row

Read first: `contract.md` sections 0, 1 (D10, D19, D20), 2.1, 2.2 (R-LABEL, R-QUIET-ROW, "Other row parts"), 3.3. Map: `maps/sidebar.md` (sections 2, 3.1, 4.3, 4.4, 5.3, 5.6, 7).

Today a project is a bold row with a tree line under it, every session of the project is listed, and each dev server is a bordered card in the tree. You turn the project into a quiet label, cap the idle sessions at five per project, and fold the dev servers into one collapsed row.

## Files you own

| File                                          | State |
| --------------------------------------------- | ----- |
| `components/Projects/ProjectsSection.tsx`     | edit  |
| `components/Projects/ProjectCard.tsx`         | edit  |
| `lib/session-list-cap.ts`                     | new   |
| `components/DevServers/ProjectServersRow.tsx` | new   |
| `test/session-list-cap.test.ts`               | new   |
| `test/project-servers-row.test.tsx`           | new   |
| `test/projects-section-cap.test.tsx`          | new   |

## Do not touch

`components/SessionCard.tsx` (stream row; you only render it), `components/SessionList/*` (stream shell; it passes you today's props), `components/SessionList/GroupSection.tsx` (nobody's; stays as it is), `components/DevServers/DevServerCard.tsx`, `components/DevServers/DevServersSection.tsx`, `components/DevServers/index.ts` (do not add your new file to the barrel; import it by path), `stores/sessionSelection.ts`, `lib/session-navigation.ts`, `test/a11y-wiring.test.ts`.

## What you provide (frozen)

```ts
// components/Projects/ProjectsSection.tsx: ProjectsSectionProps UNCHANGED (:34-63).
// components/Projects/ProjectCard.tsx: ProjectCardProps UNCHANGED (:38-51).

// lib/session-list-cap.ts (new, pure)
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
  cap?: number // default IDLE_SESSION_CAP
): CappedSessions<T>;

// components/DevServers/ProjectServersRow.tsx (new)
export function ProjectServersRow(props: {
  servers: readonly { status: DevServerStatus }[];
  children: React.ReactNode; // the DevServerCards, rendered only while expanded
}): React.ReactElement | null; // null when servers is empty
```

## What you consume

- `SessionCard` with exactly today's props (`components/Projects/ProjectsSection.tsx:305-356` and `:399-454`). Do not add or remove a prop you pass: stream row keeps the interface as it is.
- The colour utilities `bg-status-running`, `bg-status-error`, `text-status-error` (stream calm). They compile to nothing in your worktree; that is expected.
- After the merge `sessionStatuses[id].status` is the display status: "waiting" means a prompt is on screen, a finished turn arrives as "idle" (contract D10). That is what makes the cap useful. Code against the plain rule below and do not look at `hasPrompt` yourself.

## Steps

### 1. `lib/session-list-cap.ts`

```ts
export function capIdleSessions<T>(sessions, isPinned, cap = IDLE_SESSION_CAP) {
  const limit = Math.max(0, Math.floor(cap));
  const visible: T[] = [];
  let shown = 0;
  let hiddenCount = 0;
  for (const session of sessions) {
    if (isPinned(session)) visible.push(session);
    else if (shown < limit) {
      visible.push(session);
      shown++;
    } else hiddenCount++;
  }
  return { visible, hiddenCount };
}
```

Pinned sessions do not use up the cap. The list arrives newest first (`lib/db/queries/sessions.ts:23`, `ORDER BY updated_at DESC`), so the five idle sessions that stay are the five most recently used. Do not sort.

### 2. `components/DevServers/ProjectServersRow.tsx`

A client component with one piece of state, `open` (starts `false`, not persisted).

- `if (servers.length === 0) return null;` (after the `useState` call).
- A `<button type="button" aria-expanded={open}>` with the R-QUIET-ROW class:
  `text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8`
  containing, in order:
  - `ChevronRight` with `h-3 w-3 shrink-0 transition-transform duration-200`, plus `rotate-90` when open;
  - the text `Servers (N)` where N is `servers.length`;
  - a state dot, only when it says something: `<span aria-hidden="true" className="ml-auto h-1.5 w-1.5 rounded-full bg-status-error" />` when any server is `failed`; else the same with `bg-status-running` when any server is `running`; no dot otherwise. Write the two class strings as two complete literals;
  - `<span className="sr-only">` with `, a server failed` or `, running` to match the dot (empty when there is no dot).
- While open, `<div className="space-y-1 py-1 pl-2">{children}</div>` after the button. While closed the children are not rendered at all.
- Import `DevServerStatus` as a type from `@/lib/db` (the way `components/DevServers/DevServerCard.tsx:19` does).

### 3. `components/Projects/ProjectCard.tsx`: the project becomes a label

Replace `cardContent` (`:179-264`). Target:

```tsx
const cardContent = (
  <div className="group flex h-11 w-full items-center gap-1 rounded-md px-2 md:h-7">
    {isEditing ? (
      <input ... className="bg-background ring-ring/60 h-6 min-w-0 flex-1 rounded-sm px-1 text-xs ring-1 outline-none" />
    ) : (
      <button
        type="button"
        onClick={handleClick}
        aria-expanded={project.expanded}
        title={summary}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex h-full min-w-0 flex-1 items-center gap-1 rounded-md text-left text-xs outline-none transition-colors focus-visible:ring-2"
      >
        <ChevronRight className={cn(
          "h-3 w-3 shrink-0 transition-[transform,opacity] duration-200",
          project.expanded
            ? "rotate-90 opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 pointer-coarse:opacity-100"
            : "opacity-100"
        )} />
        <span className="text-foreground min-w-0 flex-1 truncate">{project.name}</span>
        {!project.expanded && (
          <span aria-hidden="true" className="shrink-0 tabular-nums">{sessionCount}</span>
        )}
      </button>
    )}
    {hasActions && ( ...the existing DropdownMenu, with the trigger below... )}
  </div>
);
```

Rules:

1. The click handler moves from the row `<div>` to the toggle button (a click on both would toggle twice). `handleClick` itself stays (`:110-114`).
2. `summary` is the hover text and the accessible description: `` `${project.name} · ${sessionCount} ${sessionCount === 1 ? "session" : "sessions"}` `` plus, when `runningDevServers.length > 0`, `` ` · ${n} dev server${n > 1 ? "s" : ""} running` ``. This is where the running-servers readout of today's row (`:222-238`) goes; delete that green icon and its tooltip. The prop stays in the interface and stays passed.
3. The session count shows only while the project is collapsed.
   3a. The project name is `text-foreground` (contract R-LABEL); the chevron and the count inherit the button's muted colour. Quiet text on `background` is below 4.5:1 in three light themes (contract D26), and the name is the label that carries information.
4. The rename input keeps its handlers (`:200-213`) and gets the class shown above. While renaming, the toggle button is not rendered.
5. The actions trigger becomes a plain button with the R-ROW-ACTION class:
   `<button type="button" aria-label="Project actions" className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none transition-[color,background-color,opacity] focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100">` with `<MoreHorizontal className="h-3.5 w-3.5" />`.
   Keep `DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}` and the content as they are.
   **Pinned strings** (`test/a11y-wiring.test.ts:33-45`): this file must contain `md:focus-visible:opacity-100`, `md:data-[state=open]:opacity-100` and `aria-label="Project actions"`. All three are in the button above.
6. The delete item's `text-red-500 focus:text-red-500` (`:168`) becomes `text-status-error focus:text-status-error`.
7. Keep: `renderMenuItems` and every item in it, the `ContextMenu` wrapper (`:267-274`), the rename effect and the blur guard (`:83-108`).
8. Remove the imports that became unused (`Button`, the three `Tooltip` names). `Server` is still used by the menu.

### 4. `components/Projects/ProjectsSection.tsx`

Layout:

- Outer wrapper (`:204`): `<div>` with no spacing class.
- Per-project wrapper (`:211`): `className="mt-2 first:mt-0"`.
- Content wrapper (`:256`): `className="min-h-0 space-y-px"` (the tree line and its indent go: no `border-l`, no `ml-3`, no `pl-1.5`).
- Keep the grid-rows collapse animation (`:249-255`) exactly.
- Session wrapper (`:302`): `space-y-px` instead of `space-y-0.5`.
- Workers count (`:359-363`): `<span title={`${workers.length} workers`} className="bg-muted text-muted-foreground shrink-0 rounded px-1 text-[10px]">`.
- Workers container (`:368`): `className="space-y-px pl-4"`.
- Live-output toggle (`:377-396`): keep `title`, `aria-label`, `aria-expanded` and the two icons; class becomes
  `text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex w-11 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:w-5`.
- The empty project's "New session" (`:286-294`): a plain `<button type="button">` with the R-QUIET-ROW class (step 2) and `<Plus className="h-3 w-3 shrink-0" />`. Same condition as today.

The cap (contract D19):

```ts
// Project ids the user expanded past the cap. Not persisted: a reload starts capped again.
const [showAll, setShowAll] = useState<Set<string>>(new Set());
```

Inside the per-project render:

```ts
const busy = (id: string) => {
  const s = sessionStatuses?.[id]?.status;
  return s === "running" || s === "waiting" || s === "error";
};
// Always shown: running, needs you, failed, the session in view, and a conductor with such a worker.
const isPinned = (session: Session) =>
  session.id === activeSessionId ||
  busy(session.id) ||
  (workersByConduct[session.id] ?? []).some(
    (w) => w.id === activeSessionId || busy(w.id)
  );

const capped = capIdleSessions(projectSessions, isPinned);
const expandedAll = showAll.has(project.id);
// Multi-select needs every row on screen: a selected row must never be hidden.
const visibleSessions =
  isInSelectMode || expandedAll ? projectSessions : capped.visible;
```

Render `visibleSessions.map(...)` where `projectSessions.map(...)` is today (`:297`). Directly after the sessions, when `!isInSelectMode && capped.hiddenCount > 0`, render one R-QUIET-ROW button:

```tsx
<button
  type="button"
  aria-expanded={expandedAll}
  onClick={() => toggleShowAll(project.id)}
  className="...R-QUIET-ROW..."
>
  {expandedAll ? "Show less" : `Show ${capped.hiddenCount} more`}
</button>
```

`toggleShowAll` adds or removes the id in a new `Set` (copy the shape of `toggleWorkerTerminal`, `:107-114`). Do not prune the set when projects go away (it holds at most one id per project and dies with the page).

Do not change `allSessionIds` (`:132-152`): range selection keeps running over the full list. The first selection turns the cap off, so nothing selected is ever out of sight.

Servers (contract D20): delete the dev-server block at the top of the content (`:257-280`) and render, after the sessions and after the "Show N more" row:

```tsx
<ProjectServersRow servers={projectDevServers}>
  {projectDevServers.map((server) => (
    <DevServerCard key={server.id} server={server} ...the same five handlers as today (:264-276)... />
  ))}
</ProjectServersRow>
```

Keep `runningDevServersByProject` and keep passing `runningDevServers` to `ProjectCard` (it feeds the label's description). Keep every memo and its comment. Remove the `Button` import if nothing else uses it.

## Tests

`test/session-list-cap.test.ts` (node):

- "the cap is five": `IDLE_SESSION_CAP === 5`; ten unpinned give 5 visible and `hiddenCount` 5.
- "keeps order": the visible ids are the first five, in input order.
- "a pinned session beyond the cap is visible": pin the ninth; it is visible, after the first five, and `hiddenCount` is 4.
- "pinned sessions do not use up the cap": three pinned first, then eight unpinned: 8 visible, `hiddenCount` 3.
- "cap 0 shows only pinned"; "a negative cap is 0"; "a fractional cap is floored" (`2.9` shows 2).
- "empty in, empty out"; "does not change the input array" (compare a copy).
- "counts add up": `visible.length + hiddenCount === sessions.length` for each case above.

`test/project-servers-row.test.tsx` (jsdom):

- "renders nothing without servers": `container` is empty.
- "is one collapsed row": a button named `Servers (3)` with `aria-expanded="false"`; the child test node is not in the document.
- "expands in place and collapses again": click, the child is in the document and `aria-expanded="true"`; click again, gone.
- "red dot when a server failed": one `failed` among running ones gives an element with the class token `bg-status-error` and none with `bg-status-running`.
- "green dot when one runs and none failed": `bg-status-running`.
- "no dot when all are stopped or starting".
- "one fixed height": the button has the class tokens `h-11` and `md:h-8`.

`test/projects-section-cap.test.tsx` (jsdom). Mock by path: `@/components/SessionCard` (a stub that renders `<div data-testid="session">{session.name}</div>`), `@/components/MiniTerminal`, `@/components/DevServers/DevServerCard` (a stub `<div data-testid="server" />`), `@/hooks/useBackendType` (returns `"tmux"`), `next-themes` (`useTheme` returns `{ theme: "dark", resolvedTheme: "dark" }`). Use the real `selectionStore`; call `selectionActions.clear()` in `afterEach`. Fixtures: one expanded project `p1`, sessions with `project_id: "p1"`.

- "shows five idle sessions and Show 3 more": eight idle sessions give 5 stubs and a button named `Show 3 more`.
- "Show N more reveals all, Show less caps again": click, 8 stubs and a button `Show less` with `aria-expanded="true"`; click, 5 stubs.
- "the session in view always shows": `activeSessionId` = the eighth gives 6 stubs and `Show 2 more`.
- "running, needs-you and failed sessions always show and do not use up the cap": three with status `running`, `waiting`, `error` plus eight idle give 8 stubs and `Show 3 more`.
- "a conductor with a busy worker always shows": the seventh idle session has a worker (`conductor_session_id`) whose status is `running`; the seventh is rendered.
- "five idle sessions show no extra row": no button whose name starts with `Show`.
- "multi-select turns the cap off": `act(() => selectionActions.toggle(firstId))` gives 8 stubs and no `Show` button.
- "each project caps on its own": two projects with eight idle sessions each give 10 stubs and two `Show 3 more` buttons; expanding one leaves the other capped.
- "servers fold into one row": two dev servers give a button `Servers (2)` and no `server` stub; after a click, two stubs.
- "the project label is a toggle": a button with the project's name and `aria-expanded="true"`; clicking it calls `onToggleProject("p1", false)`; with `expanded: false` the label shows the count `8`, with `expanded: true` it does not; the element whose text is the project's name has the class token `text-foreground`.

## Acceptance

1. `tsc --noEmit` exits 0; the three new test files pass; `test/a11y-wiring.test.ts` passes unchanged; the whole unit project passes.
2. `ProjectsSection.tsx` and `ProjectCard.tsx` contain no `primary`, no raw palette class (`green-`, `red-`), no `border-l`.
3. `ProjectsSectionProps` and `ProjectCardProps` are byte-identical to `main`.
4. With eight idle sessions in a project the DOM holds five session rows for it; selecting any hidden session elsewhere (quick switcher, Alt+arrows) makes it the session in view and therefore visible.
5. `git diff --stat` shows exactly the seven files above. Prettier is clean on them.
