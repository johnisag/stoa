/**
 * SessionBackend factory + backend-type selection.
 *
 * Selection rule:
 *   - STOA_BACKEND env var, if set to "pty" | "tmux", wins (explicit override).
 *   - Otherwise: native pty backend on Windows; tmux backend on macOS/Linux.
 */

import { isWindows } from "../platform";
import type { SessionBackend } from "./types";
import { TmuxBackend } from "./tmux-backend";
import { PtyBackend } from "./pty-backend";
import {
  type PtyTransport,
  LocalTransport,
  HostTransport,
} from "./pty/transport";

export type { SessionBackend, SessionActivity } from "./types";

export type BackendType = "tmux" | "pty";

let cachedType: BackendType | null = null;
let backend: SessionBackend | null = null;
let cachedPtyTransport: PtyTransport | null = null;

export function getBackendType(): BackendType {
  if (cachedType) return cachedType;
  const override = process.env.STOA_BACKEND?.toLowerCase();
  if (override === "pty" || override === "tmux") {
    cachedType = override;
  } else {
    cachedType = isWindows ? "pty" : "tmux";
  }
  return cachedType;
}

/**
 * Tier 2: when the pty backend is active, route through the out-of-process
 * pty-host daemon so sessions survive web-server restarts. DEFAULT ON for the
 * pty backend (Windows) — opt out with STOA_PTY_HOST=0|false|off. server.ts
 * probes the daemon once and falls back to the in-process registry (Tier 1) only
 * when the daemon is unreachable (never when a reachable daemon is incompatible).
 */
export function usePtyHost(): boolean {
  if (getBackendType() !== "pty") return false;
  const flag = process.env.STOA_PTY_HOST?.toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return false;
  return true;
}

/**
 * One memoized PtyTransport shared by SessionBackend and the terminal WS
 * handler (server.ts), so both attach to the SAME transport (no split brain).
 * Cleared by resetSessionBackend() alongside the cached backend.
 */
export function getPtyTransport(): PtyTransport {
  if (!cachedPtyTransport) {
    cachedPtyTransport = usePtyHost()
      ? new HostTransport()
      : new LocalTransport();
  }
  return cachedPtyTransport;
}

export function getSessionBackend(): SessionBackend {
  if (!backend) {
    backend =
      getBackendType() === "tmux"
        ? new TmuxBackend()
        : new PtyBackend(getPtyTransport());
  }
  return backend;
}

/**
 * Drop the cached backend and transport instances so the next lookup re-resolves.
 * Used by server.ts when the pty-host daemon is unreachable and it flips to Tier 1,
 * so even a backend cached before the flip is re-evaluated (no split brain).
 */
export function resetSessionBackend(): void {
  backend = null;
  cachedType = null;
  cachedPtyTransport = null;
}
