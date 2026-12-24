import {
  resolveConductorSessionId,
  pickConductorId,
} from "../lib/conductor-marker";
import { PROVIDER_IDS } from "../lib/providers/registry";
import { FLEET_MCP_CAPABILITIES } from "../lib/fleet/mcp-capabilities";

// Agents that can run a worker/step — the single source of truth shared with
// the server-side validateSpec (PROVIDER_IDS minus the non-spawnable "shell").
// Deriving the MCP schema enum here keeps the advertised set from drifting when
// a provider is added/removed.
export const SPAWNABLE_AGENTS = PROVIDER_IDS.filter(
  (id) => id !== "shell"
) as string[];

const STOA_URL = process.env.STOA_URL || "http://localhost:3011";

// Conductor session ID: provider config maps the agent process's Stoa-injected
// identity into CONDUCTOR_SESSION_ID; an old cwd marker is a compatibility
// fallback. A tool argument is accepted only when no binding is present.
const DEFAULT_CONDUCTOR_ID = resolveConductorSessionId(process.cwd());

async function apiCall(path: string, options?: RequestInit) {
  const url = `${STOA_URL}${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options?.headers,
    },
  });
  return response.json();
}

function getConductorId(
  args: Record<string, unknown> | undefined
): string | null {
  return pickConductorId(
    args?.conductorId as string | undefined,
    DEFAULT_CONDUCTOR_ID
  );
}

type DirectFleetAction =
  | "fleet:create"
  | "fleet:plan"
  | "fleet:approve"
  | "fleet:start"
  | "fleet:pause"
  | "fleet:resume"
  | "fleet:cancel"
  | "fleet:submit-artifact"
  | "fleet:merge"
  | "fleet:land";

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function capabilityScope(
  args: Record<string, unknown> | undefined,
  action: DirectFleetAction
) {
  const boundHashKind = requireString(args, "boundHashKind");
  if (!["plan", "execution", "head", "artifact"].includes(boundHashKind)) {
    throw new Error("boundHashKind is invalid");
  }
  const attempt = args?.attempt;
  if (attempt !== undefined && attempt !== null && !Number.isInteger(attempt)) {
    throw new Error("attempt must be an integer or null");
  }
  return {
    version: 1,
    action,
    runId: requireString(args, "runId"),
    taskId: nullableString(args?.taskId),
    workerId: nullableString(args?.workerId),
    attempt: attempt == null ? null : attempt,
    boundHash: {
      kind: boundHashKind,
      value: requireString(args, "boundHashValue"),
    },
  };
}

async function callFleetCapability(
  args: Record<string, unknown> | undefined,
  action: DirectFleetAction,
  payload: unknown
) {
  return apiCall("/api/fleet/capabilities/action", {
    method: "POST",
    body: JSON.stringify({
      token: requireString(args, "capabilityToken"),
      scope: capabilityScope(args, action),
      payload,
    }),
  });
}

async function callFleetRead(
  args: Record<string, unknown> | undefined,
  resource: "runs" | "run" | "tasks" | "supervisor"
) {
  const runId = resource === "runs" ? "*" : requireString(args, "runId");
  return apiCall("/api/fleet/capabilities/action", {
    method: "POST",
    body: JSON.stringify({
      token: requireString(args, "capabilityToken"),
      scope: {
        version: 1,
        action: "fleet:read",
        runId,
        taskId: null,
        workerId: null,
        attempt: null,
        boundHash: null,
      },
      payload: { resource },
    }),
  });
}

interface TextToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}

function textResult(text: string): TextToolResult {
  return { content: [{ type: "text", text }] };
}

function toolError(text: string): TextToolResult {
  return { ...textResult(text), isError: true };
}

function fleetToolResult(result: Record<string, unknown>): TextToolResult {
  return result.error
    ? toolError(`Error: ${String(result.error)}`)
    : textResult(JSON.stringify(result.result ?? result, null, 2));
}

/** Require a non-empty string arg, else throw a clear error (handleToolCall's
 * catch turns it into an "Error: …" response). Prevents `String(undefined)` from
 * building a request to `/workers/undefined`. */
export function requireString(
  args: Record<string, unknown> | undefined,
  key: string
): string {
  const v = args?.[key];
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`${key} is required`);
  }
  return v;
}

/** Coerce a tool's `lines` arg to a bounded positive integer (defaults to 50). */
export function clampLines(value: unknown): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(n, 10000);
}

/** Collapse a (possibly multi-line) value to a single trimmed line, truncated to
 * `max` chars — so a list of entries stays scannable and a stored newline can't
 * forge fake "- " list rows. Shared by memory_list and notes_list. */
export function oneLinePreview(value: string, max = 120): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

// #48 MCP elicitation — the tool blocks, polling its pending request over HTTP
// while the operator answers in Stoa's UI. Bounded well under the store's TTL so
// a slow/absent operator can't hold the tool call (or the stdio pipe) forever.
const ELICIT_POLL_INTERVAL_MS = 2000;
const ELICIT_POLL_TIMEOUT_MS = 8 * 60 * 1000;

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("MCP request was cancelled");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortReason(signal));

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ElicitPollResult {
  status: string;
  action: string | null;
  content: Record<string, unknown> | null;
}

async function pollElicit(
  id: string,
  signal?: AbortSignal
): Promise<ElicitPollResult> {
  const deadline = Date.now() + ELICIT_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortReason(signal);
    // apiCall returns the parsed body regardless of HTTP status; a 404 body is
    // { status: "unknown" }, which is non-pending → we stop and report it.
    const res = (await apiCall(
      `/api/mcp/elicit/${encodeURIComponent(id)}`,
      signal ? { signal } : undefined
    )) as ElicitPollResult;
    if (res?.status && res.status !== "pending") return res;
    await sleep(ELICIT_POLL_INTERVAL_MS, signal);
  }
  return { status: "timeout", action: null, content: null };
}

/** Render an elicitation outcome as the tool's text result. An operator
 * decline/cancel/timeout is a normal outcome, not a tool failure, so callers
 * wrap it with textResult (no isError flag). */
export function formatElicitResult(r: ElicitPollResult): string {
  if (r.status === "answered") {
    if (r.action === "accept" && r.content) {
      const lines = Object.entries(r.content).map(
        ([k, v]) => `- ${k}: ${String(v)}`
      );
      return `Operator provided input:\n${lines.join("\n")}`;
    }
    if (r.action === "decline") return "Operator declined to provide input.";
    return "Operator cancelled the request.";
  }
  if (r.status === "expired")
    return "The operator-input request expired with no answer.";
  if (r.status === "timeout")
    return "Timed out waiting for operator input (no answer).";
  return "The operator-input request is no longer available (treated as cancelled).";
}

interface ToolCallRequest {
  params: { name: string; arguments?: Record<string, unknown> };
}

interface ToolCallContext {
  signal?: AbortSignal;
}

/**
 * Execute one orchestration tool. Tool/business failures return toolError
 * (isError: true) with their exact text so hosts can pass actionable feedback
 * back to the model. The server boundary separately turns unknown tool names
 * into a JSON-RPC protocol error before calling handleToolCall.
 */
export async function handleToolCall(
  request: ToolCallRequest,
  context: ToolCallContext = {}
): Promise<TextToolResult> {
  const { name } = request.params;
  const args = request.params.arguments;

  try {
    switch (name) {
      case "fleet_get_capabilities":
        return textResult(JSON.stringify(FLEET_MCP_CAPABILITIES, null, 2));
      case "fleet_list_runs": {
        return fleetToolResult(await callFleetRead(args, "runs"));
      }
      case "fleet_get_run": {
        return fleetToolResult(await callFleetRead(args, "run"));
      }
      case "fleet_list_tasks": {
        return fleetToolResult(await callFleetRead(args, "tasks"));
      }
      case "fleet_supervisor_snapshot": {
        return fleetToolResult(await callFleetRead(args, "supervisor"));
      }
      case "fleet_create_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:create", args?.draft)
        );
      case "fleet_plan_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:plan", {
            planText: args?.planText,
          })
        );
      case "fleet_approve_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:approve", {})
        );
      case "fleet_start_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:start", {})
        );
      case "fleet_pause_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:pause", {})
        );
      case "fleet_resume_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:resume", {})
        );
      case "fleet_cancel_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:cancel", {})
        );
      case "fleet_submit_artifact":
        return fleetToolResult(
          await callFleetCapability(
            args,
            "fleet:submit-artifact",
            args?.artifact
          )
        );
      case "fleet_merge_run":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:merge", {
            target: args?.target,
          })
        );
      case "fleet_authorize_landing":
        return fleetToolResult(
          await callFleetCapability(args, "fleet:land", {
            target: args?.target,
          })
        );
      case "fleet_request_action": {
        const conductorId = getConductorId(args);
        if (!conductorId) throw new Error("conductorId is required");
        const runId = requireString(args, "runId");
        const action = requireString(args, "action");
        const actions = new Set([
          "plan",
          "approve",
          "start_or_resume",
          "pause",
          "cancel",
        ]);
        if (!actions.has(action)) throw new Error("unsupported Fleet action");
        const expectedPlanHash =
          typeof args?.expectedPlanHash === "string"
            ? args.expectedPlanHash.trim().slice(0, 128)
            : "";
        const note =
          typeof args?.message === "string"
            ? args.message.trim().slice(0, 1000)
            : "";
        const created = await apiCall("/api/mcp/elicit", {
          method: "POST",
          body: JSON.stringify({
            conductorId,
            message: [
              `Fleet operator request: ${action} run ${runId}.`,
              expectedPlanHash
                ? `Expected plan hash: ${expectedPlanHash}.`
                : "",
              note,
              "This request is informational only. Review and perform the action in Fleet Management; accepting this form does not execute it.",
            ]
              .filter(Boolean)
              .join(" "),
            fields: [
              {
                key: "acknowledged",
                type: "boolean",
                description:
                  "Acknowledge only: this Fleet request still needs operator review",
              },
            ],
          }),
        });
        return created?.error
          ? toolError(`Error: ${created.error}`)
          : textResult(
              `Fleet operator request queued (${created.elicitationId}). No Fleet state was changed.`
            );
      }
      case "spawn_worker": {
        const conductorId = getConductorId(args);
        if (!conductorId) {
          return toolError(
            "Error: conductorId is required. Pass it as a parameter or set CONDUCTOR_SESSION_ID env var."
          );
        }
        const result = await apiCall("/api/orchestrate/spawn", {
          method: "POST",
          body: JSON.stringify({
            conductorSessionId: conductorId,
            task: args?.task,
            workingDirectory: args?.workingDirectory,
            branchName: args?.branchName,
            useWorktree: args?.useWorktree ?? true,
            agentType: args?.agentType || "claude",
            // Omit → the route's resolveModelForAgent picks the agent's default
            // (forcing "sonnet" would push an invalid model at codex/hermes).
            model: args?.model,
          }),
        });
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult(
              `Worker spawned successfully!\nID: ${result.session.id}\nName: ${result.session.name}\nWorktree: ${result.session.worktree_path || "none"}`
            );
      }
      case "list_workers": {
        const conductorId = getConductorId(args);
        if (!conductorId) {
          return toolError(
            "Error: conductorId is required. Pass it as a parameter or set CONDUCTOR_SESSION_ID env var."
          );
        }
        const result = await apiCall(
          `/api/orchestrate/workers?conductorId=${encodeURIComponent(conductorId)}`
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const workers = result.workers || [];
        if (workers.length === 0) {
          return textResult("No workers spawned yet.");
        }
        const list = workers
          .map(
            (w: {
              id: string;
              name: string;
              status: string;
              task: string;
              branchName: string | null;
            }) =>
              `- [${w.status.toUpperCase()}] ${w.name} (${w.id.slice(0, 8)})\n  Task: ${w.task}\n  Branch: ${w.branchName || "none"}`
          )
          .join("\n\n");
        return textResult(`Workers:\n\n${list}`);
      }
      case "get_worker_output": {
        const result = await apiCall(
          `/api/orchestrate/workers/${encodeURIComponent(requireString(args, "workerId"))}?lines=${clampLines(args?.lines)}`
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        return textResult(result.output || "(no output)");
      }
      case "send_to_worker": {
        const result = await apiCall(
          `/api/orchestrate/workers/${encodeURIComponent(requireString(args, "workerId"))}`,
          {
            method: "POST",
            body: JSON.stringify({
              action: "send",
              message: args?.message,
            }),
          }
        );
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult("Message sent successfully.");
      }
      case "complete_worker": {
        const result = await apiCall(
          `/api/orchestrate/workers/${encodeURIComponent(requireString(args, "workerId"))}`,
          {
            method: "POST",
            body: JSON.stringify({ action: "complete" }),
          }
        );
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult("Worker marked as completed.");
      }
      case "kill_worker": {
        const cleanup = args?.cleanupWorktree ? "?cleanup=true" : "";
        const result = await apiCall(
          `/api/orchestrate/workers/${encodeURIComponent(requireString(args, "workerId"))}${cleanup}`,
          { method: "DELETE" }
        );
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult("Worker killed successfully.");
      }
      case "run_pipeline": {
        // conductorId is OPTIONAL: server-owned workflow runs need no conductor
        // session; supplying one still attributes the run to that session.
        const conductorId = getConductorId(args);
        const result = await apiCall("/api/pipelines", {
          method: "POST",
          body: JSON.stringify({
            ...(conductorId ? { conductorSessionId: conductorId } : {}),
            spec: args?.spec,
          }),
        });
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const run = result.run;
        const stepList = Object.values(
          run.steps as Record<string, { id: string; status: string }>
        )
          .map((st) => `- ${st.id}: ${st.status}`)
          .join("\n");
        return textResult(
          `Pipeline started!\nRun ID: ${run.id}\nStatus: ${run.status}\nSteps:\n${stepList}\n\nPoll with get_pipeline(runId: "${run.id}").`
        );
      }
      case "get_pipeline": {
        const runId = requireString(args, "runId");
        const result = await apiCall(
          `/api/pipelines/${encodeURIComponent(runId)}`
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const run = result.run;
        const stepList = Object.values(
          run.steps as Record<
            string,
            {
              id: string;
              status: string;
              detail: string | null;
              sessionId: string | null;
            }
          >
        )
          .map(
            (st) =>
              `- ${st.id}: ${st.status}${st.sessionId ? ` [session ${st.sessionId.slice(0, 8)}]` : ""}${st.detail ? ` (${st.detail})` : ""}`
          )
          .join("\n");
        return textResult(
          `Pipeline ${run.id}\nStatus: ${run.status}\nSteps:\n${stepList}`
        );
      }
      case "get_workers_summary": {
        const conductorId = getConductorId(args);
        if (!conductorId) {
          return toolError(
            "Error: conductorId is required. Pass it as a parameter or set CONDUCTOR_SESSION_ID env var."
          );
        }
        const result = await apiCall(
          `/api/orchestrate/workers?conductorId=${encodeURIComponent(conductorId)}&summary=true`
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const s = result.summary;
        return textResult(
          `Workers Summary:\n- Total: ${s.total}\n- Pending: ${s.pending}\n- Running: ${s.running}\n- Waiting: ${s.waiting}\n- Completed: ${s.completed}\n- Failed: ${s.failed}`
        );
      }
      case "memory_set": {
        const key = requireString(args, "key");
        const result = await apiCall("/api/memory", {
          method: "POST",
          // value may be an empty string (a deliberately-blank note), so pass it
          // through as-is rather than coercing/defaulting.
          body: JSON.stringify({ key, value: args?.value }),
        });
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult(`Saved memory "${key}".`);
      }
      case "memory_get": {
        const key = requireString(args, "key");
        const result = await apiCall(
          `/api/memory?key=${encodeURIComponent(key)}`
        );
        // A missing key is a 404 → { error: "not found" }; report it as
        // "(not set)" rather than an error, since "no value yet" is normal.
        return textResult(
          result.entry ? `${key}: ${result.entry.value}` : `${key}: (not set)`
        );
      }
      case "memory_list": {
        const result = await apiCall("/api/memory");
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const entries: { key: string; value: string }[] = result.entries || [];
        if (entries.length === 0) {
          return textResult("Shared memory is empty.");
        }
        // One-line preview per entry (a value may be long / multi-line, which
        // would otherwise break the "- key: value" list); read the full value
        // with memory_get.
        const list = entries
          .map((e) => `- ${e.key}: ${oneLinePreview(e.value)}`)
          .join("\n");
        return textResult(`Shared memory:\n${list}`);
      }
      case "memory_delete": {
        const key = requireString(args, "key");
        const result = await apiCall(
          `/api/memory?key=${encodeURIComponent(key)}`,
          { method: "DELETE" }
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        return textResult(
          result.removed
            ? `Deleted memory "${key}".`
            : `No memory entry "${key}" to delete.`
        );
      }
      case "notes_list": {
        const result = await apiCall("/api/notes");
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const notes: { id: string; title: string; content: string }[] =
          result.notes || [];
        if (notes.length === 0) {
          return textResult("No notes yet.");
        }
        const list = notes
          .map(
            (n) =>
              `- ${n.id.slice(0, 8)}  ${n.title || "(untitled)"}: ${oneLinePreview(n.content, 100)}`
          )
          .join("\n");
        return textResult(`Notes:\n${list}`);
      }
      case "notes_get": {
        const id = requireString(args, "id");
        const result = await apiCall(`/api/notes/${encodeURIComponent(id)}`);
        if (!result.note) {
          return textResult(`No note with id "${id}".`);
        }
        const n = result.note;
        return textResult(`# ${n.title || "(untitled)"}\n\n${n.content}`);
      }
      case "notes_write": {
        // With an id → update that note; without → create a new one.
        const id = typeof args?.id === "string" ? args.id : null;
        const result = id
          ? await apiCall(`/api/notes/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({
                title: args?.title,
                content: args?.content,
              }),
            })
          : await apiCall("/api/notes", {
              method: "POST",
              body: JSON.stringify({
                title: args?.title,
                content: args?.content,
              }),
            });
        if (result.error || !result.note) {
          return toolError(
            `Error: ${result.error || (id ? `no note with id "${id}"` : "failed to create note")}`
          );
        }
        return textResult(
          id
            ? `Updated note ${result.note.id}.`
            : `Created note ${result.note.id}.`
        );
      }
      case "notes_delete": {
        const id = requireString(args, "id");
        const result = await apiCall(`/api/notes/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        return textResult(
          result.removed
            ? `Deleted note ${id}.`
            : `No note with id "${id}" to delete.`
        );
      }
      case "channel_send": {
        // The sender is THIS session (its own Stoa id), resolved the same way as
        // the conductor id; `to` is an arg.
        const from = getConductorId(args);
        if (!from) {
          return toolError(
            "Error: can't determine your own session id (set CONDUCTOR_SESSION_ID or run inside a Stoa session)."
          );
        }
        const to = requireString(args, "to");
        const message = requireString(args, "message");
        const result = await apiCall("/api/channels", {
          method: "POST",
          body: JSON.stringify({ from, to, body: message }),
        });
        return result.error
          ? toolError(`Error: ${result.error}`)
          : textResult(`Message sent to ${to.slice(0, 8)}.`);
      }
      case "channel_inbox": {
        const session = getConductorId(args);
        if (!session) {
          return toolError(
            "Error: can't determine your own session id (set CONDUCTOR_SESSION_ID or run inside a Stoa session)."
          );
        }
        // PATCH consumes: returns the unread messages AND marks them read.
        const result = await apiCall("/api/channels", {
          method: "PATCH",
          body: JSON.stringify({ session }),
        });
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const messages: {
          from_session_id: string;
          body: string;
          created_at: string;
        }[] = result.messages || [];
        if (messages.length === 0) {
          return textResult("No new messages.");
        }
        // Full bodies (the agent must act on each), and the FULL sender id on each
        // — an agent replies with channel_send(to: <that id>), so the id has to be
        // the complete session id, not a shortened prefix.
        const list = messages
          .map(
            (m) => `From ${m.from_session_id} (${m.created_at} UTC):\n${m.body}`
          )
          .join("\n\n---\n\n");
        return textResult(
          `You have ${messages.length} new message(s). Reply with channel_send(to: the sender id shown on each).\n\n${list}`
        );
      }
      case "channel_history": {
        const session = getConductorId(args);
        if (!session) {
          return toolError(
            "Error: can't determine your own session id (set CONDUCTOR_SESSION_ID or run inside a Stoa session)."
          );
        }
        const peer = requireString(args, "peer");
        const result = await apiCall(
          `/api/channels?session=${encodeURIComponent(session)}&peer=${encodeURIComponent(peer)}`
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const messages: { from_session_id: string; body: string }[] =
          result.messages || [];
        if (messages.length === 0) {
          return textResult(`No messages with ${peer.slice(0, 8)} yet.`);
        }
        // Scannable one-line-per-message overview (use channel_inbox for full,
        // actionable bodies of NEW messages).
        const list = messages
          .map(
            (m) =>
              `- ${m.from_session_id === session ? "you" : m.from_session_id.slice(0, 8)}: ${oneLinePreview(m.body, 160)}`
          )
          .join("\n");
        return textResult(`Conversation with ${peer.slice(0, 8)}:\n${list}`);
      }
      case "schedule_create": {
        // Additive v2 shape: an `action` body skips the prompt/session defaults
        // and goes through the same validated API fields a human UI uses.
        if (args?.action && typeof args.action === "object") {
          const result = await apiCall("/api/schedules", {
            method: "POST",
            body: JSON.stringify({
              action: args.action,
              schedule: args.schedule,
              recurrence: args.recurrence,
              timezone: args.timezone,
              missedPolicy: args.missedPolicy,
              name: args.name,
              actor: "mcp",
              enabled: false,
            }),
          });
          if (result.error || !result.schedule) {
            return toolError(
              `Error: ${result.error || "failed to create schedule"}`
            );
          }
          const s2 = result.schedule;
          const cadence2 = s2.schedule
            ? `repeats ${s2.schedule.kind}`
            : s2.recurrence
              ? `repeats ${s2.recurrence}`
              : "once";
          return textResult(
            `Scheduled (${cadence2}) — next run ${s2.next_run_at}. id: ${s2.id}`
          );
        }
        // Default the target to the caller's own session ("schedule for myself").
        const sessionId =
          typeof args?.sessionId === "string" && args.sessionId.trim()
            ? args.sessionId
            : getConductorId(args);
        if (!sessionId) {
          return toolError(
            "Error: no target session — pass sessionId, or run inside a Stoa session (CONDUCTOR_SESSION_ID)."
          );
        }
        const prompt = requireString(args, "prompt");
        const result = await apiCall("/api/schedules", {
          method: "POST",
          body: JSON.stringify({
            sessionId,
            prompt,
            recurrence: args?.recurrence,
            runAt: args?.runAt,
            name: args?.name,
          }),
        });
        if (result.error || !result.schedule) {
          return toolError(
            `Error: ${result.error || "failed to create schedule"}`
          );
        }
        const s = result.schedule;
        const cadence = s.recurrence ? `repeats ${s.recurrence}` : "once";
        return textResult(
          `Scheduled (${cadence}) — next run ${s.next_run_at}. id: ${s.id}`
        );
      }
      case "schedule_list": {
        const result = await apiCall("/api/schedules");
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        const schedules: {
          id: string;
          name: string;
          session_id: string;
          prompt: string;
          recurrence: string | null;
          schedule?: { kind: string } | null;
          next_run_at: string;
          enabled: number;
          action_kind?: string;
          target_json?: string | null;
        }[] = result.schedules || [];
        if (schedules.length === 0) {
          return textResult("No schedules.");
        }
        // The FULL id (not a prefix) — an agent cancels with schedule_delete(id),
        // which needs the complete id. Include the label when one was set, and
        // the action kind for the non-prompt v2 targets.
        const list = schedules
          .map((s) => {
            const label = s.name ? ` "${s.name}"` : "";
            // A v2 rule's kind is the cadence; the legacy field only when
            // there is no rule.
            const cadence = s.enabled
              ? s.schedule
                ? `repeats ${s.schedule.kind}`
                : s.recurrence || "once"
              : "paused";
            const kind =
              s.action_kind && s.action_kind !== "send_prompt"
                ? `·${s.action_kind}`
                : "";
            return `- ${s.id}${label} [${cadence}${kind}] → ${s.session_id.slice(0, 8)} @ ${s.next_run_at}: ${oneLinePreview(s.prompt, 80)}`;
          })
          .join("\n");
        return textResult(`Schedules:\n${list}`);
      }
      case "schedule_delete": {
        const id = requireString(args, "id");
        const result = await apiCall(
          `/api/schedules/${encodeURIComponent(id)}`,
          { method: "DELETE" }
        );
        if (result.error) {
          return toolError(`Error: ${result.error}`);
        }
        return textResult(
          result.removed
            ? `Deleted schedule ${id}.`
            : `No schedule with id "${id}" to delete.`
        );
      }
      case "request_operator_input": {
        const conductorId = getConductorId(args);
        if (!conductorId) {
          return toolError(
            "Error: conductorId is required. Pass it as a parameter or set CONDUCTOR_SESSION_ID env var."
          );
        }
        // requireString throws on a missing message → caught below as an Error.
        const message = requireString(args, "message");
        const created = await apiCall("/api/mcp/elicit", {
          method: "POST",
          body: JSON.stringify({
            conductorId,
            message,
            fields: args?.fields,
          }),
        });
        if (created?.error || !created?.elicitationId) {
          return toolError(
            `Error: ${created?.error ?? "could not create the operator-input request"}`
          );
        }
        // Block until the operator answers, the request expires, or we time out.
        const result = await pollElicit(created.elicitationId, context.signal);
        return textResult(formatElicitResult(result));
      }
      default:
        // Unadvertised Fleet tools formerly in BLOCKED_FLEET_TOOLS (e.g.
        // fleet_tick_run, fleet_kill_worker) are not special-cased: like any
        // unadvertised name they return an unknown-tool error and never fetch.
        // The MCP server boundary turns these into JSON-RPC INVALID_PARAMS.
        return toolError(`Error: Unknown tool: ${name}`);
    }
  } catch (error) {
    // SDK v2 aborts the request context when the peer cancels or disconnects.
    // Let it terminate the exchange instead of manufacturing a completed result.
    if (context.signal?.aborted) throw error;
    return toolError(
      `Error: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}
