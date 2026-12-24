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

/**
 * Mobile sidebar with swipe gestures
 * Slides in from left, backdrop dismissal. Swipe left to close; swipe right
 * from the left screen edge to open (the only other open path is the hamburger).
 * A close swipe must start on the drawer itself: menus and dialogs opened from
 * it are portaled to <body>, and swiping inside them must not drag the drawer.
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
  // True once the drag has proved horizontal (past AXIS_SLOP).
  const isSwipe = useRef(false);

  // Handle swipe-to-close (when open) and edge-swipe-to-open (when closed).
  useEffect(() => {
    // Drop the gesture; the open/closed CSS class takes over again.
    const reset = () => {
      touchStart.current = null;
      touchCurrentX.current = null;
      isSwipe.current = false;
      if (sidebarRef.current) sidebarRef.current.style.transform = "";
    };

    const handleTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      const sidebar = sidebarRef.current;
      // Close: only from a touch on the open drawer itself. Open: only from
      // the left screen edge.
      const starts = isOpen
        ? !!sidebar && e.target instanceof Node && sidebar.contains(e.target)
        : touch.clientX < EDGE_ZONE;
      if (!starts) {
        // Still drop a leftover gesture: a touchend fired at a node removed
        // mid-swipe never reaches the document, and would drive this touch.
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
        // Drag left to peel the open sidebar off-screen (rubber-band).
        if (diff < 0) sidebar.style.transform = `translateX(${diff}px)`;
      } else if (diff > 0) {
        // Drag right to pull the closed sidebar in from -100% (clamped).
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

    // The OS can take a touch over (a system gesture). It then never ends, so
    // reset here without committing, or the inline transform is left behind.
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

  // Prevent body scroll when open
  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [isOpen]);

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-40 bg-black/50 transition-opacity md:hidden",
          isOpen ? "opacity-100" : "pointer-events-none opacity-0"
        )}
        onClick={onClose}
      />

      {/* Sidebar */}
      <aside
        ref={sidebarRef}
        // Closed, it sits off-screen: keep it out of the tab order and the
        // accessibility tree.
        inert={!isOpen}
        className={cn(
          "bg-background fixed top-0 bottom-0 left-0 z-50 w-[280px] border-r transition-transform duration-300 md:hidden",
          "flex flex-col",
          isOpen ? "translate-x-0" : "-translate-x-full"
        )}
      >
        {/* Content. Nothing in it may pan sideways: a sideways drag here is
            the drawer's own close swipe. */}
        <div className="flex-1 overflow-x-hidden overflow-y-auto">
          {children}
        </div>

        {/* Safe area spacer */}
        <div className="h-[env(safe-area-inset-bottom)]" />
      </aside>
    </>
  );
}
