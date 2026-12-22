import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
// Type-only — erased at build, so the client bundle takes just the shapes.
import type { BuilderDoc, SavedWorkflow } from "@/lib/pipeline/builder-model";
import type { WorkflowExecutionDefaults } from "@/lib/pipeline/run-contract";
import type { SpecManifest } from "@/lib/pipeline/spec-manifest";
import { workflowApiError } from "@/data/pipelines/errors";
import { savedWorkflowKeys } from "./keys";

/**
 * A saved row plus the migration-88 source manifest (the immutable specification
 * source of the latest generation, WF-006). Declared here as an intersection so
 * the client keeps working whether or not the shared SavedWorkflow type already
 * carries the optional field.
 */
export type SavedWorkflowWithSource = SavedWorkflow & {
  sourceManifest?: SpecManifest | null;
};

async function fetchSavedWorkflows(): Promise<SavedWorkflowWithSource[]> {
  const res = await fetch("/api/saved-workflows");
  if (!res.ok) throw new Error("Failed to fetch saved workflows");
  return (await res.json()).workflows ?? [];
}

/** One saved workflow by id — the conflict dialog's Reload re-fetches this fresh. */
export async function fetchSavedWorkflow(
  id: string
): Promise<SavedWorkflowWithSource> {
  const res = await fetch(`/api/saved-workflows/${id}`);
  if (!res.ok) throw await workflowApiError(res, "Failed to load workflow");
  return (await res.json()).workflow as SavedWorkflowWithSource;
}

export function useSavedWorkflows(enabled = true) {
  return useQuery({
    queryKey: savedWorkflowKeys.list(),
    queryFn: fetchSavedWorkflows,
    enabled,
    staleTime: 30000,
  });
}

export function useCreateSavedWorkflow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      name: string;
      doc: BuilderDoc;
      executionDefaults?: WorkflowExecutionDefaults;
      /** The specification source of the latest generation, when one exists. */
      sourceManifest?: SpecManifest | null;
    }) => {
      const res = await fetch("/api/saved-workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw await workflowApiError(res, "Failed to save workflow");
      return (await res.json()).workflow as SavedWorkflowWithSource;
    },
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: savedWorkflowKeys.list() }),
  });
}

export function useUpdateSavedWorkflow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      ...input
    }: {
      id: string;
      name: string;
      doc: BuilderDoc;
      /** The revision the edit is based on — a moved-on row 409s (no silent overwrite). */
      revision: number;
      executionDefaults?: WorkflowExecutionDefaults;
      sourceManifest?: SpecManifest | null;
    }) => {
      const res = await fetch(`/api/saved-workflows/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok)
        throw await workflowApiError(res, "Failed to update workflow");
      return (await res.json()).workflow as SavedWorkflowWithSource;
    },
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: savedWorkflowKeys.list() }),
  });
}

export function useDeleteSavedWorkflow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/saved-workflows/${id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete workflow");
      return res.json();
    },
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: savedWorkflowKeys.list() }),
  });
}
