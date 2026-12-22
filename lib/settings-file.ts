/**
 * Per-session provider settings file — Claude Code's `--settings <file>`.
 *
 * PURE and client-safe (constants and name validation only), so the New Session
 * dialog can import it. The disk side — which folder, listing, the masked
 * preview — lives in lib/claude-settings.ts (server-only).
 */

/** The file Claude Code reads on its own. Choosing it means "no --settings flag". */
export const DEFAULT_SETTINGS_FILE = "settings.json";

export const SETTINGS_FILE_NAME_MAX_LENGTH = 64;

// A bare file NAME, never a path: no separators, no leading dot or dash, and
// it must mention "settings" or "config" and end in ".json". Stoa joins it
// onto the Claude config dir itself, so the value can never address a file
// outside that folder.
const SETTINGS_FILE_NAME_RE =
  /^(?=[A-Za-z0-9._-]*(?:settings|config))[A-Za-z0-9][A-Za-z0-9._-]*\.json$/i;

export function isDefaultSettingsFile(name: string): boolean {
  return name.trim() === DEFAULT_SETTINGS_FILE;
}

export function isValidSettingsFileName(name: string): boolean {
  return (
    name.length <= SETTINGS_FILE_NAME_MAX_LENGTH &&
    SETTINGS_FILE_NAME_RE.test(name)
  );
}
