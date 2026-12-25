# 22 · New Session dialog, quick switcher, settings menu/nav, commands, guide, keybindings

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `new-session-nav`
- **Scope:** New Session dialog, quick switcher, settings menu/nav, commands, guide, keybindings.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −80 lines

## Task index

| ID                   | Type     | Severity | Title                                                                                                | Lines removed |
| -------------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------- | ------------: |
| `new-session-nav-S2` | simplify | medium   | QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spread into it |            80 |

## Bug fixes

## Simplifications

### `new-session-nav-S2` · QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spread into it

- **Payoff:** medium (≈ −80 lines) · **Confidence:** high
- **Files:** `components/QuickSwitcher.tsx`, `components/views/DesktopView.tsx`, `components/views/MobileView.tsx`, `test/settings-menu-ui.test.tsx`, `test/desktop-view-sidebar-resize.test.tsx`, `test/palette-handoff.test.tsx`
- **Find:** in `components/QuickSwitcher.tsx`, the line `onOpenDispatch?: () => void;`
- **Symbol:** `QuickSwitcher`

**Today.** DesktopView.tsx:498-508 and MobileView.tsx:198-208 pass onOpenDispatch, onOpenWorkflows, onOpenVerdictInbox, onOpenFleetBoard, onOpenFleetManagement, onOpenInsight, onOpenNotes, onOpenCommands, onOpenLiveWall, onOpenAgentMonitor and onOpenActivity, and then also `{...nav}` (522 and 222), which holds the same actions as onShowDispatch, onShowWorkflows and so on. nav-handlers.ts:26 calls it "The one nav object both views spread into SidebarFooter, SidebarRail and QuickSwitcher". The palette reads only four keys from it and drops the rest. The `commands` useMemo lists 16 dependencies and only avoids rebuilding a 19-item list; no effect depends on it (the effects at 319-360 depend on open, ripgrepAvailable, mode, query, totalResults and selectedIndex).

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

QuickSwitcher.tsx: import `type NavHandlerProps` from "@/components/nav/settings-menu" and declare `interface QuickSwitcherProps extends NavHandlerProps`. Delete all callback props at 156-186 except `onNewSession?: () => void`. In the parameters replace 202-217 with `onNewSession, ...nav`. In `runFor` use: dispatch nav.onShowDispatch, verdict-inbox nav.onShowVerdictInbox, fleet-board nav.onShowFleetBoard, fleet-management nav.onShowFleetManagement, insight nav.onShowAnalytics, workflows nav.onShowWorkflows, notes nav.onShowNotes, commands nav.onShowCommands, live-wall nav.onShowLiveWall, agent-monitor nav.onShowAgentMonitor, activity nav.onShowActivity, sharing nav.onShowSharing, notifications nav.onShowNotifications, shortcuts nav.onShowShortcuts, guide nav.onShowGuide. Build `commands` and `filteredCommands` as plain constants instead of useMemo. DesktopView.tsx: delete 498-508. MobileView.tsx: delete 198-208. Keep the destructured onOpen*/onShow* props in both views, buildNavHandlers uses them. Tests: in settings-menu-ui.test.tsx (649-666) rename the 11 onOpen* values of PROP_FOR to the onShow* names above (insight is onShowAnalytics); delete the onOpenInsight assertion at desktop-view-sidebar-resize.test.tsx:366; in palette-handoff.test.tsx:29 use onShowDispatch.

**Verify.** `npm run test:unit -- test/settings-menu-ui.test.tsx test/desktop-view-sidebar-resize.test.tsx test/palette-handoff.test.tsx` · `npx tsc --noEmit`

**Risk.** On phones the nav handlers also close the sidebar drawer after the action. That already happens for the palette's Sharing, Notifications, Shortcuts and Guide commands, so all commands become consistent. Desktop behavior is identical.

**Commit.** `refactor(new-session-nav): QuickSwitcher takes 11 onOpen* props that duplicate the nav object both views already spre`
