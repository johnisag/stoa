"use client";

import {
  CalendarClock,
  Keyboard,
  MessagesSquare,
  ShieldCheck,
  WifiOff,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ASSISTANT_HISTORY_MAX_BYTES,
  ASSISTANT_HISTORY_MAX_MESSAGES,
} from "@/lib/assistant/contract";
import { CHAT_PROVIDER_OPTIONS } from "@/lib/chat-settings";

/**
 * The in-pane help (the "?" control): what My Stoa is, which harnesses it can
 * use, that a conversation needs no repository, how proposals and confirmation
 * work, context attachments, the prompt budget and its omission notice,
 * offline drafts, the keyboard rules, and the history bound: the earlier
 * ephemeral Ask Stoa chats were held only in the browser and were NOT saved.
 */
export function MyStoaHelp({ onClose }: { onClose: () => void }) {
  const harnesses = CHAT_PROVIDER_OPTIONS.map((o) => o.label).join(", ");
  return (
    <div
      role="region"
      aria-label="How My Stoa works"
      className="min-h-0 flex-1 overflow-y-auto px-3 md:px-4"
    >
      <div className="mx-auto max-w-2xl space-y-5 py-4 text-sm">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-base font-semibold">How to use My Stoa</h3>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close help"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <p className="text-muted-foreground leading-relaxed">
          My Stoa is the persistent assistant: it answers questions and proposes
          concrete actions — starting a session, creating a dispatch task,
          saving or generating a workflow draft, starting a saved workflow,
          looking up a session or run, and creating or managing a scheduled
          task. It runs the selected harness as a bounded one-shot call; it
          never needs a repository, worktree, or terminal to talk.
        </p>

        <section className="space-y-1.5">
          <h4 className="flex items-center gap-2 font-medium">
            <MessagesSquare className="h-4 w-4" aria-hidden="true" /> Harnesses
          </h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            One-shot conversations use the Ask providers only: {harnesses}. The
            picker next to the composer is a per-send override — a conversation
            with another harness (Claude Code in a real terminal, for example)
            stays in its own session, and changing the picker never migrates a
            provider-native transcript.
          </p>
        </section>

        <section className="bg-muted/30 space-y-1.5 rounded-lg p-3">
          <h4 className="flex items-center gap-2 font-medium">
            <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Nothing runs
            without your OK
          </h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            Actions arrive as proposal cards showing the server-built preview:
            action, target, working directory, harness and model, any pinned
            revision, and every unattended consequence. Confirm posts the
            request once with the preview&apos;s digest; editing a field builds
            a fresh preview and voids the old confirmation. Cancel never runs
            anything.
          </p>
        </section>

        <section className="space-y-1.5">
          <h4 className="flex items-center gap-2 font-medium">
            <CalendarClock className="h-4 w-4" aria-hidden="true" /> Tasks
          </h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            A task My Stoa creates is saved <strong>paused</strong>: nothing is
            scheduled until you review it and enable it — with a separate Resume
            confirmation here, or in Tasks. Edit, pause, resume, and Run now
            each name the exact task version they apply to; if the task changed
            in the meantime, the proposal is refused instead of acting on a
            version you never saw. Tasks fire only while the Stoa server is
            running.
          </p>
        </section>

        <section className="space-y-1.5">
          <h4 className="font-medium">Context attachments</h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            The context panel (right on desktop, a bottom sheet on phones) holds
            explicit attachments: a project, a session, a run, a workflow, a
            specification source, a note, or a memory key. They are sent only
            with the turns you send next, and removing one affects later turns
            only. The panel also shows what the selected turn actually sent —
            including the omission notice: the prompt uses the latest{" "}
            {ASSISTANT_HISTORY_MAX_MESSAGES} messages /{" "}
            {ASSISTANT_HISTORY_MAX_BYTES / 1024} KiB that fit; older messages
            stay saved in Stoa but are omitted from the prompt.
          </p>
        </section>

        <section className="space-y-1.5">
          <h4 className="flex items-center gap-2 font-medium">
            <WifiOff className="h-4 w-4" aria-hidden="true" /> Offline drafts
          </h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            If a message cannot reach the server, it stays a local unsent draft
            — marked “not sent” and kept in this browser. It enters the
            conversation history only once the server accepts it.
          </p>
        </section>

        <section className="space-y-1.5">
          <h4 className="flex items-center gap-2 font-medium">
            <Keyboard className="h-4 w-4" aria-hidden="true" /> Keyboard
          </h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            Enter sends · Shift+Enter adds a line (on phones Enter adds a line
            and the Send button sends) · arrow keys move through the
            conversation list · Escape closes panels and dialogs · Ctrl/Cmd+K
            opens the command palette. Everything — new conversation, type,
            send, confirm a proposal — works with the keyboard alone.
          </p>
        </section>

        <p className="text-muted-foreground text-xs leading-relaxed">
          About history: conversations are saved in Stoa and survive reloads.
          The earlier Ask Stoa chat pane held its history only in the browser —
          those ephemeral chats were never saved and are not shown here.
        </p>
      </div>
    </div>
  );
}
