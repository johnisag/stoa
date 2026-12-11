"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { isEditableTarget, type TargetLike } from "@/lib/keybindings";

// Native controls whose DEFAULT action is Space-activation. Custom
// [role=button] canvas nodes handle keys in their own onKeyDown (which runs
// before this window listener), so they must NOT be excluded — a focused node
// is the usual state right before a Space-drag pan.
const SPACE_ACTIVATED = "button, summary";

/**
 * Tracks whether the spacebar is currently held, for "hold Space + drag to pan"
 * on the workflow canvas (the de-facto gesture in Figma/Miro/Excalidraw/tldraw).
 *
 * - Ignores Space pressed while typing in an input/textarea/contenteditable/xterm
 *   (via the shared isEditableTarget guard) so it never hijacks the task field,
 *   and on a focused native button, where Space activates it — unless a pan is
 *   already held (auto-repeat landing on a button stays a pan).
 * - Ignores Space entirely while `canvasRef`'s element isn't laid out: the builder
 *   stays mounted (display:none) while its tab is hidden, and this window
 *   listener must not swallow the rest of the app's Space then.
 * - Calls preventDefault on the held Space keydown so the page doesn't page-scroll
 *   while panning — only while `enabled`.
 * - Clears the held flag on blur/visibilitychange so a Space-down that loses focus
 *   (e.g. alt-tab) can't leave the canvas stuck in pan mode.
 *
 * Returns the live held state; the canvas reads it to switch cursor + drag mode.
 */
export function useSpacePan(
  enabled: boolean,
  canvasRef?: RefObject<Element | null>
): boolean {
  const [spaceHeld, setSpaceHeld] = useState(false);
  // Mirror into a ref so the keyup/blur handlers are stable yet see fresh state.
  const heldRef = useRef(false);
  heldRef.current = spaceHeld;

  useEffect(() => {
    if (!enabled) {
      // Leaving the tab: drop any stuck held state and bind nothing.
      if (heldRef.current) setSpaceHeld(false);
      return;
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== " " && e.code !== "Space") return;
      const canvas = canvasRef?.current;
      if (canvas && canvas.getClientRects().length === 0) return; // hidden
      const target = e.target as TargetLike | null;
      if (
        !heldRef.current &&
        (isEditableTarget(target) || target?.closest?.(SPACE_ACTIVATED))
      ) {
        return;
      }
      // Hold-to-pan: suppress the browser's Space = page-down while held.
      e.preventDefault();
      if (!heldRef.current) setSpaceHeld(true);
    }

    function onKeyUp(e: KeyboardEvent) {
      if (e.key !== " " && e.code !== "Space") return;
      if (heldRef.current) setSpaceHeld(false);
    }

    function release() {
      if (heldRef.current) setSpaceHeld(false);
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
    };
  }, [enabled, canvasRef]);

  return spaceHeld;
}
