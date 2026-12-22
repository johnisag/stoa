"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SessionStatus } from "@/components/views/types";
import { statusKeys } from "../sessions/keys";
import { reconnectBaseDelay } from "./reconnect-delay";
import { applyStatusDeltas, type StatusDelta } from "./apply-deltas";
import { reconnectKeys, staleKeysFor } from "./event-invalidation";

interface StatusResponse {
  statuses: Record<string, SessionStatus>;
}

/**
 * Subscribe to the server's /ws/events channel and merge pushed status deltas
 * into the SAME react-query cache the 5s poll fills — so the board reflects
 * transitions (and live preview lines) instantly. Purely additive: the poll
 * still runs as a backstop, so a dropped socket or missed frame self-heals, and
 * a closed socket reconnects after a short delay.
 *
 * The same socket carries the id-only invalidations for My Stoa conversations
 * and scheduled tasks: those frames mark their queries stale and the polling
 * hooks refetch them at once.
 */
export function useStatusEventStream() {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (typeof window === "undefined") return;
    let ws: WebSocket | null = null;
    let reconnect: ReturnType<typeof setTimeout> | null = null;
    let stable: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let attempt = 0;

    const connect = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);

      ws.onopen = () => {
        // A reconnect (never the first connect) missed whatever was broadcast
        // while the socket was down: refetch both id-invalidated surfaces.
        if (attempt > 0) {
          for (const key of reconnectKeys()) {
            void queryClient.invalidateQueries({ queryKey: key });
          }
        }
        // Reset the backoff only after the socket STAYS open a few seconds — an
        // accept-then-immediately-close loop must not reset to the floor delay
        // each cycle (that's the reconnect storm the backoff exists to prevent).
        stable = setTimeout(() => {
          attempt = 0;
        }, 5000);
      };

      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.type !== "status" || !Array.isArray(msg.deltas)) {
            const stale = staleKeysFor(msg);
            if (stale) {
              for (const key of stale) {
                void queryClient.invalidateQueries({ queryKey: key });
              }
            }
            return;
          }
          queryClient.setQueryData<StatusResponse>(statusKeys.all, (old) => ({
            statuses: applyStatusDeltas(
              old?.statuses ?? {},
              msg.deltas as StatusDelta[]
            ),
          }));
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (stable) clearTimeout(stable); // didn't stay open long enough to count
        if (closed) return;
        // Exponential backoff with jitter (poll backstops the gap meanwhile), so
        // a downed server isn't hammered every 3s.
        const base = reconnectBaseDelay(attempt++);
        const delay = base / 2 + Math.random() * (base / 2);
        reconnect = setTimeout(connect, delay);
      };
      ws.onerror = () => ws?.close();
    };

    connect();

    return () => {
      closed = true;
      if (reconnect) clearTimeout(reconnect);
      if (stable) clearTimeout(stable);
      ws?.close();
    };
  }, [queryClient]);
}
