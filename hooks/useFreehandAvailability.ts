"use client";

import { useEffect, useState } from "react";
import type { ReadinessPayload } from "@/lib/readiness";
import type { FreehandAvailability } from "@/lib/provider-availability";

/**
 * Server-reported FreeHand host capability. Starts in "loading" (not "windows")
 * so a persisted/project-default FreeHand selection on macOS/Linux isn't reset
 * to Claude before GET /api/readiness resolves.
 */
export function useFreehandAvailability(): FreehandAvailability {
  const [availability, setAvailability] =
    useState<FreehandAvailability>("loading");

  useEffect(() => {
    let alive = true;
    fetch("/api/readiness")
      .then(async (response) => {
        if (!response.ok) throw new Error(`readiness HTTP ${response.status}`);
        const payload = (await response.json()) as ReadinessPayload;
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
