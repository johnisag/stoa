/**
 * My Stoa — explicit per-turn context attachments (MY-012, MY-023). Every
 * reference is validated against its canonical store when a turn is sent; an
 * unknown or inaccessible one fails closed (422 VALIDATION) naming the
 * attachment. The ONLY filesystem read path is the existing sandboxed
 * specification importer — the assistant never broadens transcript, diff,
 * secret, or session access beyond what gatherStoaContext already provides.
 */
import { db, queries } from "@/lib/db";
import { getProject } from "@/lib/projects";
import {
  importSpecificationSource,
  type SpecImportResult,
} from "@/lib/pipeline/spec-import";
import { SpecImportError } from "@/lib/pipeline/spec-manifest";
import { sanitizeDigest } from "@/lib/summarize";
import type { AssistantAttachment } from "./contract";
import { AssistantError } from "./errors";

/** Bounded input: a turn carries at most this many attachments. */
export const ASSISTANT_MAX_ATTACHMENTS = 16;
/** One note/memory value contributes at most this much prompt text. */
const ATTACHMENT_VALUE_MAX_CHARS = 8 * 1024;

export interface ResolvedAttachments {
  /** The validated list, persisted on the turn's user message. */
  attachments: AssistantAttachment[];
  /** Rendered bounded block appended to the gathered context ("" when none). */
  contextText: string;
}

function invalid(message: string): never {
  throw new AssistantError("VALIDATION", 422, message);
}

/** Parse + validate every attachment reference. Spec sources go through the
 * sandboxed importer here (it is the validation), so the resolved text is
 * ready when the turn's prompt is built. */
export async function resolveAttachments(
  raw: unknown
): Promise<ResolvedAttachments> {
  if (raw === undefined) return { attachments: [], contextText: "" };
  if (!Array.isArray(raw)) {
    invalid("attachments must be an array");
  }
  if (raw.length > ASSISTANT_MAX_ATTACHMENTS) {
    invalid(
      `at most ${ASSISTANT_MAX_ATTACHMENTS} attachments are allowed per turn`
    );
  }

  const attachments: AssistantAttachment[] = [];
  const imports: SpecImportResult[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") {
      invalid(`attachment ${i + 1} is not an object`);
    }
    const kind = item.kind;
    switch (kind) {
      case "project": {
        const id = requireId(item.id, i, "project");
        if (!getProject(id)) {
          invalid(
            `attachment ${i + 1} (project) references unknown project "${id}"`
          );
        }
        attachments.push({ kind: "project", id });
        break;
      }
      case "session": {
        const id = requireId(item.id, i, "session");
        if (!queries.getSession(db).get(id)) {
          invalid(
            `attachment ${i + 1} (session) references unknown session "${id}"`
          );
        }
        attachments.push({ kind: "session", id });
        break;
      }
      case "run": {
        const id = requireId(item.id, i, "run");
        if (!queries.getWorkflowRun(db).get(id)) {
          invalid(
            `attachment ${i + 1} (run) references unknown workflow run "${id}"`
          );
        }
        attachments.push({ kind: "run", id });
        break;
      }
      case "workflow": {
        const id = requireId(item.id, i, "workflow");
        const row = queries.getSavedWorkflow(db).get(id) as
          { revision?: number } | undefined;
        if (!row) {
          invalid(
            `attachment ${i + 1} (workflow) references unknown workflow "${id}"`
          );
        }
        const revision = item.revision;
        if (revision !== undefined && typeof revision !== "number") {
          invalid(`attachment ${i + 1} (workflow) has a non-numeric revision`);
        }
        if (
          typeof revision === "number" &&
          (row as { revision?: number }).revision !== revision
        ) {
          invalid(
            `attachment ${i + 1} (workflow) pins revision ${revision}, but workflow "${id}" is at revision ${(row as { revision?: number }).revision}`
          );
        }
        attachments.push(
          typeof revision === "number"
            ? { kind: "workflow", id, revision }
            : { kind: "workflow", id }
        );
        break;
      }
      case "specifications": {
        const projectId = requireId(item.projectId, i, "specifications");
        const source = item.source as
          { kind?: unknown; path?: unknown } | null | undefined;
        if (
          !source ||
          typeof source !== "object" ||
          (source.kind !== "file" && source.kind !== "folder") ||
          typeof source.path !== "string"
        ) {
          invalid(
            `attachment ${i + 1} (specifications) needs a file or folder source path`
          );
        }
        try {
          imports.push(
            await importSpecificationSource({
              projectId,
              source: {
                kind: source.kind as "file" | "folder",
                path: source.path as string,
              },
            })
          );
        } catch (error) {
          if (error instanceof SpecImportError) {
            invalid(
              `attachment ${i + 1} (specifications) could not be imported: ${error.message}`
            );
          }
          throw error;
        }
        attachments.push({
          kind: "specifications",
          projectId,
          source: {
            kind: source.kind as "file" | "folder",
            path: source.path as string,
          },
        });
        break;
      }
      case "note": {
        const id = requireId(item.id, i, "note");
        if (!queries.getNote(db).get(id)) {
          invalid(`attachment ${i + 1} (note) references unknown note "${id}"`);
        }
        attachments.push({ kind: "note", id });
        break;
      }
      case "memory": {
        const key = item.key;
        if (typeof key !== "string" || !key.trim()) {
          invalid(`attachment ${i + 1} (memory) needs a key`);
        }
        if (!queries.getAgentMemory(db).get(key)) {
          invalid(
            `attachment ${i + 1} (memory) references unknown memory key "${key}"`
          );
        }
        attachments.push({ kind: "memory", key });
        break;
      }
      default:
        invalid(`attachment ${i + 1} has an unknown kind "${String(kind)}"`);
    }
  }

  return { attachments, contextText: renderAttachments(attachments, imports) };
}

function requireId(value: unknown, index: number, kind: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalid(`attachment ${index + 1} (${kind}) needs an id`);
  }
  return value;
}

/** Render the validated references (plus imported spec text) as a bounded,
 * sanitized block for the prompt. Read-only fields only — no transcripts. */
function renderAttachments(
  attachments: AssistantAttachment[],
  imports: SpecImportResult[]
): string {
  if (attachments.length === 0) return "";
  const lines: string[] = ["=== ATTACHED CONTEXT (operator-selected) ==="];

  for (const attachment of attachments) {
    switch (attachment.kind) {
      case "project": {
        const p = getProject(attachment.id);
        if (p) {
          lines.push(
            `- attached project: ${sanitizeDigest(p.name)} (id ${p.id}, default agent ${p.agent_type}, directory ${sanitizeDigest(p.working_directory)})`
          );
        }
        break;
      }
      case "session": {
        const s = queries.getSession(db).get(attachment.id) as
          | {
              name: string;
              agent_type: string;
              status: string;
              working_directory: string;
            }
          | undefined;
        // The id rides along: a proposal may only name an id the context
        // supplied (inspect, a send_prompt schedule) — never an invented one.
        if (s) {
          lines.push(
            `- attached session: ${sanitizeDigest(s.name)} (id ${attachment.id}, agent ${s.agent_type}, status ${s.status}, directory ${sanitizeDigest(s.working_directory)})`
          );
        }
        break;
      }
      case "run": {
        const r = queries.getWorkflowRun(db).get(attachment.id) as
          | { name: string; status: string; definition_revision: number | null }
          | undefined;
        if (r) {
          lines.push(
            `- attached workflow run: ${sanitizeDigest(r.name)} (id ${attachment.id}, status ${r.status}${r.definition_revision != null ? `, revision ${r.definition_revision}` : ""})`
          );
        }
        break;
      }
      case "workflow": {
        const w = queries.getSavedWorkflow(db).get(attachment.id) as
          { name: string; revision: number } | undefined;
        if (w) {
          lines.push(
            `- attached workflow definition: ${sanitizeDigest(w.name)} (id ${attachment.id}, revision ${w.revision})`
          );
        }
        break;
      }
      case "specifications": {
        const result = imports.shift();
        if (!result) break;
        // No extra truncation: the importer is the bound (256 KiB total), and
        // silently cutting a specification the operator attached would lie.
        lines.push(
          `- attached specification source ${attachment.source.kind} "${sanitizeDigest(attachment.source.path)}": ${result.manifest.files.length} file(s), ${result.manifest.totalBytes} bytes`
        );
        for (const file of result.contents) {
          lines.push(
            `--- specification file ${file.path} ---\n${sanitizeDigest(file.text)}`
          );
        }
        break;
      }
      case "note": {
        const n = queries.getNote(db).get(attachment.id) as
          { title: string; content: string } | undefined;
        if (n) {
          lines.push(
            `- attached note "${sanitizeDigest(n.title)}":\n${sanitizeDigest(n.content).slice(0, ATTACHMENT_VALUE_MAX_CHARS)}`
          );
        }
        break;
      }
      case "memory": {
        const m = queries.getAgentMemory(db).get(attachment.key) as
          { value: string } | undefined;
        if (m) {
          lines.push(
            `- attached agent memory "${attachment.key}":\n${sanitizeDigest(m.value).slice(0, ATTACHMENT_VALUE_MAX_CHARS)}`
          );
        }
        break;
      }
    }
  }

  return lines.join("\n");
}
