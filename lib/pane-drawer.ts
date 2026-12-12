/** Which drawer a desktop pane shows on its right: Git, Files, or none. */
export type RightDrawer = "git" | "files" | null;

/**
 * localStorage key prefix for a pane's right drawer; the pane id follows.
 * Versioned because every pane that ever rendered stored "git" under the old
 * key while Git was the default, so the closed default would never show
 * (contract D9). The old keys are neither read nor written.
 */
export const RIGHT_DRAWER_KEY_PREFIX = "rightDrawer.v2:";

/** "git" and "files" map to themselves; anything else (null, "none", garbage) is null (closed). */
export function parseRightDrawer(
  stored: string | null | undefined
): RightDrawer {
  return stored === "git" || stored === "files" ? stored : null;
}
