"use client";

import { useEffect, useState } from "react";
import type { FreehandAvailability } from "@/lib/provider-availability";

/**
 * Server-reported FreeHand host capability. Starts in "loading" (not "windows")
 * so a persisted/project-default FreeHand selection on macOS/Linux isn't reset
 * to Claude before the probe resolves. Reads GET /api/backend, NOT the
 * admin+localhost-gated /api/readiness, so phones and remote browsers get it too.
 */
export function useFreehandAvailability(): FreehandAvailability {
  const [availability, setAvailability] =
    useState<FreehandAvailability>("loading");

  useEffect(() => {
    let alive = true;
    fetch("/api/backend")
      .then(async (response) => {
        if (!response.ok) throw new Error(`backend HTTP ${response.status}`);
        const payload = (await response.json()) as {
          freehandAvailable?: unknown;
        };
        if (alive) {
          setAvailability(
            payload.freehandAvailable === true ? "available" : "windows"
          );
        }
      })
      .catch(() => {
        if (alive) setAvailability("error");
      });
    return () => {
      alive = false;
    };
  }, []);

  return availability;
}
