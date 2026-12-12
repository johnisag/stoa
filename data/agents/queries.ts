import { useQuery } from "@tanstack/react-query";
import type {
  AgentId,
  AgentsPayload,
  AgentUpdateResult,
  AgentUpdateStatus,
} from "./types";

// ── cache keys ──

export const agentKeys = {
  all: ["agents"] as const,
};

// ── fetch helpers ──

/** What one update request came back with. The server answers 200 for every outcome it handled
 *  (updated, unchanged, failed, broken, skipped); anything else is a refusal or a lost connection,
 *  put into words here so the panel never shows a bare status code. */
export type UpdateOutcome =
  | { ok: true; result: AgentUpdateResult }
  | { ok: false; status: number | null; error: string };

const STATUSES: readonly AgentUpdateStatus[] = [
  "updated",
  "unchanged",
  "failed",
  "broken",
  "skipped",
];
const UNEXPECTED = "Stoa sent an answer this page does not understand.";
// A proxy or tunnel in front of Stoa (cloudflared, nginx) gives up on a minutes-long update and
// answers the browser itself, without Stoa's JSON. As with a dropped connection, the update may
// still be running on the server.
const GATEWAY_STATUSES = [502, 503, 504, 524];
const lostUpdate = (status?: number) =>
  `Lost the connection to Stoa${status ? ` (HTTP ${status})` : ""}. The update may still finish; press Refresh to check.`;
const TOKEN_REFUSED =
  "Stoa did not accept this device's token. Open Stoa again from its tokenized link.";

// Error bodies are not always JSON: server.ts answers an observer's POST in plain text and a
// denied request with an HTML page. `null` is valid JSON too, and reading a field of it would
// throw. So a body that is not a JSON value with fields reads as {}.
async function readBody(res: Response) {
  return (await res.json().catch(() => null)) ?? {};
}

// Use the server's `error` only when it is there.
function errorText(status: number, data: { error?: unknown }): string {
  const said = typeof data.error === "string" && data.error ? data.error : null;
  if (status === 409)
    return "Another update is running. Try again when it is done.";
  // server.ts answers a refused token with an HTML page.
  if (status === 401) return TOKEN_REFUSED;
  if (status === 403)
    return `Not allowed: ${said ?? "agent updates are admin-only"}.`;
  return `The request failed: ${said ?? `HTTP ${status}`}.`;
}

/** The agent list, or null when this device is not an admin (403): the panel then explains
 *  instead of offering buttons the server would refuse. */
export async function fetchAgents(): Promise<AgentsPayload | null> {
  let res: Response;
  try {
    res = await fetch("/api/agents");
  } catch {
    throw new Error("Lost the connection to Stoa. Press Refresh to try again.");
  }
  if (res.status === 403) return null;
  const data = await readBody(res);
  if (!res.ok) throw new Error(errorText(res.status, data));
  if (!Array.isArray(data.agents)) throw new Error(UNEXPECTED);
  return data as AgentsPayload;
}

/** Runs one agent's updater on the server and waits for it (it can take minutes).
 *  Never throws and never retries: one click is one update. */
export async function postAgentUpdate(agent: AgentId): Promise<UpdateOutcome> {
  let res: Response;
  try {
    res = await fetch("/api/agents/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent }),
    });
  } catch {
    return { ok: false, status: null, error: lostUpdate() };
  }
  const data = await readBody(res);
  if (!res.ok)
    return {
      ok: false,
      status: res.status,
      error:
        GATEWAY_STATUSES.includes(res.status) && typeof data.error !== "string"
          ? lostUpdate(res.status)
          : errorText(res.status, data),
    };
  if (!STATUSES.includes(data.status))
    return { ok: false, status: res.status, error: UNEXPECTED };
  return { ok: true, result: data as AgentUpdateResult };
}

// ── hooks ──

/** The list for the panel. Each fetch starts every installed agent CLI once (`--version`, a few
 *  seconds in total), so: only while the panel is open, never polled, never retried (the app
 *  default of 2 retries would turn a failed list into three rounds of probes), reused for a minute. */
export function useAgents(open: boolean) {
  return useQuery({
    queryKey: agentKeys.all,
    queryFn: fetchAgents,
    enabled: open,
    retry: false,
    staleTime: 60000,
  });
}
