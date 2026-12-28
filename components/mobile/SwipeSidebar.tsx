"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { isEditableTarget, type TargetLike } from "@/lib/keybindings";

interface SwipeSidebarProps {
  isOpen: boolean;
  onClose: () => void;
  onOpen: () => void;
  children: ReactNode;
}

/** px from the left screen edge that starts an open-swipe when closed. */
export const EDGE_ZONE = 20;
/** px a drag must travel to commit (open or close). */
const COMMIT_THRESHOLD = 50;
/** px a drag travels before it picks an axis. A mostly vertical drag is a
 * scroll, not a swipe (the terminal's touch scroll uses the same 8px rule). */
const AXIS_SLOP = 8;

/** Whether `el` is displayed (neither itself nor an ancestor is display/visibility hidden). */
function isDisplayed(el: HTMLElement): boolean {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** Mounted, enabled element outside inert/hidden/aria-hidden subtrees that can take focus. */
function canRestoreFocus(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.hasAttribute("disabled") || (el as HTMLButtonElement).disabled)
    return false;
  if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false;
  return isDisplayed(el);
}

/** Visible, enabled focusable controls inside the drawer, in tab order. */
function drawerFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, [tabindex]"
    )
  ).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled &&
      !(el instanceof HTMLInputElement && el.type === "hidden") &&
      !el.hidden &&
      !el.closest("[hidden], [inert]") &&
      isDisplayed(el)
  );
}

/** A visible drawer-opener button outside inert/hidden subtrees, if one exists. */
function findDrawerOpener(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(
    "button[aria-label='Open sessions sidebar'], [data-drawer-trigger]"
  )) {
    if (canRestoreFocus(el)) return el;
  }
  return null;
}

/** Whether a portaled modal dialog, alertdialog, or open menu outside the
 * drawer is open and owns keyboard interaction (Tab and Escape). */
function hasOpenLayerOutside(drawer: HTMLElement): boolean {
  const layers = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][data-state="open"], [role="dialog"][aria-modal="true"], [role="alertdialog"], [role="menu"][data-state="open"]'
  );
  for (const el of layers) {
    if (
      el === drawer ||
      drawer.contains(el) ||
      el.closest("[inert], [hidden]") ||
      !isDisplayed(el)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** True for key events originating from a specific node outside the drawer
 * (e.g. a portaled dialog button or popover control), excluding document/body. */
function isOutsideTarget(
  target: EventTarget | null,
  drawer: HTMLElement
): boolean {
  return (
    target instanceof Node &&
    target !== document &&
    target !== document.body &&
    target !== document.documentElement &&
    !drawer.contains(target)
  );
}

/**
 * Mobile sidebar with swipe gestures and modal-drawer accessibility:
 * swipe left on the drawer to close, edge swipe right to open, backdrop to
 * dismiss. While open it traps focus and closes on Escape; while closed it is
 * inert. Restores focus to the trigger that opened it.
 */
export function SwipeSidebar({
  isOpen,
  onClose,
  onOpen,
  children,
}: SwipeSidebarProps) {
  const sidebarRef = useRef<HTMLDivElement>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const touchCurrentX = useRef<number | null>(null);
  const isSwipe = useRef(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const wasOpenRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);

  // Swipe-to-close (when open) and edge-swipe-to-open (when closed).
  useEffect(() => {
    const reset = () => {
      touchStart.current = null;
      touchCurrentX.current = null;
      isSwipe.current = false;
      if (sidebarRef.current) sidebarRef.current.style.transform = "";
    };

    const handleTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      const sidebar = sidebarRef.current;
      const starts = isOpen
        ? !!sidebar && e.target instanceof Node && sidebar.contains(e.target)
        : touch.clientX < EDGE_ZONE;
      if (!starts) {
        if (touchStart.current) reset();
        return;
      }
      touchStart.current = { x: touch.clientX, y: touch.clientY };
      touchCurrentX.current = null;
      isSwipe.current = false;
    };

    const handleTouchMove = (e: TouchEvent) => {
      const start = touchStart.current;
      const sidebar = sidebarRef.current;
      if (!start || !sidebar) return;
      const touch = e.touches[0];
      const diff = touch.clientX - start.x;
      if (!isSwipe.current) {
        const dy = touch.clientY - start.y;
        if (Math.abs(diff) <= AXIS_SLOP && Math.abs(dy) <= AXIS_SLOP) return;
        if (Math.abs(dy) >= Math.abs(diff)) {
          reset(); // a scroll of the list, not a swipe
          return;
        }
        isSwipe.current = true;
      }
      touchCurrentX.current = touch.clientX;
      if (isOpen) {
        if (diff < 0) sidebar.style.transform = `translateX(${diff}px)`;
      } else if (diff > 0) {
        const w = sidebar.offsetWidth || 280;
        const shown = Math.min(diff, w);
        sidebar.style.transform = `translateX(${shown - w}px)`;
      }
    };

    const handleTouchEnd = () => {
      const start = touchStart.current;
      if (!start) return;
      const current = touchCurrentX.current;
      if (current !== null) {
        const diff = current - start.x;
        if (isOpen && diff < -COMMIT_THRESHOLD) onClose();
        else if (!isOpen && diff > COMMIT_THRESHOLD) onOpen();
      }
      reset();
    };

    const handleTouchCancel = () => {
      if (touchStart.current) reset();
    };

    document.addEventListener("touchstart", handleTouchStart, {
      passive: true,
    });
    document.addEventListener("touchmove", handleTouchMove, { passive: true });
    document.addEventListener("touchend", handleTouchEnd);
    document.addEventListener("touchcancel", handleTouchCancel);

    return () => {
      document.removeEventListener("touchstart", handleTouchStart);
      document.removeEventListener("touchmove", handleTouchMove);
      document.removeEventListener("touchend", handleTouchEnd);
      document.removeEventListener("touchcancel", handleTouchCancel);
    };
  }, [isOpen, onClose, onOpen]);

  // Lock page scroll only while open.
  useEffect(() => {
    document.body.style.overflow = isOpen ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [isOpen]);

  // Small focus trap / restore hook for the modal drawer.
  useEffect(() => {
    const drawer = sidebarRef.current;
    if (!isOpen || !drawer) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const active = document.activeElement;
        const saved = openerRef.current;
        openerRef.current = null;
        // Leave focus alone if a dialog opened from the drawer already owns it.
        if (
          !active ||
          active === document.body ||
          !drawer ||
          drawer.contains(active)
        ) {
          const target = canRestoreFocus(saved) ? saved : findDrawerOpener();
          target?.focus();
        }
      }
      return;
    }

    if (!drawer.contains(document.activeElement)) {
      openerRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    wasOpenRef.current = true;
    if (!hasOpenLayerOutside(drawer)) {
      (drawerFocusables(drawer)[0] ?? drawer).focus();
    }

    let cancelled = false;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // An IME composition owns its Escape, and inline text fields (rename,
        // search) cancel their own edit rather than closing the drawer.
        if (
          e.isComposing ||
          e.keyCode === 229 ||
          isEditableTarget(e.target as TargetLike | null)
        ) {
          return;
        }
        // Portaled dialogs/menus outside the drawer and any outside target own
        // their own Escape — never close the drawer along with them.
        if (hasOpenLayerOutside(drawer) || isOutsideTarget(e.target, drawer)) {
          return;
        }
        // Decide after the whole event has dispatched: a later bubble consumer
        // on window (e.g. SelectionToolbar clearing multi-selection) prevents
        // default on its turn, and then only that inner layer acts. Radix
        // tooltips preventDefault on document capture BEFORE we run, so an
        // already-prevented event on entry (tooltip) still closes the drawer.
        const preventedOnEntry = e.defaultPrevented;
        queueMicrotask(() => {
          if (cancelled || !drawer.isConnected) return;
          if (!preventedOnEntry && e.defaultPrevented) return;
          onCloseRef.current();
        });
        return;
      }
      if (
        e.key !== "Tab" ||
        e.defaultPrevented ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      ) {
        return;
      }
      if (hasOpenLayerOutside(drawer) || isOutsideTarget(e.target, drawer)) {
        return;
      }
      e.preventDefault();
      const items = drawerFocusables(drawer);
      if (items.length === 0) return drawer.focus();
      const idx = items.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? idx <= 0
          ? items.length - 1
          : idx - 1
        : idx === -1 || idx === items.length - 1
          ? 0
          : idx + 1;
      items[next].focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelled = true;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen]);

  return (
    <>
      <div
        data-drawer-overlay
        aria-hidden="true"
        className={cn(
          "fixed inset-0 z-40 bg-black/50 transition-opacity",
          isOpen ? "opacity-100" : "pointer-events-none opacity-0"
        )}
        onClick={onClose}
      />

      <aside
        ref={sidebarRef}
        role="dialog"
        aria-modal={isOpen ? true : undefined}
        aria-label="Sessions"
        tabIndex={-1}
        inert={!isOpen}
        className={cn(
          "bg-background fixed top-0 bottom-0 left-0 z-50 w-[280px] border-r transition-transform duration-300",
          "flex flex-col",
          isOpen ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <div className="flex-1 overflow-x-hidden overflow-y-auto">
          {children}
        </div>
        <div className="h-[env(safe-area-inset-bottom)]" />
      </aside>
    </>
  );
}
