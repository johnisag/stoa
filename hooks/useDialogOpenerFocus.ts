"use client";

import { useCallback, useEffect, useRef } from "react";

const HIDDEN_ANCESTOR = "[inert], [hidden], [aria-hidden='true']";
const DRAWER_TRIGGER_SELECTOR =
  "button[aria-label='Open sessions sidebar'], [data-drawer-trigger]";

// The most recent opener chain captured outside a dialog. When dialog A hands
// off to dialog B in one commit (e.g. QuickSwitcher -> New Session), B's opener
// is A's already-closing input, which unmounts; B inherits A's external opener
// instead. Replaced on every fresh external open (cleared if opened from body),
// so it never holds stale chains across unrelated opens. Read with canTakeFocus
// on restore, which skips disconnected or inert entries.
let lastExternalChain: HTMLElement[] = [];

function canTakeFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || el === document.body || el === document.documentElement) {
    return false;
  }
  if (!el.isConnected || el.hasAttribute("disabled")) return false;
  if (el.closest(HIDDEN_ANCESTOR)) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

function focusIfLands(el: HTMLElement | null | undefined): boolean {
  if (!canTakeFocus(el)) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

function captureChain(): HTMLElement[] {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return [];

  const menu = active.closest('[role="menu"]');
  if (menu) {
    // A menu item unmounts with its menu; keep its trigger as fallback (the
    // menu's aria-labelledby points at the trigger while still mounted).
    const chain = [active];
    const labelId = menu.getAttribute("aria-labelledby")?.split(/\s+/)[0];
    const trigger = labelId ? document.getElementById(labelId) : null;
    if (trigger instanceof HTMLElement && !chain.includes(trigger)) {
      chain.push(trigger);
    }
    return chain;
  }

  const chain: HTMLElement[] = [];
  for (
    let el: HTMLElement | null = active;
    el && el !== document.body;
    el = el.parentElement?.closest("[tabindex]") ?? null
  ) {
    if (!chain.includes(el)) chain.push(el);
  }
  return chain;
}

/**
 * Focus return for triggerless Radix dialogs (opened from state, menus, or
 * keyboard shortcuts with no <DialogTrigger>). Radix's default onCloseAutoFocus
 * focuses triggerRef.current — null here — so focus falls to <body>.
 *
 * Captures document.activeElement (plus focusable tabindex ancestors and a
 * closing menu's trigger) during render on open -> true. This deliberately runs
 * in render rather than an effect because commit DOM removal of a closing menu
 * or drawer blurs activeElement to <body> before layout effects run, and
 * FocusScope's passive mount autofocus would move focus into the dialog first.
 *
 * On DialogContent onCloseAutoFocus:
 * - Never steals focus another owner already holds (anything other than body,
 *   such as a menu/drawer close handler or another dialog's autofocus), nor
 *   when another modal Radix dialog is open (e.g. FolderPicker suspending this
 *   dialog via open={open && !showFolderPicker}).
 * - Otherwise focuses the first captured candidate that is still connected,
 *   enabled, and visible (so a closed drawer's controls never take focus).
 * - If no candidate can take focus, hands focus to the first visible drawer
 *   trigger (the same fallback SwipeSidebar uses), else leaves focus alone.
 */
export function useDialogOpenerFocus(open: boolean) {
  const stateRef = useRef<{
    prevOpen: boolean;
    fromDialog: boolean;
    chain: HTMLElement[];
  }>({ prevOpen: false, fromDialog: false, chain: [] });

  if (open && !stateRef.current.prevOpen && typeof document !== "undefined") {
    const active = document.activeElement;
    const fromDialog =
      active instanceof Element &&
      active.closest('[data-slot="dialog-content"]') !== null;
    const chain = fromDialog ? [...lastExternalChain] : captureChain();
    stateRef.current = { prevOpen: true, fromDialog, chain };
  } else if (!open && stateRef.current.prevOpen) {
    stateRef.current.prevOpen = false;
  }

  // Publish only once committed (never mutate module state during render).
  useEffect(() => {
    if (open && !stateRef.current.fromDialog) {
      lastExternalChain = stateRef.current.chain;
    }
  }, [open]);

  return useCallback((event: Event) => {
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      return;
    }
    // Another Radix modal dialog is still open (e.g. a suspended FolderPicker
    // or a follow-up dialog opened in the same commit); it owns focus.
    if (
      document.querySelector('[data-slot="dialog-content"][data-state="open"]')
    ) {
      return;
    }

    const chain = stateRef.current.chain;
    stateRef.current.chain = [];
    for (const el of chain) {
      if (focusIfLands(el)) {
        event.preventDefault();
        return;
      }
    }
    for (const el of document.querySelectorAll<HTMLElement>(
      DRAWER_TRIGGER_SELECTOR
    )) {
      if (focusIfLands(el)) {
        event.preventDefault();
        return;
      }
    }
  }, []);
}
