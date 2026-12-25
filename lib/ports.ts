/**
 * Port Management for Dev Servers
 *
 * Assigns unique ports to worktree sessions to avoid conflicts.
 */

import { isPortInUse } from "./platform";
import { getDb } from "./db";

// Port range for dev servers
const BASE_PORT = 3100;
const PORT_INCREMENT = 10;
const MAX_PORT = 3900;

/**
 * Get all ports currently assigned to sessions
 */
function getAssignedPorts(): number[] {
  const db = getDb();
  const sessions = db
    .prepare(
      "SELECT dev_server_port FROM sessions WHERE dev_server_port IS NOT NULL"
    )
    .all() as Array<{ dev_server_port: number }>;
  return sessions.map((s) => s.dev_server_port);
}

/**
 * Find the next available port
 */
export async function findAvailablePort(): Promise<number> {
  const assignedPorts = new Set(getAssignedPorts());

  for (let port = BASE_PORT; port <= MAX_PORT; port += PORT_INCREMENT) {
    // Skip if already assigned to a session
    if (assignedPorts.has(port)) {
      continue;
    }

    // Check if port is actually in use (by something outside Stoa)
    if (!(await isPortInUse(port))) {
      return port;
    }
  }

  // Fallback: return a random port in range
  return BASE_PORT + Math.floor(Math.random() * 80) * PORT_INCREMENT;
}
