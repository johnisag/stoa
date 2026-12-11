# Stream `row`: session row, one line, one signal, hover actions

Read first: `contract.md` sections 0, 1 (D10, D15 to D18), 2.1, 2.2 (R-DOT, R-ROW to R-ROW-ACTION-MD), 2.3 (the R-MENU item class; R-DEFER for reference only), 3.1 (the `statusGlyph` row), 3.3. Map: `maps/sidebar.md` (sections 3.1 to 3.3, 4.2, 5, 7).

Today a session row grows to two lines, carries up to eight coloured badges and shows its menu button all the time. You turn it into one fixed-height line: status dot, name, one quiet detail; actions appear on hover and on keyboard focus without moving anything.

## Files you own

| File                                 | State |
| ------------------------------------ | ----- |
| `components/SessionCard.tsx`         | edit  |
| `components/SessionQuickActions.tsx` | edit  |
| `components/AutoApproveBadge.tsx`    | edit  |
| `lib/session-row.ts`                 | new   |
| `test/session-row.test.ts`           | new   |
| `test/session-card-row.test.tsx`     | new   |

## Do not touch

`components/Projects/*` (stream tree renders your card), `components/SessionList/*`, `components/status-glyph.tsx` (stream calm), `lib/notification-actions.ts`, `test/a11y-wiring.test.ts`. Do not change `SessionCardProps` (`components/SessionCard.tsx:76-131`): two callers in other streams pass exactly today's props.

## What you provide (frozen)

```ts
// components/SessionCard.tsx: SessionCardProps UNCHANGED; export `SessionCard = memo(SessionCardComponent)` unchanged.

// components/AutoApproveBadge.tsx
export function AutoApproveBadge(props: { label?: boolean; className?: string }): React.ReactElement;
// label defaults to true (unchanged pill with text). className is merged last with cn().

// components/SessionQuickActions.tsx
export function useStopSession(sessionId: string, name: string): { stop: () => void; isPending: boolean };
export function SessionQuickActions(props: { sessionId: string; status: ...; hasPrompt?: boolean; name: string }): React.ReactElement | null;
// same props as today (:36-45)

// lib/session-row.ts (pure)
export type RowSignalTone = "danger" | "warn" | "info";
export interface RowSignal { id: string; tone: RowSignalTone; text: string; detail?: string }
export interface RowSignalInput {
  verifyStatus?: string | null; verifyOutput?: string | null; verifyRanAt?: string | null;
  budgetStage?: string; budgetParked?: boolean;
  rateLimited?: boolean; rateLimitResetAt?: number | null;
  conflictCount?: number;
  prNumber?: number | null; prStatus?: string | null;
  isFork?: boolean; muted?: boolean;
}
export function rowSignals(input: RowSignalInput, now: number): RowSignal[];
export function worstTone(signals: readonly RowSignal[]): RowSignalTone | null;
export type RowStatus = "idle" | "running" | "waiting" | "error" | "dead";
export function rowDetailLabel(status: RowStatus): "needs you" | "failed" | null;
export function formatRowTime(updatedAt: string, now: number): string;
export function statusWords(status: RowStatus): string;
```

## What you consume

- `statusGlyph(status)` from `@/components/status-glyph` (exists today, `:11`; stream calm changes what it draws, not its signature). Use it for the dot. Delete the duplicate `statusConfig` map in `SessionCard.tsx:146-175`. In your worktree it still draws today's palette (`text-blue-500` with `animate-spin`, `text-yellow-500` with `animate-pulse`, `text-red-500`, `status-glyph.tsx:14-20`) until calm merges, so your component test mocks it (Tests below) and never asserts on its classes.
- The colour utilities `bg-status-*` / `text-status-*` (stream calm). They compile to nothing in your worktree; that is expected.
- After the merge the `tmuxStatus` you receive is the display status: "waiting" means a prompt is on screen, a finished turn arrives as "idle" (contract D10). Code against the plain rule: waiting = needs you, error = failed.

## Steps

### 1. `lib/session-row.ts`

`rowSignals` returns every line that applies, in this order (first = most severe):

| #   | id                | when                                          | tone   | text                                                                                                                                                                                    | detail                        |
| --- | ----------------- | --------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1   | `verify`          | `verifyStatus === "fail"`                     | danger | `Verify failed`                                                                                                                                                                         | `verifyOutput` when non-empty |
| 2   | `budget`          | `budgetStage === "cap"`                       | danger | `Budget cap hit, parked (no new work is fed; you can still type)` when `budgetParked`, else `Budget cap hit`                                                                            |                               |
| 3   | `verify`          | `verifyStatus === "error"`                    | warn   | `Verify could not run`                                                                                                                                                                  | `verifyOutput` when non-empty |
| 4   | `budget`          | `budgetStage === "warn80"`                    | warn   | `At 80% of this session's budget`                                                                                                                                                       |                               |
| 5   | `rate-limit`      | `rateLimited`                                 | warn   | `Rate limited, resets in about Nm` when `rateLimitResetAt != null && rateLimitResetAt > now`, with `N = Math.max(1, Math.round((rateLimitResetAt - now) / 60000))`; else `Rate limited` |                               |
| 6   | `shared-checkout` | `conflictCount != null && conflictCount >= 2` | warn   | `N sessions share this working directory; their edits can overwrite each other. Run agents in separate git worktrees to isolate them` (today's advice, `SessionCard.tsx:676`, kept)     |                               |
| 7   | `verify`          | `verifyStatus === "pass"`                     | info   | `Verify passed`                                                                                                                                                                         |                               |
| 8   | `verify`          | `verifyStatus === "running"`                  | info   | `Verifying`                                                                                                                                                                             |                               |
| 9   | `pr`              | `prStatus` is a non-empty string              | info   | `Pull request #N: status` (omit `#N` when `prNumber` is null)                                                                                                                           |                               |
| 10  | `fork`            | `isFork`                                      | info   | `Forked session`                                                                                                                                                                        |                               |
| 11  | `muted`           | `muted`                                       | info   | `Notifications muted`                                                                                                                                                                   |                               |

At most one `verify` and one `budget` line can apply at a time. `worstTone` returns the tone of the first element or `null`. `rowDetailLabel`: `waiting` gives `"needs you"`, `error` gives `"failed"`, the rest `null`. `statusWords`: `running`, `needs you`, `failed`, `idle`, `stopped` (for `dead`). `formatRowTime(updatedAt, now)`: move today's `getTimeAgo` (`SessionCard.tsx:924-940`) here with `now` as a parameter: parse `updatedAt + "Z"`, then `now` under 1 minute, `Nm` under 60, `Nh` under 24, `Nd` under 7, else `toLocaleDateString()`.

### 2. `components/AutoApproveBadge.tsx`

Add `className?: string`. For `label === false` the button's class becomes
`text-status-error focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 md:h-7 md:w-7` merged with `className` through `cn(...)` (last, so the caller can override the size). The `label === true` branch keeps today's classes; only append `className`. Keep the `aria-label`, the tooltip and the `toast.warning` on click exactly as they are (`:25-52`).

### 3. `components/SessionQuickActions.tsx`

- Extract the mutation into `useStopSession(sessionId, name)`: it wraps today's respond mutation and error toast (`:85-100`: haptic, `respond.mutate({ sessionId, action: "stop" }, { onError: toast.error(...) })`) and returns `{ stop, isPending }`.
- The component renders one icon button, or `null`. It shows when `status !== "dead"` and the user has not just pressed it (keep the `acted` state and the effect that clears it on `[status, hasPrompt]`, `:53-58`). Do not call `cardActionsForStatus` any more (contract D17: a finished turn now arrives as idle and must stay stoppable; the server accepts stop for any live session).
- The button: `type="button"`, `aria-label={`Stop ${name}`}`, `title="Stop"`, icon `Square` at `h-3.5 w-3.5`, class = R-ROW-ACTION-MD plus `hover:text-status-error`:
  `text-muted-foreground hover:bg-background hover:text-foreground hover:text-status-error focus-visible:ring-ring/60 hidden h-6 w-6 shrink-0 items-center justify-center rounded-md outline-none transition-[color,background-color,opacity] focus-visible:ring-2 focus-visible:ring-inset md:inline-flex md:pointer-coarse:hidden md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100`
  (write `hover:text-status-error` only; drop `hover:text-foreground` for this button so the two do not fight).
- Keep the wrapper's `stopPropagation` on click and pointer down (`:64-70`) so pressing Stop never selects the row. Remove the `META` map with its raw red classes.

### 4. `components/SessionCard.tsx`: the row

Target markup (class strings are the contract's recipes; copy them from `contract.md` section 2.2):

```
<div R-ROW  data-session-row  onClick={handleCardClick}>
  {select mode: checkbox button (recipe "Multi-select checkbox"), aria-label="Select session", aria-pressed}
  {editing ? <input (recipe "Rename input") /> :
    <button type="button" data-row-primary R-ROW-PRIMARY
            aria-current={isActive ? "true" : undefined}
            title={`${session.name} · ${statusWords(status)}${preview ? ` · ${preview}` : ""}`}>
      {statusGlyph(status)}
      {isWorker && <span (recipe "Worker agent tag")>{session.agent_type}</span>}
      <span className="min-w-0 flex-1 truncate [font-medium when active]">{session.name}</span>
      <span className="sr-only">, {statusWords(status)}</span>
    </button>}
  {auto_approve && <AutoApproveBadge label={false} className="h-full w-5 max-md:pointer-events-none md:h-6 md:w-6" />}
  {signals.length > 0 && <Tooltip><TooltipTrigger asChild><button type="button" data-row-signal R-SIGNAL aria-label={...}>icon</button></TooltipTrigger><TooltipContent>lines</TooltipContent></Tooltip>}
  <span R-DETAIL + tone>{rowDetailLabel(status) ?? <TimeAgo updatedAt={session.updated_at} />}</span>
  <span R-ROW-ACTIONS>
    {!isInSelectMode && <SessionQuickActions .../>}
    {!isInSelectMode && onRename && <button R-ROW-ACTION-MD aria-label={`Rename ${session.name}`} title="Rename"><Pencil/></button>}
    <DropdownMenu ...><DropdownMenuTrigger asChild onClick={stop}><button type="button" R-ROW-ACTION aria-label="Session actions"><MoreHorizontal/></button></DropdownMenuTrigger>...</DropdownMenu>
  </span>
</div>
```

Rules:

1. **One height.** The root is `h-11 md:h-8` in every state: idle, running, waiting, error, dead, active, selected, editing, select mode, with or without signals. Remove `min-h-[44px] md:min-h-0`, `py-1.5`, the second preview line (`:641-647`) and the `showPreview` branch (`:216-221`); the preview text moves into the primary button's `title` (only while running or waiting, as today). On touch there is no hover: the Quick Switcher rows already show the same preview (`QuickSwitcher.tsx:600-606`, `:648-653`; contract 6.2).
2. **Fill.** `hover:bg-sidebar-accent/60` at rest; `bg-sidebar-accent` when `isActive || isSelected`. Delete `bg-primary/20`, `bg-primary/10`, `bg-yellow-500/5`, `bg-red-500/5` (`:568-575`).
3. **The primary button** has no `onClick` of its own: its click bubbles to the root's `handleCardClick` (`:327-349`), which keeps shift-click selection and select mode exactly as today. It makes the row reachable with Tab and activatable with Enter and Space. Do not wrap it in the status tooltip; the status word is in `title` and in the `sr-only` span.
4. **Badges fold into one signal.** Delete the seven inline badges (`:660-808`: muted, fork, shared checkout, PR, rate limit, budget, verify). Compute
   `const signals = rowSignals({ verifyStatus, verifyOutput, verifyRanAt, budgetStage, budgetParked, rateLimited, rateLimitResetAt, conflictCount, prNumber: session.pr_number, prStatus: session.pr_status, isFork: !!session.parent_session_id, muted }, Date.now())`.
   Show the signal button only when `worstTone(signals)` is `"danger"` or `"warn"` (contract R-SIGNAL, D18: status by exception). A row whose signals are all info (verify passed, verifying, PR, fork, muted) renders no signal button; its lines are in More. Icon: `TriangleAlert`, `h-3.5 w-3.5`, coloured `text-status-error` for danger and `text-muted-foreground` for warn (amber means needs you only). `aria-label`: the line texts (below) joined with `". "`. Tooltip content: one line per signal, and under a `verify` line with `detail` a `<pre className="mt-1 max-w-xs text-[10px] whitespace-pre-wrap">`. `TooltipContent side="right" className="max-w-xs"`. The button's click must `stopPropagation` (it must not select the row).
   Line text: one small function in `SessionCard.tsx`, used by the tooltip, the `aria-label` and the More menu lines (rule 9), so the three always agree. It returns `signal.text`, plus ` · ${new Date(verifyRanAt + "Z").toLocaleTimeString()}` for a `verify` line when `verifyRanAt` is set (as today, `:786-791`), plus ` · ${new Date(rateLimitResetAt).toLocaleTimeString()}` for the `rate-limit` line when `rateLimitResetAt != null && rateLimitResetAt > Date.now()` (today's reset clock time, `:725`). `lib/session-row.ts` stays free of locale formatting.
5. **The shield stays on the row**, always visible, left of the signal.
6. **Detail.** `needs you` (class adds `text-status-waiting font-medium`), `failed` (`text-status-error font-medium`), otherwise the relative time (`text-muted-foreground`), now always rendered instead of hover-only (`:813-817`). Keep `TimeAgo` as its own small component on the shared 30 s ticker (`:917-922`) and make it call `formatRowTime(updatedAt, Date.now())`.
7. **Actions.** Stop and Rename are desktop-pointer only (R-ROW-ACTION-MD); More is always present on touch (R-ROW-ACTION). Rename calls `setIsEditing(true)` and stops propagation. Icons `h-3.5 w-3.5`.
8. **Pinned strings.** `test/a11y-wiring.test.ts:33-41` requires `md:focus-visible:opacity-100` and `md:data-[state=open]:opacity-100` in this file; both are part of R-ROW-ACTION. Keep `aria-label="Session actions"` on the More button.
9. **The menu** (`renderMenuItems`, `:357-560`) keeps every item it has. Add at its top, for both the dropdown and the context menu, in this order:
   - when `auto_approve`: a non-interactive line `Auto-approve is on: this agent runs tool calls without asking` in `text-status-error` (`px-2 py-1 text-xs`);
   - one non-interactive line per signal (the line text of rule 4, `text-muted-foreground px-2 py-1 text-xs`, with a leading 6 px dot `h-1.5 w-1.5 rounded-full` in the tone colour: `bg-status-error` for danger, `bg-muted-foreground` for warn (grey like the row icon, D18: amber is only for needs you), `bg-muted-foreground/50` for info);
   - a separator when any line was rendered;
   - `Stop session` (icon `Square`) when `status !== "dead"`, calling `useStopSession(...).stop`;
   - `Open pull request #N` (icon `GitPullRequest`) when `session.pr_url` is set, calling `window.open(session.pr_url, "_blank", "noopener,noreferrer")`. This replaces the PR badge link, which today is the only link to the PR from the sidebar. If the existing `onCreatePR` item (`:481-494`) would also render "Open PR", do not render both: skip yours when that one shows.
     This is the touch and keyboard path for the signals, Stop and Rename (Rename is already an item).
     Touch height: every `MenuItem` and `MenuSubTrigger` that `renderMenuItems` renders, in both variants (dropdown and context menu), gets `className` tokens `min-h-11 md:min-h-7 md:py-1` (contract R-MENU item: 44 px on phones, 28 px on desktop; today's items are `py-1.5`, about 32 px). Merge with any class an item already has.
10. Remove `AGENT_BADGE` (`:140-144`) and use the neutral tag for every worker.
11. Keep untouched: the context menu wrapper, every modal at the bottom (`:853-905`), `React.memo`, the stable-callback comments, `EMPTY_GROUPS` / `EMPTY_PROJECTS`, the rename effect and blur guard, `useSessionMute`, `previewUrl`, and the More menu's click guard `<DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>` (`:841`). The menu content is portalled, but React events bubble through the portal to the row's `handleCardClick`; without the guard, choosing Rename or Stop session in More also selects the row.
12. Remove imports that became unused. Do not import from `lib/notification-actions` any more in this file if nothing else needs it.

## Tests

`test/session-row.test.ts` (node):

- "orders signals most severe first": an input with every field set returns ids in the order `verify(fail)`, `budget(cap)`, `rate-limit`, `shared-checkout`, `pr`, `fork`, `muted` and tones danger, danger, warn, warn, info, info, info.
- "one line per family": `verifyStatus: "pass"` with `budgetStage: "warn80"` gives `budget` (warn) before `verify` (info).
- "rate limit text": reset 5 minutes ahead gives `Rate limited, resets in about 5m`; reset in the past or null gives `Rate limited`; 10 seconds ahead gives `1m`.
- "shared checkout needs two": `conflictCount` 0, 1, undefined give no line; 3 gives exactly `3 sessions share this working directory; their edits can overwrite each other. Run agents in separate git worktrees to isolate them`.
- "verify detail": fail with output carries `detail`; pass carries none.
- "nothing gives nothing": `rowSignals({}, 0)` is `[]` and `worstTone([])` is `null`.
- "detail label": waiting, error, idle, running, dead.
- "time": 30 s gives `now`; 59 min `59m`; 60 min `1h`; 23 h `23h`; 24 h `1d`; 6 d `6d`; 8 d gives a string that is not `8d`.
- "status words": dead is `stopped`, waiting is `needs you`.

`test/session-card-row.test.tsx` (jsdom). Mock what the card pulls in that needs a network or a provider; wrap in `TooltipProvider`. One fixture session. The mocks:

- `@/hooks/useSessionMute` (localStorage only, but keep the test deterministic);
- the respond mutation, which `SessionQuickActions.tsx:12` imports from `@/data/sessions/queries` (not `@/data/sessions`, which does not re-export it; it calls `useQueryClient`/`useMutation`, `queries.ts:133-136`): `const state = vi.hoisted(() => ({ respond: vi.fn() }));` and `vi.mock("@/data/sessions/queries", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/data/sessions/queries")>()), useRespondToSession: () => ({ mutate: state.respond, isPending: false }) }));`
- the status dot, so the hue test does not see calm's old glyph: `vi.mock("@/components/status-glyph", async () => { const { createElement } = await import("react"); return { statusGlyph: (s?: string) => createElement("span", { "data-testid": "status-dot", "data-status": s ?? "none" }) }; });`
- the modals need no mock: they mount only when open (`SessionCard.tsx:857-898`).
- "the row is one fixed height in every state": for each of idle, running, waiting, error, dead, active, selected, select mode, and a card given every badge input at once, the element `[data-session-row]` has the class tokens `h-11` and `md:h-8` and no token starting with `min-h-` or `py-`.
- "no hue at rest": for the same cases the rendered HTML matches none of `/(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/` and does not contain `bg-primary`.
- "one signal icon": every badge input at once renders exactly one `[data-row-signal]`; no input renders none; its accessible name contains `Verify failed` and `Notifications muted`; a status dot with `data-status` equal to the row's status is rendered.
- "signal by exception": info-only input (`prStatus: "open"`, `muted: true`) renders no `[data-row-signal]`; warn-only input (`conflictCount: 2`) renders one whose icon has the class token `text-muted-foreground` and not `text-status-waiting`; danger input (`verifyStatus: "fail"`) renders one whose icon has `text-status-error`.
- "reset time is kept": `rateLimited` with `rateLimitResetAt` 5 minutes ahead: the signal's accessible name contains `new Date(rateLimitResetAt).toLocaleTimeString()`.
- "the shield stays": `auto_approve: 1` renders the button named `Auto-approve is on — this agent runs tool calls without asking` next to the signal, also when there are signals.
- "detail": waiting shows `needs you`; error shows `failed`; idle shows a time and neither word.
- "keyboard reachable": the `[data-row-primary]` button exists, has `aria-current="true"` only when `isActive`, and clicking it calls `onSelect` with the id; shift-click calls `onToggleSelect` instead.
- "stop": a button named `Stop <name>` exists for idle, running, waiting and error, and not for dead; clicking it calls the stop mutation once and does not call `onSelect`.
- "rename": the `Rename <name>` button swaps the primary button for an input; Escape restores the name.
- "menu carries the touch path": open the More menu; it lists `Stop session`, and `Open pull request #12` when `pr_url` is set, and one line per signal; every `menuitem` has the class tokens `min-h-11` and `md:min-h-7`.
- "choosing from More does not select the row": open More, click `Rename`, then open it again and click `Stop session`: `onSelect` was never called (the `:841` click guard).
- "actions are revealed, not laid out": the More trigger has the class tokens `md:opacity-0`, `md:focus-visible:opacity-100`, `md:data-[state=open]:opacity-100`; the actions wrapper has `md:w-0`.

## Acceptance

1. `tsc --noEmit` exits 0; both new test files pass; `test/a11y-wiring.test.ts` and `test/notification-actions.test.ts` pass unchanged; the whole unit project passes.
2. `SessionCard.tsx` has no `animate-`, no raw palette class, no `primary`.
3. `SessionCardProps` is byte-identical to `main` (`git diff` shows no change inside the interface).
4. The card still renders inside `components/SessionList/GroupSection.tsx` and `components/Projects/ProjectsSection.tsx` without any change to those files.
5. `git diff --stat` shows exactly the six files above. Prettier is clean on them.
