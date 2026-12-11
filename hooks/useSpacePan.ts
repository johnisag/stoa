"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { isEditableTarget, type TargetLike } from "@/lib/keybindings";

/**
 * Tracks whether the spacebar is currently held, for "hold Space + drag to pan"
 * on the workflow canvas (the de-facto gesture in Figma/Miro/Excalidraw/tldraw).
 *
 * - Claims Space only while the pointer is over the (laid-out) canvas — panning
 *   is a pointer gesture. Everywhere else Space keeps its normal meaning: a
 *   focused button activates, the page scrolls, other panes and dialogs work,
 *   and a hidden (display:none) builder tab never swallows it. Over the canvas,
 *   Space pans even if a button kept focus from an earlier click.
 * - A pan starts only on a fresh, unmodified press (not an auto-repeat of a
 *   Space already given to a button or the page; not Alt/Ctrl/Cmd+Space).
 * - A claimed Space is the pan's alone: it's taken in the capture phase and
 *   stopped, so a focused node, minimap or menu trigger doesn't act on it too.
 * - Never hijacks typing: Space in an input/textarea/select/contenteditable/
 *   xterm is left alone (the shared isEditableTarget guard), held or not.
 * - Once held, keeps claiming the auto-repeat even if the pointer leaves the
 *   canvas mid-drag, so a repeat can't arm the focused button (which clicks on
 *   keyup) or page-scroll.
 * - Calls preventDefault on the claimed keydown so the page doesn't page-scroll
 *   and a focused button isn't armed to click — only while `enabled`.
 * - Clears the held flag on blur/visibilitychange so a Space-down that loses focus
 *   (e.g. alt-tab) can't leave the canvas stuck in pan mode.
 *
 * Returns the live held state; the canvas reads it to switch cursor + drag mode.
 */
export function useSpacePan(
  enabled: boolean,
  canvasRef: RefObject<Element | null>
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

    function pointerOnCanvas() {
      const canvas = canvasRef.current;
      return (
        !!canvas &&
        canvas.matches(":hover") &&
        canvas.getClientRects().length > 0 // hover can lag a tab hide
      );
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== " " && e.code !== "Space") return;
      if (isEditableTarget(e.target as TargetLike | null)) return;
      // Alt+Space is the window menu; Ctrl/Cmd+Space are OS shortcuts.
      const modified = e.altKey || e.ctrlKey || e.metaKey;
      if (!heldRef.current && (e.repeat || modified || !pointerOnCanvas())) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (!heldRef.current) setSpaceHeld(true);
    }

    function onKeyUp(e: KeyboardEvent) {
      if (e.key !== " " && e.code !== "Space") return;
      if (heldRef.current) setSpaceHeld(false);
    }

    function release() {
      if (heldRef.current) setSpaceHeld(false);
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
    };
  }, [enabled, canvasRef]);

  return spaceHeld;
}
