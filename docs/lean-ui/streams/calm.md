# Stream `calm`: calm tokens, status dot, attention bar, guide

Read first: `contract.md` sections 0, 1 (D10 to D13, D26), 2.1, 2.2 (R-DOT), 2.5, 3.2. Map: `maps/tokens.md` (sections 0, 4.1, 8.A, 9.2) and `maps/desktop-shell.md` (3b, FleetBar).

You own the colour tokens every other stream types, the one status dot, and the bar that appears when a session needs you. Other streams call what you provide by name; do not rename anything.

## Files you own

| File                               | State           |
| ---------------------------------- | --------------- |
| `app/globals.css`                  | edit            |
| `styles/themes.css`                | edit            |
| `components/status-glyph.tsx`      | edit            |
| `components/FleetBar/FleetBar.tsx` | edit            |
| `lib/session-attention.ts`         | edit (add only) |
| `components/StoaGuide.tsx`         | edit            |
| `test/calm-tokens.test.ts`         | new             |
| `test/status-glyph.test.tsx`       | new             |
| `test/attention-bar.test.tsx`      | new             |

## Do not touch

Everything else. In particular: `components/ui/*`, `components/SessionCard.tsx`, `components/SidebarRail.tsx`, the views, `test/theme-token-mapping.test.ts`, `test/terminal-scrollbar-css.test.ts`, `test/a11y-wiring.test.ts`, `test/session-attention.test.ts`. Do not change any existing token value except `--radius`. Do not override `--shadow-*`. Do not add a CSS rule that starts with `@media (pointer: coarse) {` (a test forbids that exact string).

## What you provide (frozen)

```css
/* app/globals.css, inside `@theme inline { }`, directly after the `--color-card: hsl(var(--card));` line (:63) */
--color-status-running: hsl(var(--status-running));
--color-status-waiting: hsl(var(--status-waiting));
--color-status-error: hsl(var(--status-error));

/* app/globals.css:72 */
--radius: 0.5rem; /* was 0.625rem */

/* styles/themes.css, the first `:root {` block (:25) */
--status-running: 152 74% 25%;
--status-waiting: 36 100% 28%;
--status-error: 3 70% 42%;

/* styles/themes.css, the `.dark {` block (:285) */
--status-running: 153 60% 53%;
--status-waiting: 38 90% 61%;
--status-error: 4 100% 69%;
```

Do not add the tokens to the 16 variant blocks: `:root[data-theme-variant=...]` inherits from `:root` and `.dark[data-theme-variant=...]` from `.dark`. The mapping lines must be written exactly as above: `test/theme-token-mapping.test.ts` looks for the literal `--color-<token>: hsl(var(--<token>));` for every token of the first `:root {` block.

```ts
// components/status-glyph.tsx: signature unchanged
export function statusGlyph(
  status: StatusValue | undefined
): React.ReactElement;

// lib/session-attention.ts: added; every existing export and its behaviour stay
export interface AttentionBarState<T> {
  chips: T[]; // sessions that need you, most urgent first
  count: number; // chips.length
  visible: boolean; // at least one chip is not the session in view
}
export function attentionBarState<T extends { id: string }>(
  sessions: T[],
  statuses: Record<string, { status: SessionStatusValue }> | undefined,
  activeSessionId?: string | null
): AttentionBarState<T>;

// components/FleetBar/FleetBar.tsx: FleetBarProps unchanged
// { sessions: Session[]; sessionStatuses: Record<string, SessionStatus>; activeSessionId?: string; onSelect: (id: string) => void }
```

## What you consume

Nothing from another stream. Note for understanding only: after the merge, `app/page.tsx` (stream shell) hands the shell statuses in which "waiting" already means "a prompt is on screen" (contract D10). So in your code "needs you" is simply `needsAttention(status)` as it exists today (`lib/session-attention.ts:18-22`): waiting or error. Do not look at `hasPrompt` yourself.

## Steps

### 1. Tokens

Make the four CSS edits above. Nothing else in the two files changes.

### 2. Status dot (`components/status-glyph.tsx`)

Replace the five lucide glyphs (`:14-26`) with one static 8 px shape per status. Return `<span aria-hidden="true" className={...} />` with exactly these classes:

| status                             | className                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `running`                          | `bg-status-running ring-status-running/25 block size-2 shrink-0 rounded-full ring-2` |
| `waiting`                          | `bg-status-waiting block size-2 shrink-0 rounded-full`                               |
| `error`                            | `bg-status-error block size-2 shrink-0 rotate-45 rounded-[1px]`                      |
| `idle`                             | `bg-muted-foreground/50 block size-2 shrink-0 rounded-full`                          |
| `dead`, `undefined`, anything else | `border-muted-foreground/50 block size-2 shrink-0 rounded-full border`               |

No spinner, no pulse: nothing in the shell animates at rest. Keep the file's type import and its doc comment (update the comment to say the shapes differ so state does not depend on colour alone). Remove the lucide imports that are no longer used.

### 3. `attentionBarState` (`lib/session-attention.ts`)

Add the function at the end of the file. Semantics, exactly:

1. `ranked = rankSessionsByAttention(sessions, statuses ?? {})` (existing function, existing order).
2. `chips = ranked.filter((s) => needsAttention(statuses?.[s.id]?.status))`.
3. `count = chips.length`.
4. `visible = chips.some((s) => s.id !== activeSessionId)`.

Check the parameter types of `rankSessionsByAttention` (`:84-143`) and adapt the call so there is no cast; if it needs `T extends { id: string }` it already matches. Also fix the file's header comment (`:1-8`): it speaks of "the header badge"; say "the attention bar" instead.

### 4. Attention bar (`components/FleetBar/FleetBar.tsx`)

Rewrite the body of the component; keep the file, the export (`FleetBar = memo(...)`), and the props.

- Compute `const { chips, count, visible } = useMemo(() => attentionBarState(sessions, sessionStatuses, activeSessionId), [sessions, sessionStatuses, activeSessionId]);`
- `if (!visible) return null;` This is the whole show/hide rule. The bar never renders "All caught up" and never renders idle or running totals. Delete `CHIP_STYLE`, the pill, and the trailing counts.
- `const label = count === 1 ? "1 needs you" : `${count} need you`;`
- Render a fragment with two siblings:

Desktop bar (hidden below `md`):

```tsx
<div
  role="toolbar"
  aria-label={`Sessions that need you: ${label}`}
  className="bg-background hidden h-8 shrink-0 items-center gap-1.5 overflow-x-auto border-b px-2 text-xs md:flex"
>
  <span className="text-status-waiting shrink-0 px-1 font-medium">{label}</span>
  {chips.map((session) => {
    const isActive = session.id === activeSessionId;
    const status = sessionStatuses[session.id]?.status;
    const words = status === "error" ? "failed" : "needs you";
    return (
      <button
        key={session.id}
        type="button"
        onClick={() => onSelect(session.id)}
        title={`${session.name}: ${words}`}
        aria-label={`${session.name}, ${words}`}
        aria-current={isActive ? "true" : undefined}
        className={cn(
          "text-foreground hover:bg-sidebar-accent focus-visible:ring-ring/60 flex h-6 max-w-[16ch] shrink-0 items-center gap-1.5 rounded-md px-1.5 transition-colors outline-none focus-visible:ring-2",
          isActive && "bg-sidebar-accent"
        )}
      >
        {statusGlyph(status)}
        <span className="truncate">{session.name}</span>
      </button>
    );
  })}
</div>
```

Phone button (hidden from `md` up), one 44 px target that goes to the first chip that is not the session in view:

```tsx
const next = chips.find((s) => s.id !== activeSessionId) ?? chips[0];
<button
  type="button"
  onClick={() => onSelect(next.id)}
  aria-label={`${label}. Go to ${next.name}`}
  className="bg-background focus-visible:ring-ring/60 flex h-11 w-full shrink-0 items-center gap-2 border-b px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset md:hidden"
>
  {statusGlyph(sessionStatuses[next.id]?.status)}
  <span className="text-status-waiting shrink-0 font-medium">{label}</span>
  <span className="text-muted-foreground min-w-0 truncate">{next.name}</span>
</button>;
```

Pinned string (do not reformat it away): `test/a11y-wiring.test.ts:13-17` requires the text `aria-current={isActive ? "true" : undefined}` in this file.

Update the file's doc comment: the bar is no longer "always-visible"; it shows only while a session other than the one in view needs you.

### 5. Guide (`components/StoaGuide.tsx`)

In-app help ships with the change. Edit the four sentences that name controls which move, and add one item.

- `:83` Quick Switcher blurb: replace the parenthesis with `(Cmd/Ctrl+K, or the Search row at the top of the sidebar; on a phone, the search item atop the session menu)` and replace `run a command — new session, open any view —` with `run a command — new session, any view, theme, worktrees, sharing —`.
- `:198` Live Wall blurb: replace `(open it from the header, ⌘K, ⌘⇧M, or the Fleet menu on a phone)` with `(open it from Settings & tools, ⌘K, ⌘⇧M, or More > Go to on a phone)`.
- `:204` Agent Monitor blurb: replace `(header, ⌘K, or the Fleet menu on a phone)` with `(Settings & tools, ⌘K, or More > Go to on a phone)`.
- `:210` Spend history blurb: replace `in the cost badge` with `in Insight's cost panel`, and replace the last sentence's `whenever the cost badge is open` with `while Stoa is open in a browser`. Before you write that sentence, read `app/api/sessions/cost/route.ts` and confirm that a sample is written when the route is polled; if it is not, keep the old wording for that sentence and report it under `asks`.
- New item directly after the "Quick Switcher" item in the same array: icon `Settings2` (add the lucide import), title `Settings & tools`, blurb: `One menu at the bottom of the sidebar holds every destination: the fleet views, notes, commands, sharing, notifications, theme, shortcuts, worktrees and your spend. Everything in it is also a Cmd/Ctrl+K command. The strip above the terminal that lists sessions shows only while a session needs you.`

Keep the type-on-screen style of the existing items. Do not restructure the file.

## Tests

`test/calm-tokens.test.ts` (node; reads the two CSS files as text):

- "radius is half a rem": `app/globals.css` contains `--radius: 0.5rem;` and does not contain `--radius: 0.625rem;`.
- "status tokens are mapped": for `status-running`, `status-waiting`, `status-error` the file contains `--color-<t>: hsl(var(--<t>));`.
- "light and dark values": the first `:root {` block of `styles/themes.css` contains the three light lines exactly; the `.dark {` block contains the three dark lines exactly (slice each block from its selector to the next `}`).
- "variants inherit": the text after the `.dark {` block's closing brace contains no `--status-` declaration, and the text between the end of the first `:root {` block and `.dark {` contains none either.

`test/status-glyph.test.tsx` (jsdom):

- "one static shape per status": render each of `running`, `waiting`, `error`, `idle`, `dead`, `undefined`; assert the class tokens `bg-status-running` and `ring-2`; `bg-status-waiting`; `bg-status-error` and `rotate-45`; `bg-muted-foreground/50`; `border` (dead); `border` (undefined).
- "nothing animates": no rendered class contains `animate-`.
- "decorative": every glyph has `aria-hidden="true"` and renders no `svg`.

`test/attention-bar.test.tsx` (jsdom; no mocks needed besides fixtures):

- `attentionBarState`: "empty when nobody needs you" (`count 0`, `visible false`); "hidden when only the session in view needs you" (`count 1`, `visible false`); "visible when another session needs you"; "counts the session in view too" (two need you, one is active: `count 2`, `visible true`); "error and waiting both count, idle, running and dead do not"; "tolerates undefined statuses"; "keeps the rankSessionsByAttention order" (compare ids with that function's output filtered).
- `FleetBar`: "renders nothing when nothing needs you" (`container` is empty) with sessions that are idle and running; "never says All caught up" (`queryByText(/caught up/i)` is null in every case above); "says 1 needs you / 2 need you"; "a chip selects its session" (click, `onSelect` called with the id); "marks the chip of the session in view" (`aria-current="true"` on exactly that chip); "the phone button goes to the first session that is not in view"; "renders nothing when the only one is in view".

## Acceptance

1. `tsc --noEmit` exits 0. The three new test files pass. `test/theme-token-mapping.test.ts`, `test/terminal-scrollbar-css.test.ts`, `test/a11y-wiring.test.ts`, `test/session-attention.test.ts` pass unchanged. The whole unit project passes.
2. `FleetBar.tsx` and `status-glyph.tsx` contain no raw palette class (`amber-`, `yellow-`, `red-`, `blue-`), no `animate-`, no `primary`.
3. With no session needing you, `FleetBar` renders no DOM node at all.
4. `git diff --stat` shows exactly the nine files above.
5. Prettier is clean on the files you changed.

Report under `risks` anything about the contrast of the three tokens that you can measure; do not change the values (two designs measured them against all 18 themes; changing one value here would need the same sweep).
