// Force pty mode + disable audit wrapping so getSessionBackend() returns the
// raw PtyBackend (pure selection test: no ptys spawned, no daemon connected).
process.env.STOA_BACKEND = "pty";
process.env.STOA_AUDIT = "0";

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  getPtyTransport,
  getSessionBackend,
  resetSessionBackend,
  useContainer,
} from "@/lib/session-backend";
import { PtyBackend } from "@/lib/session-backend/pty-backend";
import {
  LocalTransport,
  HostTransport,
} from "@/lib/session-backend/pty/transport";
import { ContainerTransport } from "@/lib/session-backend/pty/container-transport";

// Deterministic container detection (never probe the host's PATH for docker).
vi.mock("@/lib/container/detect", () => ({
  detectContainerRuntime: vi.fn(() => ({
    runtime: "docker",
    path: "/fake/docker",
  })),
}));

const ENV_KEYS = [
  "STOA_PTY_HOST",
  "STOA_CONTAINER",
  "STOA_CONTAINER_IMAGE",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const val = savedEnv[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  resetSessionBackend();
});

function backendTransport(backend: unknown): unknown {
  return (backend as { transport: unknown }).transport;
}

describe("getPtyTransport singleton", () => {
  it("returns one memoized LocalTransport (Tier 1) shared with getSessionBackend", () => {
    process.env.STOA_PTY_HOST = "0";
    delete process.env.STOA_CONTAINER;
    resetSessionBackend();

    const transport = getPtyTransport();
    expect(transport).toBeInstanceOf(LocalTransport);
    expect(getPtyTransport()).toBe(transport);

    const backend = getSessionBackend();
    expect(backend).toBeInstanceOf(PtyBackend);
    expect(backendTransport(backend)).toBe(transport);
    // Backend and transport caches agree on repeat lookups.
    expect(getSessionBackend()).toBe(backend);
    expect(getPtyTransport()).toBe(transport);
  });

  it("returns one memoized HostTransport (Tier 2) shared with getSessionBackend", () => {
    process.env.STOA_PTY_HOST = "1";
    resetSessionBackend();

    const transport = getPtyTransport();
    expect(transport).toBeInstanceOf(HostTransport);
    expect(getPtyTransport()).toBe(transport);
    expect(backendTransport(getSessionBackend())).toBe(transport);
  });

  it("resetSessionBackend clears both caches so Tier-2 → Tier-1 fallback swaps the shared transport", () => {
    process.env.STOA_PTY_HOST = "1";
    resetSessionBackend();
    const hostTransport = getPtyTransport();
    expect(hostTransport).toBeInstanceOf(HostTransport);
    expect(backendTransport(getSessionBackend())).toBe(hostTransport);

    // Simulate server.ts's failed daemon probe: flip env + reset.
    process.env.STOA_PTY_HOST = "0";
    resetSessionBackend();
    const localTransport = getPtyTransport();
    expect(localTransport).toBeInstanceOf(LocalTransport);
    expect(localTransport).not.toBe(hostTransport);
    expect(getPtyTransport()).toBe(localTransport);
    expect(backendTransport(getSessionBackend())).toBe(localTransport);
  });

  it("wraps the Tier-1 transport in ContainerTransport once when container mode is active", () => {
    process.env.STOA_PTY_HOST = "0";
    process.env.STOA_CONTAINER = "1";
    process.env.STOA_CONTAINER_IMAGE = "node:22";
    resetSessionBackend();

    expect(useContainer()).toBe(true);
    const transport = getPtyTransport();
    expect(transport).toBeInstanceOf(ContainerTransport);
    expect(getPtyTransport()).toBe(transport);
    expect(backendTransport(getSessionBackend())).toBe(transport);
  });

  it("never wraps the Tier-2 host transport in ContainerTransport", () => {
    process.env.STOA_PTY_HOST = "1";
    process.env.STOA_CONTAINER = "1";
    process.env.STOA_CONTAINER_IMAGE = "node:22";
    resetSessionBackend();

    expect(useContainer()).toBe(false);
    const transport = getPtyTransport();
    expect(transport).toBeInstanceOf(HostTransport);
    expect(backendTransport(getSessionBackend())).toBe(transport);
  });
});
