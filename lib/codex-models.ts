/**
 * Codex model catalog — dynamic suggestions for Codex's free-text model field.
 *
 * Codex (0.144.0) accepts ARBITRARY `--model` slugs (custom providers included),
 * so Stoa keeps no static catalog (lib/model-catalog.ts). This module instead
 * asks the installed CLI for its CURRENT list — `codex debug models` (JSON
 * `{models:[{slug,display_name,visibility,…}]}`), falling back to the offline
 * bundled catalog (`--bundled`) — and returns it as ModelOption[] for the
 * UI's datalist suggestions.
 *
 * Safety: a FIXED argv (`debug models [--bundled]`) — no user-supplied tokens,
 * no API keys, no model inference calls, no web fetch. execFile with an argv
 * array (never a shell string); on Windows a resolved `.cmd` shim is routed
 * through `cmd.exe /c` WITHOUT shell:true (CVE-2024-27980 EINVAL) so Node
 * still quotes each argv entry — mirrors resolveDevServerSpawn. Bounded
 * timeout + bounded stdout; ANY failure (missing binary, timeout, malformed
 * JSON, empty catalog) degrades to [] and the UI shows a plain free-text
 * input. Only slug/display_name/visibility are read — the payload's other
 * fields (e.g. catalog instructions) are never echoed.
 */

import { execFile } from "child_process";
import { isWindows, resolveBinary } from "./platform";
import { isSafeModel, type ModelOption } from "./model-catalog";

export const CODEX_MODELS_TIMEOUT_MS = 10_000;
/** The catalog is small; bound runaway output (maxBuffer covers stdout+stderr). */
export const CODEX_MODELS_MAX_BUFFER = 1024 * 1024;
/** Short in-memory TTL — a per-server-process cache, not a durable store. */
export const CODEX_MODELS_TTL_MS = 60_000;
/** A catalog can list hundreds of custom models; the datalist only needs a few. */
const CODEX_MODELS_MAX_ENTRIES = 100;
const CODEX_LABEL_MAX = 80;

/**
 * The (file, args) to exec for a codex debug invocation. On Windows a resolved
 * `.cmd`/`.bat` shim EINVALs under execFile (Node ≥18.20 hardening), so route
 * it through `cmd.exe /c` while keeping shell:false (Node quotes each argv
 * entry — no injection). Pure → unit-tested on every OS via `onWindows`.
 */
export function resolveCodexDebugSpawn(
  binaryPath: string,
  args: string[],
  onWindows: boolean
): { file: string; args: string[] } {
  if (onWindows && /\.(cmd|bat)$/i.test(binaryPath)) {
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/c", binaryPath, ...args],
    };
  }
  return { file: binaryPath, args };
}

interface RawCodexModel {
  slug?: unknown;
  display_name?: unknown;
  visibility?: unknown;
}

/**
 * Parse + validate `codex debug models` stdout. Reads ONLY slug/display_name/
 * visibility; drops non-entries, hidden models, unsafe slugs (defense in
 * depth — the write boundary re-validates anyway), and duplicates. Malformed
 * JSON or a non-`{models:[…]}` shape throws (the caller degrades to []).
 */
export function parseCodexModels(stdout: string): ModelOption[] {
  const parsed = JSON.parse(stdout) as { models?: unknown };
  if (!parsed || !Array.isArray(parsed.models)) return [];

  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.models as RawCodexModel[]) {
    if (options.length >= CODEX_MODELS_MAX_ENTRIES) break;
    if (!raw || typeof raw !== "object") continue;
    if (typeof raw.slug !== "string" || !raw.slug.trim()) continue;
    if (
      typeof raw.visibility === "string" &&
      raw.visibility.trim().toLowerCase() === "hidden"
    ) {
      continue;
    }
    const value = raw.slug.trim();
    if (seen.has(value) || !isSafeModel(value)) continue;
    seen.add(value);
    const label =
      typeof raw.display_name === "string" && raw.display_name.trim()
        ? raw.display_name.trim().slice(0, CODEX_LABEL_MAX)
        : value;
    options.push({ value, label });
  }
  return options;
}

/** One `codex debug models` invocation; [] on ANY failure (missing binary,
 * spawn error, timeout, oversize output, malformed JSON, empty catalog). */
function queryCodexModels(extraArgs: string[]): Promise<ModelOption[]> {
  const binary = resolveBinary("codex");
  if (!binary) return Promise.resolve([]);
  const spawn = resolveCodexDebugSpawn(
    binary,
    ["debug", "models", ...extraArgs],
    isWindows
  );
  return new Promise((resolve) => {
    execFile(
      spawn.file,
      spawn.args,
      {
        timeout: CODEX_MODELS_TIMEOUT_MS,
        maxBuffer: CODEX_MODELS_MAX_BUFFER,
        windowsHide: isWindows,
      },
      (error, stdout) => {
        if (error) return resolve([]);
        try {
          resolve(parseCodexModels(stdout));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

interface CodexModelsCache {
  at: number;
  options: ModelOption[];
}

let cache: CodexModelsCache | null = null;

/** Test hook: drop the in-memory cache. */
export function clearCodexModelsCache(): void {
  cache = null;
}

/**
 * The current codex model suggestions, cached for a short TTL so opening
 * several dialogs doesn't re-exec the CLI each time. Asks for the live
 * server-controlled catalog first; on failure (or an empty parse) falls back
 * to the offline bundled catalog; any further failure yields []. `now` is
 * injectable for tests.
 */
export async function getCodexModelOptions(
  now: number = Date.now()
): Promise<ModelOption[]> {
  if (cache && now - cache.at < CODEX_MODELS_TTL_MS) return cache.options;
  let options = await queryCodexModels([]);
  if (options.length === 0) options = await queryCodexModels(["--bundled"]);
  cache = { at: now, options };
  return options;
}
