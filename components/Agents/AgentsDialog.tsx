"use client";

import { useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  agentKeys,
  postAgentUpdate,
  useAgents,
  type UpdateOutcome,
} from "@/data/agents/queries";
import type { AgentId, AgentInfo, AgentsPayload } from "@/data/agents/types";
import { useViewport } from "@/hooks/useViewport";
import { cn } from "@/lib/utils";

// 44 px on phones, 32 px from md up. aria-disabled, never `disabled`: a focused button that turns
// disabled drops focus to <body> (the HTML focus fixup rule), which strands a keyboard user outside
// the modal. Every handler checks the same condition and does nothing.
const BUTTON =
  "border-border hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 aria-disabled:pointer-events-none aria-disabled:opacity-50 inline-flex h-11 shrink-0 items-center justify-center rounded-md border px-3 text-sm outline-none transition-colors focus-visible:ring-2 md:h-8";
// The two disclosure toggles: 44 px tall on phones (16 px line + 2 x 14 px padding).
const SUMMARY =
  "hover:text-foreground focus-visible:ring-ring/60 cursor-pointer rounded-sm py-3.5 outline-none select-none focus-visible:ring-2 md:py-1";
const OUTPUT =
  "bg-muted text-muted-foreground mt-1 max-h-48 overflow-auto rounded-md p-2 font-mono text-[11px] whitespace-pre-wrap break-words";

const orUnknown = (version: string | null) => version ?? "an unknown version";

// The first few session names, then a count: 50 live sessions must not turn a row into a paragraph.
function sessionNames(names: readonly string[]): string {
  const shown = 3;
  if (names.length <= shown) return names.join(", ");
  return `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

/** One update's result in plain words; `danger` marks the ones that need the user. */
export function describeOutcome(outcome: UpdateOutcome): {
  text: string;
  danger: boolean;
} {
  if (!outcome.ok) return { text: outcome.error, danger: true };
  const { status, before, after, error, liveSessions } = outcome.result;
  switch (status) {
    case "updated":
      return {
        text: `Updated from ${orUnknown(before)} to ${orUnknown(after)}.`,
        danger: false,
      };
    case "unchanged":
      return {
        text: `No new version: still ${orUnknown(after ?? before)}.`,
        danger: false,
      };
    case "skipped": {
      // What to do next is the row's in-use line, while the agent is still in use.
      const names = liveSessions ?? [];
      return {
        text:
          names.length === 0
            ? "Skipped: the agent is in use."
            : `Skipped: in use by ${sessionNames(names)}.`,
        danger: false,
      };
    }
    case "failed": {
      // "Still an unknown version" tells the user nothing: say it only when known.
      const version = after ?? before;
      return {
        text: `Update failed${error ? `: ${error}` : ""}.${version ? ` Still ${version}.` : ""}`,
        danger: true,
      };
    }
    case "broken":
      return {
        text: `The new version does not start${error ? ` (${error})` : ""}. It was ${orUnknown(before)} before. Stoa does not roll back; reinstall a working version by hand.`,
        danger: true,
      };
  }
}

const RUN_GROUPS = [
  ["updated", "Updated"],
  ["unchanged", "No new version"],
  ["skipped", "Skipped (in use)"],
  ["failed", "Failed"],
  ["broken", "Does not start"],
] as const;

/** After Update all: every agent named under what happened to it, so one broken update is never
 *  hidden in a count. A refused or lost request counts as failed. */
export function summarizeRun(
  entries: readonly { name: string; outcome: UpdateOutcome }[]
): string {
  return RUN_GROUPS.flatMap(([status, label]) => {
    const names = entries
      .filter(
        ({ outcome }) =>
          (outcome.ok ? outcome.result.status : "failed") === status
      )
      .map(({ name }) => name);
    return names.length > 0 ? [`${label}: ${names.join(", ")}.`] : [];
  }).join(" ");
}

// Partial: AgentId is a union of provider ids, and a full Record would need every key.
type Outcomes = Partial<Record<AgentId, UpdateOutcome>>;

/**
 * What a Refresh leaves of the results shown when it was pressed, once its list has come in. They
 * go, since a CLI may have been fixed by hand since, except "does not start" while the new list
 * still shows that agent not starting: that line is the only place that names the last working
 * version. A result put in meanwhile, by an update started during the read, stays.
 */
function afterRefresh(
  now: Outcomes,
  shown: Outcomes,
  fresh: readonly AgentInfo[]
): Outcomes {
  const next = { ...now };
  for (const [id, outcome] of Object.entries(shown) as [
    AgentId,
    UpdateOutcome,
  ][]) {
    if (next[id] !== outcome) continue;
    const stillBroken =
      outcome.ok &&
      outcome.result.status === "broken" &&
      fresh.some((agent) => agent.id === id && agent.starts !== true);
    if (!stillBroken) delete next[id];
  }
  return next;
}

/**
 * Settings & tools > Agents: each installed agent CLI with its version, an Update button
 * per row and Update all (one agent at a time). The server runs the CLI's own updater and
 * starts the new version once; this panel only asks and reports. It is mounted closed by
 * every host (menu, palette) and does nothing until it is opened.
 */
export function AgentsDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { isMobile } = useViewport();
  const queryClient = useQueryClient();
  const baseId = useId();
  const { data, isPending, isFetching, isError, error, refetch } =
    useAgents(open);
  // The agent this panel is updating now. The run is a plain loop in this component: closing the
  // dialog does not stop it, and the server's single-flight lock (409) refuses a second run.
  const [busy, setBusy] = useState<AgentId | null>(null);
  const [outcomes, setOutcomes] = useState<Outcomes>({});
  const [message, setMessage] = useState("");
  // Runs started so far: a Refresh leaves the status line alone if a run started during its read.
  const runs = useRef(0);

  const agents = data?.agents ?? [];
  const installed = agents.filter((agent) => agent.installed);
  // An update can leave a CLI off PATH. Its row stays while this panel holds its result, so the
  // "does not start" sentence and the updater's output do not vanish with the re-read.
  const rows = agents.filter((agent) => agent.installed || outcomes[agent.id]);
  const missing = agents.filter(
    (agent) => !agent.installed && !outcomes[agent.id]
  );
  const targets = installed.filter((agent) => agent.canUpdate);
  const serverRunning = data?.running ?? null;
  const locked = busy !== null || serverRunning !== null;
  const statusLine =
    busy === null && serverRunning !== null
      ? `${agents.find((agent) => agent.id === serverRunning)?.name ?? serverRunning} is updating. Press Refresh to see when it is done.`
      : message;

  async function run(list: readonly AgentInfo[]) {
    if (locked || list.length === 0) return;
    runs.current += 1;
    setOutcomes((prev) => {
      const next = { ...prev };
      for (const agent of list) delete next[agent.id];
      return next;
    });
    const done: { name: string; outcome: UpdateOutcome }[] = [];
    // Answered 200: the server has finished these and released its lock.
    const finished: AgentId[] = [];
    let stopped: string | null = null;
    for (let i = 0; i < list.length; i++) {
      const agent = list[i];
      setBusy(agent.id);
      setMessage(
        `Updating ${agent.name}${list.length > 1 ? ` (${i + 1} of ${list.length})` : ""}… This can take a few minutes.`
      );
      const outcome = await postAgentUpdate(agent.id); // one request at a time, never two in flight
      setOutcomes((prev) => ({ ...prev, [agent.id]: outcome }));
      if (outcome.ok) finished.push(agent.id);
      // Token refused (401), not an admin (403), or another update holds the server's lock (409):
      // every later agent would be refused the same way.
      if (
        !outcome.ok &&
        (outcome.status === 401 ||
          outcome.status === 403 ||
          outcome.status === 409)
      ) {
        stopped = outcome.error;
        break;
      }
      done.push({ name: agent.name, outcome });
    }
    setBusy(null);
    setMessage(
      list.length === 1
        ? `${list[0].name}: ${stopped ?? describeOutcome(done[0].outcome).text}`
        : stopped
          ? `Update all stopped. ${stopped}${done.length > 0 ? ` ${summarizeRun(done)}` : ""}`
          : `Update all finished. ${summarizeRun(done)}`
    );
    // A list read during this run (Refresh, or reopening after a minute) names the agent that was
    // updating then. If this run saw that update finish, drop the stale lock: otherwise the panel
    // stays locked and says "is updating" until the re-read below lands, or for good if it fails.
    const listed = queryClient.getQueryData<AgentsPayload | null>(
      agentKeys.all
    );
    if (listed?.running && finished.includes(listed.running))
      queryClient.setQueryData(agentKeys.all, { ...listed, running: null });
    // One re-read per run, not per agent: each read starts every CLI once.
    void queryClient.invalidateQueries({ queryKey: agentKeys.all });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        sheet={isMobile}
        className="flex max-h-[85vh] flex-col gap-4 overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Agents</DialogTitle>
          <DialogDescription>
            Versions of the agent CLIs on Stoa&apos;s PATH. Update runs the
            CLI&apos;s own updater, then starts the new version once to check
            that it works. Stoa never updates them on its own.
          </DialogDescription>
        </DialogHeader>

        {data === null ? (
          <p className="text-muted-foreground rounded-md border px-3 py-2 text-sm">
            This is a read-only link. Agent versions and updates are admin-only.
          </p>
        ) : (
          <>
            {/* Refresh comes first: Radix focuses the first button when the dialog opens, and Enter must not start updates. */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={BUTTON}
                aria-disabled={isFetching || undefined}
                onClick={() => {
                  if (isFetching) return;
                  // During a run the rows keep their results.
                  if (busy !== null) {
                    void refetch();
                    return;
                  }
                  // Otherwise the new list replaces what earlier runs said once it has come in;
                  // a failed read changes nothing.
                  const shown = outcomes;
                  const runsAtPress = runs.current;
                  void refetch().then(({ isError, data: fresh }) => {
                    if (isError || !fresh) return;
                    if (runs.current === runsAtPress) setMessage("");
                    setOutcomes((now) =>
                      afterRefresh(now, shown, fresh.agents)
                    );
                  });
                }}
              >
                {isFetching ? "Checking…" : "Refresh"}
              </button>
              <button
                type="button"
                className={BUTTON}
                aria-disabled={locked || targets.length === 0 || undefined}
                onClick={() => void run(targets)}
              >
                Update all
              </button>
            </div>
            <p
              role="status"
              className="text-muted-foreground min-h-4 text-xs break-words"
            >
              {statusLine}
            </p>
            {isError ? (
              <p
                role="alert"
                className="text-status-error text-sm break-words"
              >{`Could not list the agent CLIs. ${error?.message ?? ""}`}</p>
            ) : null}
            {isPending ? (
              <p className="text-muted-foreground py-6 text-sm">
                Checking versions…
              </p>
            ) : data && rows.length === 0 ? (
              <p className="text-muted-foreground py-6 text-sm">
                No agent CLIs found on Stoa&apos;s PATH.
              </p>
            ) : data ? (
              <ul aria-label="Agent CLIs" className="divide-y">
                {rows.map((agent) => {
                  const inUse =
                    agent.installed && agent.liveSessions.length > 0;
                  const whyId = `${baseId}-${agent.id}-why`;
                  const outcome = outcomes[agent.id];
                  return (
                    <li key={agent.id} className="space-y-1 py-2">
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="flex items-baseline gap-2 text-sm">
                            <span className="min-w-0 truncate font-medium">
                              {agent.name}
                            </span>
                            <span
                              className={cn(
                                "shrink-0 text-xs tabular-nums",
                                !agent.installed || agent.starts === false
                                  ? "text-status-error"
                                  : "text-muted-foreground"
                              )}
                            >
                              {!agent.installed
                                ? "not found on PATH"
                                : agent.starts === null
                                  ? "updating…"
                                  : agent.starts === false
                                    ? "does not start"
                                    : (agent.version ?? "version unknown")}
                            </span>
                          </p>
                          <p className="text-muted-foreground truncate font-mono text-xs">
                            {agent.cli}
                          </p>
                        </div>
                        {agent.canUpdate && agent.installed ? (
                          <button
                            type="button"
                            className={BUTTON}
                            aria-disabled={locked || inUse || undefined}
                            aria-describedby={inUse ? whyId : undefined}
                            onClick={() => {
                              if (!inUse) void run([agent]);
                            }}
                          >
                            {/* The space sits outside the hidden span: a name is computed from trimmed parts, so inside it the name reads "UpdateCodex". */}
                            {busy === agent.id ? "Updating…" : "Update"}{" "}
                            <span className="sr-only">{agent.name}</span>
                          </button>
                        ) : null}
                      </div>
                      {agent.starts === false ? (
                        <p className="text-status-error text-xs break-words">{`${agent.cli} --version failed${agent.versionError ? `: ${agent.versionError}` : ""}.`}</p>
                      ) : null}
                      {inUse ? (
                        <p
                          id={whyId}
                          className="text-muted-foreground text-xs break-words"
                        >{`In use by ${sessionNames(agent.liveSessions)}. Stop ${agent.liveSessions.length === 1 ? "that session" : "those sessions"}, press Refresh, then Update.`}</p>
                      ) : null}
                      {!agent.canUpdate ? (
                        <p className="text-muted-foreground text-xs">
                          No known updater; update it outside Stoa.
                        </p>
                      ) : null}
                      {outcome ? <ResultLine outcome={outcome} /> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {missing.length > 0 ? (
              <p className="text-muted-foreground text-xs">{`Not found on Stoa's PATH: ${missing.map((agent) => agent.name).join(", ")}.`}</p>
            ) : null}
          </>
        )}

        <details className="text-muted-foreground shrink-0 text-xs">
          <summary className={SUMMARY}>How updates work</summary>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            <li>
              An agent with a live Stoa session is skipped, so a running session
              never loses its program. Stop its sessions first.
            </li>
            <li>
              Update all goes one agent at a time. Closing this window does not
              stop it.
            </li>
            <li>
              Stoa never updates on its own and does not roll back. Some CLIs
              update themselves; that happens outside Stoa.
            </li>
          </ul>
        </details>
      </DialogContent>
    </Dialog>
  );
}

function ResultLine({ outcome }: { outcome: UpdateOutcome }) {
  const { text, danger } = describeOutcome(outcome);
  // Third-party text: a React text child (escaped), never HTML. The server already cleaned it.
  const output = outcome.ok ? outcome.result.output : "";
  return (
    <div>
      <p
        className={cn(
          "text-xs break-words",
          danger ? "text-status-error" : "text-foreground"
        )}
      >
        {text}
      </p>
      {output ? (
        <details className="text-muted-foreground text-xs">
          <summary className={SUMMARY}>Updater output</summary>
          <pre className={OUTPUT}>{output}</pre>
        </details>
      ) : null}
    </div>
  );
}
