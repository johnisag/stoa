"use client";

import { useEffect } from "react";

/**
 * Escape closes a hand-rolled overlay (one that isn't a Radix dialog).
 *
 * It listens on the document, so it runs before window listeners such as the
 * sidebar's selection toolbar, and marks the key handled so they leave it
 * alone (that Escape must not also clear the session selection). An Escape
 * something inside already handled is skipped: an @-mention dropdown, a
 * confirm opened over the overlay, an editor widget.
 */
export function useEscapeToClose(enabled: boolean, onClose: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, onClose]);
}
