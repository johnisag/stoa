/**
 * Saved workflows — service layer for the visual builder's persistence. Stores a
 * BuilderDoc (spec + canvas positions) as JSON, keyed by a generated id, so a
 * workflow becomes a named, reloadable artifact. Thin shell over the prepared
 * statements in lib/db/queries/; id/timestamps + JSON (de)serialization live here
 * (the DB layer stays pure SQL), mirroring lib/projects.ts.
 *
 * V3-05 (WF-032/033): every row carries an optimistic-concurrency `revision`.
 * Save requires the caller's expected revision, validates the graph, and does a
 * compare-and-set UPDATE … WHERE id = ? AND revision = ? inside one transaction
 * that also appends the history snapshot. A MATERIAL change (spec-level
 * content, name, or execution defaults) increments the revision; moving nodes /
 * editing notes / canvas presentation alone does not.
 */

import { randomUUID } from "crypto";
import { db, queries, type SavedWorkflowRow } from "./db";
import {
  parseBuilderDoc,
  serializeBuilderDoc,
  docToSpec,
  type BuilderDoc,
  type HistorySnapshot,
  type SavedWorkflow,
} from "./pipeline/builder-model";
import { validateSpec, WORKFLOW_NAME_MAX_LENGTH } from "./pipeline/engine";
import { formatValidationErrors } from "./pipeline/executor";
import {
  AGENT_COUNT_DEFAULT,
  DEFAULT_EXECUTION_DEFAULTS,
  parseAgentCount,
  withAgentCount,
  type WorkflowExecutionDefaults,
  type WorkflowFieldError,
} from "./pipeline/run-contract";
import {
  DEFAULT_EXECUTION_PROFILE,
  resolveExecutionProfile,
} from "./pipeline/generation-profiles";
import {
  assertSpecImportBounds,
  compareCodePoints,
  type SpecManifest,
} from "./pipeline/spec-manifest";
import { computeSpecManifestDigest } from "./pipeline/spec-hash";

/** A 422-class invalid workflow: the graph is not executable as saved. */
export class SavedWorkflowValidationError extends Error {
  readonly code = "INVALID_WORKFLOW";
  readonly errors: WorkflowFieldError[];

  constructor(errors: WorkflowFieldError[]) {
    super(`invalid workflow: ${formatValidationErrors(errors)}`);
    this.name = "SavedWorkflowValidationError";
    this.errors = errors;
  }
}

export type SavedWorkflowSaveResult =
  | { ok: true; workflow: SavedWorkflow }
  | { ok: false; error: "not_found" }
  | {
      ok: false;
      error: "revision_conflict";
      currentRevision: number;
      updatedAt: string;
    }
  | { ok: false; error: "invalid_workflow"; errors: WorkflowFieldError[] };

/**
 * Parse a stored execution_defaults_json value. Null/absent/legacy (or a
 * corrupt value) reads as the default — reading an old row must never fail.
 * Keys are rebuilt in a fixed order so two equal defaults also serialize alike.
 */
export function parseExecutionDefaults(
  raw: string | null | undefined
): WorkflowExecutionDefaults {
  let parsed: Record<string, unknown> = {};
  if (raw != null && raw.trim()) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      // Corrupt JSON reads as the default below.
    }
  }
  return normalizeStoredDefaults(parsed);
}

/**
 * Strict parse of a REQUEST-body executionDefaults value: absent → the default;
 * an invalid agent count, a non-boolean same-for-all flag, or a profile the
 * catalog refuses → null, which the route maps to a 400. Omitted profile
 * fields fall back to their defaults so an older client still saves.
 */
export function parseExecutionDefaultsInput(
  raw: unknown
): WorkflowExecutionDefaults | null {
  if (raw === undefined || raw === null) {
    return withAgentCount(DEFAULT_EXECUTION_DEFAULTS, AGENT_COUNT_DEFAULT);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return normalizeRequestDefaults(raw as Record<string, unknown>);
}

function normalizeRequestDefaults(
  parsed: Record<string, unknown>
): WorkflowExecutionDefaults | null {
  const count = parseAgentCount(parsed.agentCount);
  if (count === null) return null;
  const flag = parsed.sameProfileForAll;
  if (flag !== undefined && typeof flag !== "boolean") return null;
  const conductor = resolveExecutionProfile(
    parsed.conductor ?? DEFAULT_EXECUTION_PROFILE,
    "conductor"
  );
  const worker = resolveExecutionProfile(
    parsed.worker ?? DEFAULT_EXECUTION_PROFILE,
    "worker"
  );
  if (!conductor.ok || !worker.ok) return null;
  return {
    agentCount: count,
    sameProfileForAll: flag ?? DEFAULT_EXECUTION_DEFAULTS.sameProfileForAll,
    conductor: conductor.profile,
    worker: worker.profile,
  };
}

function normalizeStoredDefaults(
  parsed: Record<string, unknown>
): WorkflowExecutionDefaults {
  return (
    normalizeRequestDefaults({ ...DEFAULT_EXECUTION_DEFAULTS, ...parsed }) ??
    withAgentCount(DEFAULT_EXECUTION_DEFAULTS, AGENT_COUNT_DEFAULT)
  );
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Strict parse of a REQUEST-body sourceManifest (WF-006): shape-validated,
 * bounded by the same import limits, entries deduped and re-sorted canonically,
 * and the digest + total RECOMPUTED server-side from the entries — a client
 * supplied digest is never trusted. Null for anything invalid (the route maps
 * that to a 400); undefined/null means "no manifest".
 */
export function parseSourceManifestInput(raw: unknown): SpecManifest | null {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.files)) return null;
  if (
    typeof o.ignoredCount !== "number" ||
    !Number.isInteger(o.ignoredCount) ||
    o.ignoredCount < 0
  ) {
    return null;
  }
  const seen = new Set<string>();
  const files: Array<{ path: string; bytes: number; sha256: string }> = [];
  for (const entry of o.files) {
    if (!entry || typeof entry !== "object") return null;
    const e = entry as Record<string, unknown>;
    const path = typeof e.path === "string" ? e.path : "";
    if (!path || path.includes("\0")) return null;
    if (
      typeof e.bytes !== "number" ||
      !Number.isInteger(e.bytes) ||
      e.bytes < 0
    ) {
      return null;
    }
    if (typeof e.sha256 !== "string" || !SHA256_PATTERN.test(e.sha256)) {
      return null;
    }
    if (seen.has(path)) return null;
    seen.add(path);
    files.push({ path, bytes: e.bytes, sha256: e.sha256 });
  }
  files.sort((a, b) => compareCodePoints(a.path, b.path));
  // The import bounds apply verbatim (file count/size/total); a violation here
  // is the same "malformed manifest" rejection.
  try {
    assertSpecImportBounds(files);
  } catch {
    return null;
  }
  return {
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    ignoredCount: o.ignoredCount,
    digest: computeSpecManifestDigest(files),
  };
}

/** A stored source_manifest_json value: null/absent/corrupt reads as null —
 * loading an old row must never fail. */
function parseStoredSourceManifest(
  raw: string | null | undefined
): SpecManifest | null {
  if (raw == null || !raw.trim()) return null;
  try {
    return parseSourceManifestInput(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Order-independent equality: both sides are rebuilt in the canonical key order. */
function sameExecutionDefaults(
  a: WorkflowExecutionDefaults,
  b: WorkflowExecutionDefaults
): boolean {
  return (
    JSON.stringify(withAgentCount(a, a.agentCount)) ===
    JSON.stringify(withAgentCount(b, b.agentCount))
  );
}

function serializeExecutionDefaults(d: WorkflowExecutionDefaults): string {
  return JSON.stringify(d);
}

function parseHistory(raw: string): HistorySnapshot[] | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const parsed: HistorySnapshot[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const snapshot = item as Record<string, unknown>;
    if (
      typeof snapshot.id !== "string" ||
      typeof snapshot.name !== "string" ||
      typeof snapshot.createdAt !== "string"
    ) {
      continue;
    }
    const doc = parseBuilderDoc(
      typeof snapshot.doc === "string"
        ? snapshot.doc
        : JSON.stringify(snapshot.doc)
    );
    if (!doc) continue;
    parsed.push({
      id: snapshot.id,
      name: snapshot.name,
      doc,
      createdAt: snapshot.createdAt,
    });
  }
  return parsed;
}

function toSavedWorkflow(row: SavedWorkflowRow): SavedWorkflow {
  return {
    id: row.id,
    name: row.name,
    // A corrupt/legacy row must never crash a load — fall back to an empty doc
    // that still carries the row's name.
    doc: parseBuilderDoc(row.builder_doc) ?? {
      name: row.name,
      workingDirectory: "",
      nodes: [],
      notes: [],
    },
    history: parseHistory(row.history) ?? [],
    revision: row.revision ?? 1,
    executionDefaults: parseExecutionDefaults(row.execution_defaults_json),
    sourceManifest: parseStoredSourceManifest(row.source_manifest_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Validate that a doc is an executable graph (WF-032: save persists only a
 * valid graph). Returns the bounded field errors, or null when valid.
 */
export function validateDefinitionDoc(
  doc: BuilderDoc
): WorkflowFieldError[] | null {
  const validation = validateSpec(docToSpec(doc));
  return validation.valid ? null : validation.errors;
}

function assertValidDefinition(doc: BuilderDoc): void {
  const errors = validateDefinitionDoc(doc);
  if (errors) throw new SavedWorkflowValidationError(errors);
}

export function createSavedWorkflow(input: {
  name: string;
  doc: BuilderDoc;
  executionDefaults?: WorkflowExecutionDefaults;
  sourceManifest?: SpecManifest | null;
}): SavedWorkflow {
  // Trim so a padded/whitespace-only name can't be persisted (the API rejects an
  // empty-after-trim name first; this guards any direct caller too).
  const name = input.name.trim();
  if (!name) throw new Error("Workflow name is required");
  if (name.length > WORKFLOW_NAME_MAX_LENGTH) {
    throw new SavedWorkflowValidationError([
      {
        stepId: null,
        message: `workflow name exceeds ${WORKFLOW_NAME_MAX_LENGTH} characters`,
      },
    ]);
  }
  assertValidDefinition(input.doc);
  const executionDefaults =
    input.executionDefaults ?? parseExecutionDefaultsInput(undefined)!;
  const id = randomUUID();
  queries
    .createSavedWorkflow(db)
    .run(
      id,
      name,
      serializeBuilderDoc(input.doc),
      "[]",
      serializeExecutionDefaults(executionDefaults),
      input.sourceManifest ? JSON.stringify(input.sourceManifest) : null
    );
  const row = queries.getSavedWorkflow(db).get(id) as
    SavedWorkflowRow | undefined;
  // The row was just inserted in the same synchronous better-sqlite3 call, so a
  // miss is effectively unreachable — but guard the cast so a surprise surfaces a
  // clear error, not a confusing TypeError deref inside toSavedWorkflow.
  if (!row) {
    throw new Error(`Saved workflow ${id} not found immediately after insert`);
  }
  return toSavedWorkflow(row);
}

export function listSavedWorkflows(): SavedWorkflow[] {
  return (queries.getAllSavedWorkflows(db).all() as SavedWorkflowRow[]).map(
    toSavedWorkflow
  );
}

export function getSavedWorkflow(id: string): SavedWorkflow | undefined {
  const row = queries.getSavedWorkflow(db).get(id) as
    SavedWorkflowRow | undefined;
  return row ? toSavedWorkflow(row) : undefined;
}

/**
 * A MATERIAL change (spec-level content — dependencies, prompts, profiles,
 * worktree policy — the name, execution defaults, or the source manifest's
 * digest) increments the revision; moving nodes / editing notes / changing
 * canvas presentation does not, because docToSpec (the executable projection)
 * is unchanged by those. Re-saving the SAME source manifest is idempotent
 * (equal digest → no bump); a different digest is a new source revision (WF-006).
 */
function isMaterialChange(
  prev: SavedWorkflow,
  next: {
    name: string;
    doc: BuilderDoc;
    executionDefaults: WorkflowExecutionDefaults;
    sourceManifest: SpecManifest | null;
  }
): boolean {
  if (prev.name !== next.name) return true;
  if (!sameExecutionDefaults(prev.executionDefaults, next.executionDefaults)) {
    return true;
  }
  if (
    (prev.sourceManifest?.digest ?? null) !==
    (next.sourceManifest?.digest ?? null)
  ) {
    return true;
  }
  return (
    JSON.stringify(docToSpec(prev.doc)) !== JSON.stringify(docToSpec(next.doc))
  );
}

/**
 * Optimistic-concurrency save (WF-033): the caller's `revision` must still be
 * current. The compare-and-set UPDATE and the history append happen in ONE
 * transaction, so a concurrent save either fully wins or writes nothing —
 * never a silent last-write-wins.
 */
export function updateSavedWorkflow(
  id: string,
  input: {
    name: string;
    doc: BuilderDoc;
    revision: number;
    executionDefaults?: WorkflowExecutionDefaults;
    sourceManifest?: SpecManifest | null;
  }
): SavedWorkflowSaveResult {
  const errors = validateDefinitionDoc(input.doc);
  if (errors) return { ok: false, error: "invalid_workflow", errors };

  // Reject an empty-after-trim name (symmetric with createSavedWorkflow; the API
  // rejects first, this guards a direct caller).
  const trimmedName = input.name.trim();
  if (!trimmedName) throw new Error("Workflow name is required");
  if (trimmedName.length > WORKFLOW_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: "invalid_workflow",
      errors: [
        {
          stepId: null,
          message: `workflow name exceeds ${WORKFLOW_NAME_MAX_LENGTH} characters`,
        },
      ],
    };
  }
  const executionDefaults =
    input.executionDefaults ?? parseExecutionDefaultsInput(undefined)!;
  const sourceManifest = input.sourceManifest ?? null;

  const outcome = db.transaction((): SavedWorkflowSaveResult => {
    const row = queries.getSavedWorkflow(db).get(id) as
      SavedWorkflowRow | undefined;
    if (!row) return { ok: false, error: "not_found" };
    const currentRevision = row.revision ?? 1;
    if (currentRevision !== input.revision) {
      return {
        ok: false,
        error: "revision_conflict",
        currentRevision,
        updatedAt: row.updated_at,
      };
    }
    const prev = toSavedWorkflow(row);

    // Snapshot the version we're about to overwrite. Label it with the shape it
    // captured (steps + notes) so the History menu lists distinguishable entries
    // instead of a column of identical "Save"s.
    const stepN = prev.doc.nodes.length;
    const noteN = prev.doc.notes.length;
    const snapshotName =
      `${stepN} step${stepN === 1 ? "" : "s"}` +
      (noteN > 0 ? `, ${noteN} note${noteN === 1 ? "" : "s"}` : "");
    const snapshot: HistorySnapshot = {
      id: randomUUID(),
      name: snapshotName,
      doc: prev.doc,
      createdAt: new Date().toISOString(),
    };
    const history = [snapshot, ...prev.history].slice(0, 10);

    const nextRevision = isMaterialChange(prev, {
      name: trimmedName,
      doc: input.doc,
      executionDefaults,
      sourceManifest,
    })
      ? currentRevision + 1
      : currentRevision;

    const updated = queries
      .updateSavedWorkflowWithRevision(db)
      .run(
        trimmedName,
        serializeBuilderDoc(input.doc),
        JSON.stringify(history),
        nextRevision,
        serializeExecutionDefaults(executionDefaults),
        sourceManifest ? JSON.stringify(sourceManifest) : null,
        id,
        currentRevision
      );
    if (updated.changes === 0) {
      // Lost a race with a concurrent writer (the revision moved between our
      // read and the write inside this transaction's snapshot) — nothing written.
      return {
        ok: false,
        error: "revision_conflict",
        currentRevision,
        updatedAt: row.updated_at,
      };
    }
    return { ok: true, workflow: getSavedWorkflow(id)! };
  });
  // Invoke the prepared better-sqlite3 transaction (it returns a callable).
  return outcome();
}

export function deleteSavedWorkflow(id: string): boolean {
  return queries.deleteSavedWorkflow(db).run(id).changes > 0;
}
