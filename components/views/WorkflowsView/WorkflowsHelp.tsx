"use client";

import { useState } from "react";
import { HelpCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

/**
 * Self-contained "How Workflows work" button + Dialog. Help lives in an overlay
 * rather than replacing the pane's content, so opening it never unmounts the
 * designer (dirty canvas) or a RunDetail underneath.
 */
export function WorkflowsHelpButton() {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="How Workflows work"
          title="How Workflows work"
        >
          <HelpCircle className="h-4 w-4" />
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
        showCloseButton={false}
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">How Workflows work</DialogTitle>
        <WorkflowsHelp onClose={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

/** A short primer on the visual workflow designer: building on the canvas,
 * generating from specifications, profiles, saving/validation, Start, and how
 * a run's durable record behaves (statuses, cancel, evidence). */
export function WorkflowsHelp({ onClose }: { onClose: () => void }) {
  return (
    <div
      role="region"
      aria-label="How Workflows work"
      className="flex flex-col gap-4 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-medium">How Workflows work</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close help"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <ol className="text-muted-foreground flex flex-col gap-3 leading-relaxed">
        <li>
          <span className="text-foreground font-medium">
            1. Build it on the canvas.
          </span>{" "}
          Workflows has two tabs: <span className="text-foreground">Build</span>{" "}
          and <span className="text-foreground">Runs</span>. Build opens on the
          saved-workflow list;{" "}
          <span className="text-foreground">Blank canvas</span> starts one empty
          node, ready to edit. Tap{" "}
          <span className="text-foreground">Add node</span> to add another and
          drag the boxes to arrange your DAG. Tap a node to edit its agent,
          model, task, dependencies, and exit criteria.
          <span className="text-foreground"> Dependency direction</span>: an
          arrow points from a step to the step that WAITS on it — drag the dot
          on a box&apos;s right edge onto the box that should run after it, and
          tap an edge to remove it. A step starts only once everything it
          depends on has succeeded.
          <span className="text-foreground"> Output references</span>: a step
          reads an upstream step&apos;s result with{" "}
          <code className="text-foreground">{"{{steps.<id>.output}}"}</code>{" "}
          (the inspector inserts it and wires the dependency).
        </li>
        <li>
          <span className="text-foreground font-medium">
            2. Generate designs — nothing runs.
          </span>{" "}
          <span className="text-foreground">From specifications</span> (or the
          top bar&apos;s{" "}
          <span className="text-foreground">Generate from specs</span>) hands
          your project&apos;s Markdown specs, an optional summary, and{" "}
          <span className="text-foreground">Agents</span> — the number of agent
          nodes to generate and the maximum workers that ever run in parallel
          (1–40, default 4) — to an agent that drafts a graph on the canvas.
          Only <span className="text-foreground">Generate</span> launches that
          designer; choosing files, editing, and saving never run anything.
          Starting work is a separate, explicit step (see Start below).
        </li>
        <li>
          <span className="text-foreground font-medium">
            3. Profiles: who runs what.
          </span>{" "}
          <span className="text-foreground">
            Use the same harness and model for everyone
          </span>{" "}
          (on by default) sets one harness/model for the designer and all
          workers. Turn it off to pick a{" "}
          <span className="text-foreground">Conductor</span> harness (the
          one-shot designer) and a{" "}
          <span className="text-foreground">Workers</span> harness separately.
          Each node can override its agent and model in the inspector — turning
          same-for-all back on asks first and clears those overrides. A harness
          that picks its model inside the session shows no model field here.
        </li>
        <li>
          <span className="text-foreground font-medium">
            4. Saving requires a valid graph.
          </span>{" "}
          <span className="text-foreground">Validate</span> lists any problems,
          each naming its node — click it to jump to the culprit.{" "}
          <span className="text-foreground">Save</span> persists only a workflow
          that validates and is named — an invalid draft stays on your canvas
          but is never saved. Every save is revision-checked: if another session
          saved the same workflow first, you choose{" "}
          <span className="text-foreground">Reload</span> or{" "}
          <span className="text-foreground">Save as copy</span> — your version
          is never silently overwritten.
        </li>
        <li>
          <span className="text-foreground font-medium">
            5. Start runs a saved revision.
          </span>{" "}
          <span className="text-foreground">Start</span> first shows a review:
          the workflow&apos;s name and revision, project and working directory,
          worktree behavior, step count, maximum parallel workers, and the
          harness/model each worker uses (plus any per-node model overrides). If
          the canvas has unsaved changes, you&apos;re asked to{" "}
          <span className="text-foreground">Save and review start</span> first —
          Start always runs one saved revision, exactly once, even if you
          double-click or retry.
        </li>
        <li>
          <span className="text-foreground font-medium">
            6. Approval behavior.
          </span>{" "}
          Starting requires your explicit confirmation in the Start review —
          that is the one approval. After it, workflow workers run unattended
          with auto-approve (the runtime&apos;s existing policy for workflow
          workers); nothing else is merged or approved on your behalf, and
          generating a draft never grants any approval.
        </li>
        <li>
          <span className="text-foreground font-medium">
            7. Watch it run — and the worktrees it uses.
          </span>{" "}
          Each step spawns a worker (Claude, Codex, Hermes, …) in its own git{" "}
          <span className="text-foreground">worktree</span> off the base branch
          (main), so your checkout is never touched; steps marked{" "}
          <span className="text-foreground">Shared worktree</span> share one
          workflow worktree and run one at a time. Independent steps run in
          parallel up to the Agents cap. If a step fails, its dependents are
          skipped rather than chasing a broken precondition. An active run shows{" "}
          <span className="text-foreground">Cancel</span>, which stops its
          workers and marks the run{" "}
          <span className="text-foreground">Canceled</span>. A run that was
          underway when Stoa stopped shows{" "}
          <span className="text-foreground">Interrupted</span>: it is never
          resumed or replayed on its own — start it again if you want it to run.
        </li>
      </ol>

      <p className="text-muted-foreground text-xs leading-relaxed">
        Runs are kept on the server, so they survive a restart as records. The
        run detail is the evidence: each step&apos;s status, its worker session
        id, start/end times, and any failure detail. Steps whose worker was an
        interactive session offer{" "}
        <span className="text-foreground">Open session</span>; workflow workers
        are internal and stay listed by id.
      </p>
    </div>
  );
}
