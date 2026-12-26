"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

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
      getComputedStyle(el).display !== "none"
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
        // Leave focus alone if a dialog opened from the drawer already owns it.
        if (
          !active ||
          active === document.body ||
          !drawer ||
          drawer.contains(active)
        ) {
          const saved = openerRef.current;
          const fallback = document.querySelector<HTMLElement>(
            "button[aria-label='Open sessions sidebar']"
          );
          const target =
            saved && saved.isConnected && saved !== document.body
              ? saved
              : fallback;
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
    (drawerFocusables(drawer)[0] ?? drawer).focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Radix tooltips preventDefault Escape; an open menu closes itself first.
        const openMenu = document.querySelector(
          '[role="menu"][data-state="open"]'
        );
        if (openMenu && !drawer.contains(openMenu)) return;
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab" && !e.defaultPrevented) {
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
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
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
