"use client";

import { useState } from "react";
import { ExternalLink, Plus, Terminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ASSISTANT_HISTORY_MAX_BYTES,
  ASSISTANT_HISTORY_MAX_MESSAGES,
  type AssistantAttachment,
  type AssistantTurnContext,
} from "@/lib/assistant/contract";
import type { Project, Session } from "@/lib/db";
import { useSavedWorkflows } from "@/data/saved-workflows/queries";
import { useListRuns } from "@/data/pipelines/queries";
import { useNotes } from "@/data/notes/queries";

/** Bounded like the server: at most this many attachments per turn. */
const MAX_ATTACHMENTS = 16;

const ATTACHMENT_KINDS = [
  { value: "project", label: "Project" },
  { value: "session", label: "Session" },
  { value: "run", label: "Workflow run" },
  { value: "workflow", label: "Workflow" },
  { value: "specifications", label: "Specifications" },
  { value: "note", label: "Note" },
  { value: "memory", label: "Memory key" },
] as const;

type AttachmentKind = (typeof ATTACHMENT_KINDS)[number]["value"];

/** One-line chip label for an attachment. */
function attachmentLabel(
  a: AssistantAttachment,
  nameOf: (kind: "project" | "session" | "workflow", id: string) => string
): string {
  switch (a.kind) {
    case "project":
      return `Project: ${nameOf("project", a.id)}`;
    case "session":
      return `Session: ${nameOf("session", a.id)}`;
    case "run":
      return `Run: ${a.id}`;
    case "workflow":
      return `Workflow: ${nameOf("workflow", a.id)}${
        a.revision !== undefined ? ` @ r${a.revision}` : ""
      }`;
    case "specifications":
      return `Specifications: ${a.source.kind} ${a.source.path}`;
    case "note":
      return `Note: ${a.id}`;
    case "memory":
      return `Memory: ${a.key}`;
  }
}

export function attachmentEquals(
  a: AssistantAttachment,
  b: AssistantAttachment
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The on-demand "Context & activity" panel (V3 §3.3): the explicit attachments
 * of the NEXT message (MY-012 — removable, never inferred), the disclosure of
 * what the selected turn actually sent (messages, bytes, older omitted), and
 * the canonical sessions/runs this conversation LINKED through its own action
 * results (MY-026).
 */
export function ContextPanel({
  attachments,
  onAttachmentsChange,
  turnContext,
  projects,
  sessions,
  linkedSessions,
  onOpenSession,
  linkedRuns,
  onOpenRun,
  canOpenRun,
}: {
  attachments: AssistantAttachment[];
  onAttachmentsChange: (next: AssistantAttachment[]) => void;
  /** The selected turn's server disclosure (null before the first send). */
  turnContext: AssistantTurnContext | null;
  projects: Project[];
  sessions: Session[];
  linkedSessions: string[];
  onOpenSession: (id: string) => void;
  linkedRuns: string[];
  onOpenRun: (id: string) => void;
  canOpenRun: boolean;
}) {
  const [kind, setKind] = useState<AttachmentKind>("project");
  const [projectId, setProjectId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [workflowId, setWorkflowId] = useState("");
  const [runId, setRunId] = useState("");
  const [specPath, setSpecPath] = useState("");
  const [specSource, setSpecSource] = useState<"file" | "folder">("file");
  const [noteId, setNoteId] = useState("");
  const [memoryKey, setMemoryKey] = useState("");

  const savedWorkflows = useSavedWorkflows(kind === "workflow");
  const runs = useListRuns(kind === "run");
  const notes = useNotes(kind === "note");

  const projectName = (id: string) =>
    projects.find((p) => p.id === id)?.name ?? id;
  const sessionName = (id: string) =>
    sessions.find((s) => s.id === id)?.name ?? id;
  const workflowName = (id: string) =>
    savedWorkflows.data?.find((w) => w.id === id)?.name ?? id;

  function add() {
    if (attachments.length >= MAX_ATTACHMENTS) return;
    let next: AssistantAttachment | null = null;
    switch (kind) {
      case "project":
        if (projectId) next = { kind: "project", id: projectId };
        break;
      case "session":
        if (sessionId) next = { kind: "session", id: sessionId };
        break;
      case "run":
        if (runId) next = { kind: "run", id: runId };
        break;
      case "workflow":
        if (workflowId) {
          const revision = savedWorkflows.data?.find(
            (w) => w.id === workflowId
          )?.revision;
          next =
            typeof revision === "number"
              ? { kind: "workflow", id: workflowId, revision }
              : { kind: "workflow", id: workflowId };
        }
        break;
      case "specifications":
        if (projectId && specPath.trim()) {
          next = {
            kind: "specifications",
            projectId,
            source: { kind: specSource, path: specPath.trim() },
          };
        }
        break;
      case "note":
        if (noteId) next = { kind: "note", id: noteId };
        break;
      case "memory":
        if (memoryKey.trim()) next = { kind: "memory", key: memoryKey.trim() };
        break;
    }
    if (!next) return;
    if (attachments.some((a) => attachmentEquals(a, next!))) return;
    onAttachmentsChange([...attachments, next]);
    setSpecPath("");
    setMemoryKey("");
  }

  function remove(target: AssistantAttachment) {
    onAttachmentsChange(
      attachments.filter((a) => !attachmentEquals(a, target))
    );
  }

  const runsOptions = (runs.data?.pages.flatMap((p) => p.runs) ?? []).slice(
    0,
    50
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-4 overflow-y-auto p-3 text-sm">
      <section className="space-y-2">
        <h3 className="text-sm font-medium">Context for the next message</h3>
        {attachments.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            Nothing attached — the conversation works without a repository
            (MY-012). Attachments are explicit and visible, never inferred.
          </p>
        ) : (
          <ul className="space-y-1" aria-label="Attached context">
            {attachments.map((a, i) => (
              <li
                key={`${a.kind}-${i}`}
                className="bg-muted/40 flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs"
              >
                <span className="min-w-0 truncate">
                  {attachmentLabel(a, (k, id) =>
                    k === "project"
                      ? projectName(id)
                      : k === "session"
                        ? sessionName(id)
                        : workflowName(id)
                  )}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${attachmentLabel(a, (k, id) =>
                    k === "project"
                      ? projectName(id)
                      : k === "session"
                        ? sessionName(id)
                        : workflowName(id)
                  )}`}
                  onClick={() => remove(a)}
                  className="h-11 w-11 shrink-0 md:h-6 md:w-6"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {attachments.length >= MAX_ATTACHMENTS && (
          <p className="text-muted-foreground text-xs">
            At most {MAX_ATTACHMENTS} attachments per message.
          </p>
        )}

        <div className="space-y-1.5 border-t pt-2">
          <Select
            value={kind}
            onValueChange={(v) => setKind(v as AttachmentKind)}
          >
            <SelectTrigger
              className="h-8 w-full text-xs"
              aria-label="Attachment kind"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ATTACHMENT_KINDS.map((k) => (
                <SelectItem key={k.value} value={k.value}>
                  {k.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {kind === "project" && (
            <Select value={projectId} onValueChange={setProjectId}>
              <SelectTrigger
                className="h-8 w-full text-xs"
                aria-label="Project"
              >
                <SelectValue placeholder="Choose a project" />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {kind === "session" && (
            <Select value={sessionId} onValueChange={setSessionId}>
              <SelectTrigger
                className="h-8 w-full text-xs"
                aria-label="Session"
              >
                <SelectValue placeholder="Choose a session" />
              </SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {kind === "workflow" && (
            <Select value={workflowId} onValueChange={setWorkflowId}>
              <SelectTrigger
                className="h-8 w-full text-xs"
                aria-label="Workflow"
              >
                <SelectValue placeholder="Choose a saved workflow" />
              </SelectTrigger>
              <SelectContent>
                {(savedWorkflows.data ?? []).map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {kind === "run" && (
            <Select value={runId} onValueChange={setRunId}>
              <SelectTrigger
                className="h-8 w-full text-xs"
                aria-label="Workflow run"
              >
                <SelectValue placeholder="Choose a recent run" />
              </SelectTrigger>
              <SelectContent>
                {runsOptions.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {kind === "specifications" && (
            <div className="space-y-1.5">
              <Select value={projectId} onValueChange={setProjectId}>
                <SelectTrigger
                  className="h-8 w-full text-xs"
                  aria-label="Specifications project"
                >
                  <SelectValue placeholder="Project" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={specSource}
                onValueChange={(v) => setSpecSource(v as "file" | "folder")}
              >
                <SelectTrigger
                  className="h-8 w-full text-xs"
                  aria-label="Specification source kind"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="file">Single file</SelectItem>
                  <SelectItem value="folder">Folder</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={specPath}
                onChange={(e) => setSpecPath(e.target.value)}
                placeholder={
                  specSource === "file" ? "specs.md path" : "specs folder path"
                }
                aria-label="Specification path"
                className="h-8 text-xs"
              />
            </div>
          )}

          {kind === "note" && (
            <Select value={noteId} onValueChange={setNoteId}>
              <SelectTrigger className="h-8 w-full text-xs" aria-label="Note">
                <SelectValue placeholder="Choose a note" />
              </SelectTrigger>
              <SelectContent>
                {(notes.data ?? []).map((n) => (
                  <SelectItem key={n.id} value={n.id}>
                    {n.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {kind === "memory" && (
            <Input
              value={memoryKey}
              onChange={(e) => setMemoryKey(e.target.value)}
              placeholder="Memory key"
              aria-label="Memory key"
              className="h-8 text-xs"
            />
          )}

          <Button
            size="sm"
            variant="outline"
            className="h-11 w-full justify-center gap-1.5 md:h-8"
            onClick={add}
            disabled={attachments.length >= MAX_ATTACHMENTS}
          >
            <Plus className="h-3.5 w-3.5" />
            Attach
          </Button>
        </div>
      </section>

      {/* What the selected turn ACTUALLY sent (MY-012's disclosure). */}
      <section className="space-y-1 border-t pt-3">
        <h3 className="text-sm font-medium">What the selected turn sent</h3>
        {turnContext ? (
          <div className="text-muted-foreground space-y-1 text-xs">
            <p>
              {turnContext.historyMessages} earlier{" "}
              {turnContext.historyMessages === 1 ? "message" : "messages"} (
              {turnContext.historyBytes} bytes) were included in the prompt.
            </p>
            <p>
              {turnContext.olderMessagesOmitted} older{" "}
              {turnContext.olderMessagesOmitted === 1
                ? "message was"
                : "messages were"}{" "}
              omitted (the {ASSISTANT_HISTORY_MAX_MESSAGES}-message /{" "}
              {ASSISTANT_HISTORY_MAX_BYTES / 1024} KiB prompt budget). Full
              history stays in Stoa.
            </p>
            {turnContext.attachments.length > 0 && (
              <ul className="space-y-0.5">
                {turnContext.attachments.map((a, i) => (
                  <li key={i}>Used: {attachmentLabel(a, (k, id) => id)}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">
            Send a message to see its context disclosure here.
          </p>
        )}
      </section>

      {/* Canonical links from this conversation's own action results (MY-026). */}
      {(linkedSessions.length > 0 || linkedRuns.length > 0) && (
        <section className="space-y-1 border-t pt-3">
          <h3 className="text-sm font-medium">Linked activity</h3>
          <ul className="space-y-1">
            {linkedSessions.map((id) => (
              <li key={id}>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-11 w-full justify-start gap-1.5 md:h-8"
                  onClick={() => onOpenSession(id)}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  {sessionName(id) === id ? id : sessionName(id)}
                  <ExternalLink className="ml-auto h-3 w-3" />
                </Button>
              </li>
            ))}
            {linkedRuns.map((id) => (
              <li key={id}>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-11 w-full justify-start gap-1.5 md:h-8"
                  disabled={!canOpenRun}
                  onClick={() => onOpenRun(id)}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Run {id}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
