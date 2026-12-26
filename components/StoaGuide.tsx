"use client";

import {
  Smartphone,
  Columns3,
  Search,
  FolderOpen,
  FolderKanban,
  GitBranch,
  GitFork,
  Compass,
  ShieldCheck,
  LayoutGrid,
  Split,
  TerminalSquare,
  CalendarClock,
  Menu,
  ClipboardPaste,
  Hand,
  Copy,
  FolderGit2,
  PanelLeft,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Item = { icon: LucideIcon; title: string; blurb: string };

// Exactly the six navigation destinations. Worktrees live inside Sessions and
// Git below, not in this list.
const DESTINATIONS: Item[] = [
  {
    icon: TerminalSquare,
    title: "Sessions",
    blurb:
      "Run any of the nine AI coding agents or a plain shell in a real terminal. Sessions stay alive across browser disconnects and live in persistent tabs, grouped by project in the sidebar. New session starts in the folder you choose; the … beside it opens an existing project folder. Use a session row's menu to rename, fork, relaunch, move, diff, queue a prompt, or delete it. Deleting a session never deletes its source folder or worktree.",
  },
  {
    icon: FolderKanban,
    title: "Projects",
    blurb:
      "A project is a folder used for grouping. Open one or jump to its sessions. With New Session's Automatic project choice, Stoa files the session under the deepest containing project or registers the working folder itself. Filing never changes the session's working directory: the agent runs in the folder you chose, or its worktree folder. Home/volume roots, ~/.stoa, shell terminals and existing-worktree attaches are not auto-registered; sessions without a project appear under Unfiled sessions. Removing a project removes only its grouping.",
  },
  {
    icon: CalendarClock,
    title: "Tasks",
    blurb:
      "Schedules and run history are stored durably on the server, and Run now fires a task by hand. A task has two targets: send a prompt into an existing session, or start a new agent session in a project. Run once at a date and time, every N minutes (5 minutes to 30 days), daily, or weekly at a time of day in a chosen IANA timezone (defaults to this browser's, so daylight-saving shifts are handled). Missed runs skip or catch up once (the latest missed run, under 15 minutes old); a run never queues behind an active one — it skips as overlap. The Stoa server must be running for tasks to fire. Enabling a task never bypasses approval, and Delivered means the prompt was accepted, not that the agent finished.",
  },
  {
    icon: Search,
    title: "Search",
    blurb:
      "Search (or Cmd/Ctrl+K) opens the quick switcher for sessions and bounded code search. The Search destination adds file-name, session, project, and task tabs. Content search uses bundled ripgrep inside an approved root, with literal or regex matching and bounded results. Open a match to preview it and jump to that line in Files; binary and unreadable files are reported honestly.",
  },
  {
    icon: FolderOpen,
    title: "Files",
    blurb:
      "Browse the folder tree lazily and view or edit text files, either as a destination tab or in a pane's Files drawer. File access is contained to approved project, session, and worktree roots with real-path checks that block symlink escapes. Dependency, VCS, and virtualenv folders stay out of tree walks, while dotfiles and build output remain visible. Binary and oversized files are identified rather than displayed as garbled text.",
  },
  {
    icon: GitBranch,
    title: "Git",
    blurb:
      "Focused Git follows the session in the focused pane. Changes and History cover staged, unstaged and untracked files, per-file diffs, stage/unstage, commit, branch creation, push, and useful history. Discarding a file's edits asks first. Every operation is anchored to the session's own checkout or linked worktree, so another checkout's changes never leak into its status or diffs.",
  },
];

const WORKTREES: Item[] = [
  {
    icon: GitFork,
    title: "Create or attach a worktree",
    blurb:
      "In Sessions → New session for a Git repository, turn on Use a git worktree: create a Stoa-owned branch/worktree or attach an existing registered linked worktree from the same repository. The session starts in that worktree, never silently in the source checkout. Attached external worktrees remain unowned and cannot be removed by Stoa.",
  },
  {
    icon: FolderGit2,
    title: "Inspect a worktree",
    blurb:
      "Worktree rows in Sessions and Git show the branch, a dirty badge for uncommitted changes, ahead/behind counts (↑/↓), and whether a live session is using it (with its name) or it is an orphan. Open the session's tab to read its terminal, or use Git's Changes and History tabs and file diffs to check and commit its work.",
  },
  {
    icon: ShieldCheck,
    title: "Safe worktree removal",
    blurb:
      "Removal is available only for Stoa-owned worktrees with no session using them, and requires typing the exact path to confirm. Stoa refuses dirty, untracked, ignored, nested-repository, unmerged, locked, junction/symlink-escaped, or otherwise uncertain content. Removal uses Git's non-forced worktree removal and never deletes a source checkout or arbitrary folder.",
  },
];

const PANES_AND_NAVIGATION: Item[] = [
  {
    icon: LayoutGrid,
    title: "Persistent tabs",
    blurb:
      "Every session and view lives in a tab inside a pane, and a pane always keeps at least one tab (the last tab has no close button). Open tabs, the active tab per pane and the pane layout are saved in this browser and restored on reload. Hidden tabs stay mounted, so terminals keep running and views keep their state. Opening a view that already has a tab in that pane focuses it instead of adding a duplicate.",
  },
  {
    icon: Split,
    title: "1, 2 or 4-pane splits",
    blurb:
      "On desktop, Split right on the pane bar and Split down in the pane's More (…) menu build 1-, 2- or 4-pane layouts (and nested mixes), capped at 4 panes — split buttons disable once you reach four. Drag the dividers to resize (each pane keeps a sensible minimum width), and Close pane in More merges back toward one. Click a pane to focus it: Files, Git and view toggles act on the focused pane. Phones render a single focused pane with splits disabled.",
  },
  {
    icon: Columns3,
    title: "Switching & closing tabs",
    blurb:
      "Click a tab to switch, or press Cmd/Ctrl+Shift+Left/Right when focus is outside a text field and terminal. Closing a tab removes it from the pane without deleting the session itself — the session stays listed in Sessions until you stop or delete it.",
  },
  {
    icon: PanelLeft,
    title: "Collapsible sidebar",
    blurb:
      "The desktop sidebar holds the six destinations above the project-grouped session list. Its collapse button (or Cmd/Ctrl+B outside the terminal, where tmux's own prefix still works) folds it into a narrow icon rail with Expand, destination icons, per-session status dots (hover names the session and flags needs-you or failed) and settings at the bottom; keyboard focus moves between Collapse and Expand. Drag the sidebar's edge to resize it — the width is remembered on that device.",
  },
  {
    icon: Menu,
    title: "Mobile drawer",
    blurb:
      "On a phone, tap the menu button in the top-left bar or swipe right from the left screen edge to slide in the sidebar drawer. Close it with its close button, a swipe left on the drawer itself, a tap on the dimmed backdrop, or by choosing a destination — picking one closes the drawer for you. The session-name button in the top bar opens a session picker for jumping between sessions.",
  },
];

const TERMINAL_BASICS: Item[] = [
  {
    icon: Copy,
    title: "Copy on desktop",
    blurb:
      "Highlight text and press Cmd+C (Mac) or Ctrl+C — Ctrl+C copies only when there is a selection, otherwise it still interrupts the running program — and Cmd/Ctrl+A selects all. Full-screen terminal apps capture mouse drags, so click Select text to copy on the tab bar to enter a selection mode, then Copy copies to the clipboard and Add selection to agent inserts the text into the agent's prompt without pressing Enter.",
  },
  {
    icon: ClipboardPaste,
    title: "Paste cleanly",
    blurb:
      "Paste with Ctrl/Cmd+V or the tab bar's More (…) → Paste from clipboard. Multi-line text goes in as one bracketed paste rather than executing line by line, and a clipboard image uploads and inserts its file path. If the browser won't hand over clipboard contents directly, Stoa opens a Paste text box where you can paste manually.",
  },
  {
    icon: Hand,
    title: "Phone copy, paste & touch",
    blurb:
      "Turn on Select mode from the phone terminal toolbar to highlight scrollback (even inside full-screen apps), then tap Copy or Attach. Paste pulls from the clipboard, or opens a box you long-press to paste into when clipboard access is limited. Outside Select mode: long-press until the haptic pulse, then drag to move the cursor; double-tap for Tab completion; pinch to resize the font. Gestures pause during Select mode so text selection works normally.",
  },
  {
    icon: Smartphone,
    title: "Mobile IME & Compose",
    blurb:
      "Stoa turns off soft-keyboard auto-capitalization, autocorrect and spellcheck on the terminal input and normalizes mobile Enter to a carriage return, so typing git status isn't silently rewritten to Git status and Enter submits reliably. Multi-line input-method commits land through bracketed paste. For long prompts or careful editing, tap the Compose (pen) button on the top bar to write in a roomy full-screen editor that sends straight to the session.",
  },
];

function Group({ title, items }: { title: string; items: Item[] }) {
  return (
    <section className="space-y-2">
      <h3 className="text-foreground text-sm font-semibold">{title}</h3>
      <ul className="space-y-2">
        {items.map(({ icon: Icon, title: t, blurb }) => (
          <li key={t} className="flex items-start gap-2.5">
            <Icon
              className="text-muted-foreground mt-0.5 h-4 w-4 flex-shrink-0"
              aria-hidden="true"
            />
            <span className="text-sm leading-snug">
              <span className="font-medium">{t}</span>
              <span className="text-muted-foreground"> — {blurb}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Guide — a plain-English tour of Stoa's six navigation destinations (Sessions,
 * Projects, Tasks, Search, Files, Git) and the everyday controls around them:
 * persistent tabs and pane splits, terminal copy/paste and mobile input, and the
 * sidebar/drawer. Worktrees are explained as part of Sessions and Git.
 */
export function StoaGuide({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden sm:max-w-lg">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="flex items-center gap-2">
            <Compass className="h-5 w-5" /> What Stoa can do
          </DialogTitle>
          <DialogDescription>
            A tour of the six destinations and core controls. Panels such as
            Tasks have their own <span className="font-medium">?</span> button
            for details, and the keyboard shortcuts dialog lists every chord.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5 overflow-y-auto py-3">
          <Group title="The six destinations" items={DESTINATIONS} />
          <Group
            title="Worktrees — inside Sessions & Git, not a separate destination"
            items={WORKTREES}
          />
          <Group
            title="Persistent tabs, splits & getting around"
            items={PANES_AND_NAVIGATION}
          />
          <Group
            title="Terminal copy/paste & mobile input"
            items={TERMINAL_BASICS}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
