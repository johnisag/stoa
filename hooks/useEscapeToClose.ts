"use client";

import { useEffect, useRef } from "react";

/**
 * Escape closes a hand-rolled overlay (one that isn't a Radix dialog).
 *
 * It listens on the document in the bubble phase, so it runs before bubble
 * window listeners such as the sidebar's selection toolbar, and marks the key
 * handled so they leave it alone (that Escape must not also clear the session
 * selection). An Escape something inside already handled is skipped: an
 * @-mention dropdown, a confirm opened over the overlay, an editor widget. So
 * are a held key's repeats and an Escape that cancels an IME composition.
 * `onClose` is held in a ref, so callers needn't memoize it.
 */
export function useEscapeToClose(enabled: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.repeat || e.isComposing) return;
      e.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled]);
}
