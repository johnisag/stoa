"use client";

/**
 * Terminal selection copy with a safe `execCommand("copy")` fallback for
 * non-HTTPS / permission-denied contexts (e.g. phone on plain-HTTP LAN where
 * `navigator.clipboard` is undefined). Writes the EXACT `text` once and never
 * sends anything to the PTY. Resolves true ONLY when the write actually landed;
 * never rejects. Restores prior focus and DOM selection after the transient
 * fallback textarea so a failed attempt never costs the user their selection.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return false;

  try {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.clipboard?.writeText === "function"
    ) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Permission denied / insecure context — try execCommand below.
      }
    }
  } catch {
    // Reading navigator.clipboard itself threw — fall through to execCommand.
  }

  return execCommandCopy(text);
}

function execCommandCopy(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  if (typeof document.execCommand !== "function") return false;

  const previousActive =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const ranges: Range[] = [];
  try {
    const selection = window.getSelection();
    if (selection && typeof selection.rangeCount === "number") {
      for (let i = 0; i < selection.rangeCount; i++) {
        ranges.push(selection.getRangeAt(i).cloneRange());
      }
    }
  } catch {
    // Selection snapshot is best-effort only.
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  // Readonly + 16px prevents the soft keyboard / iOS auto-zoom when focused.
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.width = "1px";
  textarea.style.height = "1px";
  textarea.style.padding = "0";
  textarea.style.border = "none";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  textarea.style.fontSize = "16px";

  let ok = false;
  try {
    document.body.appendChild(textarea);
    try {
      textarea.focus({ preventScroll: true });
    } catch {
      textarea.focus();
    }
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    ok = Boolean(document.execCommand("copy"));
  } catch {
    ok = false;
  } finally {
    // Always remove the helper textarea, even when execCommand throws.
    textarea.remove();

    if (
      previousActive &&
      previousActive !== textarea &&
      previousActive.isConnected
    ) {
      try {
        previousActive.focus({ preventScroll: true });
      } catch {
        try {
          previousActive.focus();
        } catch {
          // Prior target can no longer receive focus.
        }
      }
    }

    if (ranges.length > 0) {
      try {
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          for (const range of ranges) {
            try {
              selection.addRange(range);
            } catch {
              // Range target unmounted meanwhile — skip it.
            }
          }
        }
      } catch {
        // Restoring DOM selection is best-effort.
      }
    }
  }
  return ok;
}
