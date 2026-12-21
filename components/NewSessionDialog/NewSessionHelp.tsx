"use client";

import {
  GitBranch,
  ShieldAlert,
  Users,
  Folder,
  FileJson,
  HelpCircle,
  BookMarked,
} from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Plain-language "New Session" guide. Shown inside the NewSessionDialog
 * (toggled by the header "?"), mirroring DispatchHelp / WorkflowsHelp.
 * Focuses on the concepts most likely to confuse: the Claude Code settings
 * file, worktrees, auto-approve, and orchestration mode.
 */
export function NewSessionHelp({ onClose }: { onClose: () => void }) {
  return (
    <div
      role="region"
      aria-label="New Session help"
      className="space-y-5 text-sm"
    >
      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <FileJson className="h-4 w-4" aria-hidden="true" /> Settings file
          (Claude Code)
        </h3>
        <p className="text-muted-foreground">
          Claude Code reads{" "}
          <code className="text-foreground">settings.json</code> in{" "}
          <code className="text-foreground">~/.claude</code> on its own. To run
          it against another provider — Kimi, GLM, Alibaba — keep that
          provider&apos;s connection details in their own file there (the name
          must contain “settings” and end in “.json”, for example{" "}
          <code className="text-foreground">settings-kimi.json</code>) and name
          it here. The session then starts with{" "}
          <code className="text-foreground">
            claude --settings &lt;file&gt;
          </code>
          , which loads that file on top of the defaults, and keeps it when the
          session is resumed or forked (the file has to still be there each time
          the session starts). A file other than the default also decides the
          model, so the Model picker steps aside — switch with{" "}
          <code className="text-foreground">/model</code> inside the session.
        </p>
        <p className="text-muted-foreground">
          Leave it at <code className="text-foreground">settings.json</code> if
          you use the default settings and an Anthropic subscription. Click a
          listed file to see its contents with{" "}
          <code className="text-foreground">XXX</code> in place of each API key
          — an example to copy for a new provider.
        </p>
        <p className="text-muted-foreground">
          Whatever else the file says applies too: one that sets{" "}
          <code className="text-foreground">bypassPermissions</code> skips the
          permission prompts even with Auto-approve off. It covers this
          session&apos;s own Claude Code only: workers it spawns in
          orchestration mode, Dispatch sessions and the one-off summary that
          Summarize writes run on the default settings (the fresh session
          Summarize creates keeps it), and a session that runs in a container
          can&apos;t see the file.
        </p>
        <pre className="bg-muted/50 rounded-md px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
          {`{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.kimi.ai/coding/",
    "ANTHROPIC_API_KEY": "XXX",
    "ANTHROPIC_MODEL": "k3.1-pro[1m]"
  }
}`}
        </pre>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <Folder className="h-4 w-4" aria-hidden="true" /> Working directory
        </h3>
        <p className="text-muted-foreground">
          The folder the agent runs in. It reads and edits files relative to
          this path. If you open a git repo, extra options appear below it.
        </p>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <GitBranch className="h-4 w-4" aria-hidden="true" /> Worktree (git
          repos only)
        </h3>
        <p className="text-muted-foreground">
          A <span className="text-foreground font-medium">git worktree</span> is
          an isolated checkout of your repo on a fresh branch. The agent works
          there without touching your main working copy — so you can keep coding
          on <code className="text-foreground">main</code> while it experiments
          on its own branch. When you accept the work you merge the branch; if
          you discard it the checkout is deleted and nothing lingers.
        </p>
        <p className="text-muted-foreground">
          Skip it if you want the agent to edit files in place on the current
          branch.
        </p>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <ShieldAlert className="h-4 w-4" aria-hidden="true" /> Auto-approve
          tool calls
        </h3>
        <p className="text-muted-foreground">
          Normally the agent pauses before each file edit or shell command and
          waits for your permission.{" "}
          <span className="text-foreground font-medium">Auto-approve</span>{" "}
          removes that pause — the agent edits files and runs shell commands
          without asking. Use it only for code and machines you trust; it is
          irreversible mid-session.
        </p>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <Users className="h-4 w-4" aria-hidden="true" /> Orchestration mode
          (conductor)
        </h3>
        <p className="text-muted-foreground">
          Turns this session into a{" "}
          <span className="text-foreground font-medium">conductor</span> that
          can delegate subtasks to parallel worker sessions via the{" "}
          <code className="text-foreground">spawn_worker</code> MCP tool. The
          conductor coordinates the fleet; each worker inherits auto-approve.
          Leave this off for a normal single-agent session. Only Claude supports
          it today.
        </p>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <HelpCircle className="h-4 w-4" aria-hidden="true" /> Initial prompt
        </h3>
        <p className="text-muted-foreground">
          Optional text sent to the agent the moment the session opens — handy
          for scripted tasks or Dispatch workflows. Leave blank to start with an
          empty terminal and type your first message yourself.
        </p>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <BookMarked className="h-4 w-4" aria-hidden="true" /> Playbooks &amp;
          pinned knowledge
        </h3>
        <p className="text-muted-foreground">
          A <span className="text-foreground font-medium">playbook</span> is a
          named, reusable prompt — a recipe (success criteria + guardrails).
          Save the current prompt as one with{" "}
          <span className="text-foreground">Save current as…</span>, then click
          any saved recipe to load it into the prompt. Choose a project first to{" "}
          <span className="text-foreground font-medium">pin</span> a recipe: a
          pinned recipe (📌) is <em>auto-prepended</em> to every future session
          in that project — curated per-project knowledge (e.g. “this repo uses
          npm, not yarn”) the agent always sees, no clicking required.
        </p>
      </section>

      <div className="pt-1">
        <Button size="sm" onClick={onClose}>
          Got it
        </Button>
      </div>
    </div>
  );
}
