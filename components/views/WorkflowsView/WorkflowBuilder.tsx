"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { toast } from "sonner";
import {
  ClipboardPaste,
  Copy,
  Download,
  Fullscreen,
  History,
  Keyboard,
  Minus,
  Plus,
  Save,
  StickyNote,
  Trash2,
  Upload,
  Wand2,
} from "lucide-react";
import {
  connect,
  deleteNodes,
  disconnect,
  docFromImportedJson,
  docToSpec,
  insertOutputRef,
  outputRefToken,
  setProject,
  setWorktree,
  CANVAS,
  type BuilderDoc,
  type HistorySnapshot,
} from "@/lib/pipeline/builder-model";
import { validateSpec } from "@/lib/pipeline/engine";
import { AGENT_COUNT_MAX, AGENT_COUNT_MIN } from "@/lib/pipeline/run-contract";
import {
  CONDUCTOR_AGENTS,
  SAME_FOR_ALL_AGENTS,
  WORKER_AGENTS,
} from "@/lib/pipeline/generation-profiles";
import type { GenerateWorkflowResponse } from "@/lib/pipeline/generation-contract";
import type { SpecSourceChoice } from "@/lib/pipeline/spec-manifest";
import { useProjectsQuery } from "@/data/projects/queries";
import { useWorktrees } from "@/data/worktrees/queries";
import { useConfirm } from "@/components/ConfirmProvider";
import { fetchSavedWorkflow } from "@/data/saved-workflows/queries";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { PipelineCanvas } from "./PipelineCanvas";
import { Minimap } from "./Minimap";
import { WorkflowsShortcuts } from "./WorkflowsShortcuts";
import { WorkflowInspector } from "./WorkflowInspector";
import { WorkflowTopBar } from "./WorkflowTopBar";
import { WorkflowGenerateForm } from "./WorkflowGenerateForm";
import { WorkflowProfileFields } from "./WorkflowProfileFields";
import { StartReviewDialog, StartSaveGate } from "./StartReviewDialog";
import {
  blankCanvasDoc,
  canvasFingerprint,
  clearWorkerOverrides,
  formatSnapshotTime,
  nodesWithWorkerOverrides,
  worktreeLabel,
  availableWorktrees,
  type PastePreview,
} from "./builder-helpers";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useGlobalKeybindings } from "@/hooks/useGlobalKeybindings";
import { useCanvasSelection } from "@/hooks/useCanvasSelection";
import { useWorkflowDoc } from "@/hooks/useWorkflowDoc";
import { useWorkflowPersistence } from "@/hooks/useWorkflowPersistence";
import { newClientId } from "@/hooks/useWorkflowGeneration";
import { CollapsibleSection } from "./WorkflowCollapsibleSection";
import type { PendingDesignerRequest } from "@/lib/workflow-designer-intake";
import {
  deleteActsOnSelection,
  inVisibleRoot,
  type Keybinding,
} from "@/lib/keybindings";

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;

/**
 * The visual workflow designer (Build tab's canvas). The doc is the single
 * source of truth; it projects to the PipelineSpec the engine validates and
 * runs. The top bar carries Back, the name, save state, Undo/Redo, "Generate
 * from specs", Validate, Start, and one help affordance; add/fit/zoom/delete
 * live with the canvas; everything else sits in ONE overflow menu (WF-030:
 * no source editor, no template gallery). Generation is draft-only — nothing
 * runs until the operator separately confirms Start (WF-050).
 */
export function WorkflowBuilder({
  onStarted,
  onBack,
  onShowHelp,
  intake,
  onIntakeConsumed,
  generateOpen,
  onGenerateOpenChange,
}: {
  onStarted: (runId: string) => void;
  /** Back to the Build home; the builder confirms first when dirty. */
  onBack: () => void;
  onShowHelp: () => void;
  /** A My Stoa handoff request routed by the Build tab; consumed once (WF-060/061). */
  intake?: PendingDesignerRequest | null;
  onIntakeConsumed?: () => void;
  /** Controlled "Generate from specs" dialog (opened from the bar or the home). */
  generateOpen: boolean;
  onGenerateOpenChange: (open: boolean) => void;
}) {
  const selection = useCanvasSelection();
  const {
    selectedIds,
    primaryId,
    clearSelection,
    handleSelectNode,
    setSelectedIds,
    setPrimaryId,
  } = selection;
  // A new canvas is exactly one empty agent node.
  const blank = useMemo(() => blankCanvasDoc(), []);
  const docApi = useWorkflowDoc(blank, selection);
  const {
    doc,
    committedDoc,
    setDoc,
    reset,
    canUndo,
    canRedo,
    handleUndo,
    handleRedo,
    handleDuplicate,
    handleMoveItems,
    handleMoveEnd,
    handleDeleteItem,
    handleAdd,
    handleAddNote,
    patchNote,
    patch,
    patchTransient,
    commit,
    commitRename,
    handleTidy,
  } = docApi;
  // Every doc load (a saved workflow, a snapshot, a generated draft, an import)
  // bumps this. A delete confirmed across a load is dropped: the ids the
  // user confirmed could name the NEW doc's steps.
  const loadsRef = useRef(0);
  function resetDoc(next: BuilderDoc) {
    loadsRef.current += 1;
    reset(next);
  }
  const { data: projects = [] } = useProjectsQuery();
  const { data: worktrees = [] } = useWorktrees();
  const selectedProject = projects.find((p) => p.id === doc.projectId);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const editPanelRef = useRef<HTMLDivElement | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  // Viewport zoom (1 = 100%).
  const [zoom, setZoom] = useState(1);
  // The My Stoa handoff prefill for the generate form (null = blank form).
  const [generateSeed, setGenerateSeed] = useState<{
    projectId?: string;
    source?: SpecSourceChoice;
  } | null>(null);
  // WF-032: the error list appears on Validate (or after a failed save) and
  // stays visible — recomputed on every edit — until the next doc load.
  const [validationShown, setValidationShown] = useState(false);
  // The Task field's "insert an upstream step's output" affordance.
  const taskRef = useRef<HTMLTextAreaElement>(null);
  const [showRefMenu, setShowRefMenu] = useState(false);
  // Collapse the menu whenever the selected step changes.
  useEffect(() => setShowRefMenu(false), [primaryId]);
  // On narrow screens (< lg) the edit panel stacks below the canvas; scroll it
  // into view when a node or note is selected so the user doesn't have to hunt.
  useEffect(() => {
    if (!primaryId || !editPanelRef.current) return;
    if (window.innerWidth >= 1024) return; // lg breakpoint — side-by-side, no scroll needed
    editPanelRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [primaryId]);
  // A new canvas opens on its one empty node, selected for editing.
  useEffect(() => {
    setSelectedIds(new Set([blank.nodes[0].step.id]));
    setPrimaryId(blank.nodes[0].step.id);
  }, [blank, setSelectedIds, setPrimaryId]);
  // Hidden <input type=file> for Import JSON, clicked from the menu item.
  const fileRef = useRef<HTMLInputElement>(null);
  const confirm = useConfirm();
  // One generation per canvas draft (the guard the generate form rides on).
  const [draftId] = useState(() => newClientId("draft"));

  const {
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
  } = useWorkflowPersistence({
    doc,
    committedDoc,
    emptyDoc: blank,
    reset: resetDoc,
    clearSelection,
    confirm,
  });

  // WF-028's canvas identity: the committed source + the saved revision.
  function getFingerprint() {
    return canvasFingerprint(committedDoc, savedRevision);
  }

  const spec = useMemo(() => docToSpec(doc), [doc]);
  const { valid, errors } = useMemo(() => validateSpec(spec), [spec]);
  // Client validation plus any server field errors (a 422 INVALID_WORKFLOW on
  // save) — both render as the same per-node, click-to-select list (WF-032).
  const allErrors: typeof errors = useMemo(
    () => [...errors, ...(serverErrors ?? [])],
    [errors, serverErrors]
  );
  const errorIds = useMemo(
    () => new Set(allErrors.filter((e) => e.stepId).map((e) => e.stepId!)),
    [allErrors]
  );
  useEffect(() => {
    // A rejected save brings its per-node errors to the same list.
    if (serverErrors && serverErrors.length > 0) setValidationShown(true);
  }, [serverErrors]);
  // The (workflow id, revision) a Start would pin. Both exist once the
  // definition is saved — Start never runs an unsaved/dirty canvas (WF-050).
  const startReady =
    valid && !!savedId && savedRevision != null && agentCount != null;
  const [startGateOpen, setStartGateOpen] = useState(false);
  const [startReviewOpen, setStartReviewOpen] = useState(false);
  const needsSaveForStart = dirty || !savedId;
  const projectName = projects.find((p) => p.id === doc.projectId)?.name;
  const primaryNode = useMemo(
    () => doc.nodes.find((n) => n.step.id === primaryId) ?? null,
    [doc, primaryId]
  );
  const primaryNote = useMemo(
    () => doc.notes.find((n) => n.id === primaryId) ?? null,
    [doc, primaryId]
  );

  // WF-050: Start always pins a saved immutable revision. A dirty/unsaved
  // canvas first asks the operator to save ("Save and review start") or cancel;
  // a clean saved definition goes straight to the review.
  function handleStartClick() {
    if (!valid) return;
    if (needsSaveForStart) {
      setStartGateOpen(true);
      return;
    }
    setStartReviewOpen(true);
  }

  async function handleGateConfirm() {
    const saved = await handleSave();
    setStartGateOpen(false);
    if (saved) setStartReviewOpen(true);
  }

  async function loadSnapshot(snapshot: HistorySnapshot) {
    if (
      dirty &&
      !(await confirm({
        title: "Load earlier version?",
        description: "Unsaved changes in the current draft will be lost.",
      }))
    ) {
      return;
    }
    resetDoc(snapshot.doc);
    clearSelection();
    setValidationShown(false);
    toast.success("Loaded earlier version");
  }

  // "New workflow" replaces the canvas — guard unsaved work the same way
  // loadSnapshot / import do (confirm-if-dirty), so a stray click can't silently
  // wipe an in-progress draft.
  async function startBlankWorkflow() {
    if (
      dirty &&
      !(await confirm({
        title: "Start a new workflow?",
        description: "Unsaved changes in the current draft will be lost.",
      }))
    ) {
      return;
    }
    const next = blankCanvasDoc();
    loadDoc(next, null);
    handleSelectNode(next.nodes[0].step.id);
  }

  // WF-060/061: consume the routed My Stoa handoff — blank, prefilled specs
  // form, or a proposed document (confirmed when the canvas is dirty).
  useEffect(() => {
    if (!intake) return;
    const request = intake;
    onIntakeConsumed?.();
    if (request.kind === "blank") {
      void startBlankWorkflow();
    } else if (request.kind === "specs") {
      setGenerateSeed({
        projectId: request.projectId,
        source: request.source,
      });
      onGenerateOpenChange(true);
    } else {
      void applyIntakeDocument(request);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intake]);

  async function applyIntakeDocument(
    request: Extract<PendingDesignerRequest, { kind: "document" }>
  ) {
    if (
      dirty &&
      !(await confirm({
        title: "Replace the current draft?",
        description: request.changeSummary
          ? `${request.changeSummary} Unsaved changes on the current draft will be lost.`
          : "Loading the proposed workflow replaces the canvas; unsaved changes will be lost.",
      }))
    ) {
      return;
    }
    let row = null;
    if (request.savedWorkflowId) {
      row =
        savedList.data?.find((w) => w.id === request.savedWorkflowId) ?? null;
      if (!row) {
        try {
          row = await fetchSavedWorkflow(request.savedWorkflowId);
        } catch {
          row = null;
        }
      }
    }
    loadDoc(request.doc, row);
    setValidationShown(false);
    toast.success(
      request.changeSummary
        ? `Loaded the proposed workflow — ${request.changeSummary}`
        : "Loaded the proposed workflow"
    );
  }

  async function handleBack() {
    if (
      dirty &&
      !(await confirm({
        title: "Back to saved workflows?",
        description: "Unsaved changes in the current draft will be lost.",
      }))
    ) {
      return;
    }
    onBack();
  }

  function handleGoToDefinitions(id: string) {
    handleSelectNode(id);
  }

  async function handleConfirmDeleteItem(id: string) {
    const loads = loadsRef.current;
    if (
      !(await confirm({
        title: "Delete this item?",
        description: "You can undo this.",
      }))
    ) {
      return;
    }
    if (loadsRef.current !== loads) return;
    handleDeleteItem(id);
  }

  async function handleDeleteSelected() {
    // Snapshot the selection BEFORE the await so we delete exactly what the user
    // confirmed against, even if selection state changes during the dialog.
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    const loads = loadsRef.current;
    if (
      !(await confirm({
        title: "Delete selected items?",
        description: `Delete ${ids.length} selected item${ids.length === 1 ? "" : "s"}? You can undo this.`,
      }))
    ) {
      return;
    }
    if (loadsRef.current !== loads) return;
    setDoc((d) => deleteNodes(d, ids));
    clearSelection();
  }

  // WF-013: enabling "same for all" clears per-node launch overrides ONLY
  // after an explicit confirmation that lists the affected nodes.
  async function handleSameForAllChange(want: boolean) {
    if (want === profiles.sameProfileForAll) return;
    if (!want) {
      updateProfiles({ sameProfileForAll: false });
      return;
    }
    const shared = { ...profiles.worker };
    const affected = nodesWithWorkerOverrides(doc, shared.agent);
    const enable = () => {
      if (affected.length > 0) {
        setDoc((d) =>
          clearWorkerOverrides(
            d,
            affected.map((n) => n.step.id),
            shared.agent
          )
        );
      }
      // One selection populates both defaults (WF-010).
      updateProfiles({
        sameProfileForAll: true,
        conductor: shared,
        worker: shared,
      });
    };
    if (affected.length === 0) {
      enable();
      return;
    }
    if (
      await confirm({
        title: "Use the same profile for everyone?",
        description: `This clears the per-node overrides on: ${affected
          .map((n) => n.step.name || n.step.id)
          .join(", ")}. You can undo this.`,
        confirmLabel: "Clear overrides",
      })
    ) {
      enable();
    }
  }

  function handleFitAll() {
    if (doc.nodes.length === 0 && doc.notes.length === 0) return;
    const container = canvasScrollRef.current;
    if (!container) return;
    const { NODE_W, NODE_H, NOTE_W, NOTE_H, PAD } = CANVAS;
    const minX = Math.min(
      ...doc.nodes.map((n) => n.x),
      ...doc.notes.map((n) => n.x)
    );
    const minY = Math.min(
      ...doc.nodes.map((n) => n.y),
      ...doc.notes.map((n) => n.y)
    );
    const maxX = Math.max(
      ...doc.nodes.map((n) => n.x + NODE_W),
      ...doc.notes.map((n) => n.x + NOTE_W)
    );
    const maxY = Math.max(
      ...doc.nodes.map((n) => n.y + NODE_H),
      ...doc.notes.map((n) => n.y + NOTE_H)
    );
    const pad = PAD;
    const contentWidth = maxX - minX + pad * 2;
    const contentHeight = maxY - minY + pad * 2;
    const visibleWidth = container.clientWidth;
    const visibleHeight = container.clientHeight;
    // Positions scale with the zoom, and the viewport sees contentWidth/zoom
    // user units — compute in user space, then scroll the scaled offset.
    const left = (minX - pad + (contentWidth - visibleWidth / zoom) / 2) * zoom;
    const top =
      (minY - pad + (contentHeight - visibleHeight / zoom) / 2) * zoom;
    container.scrollTo({
      left: Math.max(0, left),
      top: Math.max(0, top),
      behavior: "smooth",
    });
  }

  async function handleCopyJson() {
    if (doc.nodes.length === 0 && doc.notes.length === 0) {
      toast.error("Add a step or note first — nothing to copy yet.");
      return;
    }
    // The BuilderDoc, same as Export workflow, so it re-opens via Paste JSON / Import.
    const text = JSON.stringify(doc, null, 2);
    if (await copyText(text)) {
      toast.success("Workflow JSON copied to clipboard");
    } else {
      toast.error("Could not copy to clipboard");
    }
  }

  const parsedImport = useMemo(() => {
    if (!pasteText.trim()) return null;
    return docFromImportedJson(pasteText);
  }, [pasteText]);

  const pastePreview = useMemo<PastePreview>(() => {
    if (!pasteText.trim()) return { ok: null, count: 0, name: "" };
    if (!parsedImport) return { ok: false, count: 0, name: "" };
    return {
      ok: true,
      count: parsedImport.nodes.length,
      name: parsedImport.name,
    };
  }, [pasteText, parsedImport]);

  async function handlePasteImport() {
    if (!parsedImport) {
      toast.error("That JSON isn't a valid workflow.");
      return;
    }
    if (
      doc.nodes.length > 0 &&
      !(await confirm({
        title: "Replace current workflow?",
        description: `Importing will replace the current ${doc.nodes.length}-step workflow.`,
      }))
    ) {
      return;
    }
    loadDoc(parsedImport, null);
    setValidationShown(false);
    setPasteOpen(false);
    setPasteText("");
    toast.success(
      `Imported ${parsedImport.nodes.length} step${parsedImport.nodes.length === 1 ? "" : "s"}`
    );
  }

  const keybindings: Keybinding[] = useMemo(
    () => [
      { chord: "mod+z", action: "undo", description: "Undo" },
      { chord: "mod+shift+z", action: "redo", description: "Redo" },
      {
        chord: "mod+d",
        action: "duplicate",
        description: "Duplicate selected step",
      },
      { chord: "mod+a", action: "selectAll", description: "Select all items" },
      {
        chord: "Delete",
        action: "deleteSelected",
        description: "Delete selected item(s)",
      },
      {
        // The Mac "delete" key sends Backspace.
        chord: "Backspace",
        action: "deleteSelected",
        description: "Delete selected item(s)",
      },
      {
        chord: "Escape",
        action: "clearSelection",
        description: "Clear selection",
      },
      {
        chord: "mod+shift+l",
        action: "shortcuts",
        description: "Show keyboard shortcuts",
      },
    ],
    []
  );

  useGlobalKeybindings(
    keybindings,
    (action, e) => {
      if (action === "undo") handleUndo();
      else if (action === "redo") handleRedo();
      // WF-031: multi-select supports move/delete only — duplicate is
      // single-selection (the primary step).
      else if (action === "duplicate") {
        if (selectedIds.size <= 1) handleDuplicate(primaryId ?? undefined);
      } else if (action === "selectAll") {
        const allIds = new Set([
          ...doc.nodes.map((n) => n.step.id),
          ...doc.notes.map((n) => n.id),
        ]);
        setSelectedIds(allIds);
        setPrimaryId(doc.nodes[0]?.step.id ?? doc.notes[0]?.id ?? null);
      } else if (action === "deleteSelected") {
        // Still taken (not left to the sidebar), but a Delete on one of the
        // inspector's controls isn't "delete the selection".
        if (deleteActsOnSelection(e.target, editPanelRef.current)) {
          void handleDeleteSelected();
        }
      } else if (action === "clearSelection") {
        clearSelection();
      } else if (action === "shortcuts") setShortcutsOpen(true);
    },
    {
      capture: true,
      stopPropagation: true,
      // The builder stays mounted (display:none) while its tab is hidden, and
      // its keys must not reach past a dialog, the sidebar or another pane.
      // Delete/Backspace/Escape act only on a selection: with none, they're
      // left to the page (e.g. the sidebar's multi-select).
      scope: (e) =>
        inVisibleRoot(rootRef.current, e.target) &&
        (selectedIds.size > 0 ||
          !["Delete", "Backspace", "Escape"].includes(e.key)),
    }
  );

  // Download the workflow as JSON (the BuilderDoc — positions included, so it
  // re-imports into the canvas exactly).
  function handleExport() {
    if (doc.nodes.length === 0 && doc.notes.length === 0) {
      toast.error("Add a step or note first — nothing to export yet.");
      return;
    }
    const safe = (doc.name || "workflow").replace(/[^a-z0-9._-]+/gi, "-");
    const blob = new Blob([JSON.stringify(doc, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safe}.stoa-workflow.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${safe}.stoa-workflow.json`);
  }

  function handleImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // let the same file be picked again
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const next = docFromImportedJson(String(reader.result ?? ""));
      if (!next) {
        toast.error("That file isn't a valid workflow JSON.");
        return;
      }
      if (
        doc.nodes.length > 0 &&
        !(await confirm({
          title: "Replace current workflow?",
          description: `Importing will replace the current ${doc.nodes.length}-step workflow.`,
        }))
      ) {
        return;
      }
      loadDoc(next, null); // imported = a fresh unsaved draft
      setValidationShown(false);
      toast.success("Imported workflow");
    };
    reader.onerror = () => toast.error("Couldn't read that file.");
    reader.readAsText(file);
  }

  // Insert an upstream step's output reference at the Task caret + wire the
  // dependency. The splice itself lives in builder-model (insertOutputRef reads the
  // task from the doc, so a concurrent keystroke can't make it stale); here we just
  // capture the caret, commit it as one undoable edit, and restore focus.
  function handleInsertRef(refId: string) {
    const node = primaryNode;
    if (!node) return;
    const el = taskRef.current;
    const fallback = (node.step.task ?? "").length;
    const start = el?.selectionStart ?? fallback;
    const end = el?.selectionEnd ?? start;
    setDoc((d) => insertOutputRef(d, node.step.id, refId, start, end));
    setShowRefMenu(false);
    // Restore focus + place the caret right after the inserted token.
    requestAnimationFrame(() => {
      const caret = start + outputRefToken(refId).length;
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  }

  async function handleContextCopyId(id: string) {
    if (await copyText(id)) {
      toast.success(`Copied id "${id}"`);
    } else {
      toast.error("Could not copy to clipboard");
    }
  }

  // A generated draft arrives: a fresh unsaved draft carrying its trusted
  // execution defaults and the source manifest of the generation (WF-022).
  function handleApplyGeneration(result: GenerateWorkflowResponse) {
    loadDoc(result.doc, null, {
      executionDefaults: result.executionDefaults,
      sourceManifest: result.manifest,
    });
    setValidationShown(false);
    onGenerateOpenChange(false);
    setGenerateSeed(null);
    toast.success(
      `Generated a ${result.doc.nodes.length}-step draft — review it, then Start.`
    );
  }

  const saving = createWf.isPending || updateWf.isPending;

  const overflowMenu = (
    <>
      {/* Save stays ENABLED even when not ready — handleSave's toast then
          teaches why (a disabled item gives a phone tap no feedback). */}
      <DropdownMenuItem onSelect={() => void handleSave()} disabled={saving}>
        <Save className="mr-2 h-3.5 w-3.5" />
        {savedId ? "Save" : "Save as new"}
      </DropdownMenuItem>
      {savedId && (
        <DropdownMenuItem
          onSelect={() => void handleSaveCopy()}
          disabled={createWf.isPending}
        >
          <Copy className="mr-2 h-3.5 w-3.5" /> Save a copy
        </DropdownMenuItem>
      )}
      {savedId && (
        <DropdownMenuItem
          onSelect={() => void handleDeleteSaved()}
          className="text-red-600 dark:text-red-400"
        >
          <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete current
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={handleTidy} disabled={doc.nodes.length === 0}>
        <Wand2 className="mr-2 h-3.5 w-3.5" /> Tidy layout
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={handleAddNote}>
        <StickyNote className="mr-2 h-3.5 w-3.5" /> Add note
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => fileRef.current?.click()}>
        <Upload className="mr-2 h-3.5 w-3.5" /> Import workflow…
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => setPasteOpen(true)}>
        <ClipboardPaste className="mr-2 h-3.5 w-3.5" /> Paste JSON
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={handleExport}
        disabled={doc.nodes.length === 0 && doc.notes.length === 0}
      >
        <Download className="mr-2 h-3.5 w-3.5" /> Export workflow
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => void handleCopyJson()}
        disabled={doc.nodes.length === 0 && doc.notes.length === 0}
      >
        <Copy className="mr-2 h-3.5 w-3.5" /> Copy JSON
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => setShortcutsOpen(true)}>
        <Keyboard className="mr-2 h-3.5 w-3.5" /> Keyboard shortcuts
      </DropdownMenuItem>
      {currentSaved && currentSaved.history.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>
            <span className="flex items-center gap-1.5">
              <History className="h-3.5 w-3.5" /> History
            </span>
          </DropdownMenuLabel>
          {currentSaved.history.map((snapshot) => (
            <DropdownMenuItem
              key={snapshot.id}
              onSelect={() => void loadSnapshot(snapshot)}
              className="flex flex-col items-start gap-0.5"
            >
              <span className="truncate text-xs">{snapshot.name}</span>
              <span className="text-muted-foreground text-[10px]">
                {formatSnapshotTime(snapshot.createdAt)}
              </span>
            </DropdownMenuItem>
          ))}
        </>
      )}
    </>
  );

  return (
    <div
      ref={rootRef}
      // Focusable, so a click anywhere in the builder puts focus in it: its
      // shortcuts then follow focus (not the pointer), and a confirm whose
      // opener was deleted returns focus here (ConfirmProvider).
      tabIndex={-1}
      role="region"
      aria-label="Workflow builder"
      className="flex h-full min-h-0 flex-col gap-2 outline-none"
    >
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={handleImportFile}
      />

      {/* 1. Top bar: Back · name · save state · Undo/Redo · Generate · Validate
          · Start · help — plus ONE overflow menu (workflows.md 6.1). */}
      <WorkflowTopBar
        name={doc.name}
        dirty={dirty}
        saving={saving}
        saved={!!savedId}
        canUndo={canUndo}
        canRedo={canRedo}
        canValidate={doc.nodes.length > 0}
        canStart={valid}
        generating={false}
        onNameChange={(name) =>
          setDoc((d) => ({ ...d, name }), { transient: true })
        }
        onNameCommit={commit}
        onBack={() => void handleBack()}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onGenerate={() => {
          setGenerateSeed(null);
          onGenerateOpenChange(true);
        }}
        onValidate={() => setValidationShown(true)}
        onStart={handleStartClick}
        onHelp={onShowHelp}
        menu={overflowMenu}
      />

      {/* 2. Main split area: canvas top/left, edit panel bottom/right.
           Stacks vertically on mobile (< lg) and side-by-side on lg+. */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
        {/* LEFT column */}
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          {/* 2a. Settings collapsible — definition identity + execution profiles. */}
          <CollapsibleSection title="Settings" defaultOpen={false}>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground text-xs">
                  Project context
                </span>
                <Select
                  value={doc.projectId || "none"}
                  onValueChange={(v) => {
                    const id = v === "none" ? null : v;
                    const project = projects.find((p) => p.id === id);
                    setDoc((d) =>
                      setProject(d, id, project?.working_directory)
                    );
                  }}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Pick a project" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">
                      <span className="text-muted-foreground">No project</span>
                    </SelectItem>
                    {projects
                      .filter((p) => !p.is_uncategorized)
                      .map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground text-xs">Worktree</span>
                <Select
                  value={doc.worktreePath || "new"}
                  onValueChange={(v) => {
                    const wt = worktrees.find((w) => w.path === v);
                    setDoc((d) =>
                      setWorktree(d, wt?.path ?? null, wt?.projectId)
                    );
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="new">
                      <span className="text-muted-foreground">
                        New worktree
                      </span>
                    </SelectItem>
                    {availableWorktrees(
                      doc,
                      worktrees,
                      selectedProject?.working_directory
                    ).map((w) => (
                      <SelectItem key={w.path} value={w.path}>
                        {worktreeLabel(w)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground text-xs">
                  Working directory
                </span>
                <Input
                  value={doc.workingDirectory}
                  onChange={(e) =>
                    setDoc(
                      (d) => ({ ...d, workingDirectory: e.target.value }),
                      { transient: true }
                    )
                  }
                  onBlur={commit}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground text-xs">Agents</span>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={AGENT_COUNT_MIN}
                  max={AGENT_COUNT_MAX}
                  step={1}
                  value={agentCountText}
                  onChange={(e) => setAgentCountText(e.target.value)}
                />
                <span className="text-muted-foreground text-[11px]">
                  Generation size and maximum parallel workers
                </span>
              </label>

              {/* Execution profiles (WF-010…014): same-for-all + conductor/
                  worker defaults for the DEFINITION. Per-node overrides live
                  in the inspector and are cleared (with confirmation) here. */}
              <div className="flex flex-col gap-2 sm:col-span-2">
                <label className="flex items-center justify-between gap-2">
                  <span className="flex flex-col">
                    <span className="text-xs font-medium">
                      Use the same harness and model for everyone
                    </span>
                    <span className="text-muted-foreground text-[11px]">
                      One selection populates both the conductor and worker
                      defaults; turning it on clears per-node overrides.
                    </span>
                  </span>
                  <Switch
                    checked={profiles.sameProfileForAll}
                    onCheckedChange={(c) => void handleSameForAllChange(c)}
                  />
                </label>
                {profiles.sameProfileForAll ? (
                  <WorkflowProfileFields
                    role="conductor"
                    agents={SAME_FOR_ALL_AGENTS}
                    agent={profiles.worker.agent}
                    model={profiles.worker.model ?? ""}
                    onAgent={(agent) =>
                      updateProfiles({
                        conductor: { agent, model: null },
                        worker: { agent, model: null },
                      })
                    }
                    onModel={(model) =>
                      updateProfiles({
                        conductor: {
                          agent: profiles.worker.agent,
                          model: model || null,
                        },
                        worker: {
                          agent: profiles.worker.agent,
                          model: model || null,
                        },
                      })
                    }
                  />
                ) : (
                  <div className="flex flex-col gap-2">
                    <WorkflowProfileFields
                      role="conductor"
                      agents={CONDUCTOR_AGENTS}
                      agent={profiles.conductor.agent}
                      model={profiles.conductor.model ?? ""}
                      onAgent={(agent) =>
                        updateProfiles({
                          conductor: { agent, model: null },
                        })
                      }
                      onModel={(model) =>
                        updateProfiles({
                          conductor: {
                            agent: profiles.conductor.agent,
                            model: model || null,
                          },
                        })
                      }
                    />
                    <WorkflowProfileFields
                      role="worker"
                      agents={WORKER_AGENTS}
                      agent={profiles.worker.agent}
                      model={profiles.worker.model ?? ""}
                      onAgent={(agent) =>
                        updateProfiles({ worker: { agent, model: null } })
                      }
                      onModel={(model) =>
                        updateProfiles({
                          worker: {
                            agent: profiles.worker.agent,
                            model: model || null,
                          },
                        })
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          </CollapsibleSection>

          {/* 2b. Canvas controls: add node, fit, zoom, delete selection. */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleAdd}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" /> Add node
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="Center all items"
              title="Center all items"
              disabled={doc.nodes.length === 0 && doc.notes.length === 0}
              onClick={handleFitAll}
            >
              <Fullscreen className="h-3.5 w-3.5" />
            </Button>
            <div
              role="group"
              aria-label="Zoom"
              className="flex items-center gap-0.5"
            >
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={zoom <= ZOOM_MIN}
                onClick={() =>
                  setZoom((z) =>
                    Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 10) / 10)
                  )
                }
              >
                <Minus className="h-3.5 w-3.5" />
              </Button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom to 100%"
                aria-label={`Zoom ${Math.round(zoom * 100)} percent, reset`}
                className="text-muted-foreground hover:text-foreground h-11 min-w-11 rounded-md px-1 text-xs md:h-8 md:min-w-9"
              >
                {Math.round(zoom * 100)}%
              </button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={zoom >= ZOOM_MAX}
                onClick={() =>
                  setZoom((z) =>
                    Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 10) / 10)
                  )
                }
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>
            {selectedIds.size > 0 && (
              <>
                <span className="text-muted-foreground text-xs">
                  {selectedIds.size} selected
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleDeleteSelected()}
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Delete selection
                </Button>
              </>
            )}
          </div>

          {/* 2c. Canvas */}
          {doc.nodes.length === 0 && doc.notes.length === 0 ? (
            <div className="text-muted-foreground flex min-h-[180px] flex-1 items-center justify-center rounded-md border border-dashed px-3 text-center text-xs">
              No steps yet — tap <span className="font-medium">Add node</span>{" "}
              to add your first node.
            </div>
          ) : (
            <div className="relative min-h-0 flex-1 overflow-hidden rounded-md border">
              <PipelineCanvas
                doc={doc}
                selectedIds={selectedIds}
                errorIds={errorIds}
                onSelectNode={handleSelectNode}
                onMoveItems={handleMoveItems}
                onMoveEnd={handleMoveEnd}
                onConnect={(from, to) => setDoc((d) => connect(d, from, to))}
                onDisconnect={(from, to) =>
                  setDoc((d) => disconnect(d, from, to))
                }
                onDuplicateNode={handleDuplicate}
                onDeleteItem={handleConfirmDeleteItem}
                onCopyId={handleContextCopyId}
                onGoToDefinitions={handleGoToDefinitions}
                scrollRef={canvasScrollRef}
                panEnabled
                zoom={zoom}
              />
              <Minimap
                doc={doc}
                selectedIds={selectedIds}
                scrollRef={canvasScrollRef}
                className="absolute top-2 right-2 z-10"
              />
            </div>
          )}
        </div>

        {/* RIGHT column — edit panel (node or note), only when something is selected.
             On mobile (< lg) it fills the full width and appears below the canvas;
             the scrollIntoView effect above brings it into view on selection. */}
        <WorkflowInspector
          doc={doc}
          primaryNode={primaryNode}
          primaryNote={primaryNote}
          primaryId={primaryId}
          editPanelRef={editPanelRef}
          taskRef={taskRef}
          showRefMenu={showRefMenu}
          setShowRefMenu={setShowRefMenu}
          sameProfileForAll={profiles.sameProfileForAll}
          onDuplicate={handleDuplicate}
          onConfirmDelete={handleConfirmDeleteItem}
          onCommitRename={commitRename}
          onPatch={patch}
          onPatchTransient={patchTransient}
          onPatchNote={patchNote}
          onCommit={commit}
          onInsertRef={handleInsertRef}
          setDoc={setDoc}
        />
      </div>

      {/* 3. Validation (WF-032): shown by Validate (or a failed save), linked
          to its node, visible until the next load revalidation. */}
      {validationShown && doc.nodes.length > 0 ? (
        allErrors.length === 0 ? (
          <p className="flex-shrink-0 text-xs font-medium text-emerald-600 dark:text-emerald-400">
            ✓ Valid — {doc.nodes.length} step
            {doc.nodes.length === 1 ? "" : "s"}.
          </p>
        ) : (
          <ul className="flex flex-shrink-0 flex-col gap-1 rounded-md bg-red-500/10 p-2.5 text-xs text-red-600 dark:text-red-400">
            {allErrors.map((e, i) => (
              <li key={i}>
                {e.stepId ? (
                  <>
                    <button
                      type="button"
                      className="font-medium underline underline-offset-2"
                      onClick={() => handleSelectNode(e.stepId!)}
                      title={`Select step ${e.stepId}`}
                    >
                      {e.stepId}
                    </button>
                    {": "}
                  </>
                ) : null}
                {e.message}
              </li>
            ))}
          </ul>
        )
      ) : null}

      {/* 4. Dialogs: generate, start, conflict, shortcuts, paste. */}
      {generateOpen && (
        <WorkflowGenerateForm
          projects={projects}
          draftId={draftId}
          getFingerprint={getFingerprint}
          dirty={dirty}
          confirm={confirm}
          initial={generateSeed}
          onClose={() => {
            onGenerateOpenChange(false);
            setGenerateSeed(null);
          }}
          onApply={handleApplyGeneration}
        />
      )}

      {startGateOpen && (
        <StartSaveGate
          saving={saving}
          onConfirm={() => {
            void handleGateConfirm();
          }}
          onCancel={() => setStartGateOpen(false)}
        />
      )}
      {startReviewOpen && startReady && (
        <StartReviewDialog
          workflowId={savedId}
          revision={savedRevision}
          name={doc.name}
          doc={doc}
          agentCount={agentCount!}
          projectName={projectName}
          onCancel={() => setStartReviewOpen(false)}
          onStarted={(runId) => {
            setStartReviewOpen(false);
            onStarted(runId);
          }}
        />
      )}

      {/* WF-033: a 409 revision conflict never silently overwrites — exactly
          two ways forward (Reload / Save as copy); Escape dismisses. */}
      <Dialog
        open={conflict != null}
        onOpenChange={(open) => {
          if (!open) dismissConflict();
        }}
      >
        <DialogContent>
          <DialogTitle>Changed in another session?</DialogTitle>
          <DialogDescription>
            “{doc.name}” was saved elsewhere
            {conflict ? ` (now at revision ${conflict.currentRevision})` : ""}.
            Reload to discard your local changes and pick up that revision, or
            save your version as a copy — this canvas is never saved over it.
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void reloadSaved();
              }}
            >
              Reload
            </Button>
            <Button
              type="button"
              onClick={() => {
                void handleSaveCopy();
              }}
              disabled={createWf.isPending}
            >
              Save as copy
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent showCloseButton={false}>
          <DialogTitle className="sr-only">
            Workflow builder shortcuts
          </DialogTitle>
          <DialogDescription className="sr-only">
            Keyboard shortcuts available on the workflow builder canvas.
          </DialogDescription>
          <WorkflowsShortcuts onClose={() => setShortcutsOpen(false)} />
        </DialogContent>
      </Dialog>

      <Dialog
        open={pasteOpen}
        onOpenChange={(open) => {
          setPasteOpen(open);
          if (!open) setPasteText("");
        }}
      >
        <DialogContent>
          <DialogTitle>Paste workflow JSON</DialogTitle>
          <DialogDescription>
            Paste an exported workflow — Copy JSON, or the contents of an
            exported .stoa-workflow.json file — to re-open it on the canvas,
            positions included.
          </DialogDescription>
          <Textarea
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={
              '{ "name": "...", "workingDirectory": "...", "nodes": [...] }'
            }
            spellCheck={false}
            className="min-h-[160px] font-mono text-xs"
          />
          <div className="flex items-center justify-between gap-2">
            <span
              className={cn(
                "text-xs",
                pastePreview.ok === false && "text-red-600",
                pastePreview.ok === true &&
                  "text-emerald-600 dark:text-emerald-400",
                pastePreview.ok === null && "text-muted-foreground"
              )}
            >
              {pastePreview.ok === false
                ? "That JSON doesn't look like a workflow."
                : pastePreview.ok === true
                  ? `${pastePreview.count} step${pastePreview.count === 1 ? "" : "s"} ready to import${pastePreview.name ? ` (${pastePreview.name})` : ""}`
                  : "Paste JSON above to preview"}
            </span>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setPasteOpen(false);
                  setPasteText("");
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void handlePasteImport()}
                disabled={pastePreview.ok !== true}
              >
                Import
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
