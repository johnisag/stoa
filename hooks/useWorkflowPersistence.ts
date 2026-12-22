"use client";

import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  docToSpec,
  serializeBuilderDoc,
  type BuilderDoc,
} from "@/lib/pipeline/builder-model";
import { validateSpec } from "@/lib/pipeline/engine";
import {
  AGENT_COUNT_DEFAULT,
  AGENT_COUNT_MAX,
  AGENT_COUNT_MIN,
  DEFAULT_EXECUTION_DEFAULTS,
  parseAgentCount,
  type WorkflowExecutionDefaults,
  type WorkflowFieldError,
} from "@/lib/pipeline/run-contract";
import type { SpecManifest } from "@/lib/pipeline/spec-manifest";
import {
  useSavedWorkflows,
  useCreateSavedWorkflow,
  useUpdateSavedWorkflow,
  useDeleteSavedWorkflow,
  fetchSavedWorkflow,
  type SavedWorkflowWithSource,
} from "@/data/saved-workflows/queries";
import { savedWorkflowKeys } from "@/data/saved-workflows/keys";
import { WorkflowApiError } from "@/data/pipelines/errors";
import type { useConfirm } from "@/components/ConfirmProvider";

type Confirm = ReturnType<typeof useConfirm>;

/** A save that cleared the guard: the parsed Agents value to persist. */
interface SaveGuardOk {
  name: string;
  agentCount: number;
}

/** The profile half of the execution defaults (agentCount lives in its own field). */
export type WorkflowProfiles = Pick<
  WorkflowExecutionDefaults,
  "sameProfileForAll" | "conductor" | "worker"
>;

const DEFAULT_PROFILES: WorkflowProfiles = {
  sameProfileForAll: DEFAULT_EXECUTION_DEFAULTS.sameProfileForAll,
  conductor: DEFAULT_EXECUTION_DEFAULTS.conductor,
  worker: DEFAULT_EXECUTION_DEFAULTS.worker,
};

function profilesEqual(a: WorkflowProfiles, b: WorkflowProfiles): boolean {
  return (
    a.sameProfileForAll === b.sameProfileForAll &&
    a.conductor.agent === b.conductor.agent &&
    a.conductor.model === b.conductor.model &&
    a.worker.agent === b.worker.agent &&
    a.worker.model === b.worker.model
  );
}

export interface WorkflowPersistence {
  /** The saved-store id of the loaded workflow (null = an unsaved draft). */
  savedId: string | null;
  /** Revision of the loaded saved row (null = an unsaved draft); sent on every update. */
  savedRevision: number | null;
  /** The saved-workflows list query (rows + loading state for the menu). */
  savedList: ReturnType<typeof useSavedWorkflows>;
  /** The currently-loaded saved row (for its history list), or null. */
  currentSaved: SavedWorkflowWithSource | null;
  /** True when the last committed frame, the Agents field, the execution profiles, or the source manifest differs from the last save/load. */
  dirty: boolean;
  /** The definition's Agents value (executionDefaults.agentCount); null while the field is invalid. */
  agentCount: number | null;
  /** Raw Agents field text, so typing isn't fought by clamping. */
  agentCountText: string;
  setAgentCountText: (text: string) => void;
  /** The conductor/worker profile half of the execution defaults (WF-010…014). */
  profiles: WorkflowProfiles;
  /** Patch the profiles. Enabling same-for-all should pass both profiles synced (the builder confirms first). */
  updateProfiles: (patch: Partial<WorkflowProfiles>) => void;
  /** The specification manifest of the latest generation (null = none yet). */
  sourceManifest: SpecManifest | null;
  /** Record the manifest of a fresh generation (or clear it). */
  setSourceManifest: (manifest: SpecManifest | null) => void;
  /** The save-workflow mutation (its `isPending` disables the menu item). */
  createWf: ReturnType<typeof useCreateSavedWorkflow>;
  /** The update-workflow mutation. */
  updateWf: ReturnType<typeof useUpdateSavedWorkflow>;
  /**
   * Load a doc onto the canvas as the given saved row (or null draft). The
   * optional overrides carry a GENERATED draft's trusted defaults + source
   * manifest (nothing has been saved yet); a saved row's own values win when
   * both are given.
   */
  loadDoc: (
    next: BuilderDoc,
    saved: SavedWorkflowWithSource | null,
    overrides?: {
      executionDefaults?: WorkflowExecutionDefaults;
      sourceManifest?: SpecManifest | null;
    }
  ) => void;
  /** Save to the loaded row, or create a new one. Returns the persisted row, or null when blocked/failed. */
  handleSave: () => Promise<SavedWorkflowWithSource | null>;
  /** Fork the loaded workflow into a brand-new saved row (also the conflict's "Save as copy"). */
  handleSaveCopy: () => Promise<SavedWorkflowWithSource | null>;
  /** Delete the loaded saved row (confirm-guarded). */
  handleDeleteSaved: () => Promise<void>;
  /** Set after a 409 REVISION_CONFLICT — render Reload / Save as copy. */
  conflict: { currentRevision: number; updatedAt: string } | null;
  dismissConflict: () => void;
  /** Discard local changes and reload the saved row (the conflict's "Reload"). */
  reloadSaved: () => Promise<void>;
  /** Field errors from a server-rejected save (422 INVALID_WORKFLOW); null = none. */
  serverErrors: WorkflowFieldError[] | null;
}

/**
 * Saved-workflows persistence for WorkflowBuilder: the store CRUD mutations,
 * the loaded-row identity (`savedId` + `savedRevision`), the unsaved-changes
 * signal (`dirty`), the definition's Agents (executionDefaults.agentCount), and
 * the save/save-copy/delete/load/reload handlers.
 *
 * WF-032: saveGuard validates the graph (docToSpec + validateSpec) and names the
 * offending node — an invalid work-in-progress stays on the canvas but never
 * saves. WF-033: every update sends the loaded `revision`; a 409 surfaces as
 * `conflict` for the builder's Reload / Save-as-copy dialog — never a silent
 * overwrite.
 */
export function useWorkflowPersistence(opts: {
  doc: BuilderDoc;
  committedDoc: BuilderDoc;
  emptyDoc: BuilderDoc;
  reset: (doc: BuilderDoc) => void;
  clearSelection: () => void;
  confirm: Confirm;
}): WorkflowPersistence {
  const { doc, committedDoc, emptyDoc, reset, clearSelection, confirm } = opts;

  // The saved-store id of the workflow currently loaded (null = an unsaved draft).
  // Drives Save-overwrites-vs-creates and which row a Delete removes.
  const [savedId, setSavedId] = useState<string | null>(null);
  // The revision this canvas's edits are based on — sent with every PATCH so a
  // concurrent save elsewhere 409s instead of last-write-wins.
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  // Serialized doc at the last save/load/new — current doc differing from it means
  // there are unsaved changes (the trigger shows a dot). Baseline = the empty doc.
  const [savedSnapshot, setSavedSnapshot] = useState<string>(() =>
    serializeBuilderDoc(emptyDoc)
  );
  // The Agents field (definition executionDefaults.agentCount) — raw text so
  // typing isn't clamped mid-keystroke; `agentCount` is the parsed value saved
  // and shown in the Start review. Baseline tracks the last save/load.
  const [agentCountText, setAgentCountText] = useState(
    String(AGENT_COUNT_DEFAULT)
  );
  const [savedAgentCount, setSavedAgentCount] = useState(AGENT_COUNT_DEFAULT);
  // The profile half of the execution defaults: whatever the loaded definition
  // carried. A fresh draft starts from the default profiles.
  const [profiles, setProfiles] = useState<WorkflowProfiles>(DEFAULT_PROFILES);
  const [savedProfiles, setSavedProfiles] =
    useState<WorkflowProfiles>(DEFAULT_PROFILES);
  // The specification manifest of the latest generation (WF-006): null until a
  // generation ran, saved with the definition so a later Start pins the source.
  const [sourceManifest, setSourceManifest] = useState<SpecManifest | null>(
    null
  );
  const [savedSourceManifest, setSavedSourceManifest] =
    useState<SpecManifest | null>(null);
  const [conflict, setConflict] =
    useState<WorkflowPersistence["conflict"]>(null);
  const [serverErrors, setServerErrors] = useState<WorkflowFieldError[] | null>(
    null
  );

  const qc = useQueryClient();
  const savedList = useSavedWorkflows();
  const createWf = useCreateSavedWorkflow();
  const updateWf = useUpdateSavedWorkflow();
  const deleteWf = useDeleteSavedWorkflow();

  const agentCount = parseAgentCount(Number(agentCountText));

  // Unsaved-changes signal: the last committed doc, the Agents field, the
  // execution profiles, or the source manifest differs from the last save/load.
  // Keyed off the committed frame (not the live `doc`) so an in-flight drag
  // doesn't re-serialize the whole doc on every pointer frame.
  const dirty = useMemo(
    () =>
      serializeBuilderDoc(committedDoc) !== savedSnapshot ||
      agentCount !== savedAgentCount ||
      !profilesEqual(profiles, savedProfiles) ||
      sourceManifest !== savedSourceManifest,
    [
      committedDoc,
      savedSnapshot,
      agentCount,
      savedAgentCount,
      profiles,
      savedProfiles,
      sourceManifest,
      savedSourceManifest,
    ]
  );
  const currentSaved = useMemo(
    () => savedList.data?.find((w) => w.id === savedId) ?? null,
    [savedList.data, savedId]
  );

  function updateProfiles(patch: Partial<WorkflowProfiles>) {
    setProfiles((prev) => ({ ...prev, ...patch }));
  }

  function loadDoc(
    next: BuilderDoc,
    saved: SavedWorkflowWithSource | null,
    overrides?: {
      executionDefaults?: WorkflowExecutionDefaults;
      sourceManifest?: SpecManifest | null;
    }
  ) {
    reset(next);
    clearSelection();
    setSavedId(saved?.id ?? null);
    setSavedRevision(saved?.revision ?? null);
    setSavedSnapshot(serializeBuilderDoc(next)); // freshly loaded = no unsaved changes
    const defaults = overrides?.executionDefaults ?? saved?.executionDefaults;
    const loaded = parseAgentCount(defaults?.agentCount);
    setAgentCountText(String(loaded ?? AGENT_COUNT_DEFAULT));
    setSavedAgentCount(loaded ?? AGENT_COUNT_DEFAULT);
    const nextProfiles: WorkflowProfiles = {
      sameProfileForAll:
        defaults?.sameProfileForAll ?? DEFAULT_PROFILES.sameProfileForAll,
      conductor: defaults?.conductor ?? DEFAULT_PROFILES.conductor,
      worker: defaults?.worker ?? DEFAULT_PROFILES.worker,
    };
    setProfiles(nextProfiles);
    setSavedProfiles(nextProfiles);
    const manifest = overrides?.sourceManifest ?? saved?.sourceManifest ?? null;
    setSourceManifest(manifest);
    setSavedSourceManifest(manifest);
    setServerErrors(null);
    setConflict(null);
  }

  // Returns null (after a toast) if the canvas isn't ready to save, so the menu
  // item can stay enabled and TEACH why — a disabled item gives a phone tap no
  // feedback at all. WF-032: a graph that doesn't validate never saves.
  function saveGuard(): SaveGuardOk | null {
    const name = doc.name.trim();
    if (doc.nodes.length === 0 && doc.notes.length === 0) {
      toast.error("Add a step or note first.");
      return null;
    }
    if (!name) {
      toast.error(
        `Give the workflow a name first (the “Workflow name” field).`
      );
      return null;
    }
    const { valid, errors } = validateSpec(docToSpec(doc));
    if (!valid) {
      const first = errors[0];
      toast.error(
        `Fix before saving: ${first?.stepId ? `${first.stepId}: ` : ""}${first?.message ?? "invalid graph"}`
      );
      return null;
    }
    if (agentCount == null) {
      toast.error(
        `Agents must be a whole number between ${AGENT_COUNT_MIN} and ${AGENT_COUNT_MAX}.`
      );
      return null;
    }
    return { name, agentCount };
  }

  // Route a failed save: a revision conflict becomes the Reload/Save-as-copy
  // dialog; server field errors join the canvas's per-node error list.
  function handleSaveError(e: unknown) {
    if (e instanceof WorkflowApiError) {
      if (e.code === "REVISION_CONFLICT") {
        setConflict({
          currentRevision: e.current?.revision ?? savedRevision ?? 0,
          updatedAt: e.current?.updatedAt ?? "",
        });
        return;
      }
      if (e.code === "INVALID_WORKFLOW" && e.errors.length > 0) {
        setServerErrors(e.errors);
        toast.error(
          "The server rejected this workflow — fix the highlighted steps."
        );
        return;
      }
    }
    toast.error(e instanceof Error ? e.message : "Failed to save");
  }

  function executionDefaults(agentCount: number): WorkflowExecutionDefaults {
    return {
      agentCount,
      sameProfileForAll: profiles.sameProfileForAll,
      conductor: { ...profiles.conductor },
      worker: { ...profiles.worker },
    };
  }

  async function handleSave(): Promise<SavedWorkflowWithSource | null> {
    const guard = saveGuard();
    if (!guard) return null;
    const defaults = executionDefaults(guard.agentCount);
    const snapshot = serializeBuilderDoc(doc);
    setServerErrors(null);
    try {
      const saved = savedId
        ? await updateWf.mutateAsync({
            id: savedId,
            name: guard.name,
            doc,
            revision: savedRevision ?? 0, // unknown → 409 conflict, never silent overwrite
            executionDefaults: defaults,
            sourceManifest,
          })
        : await createWf.mutateAsync({
            name: guard.name,
            doc,
            executionDefaults: defaults,
            sourceManifest,
          });
      setSavedId(saved.id);
      setSavedRevision(saved.revision);
      setSavedSnapshot(snapshot); // now persisted = no unsaved changes
      setSavedAgentCount(guard.agentCount);
      setAgentCountText(String(guard.agentCount));
      setSavedProfiles(profiles);
      setSavedSourceManifest(sourceManifest);
      setConflict(null);
      toast.success(`Saved "${guard.name}"`);
      return saved;
    } catch (e) {
      handleSaveError(e);
      return null;
    }
  }

  // Always creates a new row (forking a loaded workflow) — so renaming + Save
  // doesn't silently overwrite the original under its old id. Also the
  // conflict dialog's "Save as copy" escape hatch.
  async function handleSaveCopy(): Promise<SavedWorkflowWithSource | null> {
    const guard = saveGuard();
    if (!guard) return null;
    const snapshot = serializeBuilderDoc(doc);
    setServerErrors(null);
    try {
      const created = await createWf.mutateAsync({
        name: guard.name,
        doc,
        executionDefaults: executionDefaults(guard.agentCount),
        sourceManifest,
      });
      setSavedId(created.id);
      setSavedRevision(created.revision);
      setSavedSnapshot(snapshot);
      setSavedAgentCount(guard.agentCount);
      setAgentCountText(String(guard.agentCount));
      setSavedProfiles(profiles);
      setSavedSourceManifest(sourceManifest);
      setConflict(null);
      toast.success(`Saved a copy as "${guard.name}"`);
      return created;
    } catch (e) {
      handleSaveError(e);
      return null;
    }
  }

  function dismissConflict() {
    setConflict(null);
  }

  // WF-033 "Reload": drop local changes and re-read the saved row fresh (the
  // list cache may predate the conflicting write).
  async function reloadSaved() {
    setConflict(null);
    if (!savedId) return;
    try {
      const wf = await qc.fetchQuery({
        queryKey: savedWorkflowKeys.detail(savedId),
        queryFn: () => fetchSavedWorkflow(savedId),
        staleTime: 0,
      });
      loadDoc(wf.doc, wf);
      toast.success(`Reloaded "${wf.name}"`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to reload");
    }
  }

  async function handleDeleteSaved() {
    if (!savedId) return;
    const target = savedList.data?.find((w) => w.id === savedId);
    if (
      !(await confirm({
        title: "Delete this saved workflow?",
        description: `"${target?.name ?? doc.name}" will be removed. This can't be undone.`,
      }))
    ) {
      return;
    }
    try {
      await deleteWf.mutateAsync(savedId);
      toast.success("Deleted saved workflow");
      setSavedId(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete");
    }
  }

  return {
    savedId,
    savedRevision,
    savedList,
    currentSaved,
    dirty,
    agentCount,
    agentCountText,
    setAgentCountText,
    profiles,
    updateProfiles,
    sourceManifest,
    setSourceManifest,
    createWf,
    updateWf,
    loadDoc,
    handleSave,
    handleSaveCopy,
    handleDeleteSaved,
    conflict,
    dismissConflict,
    reloadSaved,
    serverErrors,
  };
}
