"use client";

import { Fragment, useRef, useState } from "react";
import { DollarSign, Settings2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAttentionCount } from "@/data/verdict-inbox/useAttentionCount";
import { useSessionCosts } from "@/hooks/useSessionCosts";
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { cn } from "@/lib/utils";
import { hasLocalDialog, LocalDialogHost } from "./local-dialogs";
import {
  spendLine,
  visibleSettingsMenu,
  type LocalDialogId,
  type NavHandlerProps,
} from "./settings-menu";

// Spend figure colour: quiet at rest, amber past a soft cap or with untracked
// sessions, red past a hard cap.
const TONE = {
  ok: "text-muted-foreground",
  warn: "text-status-waiting",
  danger: "text-status-error",
} as const;

/**
 * The one "Settings & tools" menu (contract D13, D14): every destination in three
 * groups, then the spend line and the credits. `row` is the sidebar's last row,
 * `rail` the collapsed rail's icon button. Only wired items show.
 */
export function SettingsMenu({
  variant,
  ...handlers
}: { variant: "row" | "rail" } & NavHandlerProps) {
  // Reviews (verdict inbox, MCP questions, fleet runs): a cheap shared 30 s poll,
  // kept off when neither destination that shows the count is wired.
  const reviews = useAttentionCount(
    !!(handlers.onShowVerdictInbox || handlers.onShowFleetBoard)
  );
  // Also keeps the 30 s cost poll alive, which records the day's spend history.
  const { data: costs } = useSessionCosts();
  const spend = spendLine(costs);
  const [dialog, setDialog] = useState<LocalDialogId | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // R-DEFER: an item only records its action; it runs once the menu has closed,
  // so the menu's late focus return cannot pull focus out of what it opened.
  const pending = useRef<(() => void) | null>(null);
  const defer = (fn?: () => void) => () => {
    pending.current = fn ?? null;
  };
  const isMac = isMacPlatform();
  const groups = visibleSettingsMenu(handlers, hasLocalDialog);
  const label =
    reviews > 0 ? `Settings & tools, ${reviews} to review` : "Settings & tools";

  // A Radix Dialog with no DialogTrigger sends focus to <body> on close (contract 2.3); bring it back to the row.
  // Radix runs this once the dialog has unmounted: any earlier, the closing dialog still hides the row from
  // screen readers, which then do not announce it.
  const returnFocus = (event: Event) => {
    event.preventDefault();
    triggerRef.current?.focus();
  };

  const trigger =
    variant === "row" ? (
      <DropdownMenuTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          data-settings-trigger
          aria-label={label}
          className="text-foreground hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
        >
          <Settings2 className="text-muted-foreground h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">Settings &amp; tools</span>
          {/* A dot, never the number: needs you is counted once, in the attention bar (contract D13). */}
          {reviews > 0 && (
            <span
              aria-hidden="true"
              className="bg-status-waiting ml-auto h-1.5 w-1.5 rounded-full"
            />
          )}
        </button>
      </DropdownMenuTrigger>
    ) : (
      // The TooltipTrigger's data-state overrides the menu's on this button, so the
      // open fill keys off aria-expanded, which only the menu sets (R-ICON).
      <Tooltip>
        <TooltipTrigger
          asChild
          // Focus handed back by a script (a closed menu or dialog) is not a
          // keyboard visit: no tooltip unless the browser shows a focus ring.
          onFocus={(e) => {
            if (!e.currentTarget.matches(":focus-visible")) e.preventDefault();
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              ref={triggerRef}
              type="button"
              data-settings-trigger
              aria-label={label}
              className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 aria-expanded:bg-sidebar-accent aria-expanded:text-foreground relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
            >
              <Settings2 className="h-4 w-4" />
              {reviews > 0 && (
                <span
                  aria-hidden="true"
                  className="bg-status-waiting absolute top-1 right-1 h-1.5 w-1.5 rounded-full"
                />
              )}
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">
          <p>{label}</p>
        </TooltipContent>
      </Tooltip>
    );

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          // Reopened during the close animation, the first close never runs its
          // action; drop it so a later Escape runs nothing (same as SidebarTop).
          if (open) pending.current = null;
        }}
      >
        {trigger}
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
          {groups.map((group, i) => (
            <Fragment key={group.label}>
              {i > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup aria-label={group.label}>
                <DropdownMenuLabel className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal">
                  {group.label}
                </DropdownMenuLabel>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const dialogId = item.dialog;
                  const run = item.handler
                    ? handlers[item.handler]
                    : dialogId
                      ? () => setDialog(dialogId)
                      : undefined;
                  return (
                    <DropdownMenuItem
                      key={item.id}
                      className="min-h-11 md:min-h-7 md:py-1"
                      onSelect={defer(run)}
                    >
                      <Icon className="h-4 w-4" />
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
                  );
                })}
              </DropdownMenuGroup>
            </Fragment>
          ))}
          {groups.length > 0 && <DropdownMenuSeparator />}
          {spend && handlers.onShowAnalytics && (
            // Opens Insight; its Cost tab holds the per-session breakdown, the budget and the curve (contract D14).
            <DropdownMenuItem
              className="min-h-11 md:min-h-7 md:py-1"
              onSelect={defer(handlers.onShowAnalytics)}
            >
              <DollarSign className="h-4 w-4" />
              Spend
              <span
                className={cn("ml-auto text-xs tabular-nums", TONE[spend.tone])}
              >
                {spend.text}
              </span>
            </DropdownMenuItem>
          )}
          {/* The links are menu items so the arrow keys reach them (Tab is swallowed inside a menu). */}
          <div className="text-muted-foreground flex flex-wrap items-center gap-1 px-2 py-1.5 text-[11px]">
            Made with{" "}
            <span role="img" aria-label="love">
              ♥
            </span>{" "}
            using
            <DropdownMenuItem
              asChild
              className="inline-flex min-h-0 cursor-pointer rounded-sm px-0.5 py-0 text-[11px] underline-offset-2 hover:underline focus:underline"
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
              className="inline-flex min-h-0 cursor-pointer rounded-sm px-0.5 py-0 text-[11px] underline-offset-2 hover:underline focus:underline"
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
        </DropdownMenuContent>
      </DropdownMenu>
      <LocalDialogHost
        id={dialog}
        onClose={() => setDialog(null)}
        onCloseAutoFocus={returnFocus}
      />
    </>
  );
}
