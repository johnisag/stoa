"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { isEditableTarget, type TargetLike } from "@/lib/keybindings";

/**
 * Tracks whether the spacebar is currently held, for "hold Space + drag to pan"
 * on the workflow canvas (the de-facto gesture in Figma/Miro/Excalidraw/tldraw).
 *
 * - Claims Space only while the pointer is over the laid-out canvas (panning is
 *   a pointer gesture). Elsewhere Space keeps its normal meaning: a focused
 *   button activates, the page scrolls, and a hidden (display:none) builder
 *   tab never swallows it.
 * - A pan starts only on a press without Alt/Ctrl/Meta (Shift still pans), and
 *   not on an auto-repeat of a Space already given to a focused element.
 * - A claimed Space is preventDefault'ed (no page-scroll, no armed button) and
 *   stopped in the capture phase, so a focused node, minimap or menu trigger
 *   doesn't act on it too. Once claimed, a press's auto-repeat stays claimed
 *   even if the pointer leaves the canvas mid-drag.
 * - Never hijacks typing (the shared isEditableTarget guard), held or not.
 * - Releases on Space keyup, on Meta keyup (macOS drops a key's keyup while Cmd
 *   is down; a Space still held re-pans on its next repeat), and on
 *   blur/visibilitychange (e.g. alt-tab).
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

    // Whether the Space press now down was claimed; its repeats stay the pan's.
    let pressOurs = false;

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
      if (!e.repeat) pressOurs = false; // each new press decides afresh
      if (isEditableTarget(e.target as TargetLike | null)) return;
      // Alt: window menu (Win), NBSP (mac); Ctrl/Meta: IME, Spotlight, layout.
      const modified = e.altKey || e.ctrlKey || e.metaKey;
      // A repeat on a container of the canvas (<body>, or a focusable root
      // around it like the workflow builder's) armed nothing, so Space held
      // before reaching the canvas still pans; a repeat on a focused
      // element (a button) stays its own.
      const target = e.target as Node | null;
      const givenAway =
        e.repeat && !target?.contains?.(canvasRef.current ?? null);
      if (!pressOurs && (givenAway || modified || !pointerOnCanvas())) return;
      pressOurs = true;
      e.preventDefault();
      e.stopPropagation();
      if (!heldRef.current) setSpaceHeld(true);
    }

    function onKeyUp(e: KeyboardEvent) {
      // macOS drops a key's keyup while Cmd is down, so a Cmd keyup releases
      // too — but keeps pressOurs, so a Space still held re-pans on its repeat.
      if (e.key === "Meta") {
        if (heldRef.current) setSpaceHeld(false);
        return;
      }
      if (e.key !== " " && e.code !== "Space") return;
      release();
    }

    function release() {
      pressOurs = false;
      if (heldRef.current) setSpaceHeld(false);
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true); // before any stopPropagation
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
    };
  }, [enabled, canvasRef]);

  return spaceHeld;
}
