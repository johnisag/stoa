"use client";

import type { Terminal as XTerm } from "@xterm/xterm";
import type { RefObject } from "react";

interface TouchScrollConfig {
  term: XTerm;
  selectModeRef: RefObject<boolean>;
  isMobile: boolean;
}

export function setupTouchScroll(config: TouchScrollConfig): () => void {
  const { term, selectModeRef, isMobile } = config;

  // Touch-scroll converts finger drags into wheel events for mobile. On desktop
  // it must NOT run: it forces `.xterm-viewport { overflow-y: hidden }` (hiding
  // the scrollbar) and `user-select: none` on `.xterm-screen`, which breaks
  // mouse scrolling and text selection. Desktop uses xterm's native handling.
  if (!isMobile) return () => {};

  if (!term.element) return () => {};

  let touchElement: HTMLElement | null = null;
  let handleTouchStart: ((e: TouchEvent) => void) | null = null;
  let handleTouchMove: ((e: TouchEvent) => void) | null = null;
  let handleTouchEnd: (() => void) | null = null;
  let handleTouchCancel: (() => void) | null = null;
  let setupTimeout: NodeJS.Timeout | null = null;
  let cleanedUp = false;

  let restoreStyles: (() => void) | null = null;

  const setupTouchScrollInner = () => {
    if (cleanedUp) return;
    const xtermScreen = term.element?.querySelector(
      ".xterm-screen"
    ) as HTMLElement | null;
    if (!xtermScreen) {
      setupTimeout = setTimeout(setupTouchScrollInner, 50);
      return;
    }

    // Snapshot prior inline values BEFORE mutating so cleanup restores desktop
    // text selection, touch-action and the native scrollbar exactly as they were.
    const screenStyle = xtermScreen.style as CSSStyleDeclaration & {
      webkitUserSelect?: string;
    };
    const prevScreenStyle = {
      touchAction: screenStyle.touchAction,
      userSelect: screenStyle.userSelect,
      webkitUserSelect: screenStyle.webkitUserSelect ?? "",
    };

    const canvasElements = Array.from(
      xtermScreen.querySelectorAll("canvas")
    ) as HTMLElement[];
    const prevCanvasTouchActions = canvasElements.map(
      (canvas) => canvas.style.touchAction
    );

    // Prevent native scroll on the xterm-viewport and scrollable-element wrappers
    // which can intercept touch events on mobile before they reach .xterm-screen
    const viewport = term.element?.querySelector(
      ".xterm-viewport"
    ) as HTMLElement | null;
    const prevViewportStyle = viewport
      ? {
          touchAction: viewport.style.touchAction,
          overflowY: viewport.style.overflowY,
        }
      : null;

    const scrollableEl = term.element?.querySelector(
      ".xterm-scrollable-element"
    ) as HTMLElement | null;
    const prevScrollableTouchAction = scrollableEl
      ? scrollableEl.style.touchAction
      : null;

    restoreStyles = () => {
      screenStyle.touchAction = prevScreenStyle.touchAction;
      screenStyle.userSelect = prevScreenStyle.userSelect;
      screenStyle.webkitUserSelect = prevScreenStyle.webkitUserSelect;
      canvasElements.forEach((canvas, i) => {
        canvas.style.touchAction = prevCanvasTouchActions[i];
      });
      if (viewport && prevViewportStyle) {
        viewport.style.touchAction = prevViewportStyle.touchAction;
        viewport.style.overflowY = prevViewportStyle.overflowY;
      }
      if (scrollableEl && prevScrollableTouchAction !== null) {
        scrollableEl.style.touchAction = prevScrollableTouchAction;
      }
    };

    screenStyle.touchAction = "none";
    screenStyle.userSelect = "none";
    screenStyle.webkitUserSelect = "none";

    canvasElements.forEach((canvas) => {
      canvas.style.touchAction = "none";
    });

    if (viewport) {
      viewport.style.touchAction = "none";
      viewport.style.overflowY = "hidden";
    }
    if (scrollableEl) {
      scrollableEl.style.touchAction = "none";
    }

    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let scrollDirection: "vertical" | "horizontal" | null = null;
    let scrollAccumulator = 0;
    // Single-finger gesture latch. Once a multi-touch frame or select-mode touch
    // is seen, scrolling stays latched OFF until a fresh one-finger touchstart —
    // even if finger 2 lifts on an outside target (e.g. toolbar) whose touchend
    // never reaches .xterm-screen and finger 1 keeps moving with 1 touch left.
    let active = false;

    const resetGesture = () => {
      active = false;
      startX = 0;
      startY = 0;
      lastY = 0;
      scrollDirection = null;
      scrollAccumulator = 0;
    };

    handleTouchStart = (e: TouchEvent) => {
      if (selectModeRef.current || e.touches.length !== 1) {
        resetGesture();
        return;
      }
      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      scrollDirection = null;
      scrollAccumulator = 0;
      active = true;
    };

    handleTouchMove = (e: TouchEvent) => {
      if (selectModeRef.current || e.touches.length !== 1) {
        resetGesture();
        return;
      }
      if (!active) return;
      if (scrollDirection === null && startX === 0 && startY === 0) return;

      const touch = e.touches[0];

      if (scrollDirection === null) {
        const deltaX = Math.abs(touch.clientX - startX);
        const deltaY = Math.abs(touch.clientY - startY);
        // INVARIANT: this 8px direction threshold MUST stay in sync with
        // TAP_SLOP_PX (8) in useTerminalGestures.ts — the gesture layer hands
        // a fast move off as a scroll at the same distance this lock engages,
        // so drifting the two apart lets a gesture arm mid-scroll (or vice
        // versa). Change them together.
        if (deltaX > 8 || deltaY > 8) {
          scrollDirection = deltaX > deltaY ? "horizontal" : "vertical";
        }
      }

      if (scrollDirection === "horizontal") return;

      if (scrollDirection === "vertical") {
        e.preventDefault();
        e.stopPropagation();
      }

      const deltaY = touch.clientY - lastY;
      lastY = touch.clientY;

      if (Math.abs(deltaY) < 1) return;

      // Convert touch movement to synthetic WheelEvents on the xterm element.
      // This feeds into xterm's full event pipeline:
      //   - Normal buffer: SmoothScrollableElement handles wheel → viewport scrolls
      //   - Alternate buffer with mouse protocol (tmux mouse on): coreMouseService
      //     converts wheel to mouse escape sequences sent through the PTY properly
      scrollAccumulator += deltaY;
      const step = 20;

      while (Math.abs(scrollAccumulator) >= step) {
        // Negate: finger DOWN (positive deltaY) → scroll UP (negative wheel deltaY)
        const wheelDelta = scrollAccumulator > 0 ? -100 : 100;
        const syntheticWheel = new WheelEvent("wheel", {
          deltaY: wheelDelta,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          bubbles: true,
          cancelable: true,
          clientX: touch.clientX,
          clientY: touch.clientY,
        });
        xtermScreen.dispatchEvent(syntheticWheel);
        scrollAccumulator += scrollAccumulator > 0 ? -step : step;
      }
    };

    handleTouchEnd = () => {
      resetGesture();
    };
    handleTouchCancel = resetGesture;

    xtermScreen.addEventListener("touchstart", handleTouchStart, {
      passive: true,
    });
    xtermScreen.addEventListener("touchmove", handleTouchMove, {
      passive: false,
    });
    xtermScreen.addEventListener("touchend", handleTouchEnd);
    xtermScreen.addEventListener("touchcancel", handleTouchCancel);

    touchElement = xtermScreen;
  };

  setupTouchScrollInner();

  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (setupTimeout) clearTimeout(setupTimeout);
    if (touchElement) {
      if (handleTouchStart)
        touchElement.removeEventListener("touchstart", handleTouchStart);
      if (handleTouchMove)
        touchElement.removeEventListener("touchmove", handleTouchMove);
      if (handleTouchEnd)
        touchElement.removeEventListener("touchend", handleTouchEnd);
      if (handleTouchCancel)
        touchElement.removeEventListener("touchcancel", handleTouchCancel);
    }
    restoreStyles?.();
    restoreStyles = null;
  };
}
