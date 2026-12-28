"use client";

import { Fragment, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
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
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { LocalDialogHost } from "./local-dialogs";
import {
  SETTINGS_MENU,
  type LocalDialogId,
  type NavHandlerProps,
} from "./settings-menu";

/** Mounted, enabled element in a visible subtree that is neither inert nor hidden from AT. */
function canRestoreFocus(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.hasAttribute("disabled")) return false;
  if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** Fallback when the trigger's host (e.g. the phone drawer) closed while the dialog was open. */
function findFallbackOpener(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(
    "button[aria-label='Open sessions sidebar'], [data-drawer-trigger]"
  )) {
    if (canRestoreFocus(el)) return el;
  }
  return null;
}

/**
 * The one "Settings & tools" menu: Theme, Keyboard shortcuts, and Guide.
 * `row` is the sidebar's last row, `rail` the collapsed rail's icon button.
 */
export function SettingsMenu({
  variant,
  ...handlers
}: { variant: "row" | "rail" } & NavHandlerProps) {
  const [dialog, setDialog] = useState<LocalDialogId | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // R-DEFER: an item only records its action; it runs once the menu has closed,
  // so the menu's late focus return cannot pull focus out of what it opened.
  const pending = useRef<(() => void) | null>(null);
  const defer = (fn?: () => void) => () => {
    pending.current = fn ?? null;
  };
  const isMac = isMacPlatform();
  const label = "Settings & tools";

  // Bring focus back to the trigger when a locally opened dialog closes — but
  // only if the trigger is still visible and outside inert/hidden subtrees.
  // Otherwise fall back to a visible opener outside those subtrees.
  const returnFocus = (event: Event) => {
    const target = canRestoreFocus(triggerRef.current)
      ? triggerRef.current
      : findFallbackOpener();
    if (!target) return;
    event.preventDefault();
    target.focus();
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
        </button>
      </DropdownMenuTrigger>
    ) : (
      <Tooltip>
        <TooltipTrigger
          asChild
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
            fn?.();
          }}
        >
          {SETTINGS_MENU.map((group, i) => (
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
                      {item.chord ? (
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
