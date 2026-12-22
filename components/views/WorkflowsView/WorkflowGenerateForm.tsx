"use client";

import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { Project } from "@/lib/db/types";
import { relativePath } from "@/lib/path-display";
import type {
  ExecutionProfile,
  GenerateWorkflowResponse,
} from "@/lib/pipeline/generation-contract";
import { GENERATION_SUMMARY_MAX_CHARS } from "@/lib/pipeline/generation-contract";
import {
  CONDUCTOR_AGENTS,
  DEFAULT_EXECUTION_PROFILE,
  SAME_FOR_ALL_AGENTS,
  WORKER_AGENTS,
} from "@/lib/pipeline/generation-profiles";
import {
  AGENT_COUNT_MAX,
  AGENT_COUNT_MIN,
  parseAgentCount,
} from "@/lib/pipeline/run-contract";
import {
  SPEC_IMPORT_LIMITS,
  type SpecSourceChoice,
} from "@/lib/pipeline/spec-manifest";
import { useWorkflowManifest } from "@/data/workflows/generation";
import { useWorkflowGeneration } from "@/hooks/useWorkflowGeneration";
import type { useConfirm } from "@/components/ConfirmProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatBytes } from "./builder-helpers";
import { SpecFilePicker } from "./SpecFilePicker";
import { WorkflowProfileFields } from "./WorkflowProfileFields";
import { FolderPicker } from "@/components/FolderPicker";

type Confirm = ReturnType<typeof useConfirm>;

const SAME_FOR_ALL_LABEL = "Use the same harness and model for everyone";

/**
 * WF-002's "From specifications" form, in a dialog: Project, exactly one
 * source (a specs.md file or one specification folder, chosen through the
 * host picker boundary), Agents (1–40), same-for-all profiles (default on),
 * conductor/worker controls when separate profiles are requested, an optional
 * summary, and Generate — the ONLY action that launches a conductor (WF-020).
 * While a source is selected the form previews the manifest (file count,
 * total size, ignored count, limits) or shows the source error with its fix.
 */
export function WorkflowGenerateForm({
  projects,
  draftId,
  getFingerprint,
  dirty,
  confirm,
  initial,
  onClose,
  onApply,
}: {
  projects: Project[];
  draftId: string;
  getFingerprint: () => string;
  /** The canvas has unsaved work — applying a draft asks first (WF-027/028). */
  dirty: boolean;
  confirm: Confirm;
  /** Prefill (My Stoa's "prefill the specification-source form" handoff). */
  initial?: {
    projectId?: string | null;
    source?: SpecSourceChoice | null;
  } | null;
  onClose: () => void;
  /** Apply a finished draft to the canvas (the builder confirms + loads). */
  onApply: (result: GenerateWorkflowResponse) => void;
}) {
  const [projectId, setProjectId] = useState<string>(
    initial?.projectId ?? projects.find((p) => !p.is_uncategorized)?.id ?? ""
  );
  const [sourceKind, setSourceKind] = useState<"file" | "folder">(
    initial?.source?.kind ?? "file"
  );
  const [source, setSource] = useState<SpecSourceChoice | null>(
    initial?.source ?? null
  );
  const [picking, setPicking] = useState<"file" | "folder" | null>(null);
  const [agentCountText, setAgentCountText] = useState("4");
  const [sameForAll, setSameForAll] = useState(true);
  // One shared selection populates both profiles (WF-010).
  const [shared, setShared] = useState<ExecutionProfile>(
    DEFAULT_EXECUTION_PROFILE
  );
  const [conductor, setConductor] = useState<ExecutionProfile>(
    DEFAULT_EXECUTION_PROFILE
  );
  const [worker, setWorker] = useState<ExecutionProfile>(
    DEFAULT_EXECUTION_PROFILE
  );
  const [summary, setSummary] = useState("");

  const agentCount = parseAgentCount(Number(agentCountText));
  const project = projects.find((p) => p.id === projectId) ?? null;
  const manifest = useWorkflowManifest(projectId || null, source);
  const manifestData = manifest.data ?? null;

  const generation = useWorkflowGeneration({
    draftId,
    getFingerprint,
    // Pre-flight (the WF-021 "validating" phase): re-check the source right
    // before launch so a changed/removed file fails here, not mid-conductor.
    validate: async () => {
      const r = await manifest.refetch();
      if (r.data?.error) throw new Error(r.data.error.message);
      if (!r.data?.manifest)
        throw new Error("Check the specification source first.");
    },
  });
  const { phase, failure, result, active } = generation;

  const sourceOk = !!manifestData?.manifest && !manifestData.error;
  const canGenerate =
    !!projectId && !!source && agentCount != null && sourceOk && !active;

  function profilePair(): {
    conductor: ExecutionProfile;
    worker: ExecutionProfile;
  } {
    return sameForAll
      ? { conductor: { ...shared }, worker: { ...shared } }
      : { conductor: { ...conductor }, worker: { ...worker } };
  }

  async function handleGenerate() {
    if (!projectId || !source || agentCount == null) return;
    generation.start({
      projectId,
      source,
      summary: summary.trim() || null,
      agentCount,
      sameProfileForAll: sameForAll,
      ...profilePair(),
    });
  }

  async function handleApply() {
    if (!result) return;
    // WF-028: confirm before replacing a dirty canvas; declining keeps both
    // the canvas draft and this ready result (Apply can be pressed again).
    if (
      dirty &&
      !(await confirm({
        title: "Replace the current draft?",
        description:
          "The generated draft will replace the canvas. Unsaved changes on it will be lost.",
      }))
    ) {
      return;
    }
    onApply(result);
  }

  // Restrained live-region announcement on phase changes (UI-010).
  const announce =
    phase === "validating"
      ? "Validating the specification source…"
      : phase === "generating"
        ? "Generating the workflow draft…"
        : phase === "draft_ready"
          ? "Draft ready."
          : phase === "failed"
            ? `Generation failed. ${failure?.message ?? ""}`
            : phase === "canceled"
              ? "Generation canceled."
              : "";

  const sourceDisplay = source
    ? project
      ? relativePath(source.path, project.working_directory)
      : source.path
    : null;

  return (
    <>
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-lg">
          <DialogTitle>Generate from specifications</DialogTitle>
          <DialogDescription>
            An agent designs a workflow draft from your specification files.
            Nothing runs — you review the draft on the canvas, then Start
            separately.
          </DialogDescription>

          <p role="status" className="sr-only">
            {announce}
          </p>

          <div className="flex flex-col gap-3 text-sm">
            {/* 1. Project */}
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-xs">Project</span>
              <Select
                value={projectId || "none"}
                onValueChange={(v) => setProjectId(v === "none" ? "" : v)}
              >
                <SelectTrigger aria-label="Project">
                  <SelectValue placeholder="Pick a project" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">
                    <span className="text-muted-foreground">No project</span>
                  </SelectItem>
                  {projects
                    .filter((p) => !p.is_uncategorized)
                    .map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </label>

            {/* 2. Exactly one source: a specs.md file or one specification folder. */}
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground text-xs">
                Specification source
              </span>
              <div
                role="radiogroup"
                aria-label="Specification source type"
                className="flex items-center gap-4"
              >
                {(["file", "folder"] as const).map((kind) => (
                  <label
                    key={kind}
                    className="flex items-center gap-1.5 text-xs"
                  >
                    <input
                      type="radio"
                      name="spec-source-kind"
                      checked={sourceKind === kind}
                      onChange={() => {
                        setSourceKind(kind);
                        setSource((prev) =>
                          prev?.kind === kind ? prev : null
                        );
                      }}
                    />
                    {kind === "file"
                      ? "A specs.md file"
                      : "A specification folder"}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!projectId}
                  onClick={() => setPicking(sourceKind)}
                >
                  {source ? "Change…" : "Choose…"}
                </Button>
                {sourceDisplay && (
                  <span
                    className="text-muted-foreground min-w-0 flex-1 truncate text-xs"
                    title={source?.path}
                  >
                    {sourceDisplay}
                  </span>
                )}
              </div>
              {!projectId && (
                <p className="text-muted-foreground text-xs">
                  Pick a project first — the source must live inside it.
                </p>
              )}

              {/* Manifest preview: inspection only — this never launches anything. */}
              {projectId && source && (
                <div className="text-muted-foreground rounded-md border px-3 py-2 text-xs leading-relaxed">
                  {manifest.isLoading ? (
                    "Checking the source…"
                  ) : manifestData?.error ? (
                    <span className="text-red-600 dark:text-red-400">
                      {manifestData.error.message}
                      {manifestData.error.path
                        ? ` (${manifestData.error.path})`
                        : ""}
                      {manifestData.error.code
                        ? ` [${manifestData.error.code}]`
                        : ""}
                    </span>
                  ) : manifestData?.manifest ? (
                    <>
                      <span className="text-foreground font-medium">
                        {manifestData.manifest.files.length} file
                        {manifestData.manifest.files.length === 1 ? "" : "s"}
                      </span>{" "}
                      · {formatBytes(manifestData.manifest.totalBytes)} total
                      {manifestData.manifest.ignoredCount > 0 &&
                        ` · ${manifestData.manifest.ignoredCount} unsupported file${
                          manifestData.manifest.ignoredCount === 1 ? "" : "s"
                        } ignored`}
                      <span className="mt-0.5 block">
                        Limits: {SPEC_IMPORT_LIMITS.maxFiles} files,{" "}
                        {formatBytes(SPEC_IMPORT_LIMITS.maxFileBytes)} each,{" "}
                        {formatBytes(SPEC_IMPORT_LIMITS.maxTotalBytes)} total.
                      </span>
                    </>
                  ) : null}
                </div>
              )}
            </div>

            {/* 3. Agents */}
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-xs">Agents</span>
              <Input
                type="number"
                inputMode="numeric"
                aria-label="Agents"
                min={AGENT_COUNT_MIN}
                max={AGENT_COUNT_MAX}
                step={1}
                value={agentCountText}
                onChange={(e) => setAgentCountText(e.target.value)}
                className="w-24"
              />
              <span className="text-muted-foreground text-[11px]">
                Generation size and maximum parallel workers ({AGENT_COUNT_MIN}–
                {AGENT_COUNT_MAX})
              </span>
              {agentCount == null && (
                <span className="text-xs text-red-600 dark:text-red-400">
                  Agents must be a whole number between {AGENT_COUNT_MIN} and{" "}
                  {AGENT_COUNT_MAX}.
                </span>
              )}
            </label>

            {/* 4. Same harness/model for everyone (default on; WF-010). */}
            <label className="flex items-center justify-between gap-2">
              <span className="flex flex-col">
                <span className="text-xs font-medium">
                  {SAME_FOR_ALL_LABEL}
                </span>
                <span className="text-muted-foreground text-[11px]">
                  One selection populates both the conductor and worker
                  defaults.
                </span>
              </span>
              <Switch
                checked={sameForAll}
                onCheckedChange={(c) => {
                  setSameForAll(c);
                  if (c) {
                    // One selection populates both; keep the worker profile.
                    setShared({ ...worker });
                    setConductor({ ...worker });
                  }
                }}
              />
            </label>

            {/* 5a. Shared profile. */}
            {sameForAll && (
              <WorkflowProfileFields
                role="conductor"
                agents={SAME_FOR_ALL_AGENTS}
                agent={shared.agent}
                model={shared.model ?? ""}
                onAgent={(agent) =>
                  setShared((p) => ({ ...p, agent, model: null }))
                }
                onModel={(model) =>
                  setShared((p) => ({ ...p, model: model || null }))
                }
              />
            )}

            {/* 5b. Separate profiles: exactly Conductor and Workers (WF-010). */}
            {!sameForAll && (
              <>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">Conductor</span>
                  <WorkflowProfileFields
                    role="conductor"
                    agents={CONDUCTOR_AGENTS}
                    agent={conductor.agent}
                    model={conductor.model ?? ""}
                    onAgent={(agent) =>
                      setConductor((p) => ({ ...p, agent, model: null }))
                    }
                    onModel={(model) =>
                      setConductor((p) => ({ ...p, model: model || null }))
                    }
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium">Workers</span>
                  <WorkflowProfileFields
                    role="worker"
                    agents={WORKER_AGENTS}
                    agent={worker.agent}
                    model={worker.model ?? ""}
                    onAgent={(agent) =>
                      setWorker((p) => ({ ...p, agent, model: null }))
                    }
                    onModel={(model) =>
                      setWorker((p) => ({ ...p, model: model || null }))
                    }
                  />
                </div>
              </>
            )}

            {/* 6. Optional summary. */}
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-xs">
                Summary (optional)
              </span>
              <Textarea
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                maxLength={GENERATION_SUMMARY_MAX_CHARS}
                rows={2}
                placeholder="Anything the specifications should emphasize — e.g. “keep it to two workers; include a review gate”."
              />
            </label>

            {/* Generation state (WF-021/022). */}
            {phase === "draft_ready" && result && (
              <div className="flex flex-col gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-medium text-emerald-700 dark:text-emerald-400">
                  Draft ready — {result.doc.nodes.length} step
                  {result.doc.nodes.length === 1 ? "" : "s"}. Nothing has run.
                </span>
                {result.warnings.length > 0 && (
                  <ul className="text-muted-foreground list-disc pl-4">
                    {result.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
                <div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleApply()}
                  >
                    Open draft on canvas
                  </Button>
                </div>
              </div>
            )}
            {phase === "failed" && failure && (
              <div
                className="rounded-md bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-red-600 dark:text-red-400"
                role="alert"
              >
                {failure.message}
                {failure.path ? ` (${failure.path})` : ""}
                {failure.code ? ` [${failure.code}]` : ""}
              </div>
            )}
            {phase === "canceled" && (
              <p className="text-muted-foreground text-xs">
                Generation canceled — your canvas is unchanged. Generate again
                to start a new attempt.
              </p>
            )}
          </div>

          <div className="flex items-center justify-between gap-2">
            {active ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={generation.cancel}
              >
                Cancel generation
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                aria-label="Close the form"
              >
                Close
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => void handleGenerate()}
              disabled={!canGenerate}
              aria-label="Generate from specs"
              title={
                !projectId
                  ? "Pick a project first"
                  : !source
                    ? "Choose a specification file or folder"
                    : agentCount == null
                      ? `Agents must be ${AGENT_COUNT_MIN}–${AGENT_COUNT_MAX}`
                      : !sourceOk
                        ? "Fix the specification source first"
                        : "Design a workflow draft from these specifications"
              }
            >
              {active ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  {phase === "validating" ? "Validating…" : "Generating…"}
                </>
              ) : (
                <>
                  <Sparkles className="mr-1.5 h-3.5 w-3.5" /> Generate
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* The host pickers — server-validated paths only (WF-002). */}
      {picking === "folder" && (
        <FolderPicker
          initialPath={project?.working_directory}
          onSelect={(path) => {
            setSource({ kind: "folder", path });
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      )}
      {picking === "file" && (
        <SpecFilePicker
          initialPath={project?.working_directory}
          onSelect={(path) => {
            setSource({ kind: "file", path });
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </>
  );
}
