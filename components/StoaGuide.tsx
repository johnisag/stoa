"use client";

import {
  Smartphone,
  Columns3,
  Mic,
  Search,
  FolderOpen,
  GitBranch,
  GitFork,
  Server,
  Network,
  Workflow,
  Rocket,
  Bot,
  Inbox,
  GitMerge,
  Sparkles,
  ShieldCheck,
  Compass,
  Navigation,
  Brain,
  HeartPulse,
  ScanSearch,
  TriangleAlert,
  BrainCircuit,
  NotebookPen,
  MessagesSquare,
  CalendarClock,
  LayoutGrid,
  Gauge,
  TerminalSquare,
  Split,
  LineChart,
  WifiOff,
  MousePointerClick,
  Hand,
  Command,
  FolderGit2,
  Layers,
  Wand2,
  BellOff,
  Settings2,
  ListCollapse,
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

// The cockpit — what you drive by hand.
const COCKPIT: Item[] = [
  {
    icon: Smartphone,
    title: "Mobile-first",
    blurb:
      "Full control from your phone — not a stripped-down responsive view; the More button in the top bar holds Files, Git, Workers, previous and next session, and Go to every fleet view. Install it and the home-screen icon shows a badge with how many agents need you.",
  },
  {
    icon: Columns3,
    title: "Multi-pane",
    blurb: "Run up to four agent sessions side by side.",
  },
  {
    icon: Mic,
    title: "Voice-to-text",
    blurb: "Dictate prompts to a session hands-free.",
  },
  {
    icon: WifiOff,
    title: "Offline queue",
    blurb:
      "Queue a prompt to a session even with no signal — it's stashed on-device and replayed the moment you reconnect, de-duplicated on replay so a flaky reconnect doesn't double-send. Phones drop connections; your send doesn't get lost.",
  },
  {
    icon: Command,
    title: "Quick Switcher",
    blurb:
      "One keystroke to anywhere (Cmd/Ctrl+K, or the Search row at the top of the sidebar; on a phone, the search item atop the session menu): fuzzy-jump to any session (each shown with its live status), run a command — new session, any view, theme, worktrees, sharing — or flip to the Code Search and Output tabs.",
  },
  {
    icon: Settings2,
    title: "Settings & tools",
    blurb:
      "One menu at the bottom of the sidebar holds every destination: the fleet views, notes, commands, sharing, notifications, theme, shortcuts, worktrees and your spend. Everything in it is also a Cmd/Ctrl+K command. The strip above the terminal that lists sessions shows only while a session needs you. Hover or Tab to a session row to show Stop, Rename and More; on a phone, tap the row's More. The … beside New session holds New project, Open project, Clone from GitHub and Kill all sessions. More also lists the row's notices (a triangle on the row marks a warning) and opens its pull request.",
  },
  {
    icon: Bot,
    title: "Agent updates",
    blurb:
      "Settings & tools > Agents lists each installed agent CLI with its version. Update runs the CLI's own updater, then starts the new version once to prove it works. Nothing updates by itself.",
  },
  {
    icon: ListCollapse,
    title: "Sidebar idle cap",
    blurb:
      "Each project lists at most five idle or stopped sessions; running, needs-you and failed sessions, and the one you are viewing, always show. Show N more lists the rest; the cap is off while you multi-select.",
  },
  {
    icon: Search,
    title: "Code search",
    blurb: "Fast, syntax-highlighted codebase search (Cmd/Ctrl+K).",
  },
  {
    icon: ScanSearch,
    title: "Output search",
    blurb:
      "Search what your Claude agents actually said across every session — find the one that hit a TypeError (Cmd/Ctrl+K → Output). Claude transcripts today.",
  },
  {
    icon: FolderOpen,
    title: "File picker",
    blurb: "Browse and attach files, with direct upload from mobile.",
  },
  {
    icon: GitBranch,
    title: "Git built in",
    blurb: "Status, diffs, commits, PRs, and GitHub clone — from the UI.",
  },
  {
    icon: GitFork,
    title: "Git worktrees",
    blurb: "Isolated branches with automatic setup per session.",
  },
  {
    icon: FolderGit2,
    title: "Multi-repo workspace",
    blurb:
      "Point a new session at a folder of repos (not itself a repo) and pick the ones to work on — each gets its own worktree as a subfolder of one workspace the agent runs in, all on the same feature branch (one branch/PR per repo). Deleting the session cleans its worktrees up too — commit or push anything you want to keep first.",
  },
  {
    icon: TriangleAlert,
    title: "Conflict warning",
    blurb:
      "Flags when two sessions share a working directory and could clobber each other's edits — isolate one in a worktree.",
  },
  {
    icon: Server,
    title: "Dev servers",
    blurb: "Start and stop Node.js and Docker servers per project.",
  },
  {
    icon: Network,
    title: "Session orchestration",
    blurb:
      "Coordinate conductor/worker agents over MCP SDK v2. Fleet authority stays in the authenticated admin control plane: agents may use explicitly issued, narrowly scoped capabilities for bounded reads or exact one-shot lifecycle actions, or queue an operator request, but they cannot mint approval or merge authority.",
  },
  {
    icon: BrainCircuit,
    title: "Shared agent memory",
    blurb:
      "A fleet-wide key→value scratchpad agents read/write over MCP (and a plain /api/memory route) — to share interface contracts and gotchas across worktrees.",
  },
  {
    icon: NotebookPen,
    title: "Notes",
    blurb:
      "A shared markdown knowledge base — handoffs, contracts, gotchas — that you edit in a dialog and your agents read/write over MCP (the same /api/notes endpoint).",
  },
  {
    icon: MessagesSquare,
    title: "Inter-agent channels",
    blurb:
      'Direct 1:1 messaging between agent sessions over MCP — a sibling worker can say "the column is named X". Pull by default; opt-in to push a message into the recipient\'s terminal at its next turn boundary.',
  },
  {
    icon: CalendarClock,
    title: "Scheduled tasks",
    blurb:
      "Tasks run work for you on a schedule — a prompt into a session, a My Stoa turn, a new agent session in a project, or a saved workflow: once, every N minutes, daily, or weekly at a time of day in a timezone you choose. Every run is kept in the task's run history; a run missed while Stoa was down is skipped, or caught up once if the task says so; and enabling a task never bypasses action approval. The Stoa server must be running for tasks to fire. Tasks are also created over MCP (and the /api/schedules route); one created by My Stoa or an advanced MCP action request always starts paused.",
  },
  {
    icon: Split,
    title: "Fork conversation",
    blurb:
      "Branch any agent's session into a new one. Claude forks natively (the full branched conversation); every other agent forks by seeding a fresh session with the parent's recent scrollback.",
  },
  {
    icon: Layers,
    title: "Best of N",
    blurb:
      "Fan one task out to 2–3 Claude agents in parallel, each in its own worktree; when they finish, compare each candidate's diff and pick the winner — the losing sessions and worktrees are cleaned up (commit or push anything you want to keep from a losing branch first). Launched from My Stoa.",
  },
  {
    icon: Hand,
    title: "Touch gestures",
    blurb:
      "On a phone: long-press until the haptic pulse, then drag to move the cursor (arrow keys under the hood); double-tap for Tab completion; pinch to resize the font; pull down from the top of the session list to refresh it. Subtle haptic taps confirm send/stop/copy. Plain scrolling and select mode are untouched.",
  },
  {
    icon: MousePointerClick,
    title: "Jump to error",
    blurb:
      "file:line references in terminal output (lib/foo.ts:12, bar.tsx(3,7)) are clickable — opening the file at that line in the Files view. On mobile a tap inserts the reference into the agent's prompt instead.",
  },
  {
    icon: TerminalSquare,
    title: "Commands",
    blurb:
      "Author a slash command in the UI — Stoa writes it to the agent's native command dir (~/.claude/commands/) so it becomes a real /name its terminal autocompletes. Claude today; more providers as their conventions are wired.",
  },
  {
    icon: Wand2,
    title: "My Stoa",
    blurb:
      "A persistent assistant grounded in your fleet's live state — ask what the fleet did today, which sessions are stuck on you, what your sessions cost — and attach a project, session, run, workflow, spec file, note, or memory as context. Conversations are saved. It can also act (start a session, create a dispatch task, launch a Best-of-N run, save or generate a workflow, start a saved workflow, manage a scheduled task, open a view): every action is proposed as a card and nothing runs until you Confirm.",
  },
  {
    icon: LayoutGrid,
    title: "Live Wall",
    blurb:
      "A read-only grid of every agent's live terminal — the control-plane view — streamed over the same WebSockets the panes use (open it from Settings & tools, ⌘K, ⌘⇧M, or More > Go to on a phone). Needs the native pty backend.",
  },
  {
    icon: Gauge,
    title: "Agent Monitor",
    blurb:
      'An "htop for your AI agents" — one row per session with status, model, context-window %, token usage, cost, each session\'s child-process + MCP-server fan-out (hover the "proc" cell for MCP server names), and the listening ports its agents opened (the "port" label turns amber + ⚠ when one is an untracked orphan; hover for the numbers), sorted so whoever needs you is on top. Opens as its own tab (Settings & tools, ⌘K, or More > Go to on a phone). A scriptable JSON snapshot of the whole fleet is at GET /api/monitor?format=json.',
  },
  {
    icon: LineChart,
    title: "Spend history",
    blurb:
      "Estimated token spend, now persisted per day — a durable per-day curve on Insight's Cost tab that survives a session being deleted or its transcript scrolling off (the live estimate can't). Accrues while Stoa is open in a browser, or unattended with STOA_AUTO_COST_SAMPLE=1.",
  },
  {
    icon: BellOff,
    title: "Quiet hours & mute",
    blurb:
      "Tame push fatigue: set quiet hours (a nightly do-not-disturb window that silences closed-tab pushes) and mute a noisy session from its row's More menu. Both apply PER-DEVICE to lock-screen/closed-tab pushes only — an open tab still highlights, so a muted session that needs you is never hidden while you're watching. A session's newer notification replaces its older one instead of stacking.",
  },
  {
    icon: Workflow,
    title: "Workflows",
    blurb:
      "Declarative agent-pipeline DAGs with Build and Runs tabs. Build a step graph on the canvas — agent, model, task, dependencies, exit criteria — or let a designer agent draft one from your Markdown specs (generating never runs anything). Start runs one saved revision after a review: each step spawns a worker in its own worktree, independent steps run in parallel, a failed step skips its dependents, and Runs keeps every run with per-step evidence.",
  },
];

// The autonomous fleet — what runs itself. Each is opt-in per repo.
const FLEET: Item[] = [
  {
    icon: Network,
    title: "Fleet Management",
    blurb:
      "Give Stoa a goal: an isolated planner builds a reviewable task graph, allocates installed agent CLIs, then the durable scheduler launches approved work in safe waves.",
  },
  {
    icon: Rocket,
    title: "Dispatch",
    blurb:
      "Turns a GitHub issue into a worker in an isolated worktree, opens a PR, and drives the whole ceremony.",
  },
  {
    icon: Bot,
    title: "3-critic review gate",
    blurb:
      "Three independent agents review each PR on a distinct lens; a fixer addresses what they flag.",
  },
  {
    icon: Inbox,
    title: "Verdict Inbox",
    blurb:
      "One fleet-wide review queue with live per-lens findings and merge / retry / dismiss in place.",
  },
  {
    icon: GitMerge,
    title: "Merge Train",
    blurb:
      "A ready-but-conflicting PR rebases, resolves, and re-pushes itself instead of paging you.",
  },
  {
    icon: Sparkles,
    title: "Conflict-aware decomposition",
    blurb:
      "Splits a spec into tasks that own disjoint files, so agents run in parallel without colliding.",
  },
  {
    icon: ShieldCheck,
    title: "Verification harness",
    blurb:
      "Runs your typecheck/test/build in each worktree and gates the merge on real evidence.",
  },
  {
    icon: Navigation,
    title: "Auto-steer",
    blurb:
      "Resumes after a rate-limit (with a daily cap + a skip for sessions still working), answers routine prompts, escalates risky ones, and can page you when a session is stuck in an error loop — enabled with server flags.",
  },
  {
    icon: HeartPulse,
    title: "Self-healing watchdog",
    blurb:
      "Keeps an unattended fleet alive: reaps a hung worker that would pin a concurrency slot forever, and pages you when a session wedges (spinner never settles) — enabled with server flags.",
  },
  {
    icon: Brain,
    title: "Fleet memory",
    blurb:
      "Remembers every blocking review finding and warns the next agent, so the fleet stops repeating mistakes.",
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
 * Guide — a plain-English tour of what Stoa can do, one short sentence per
 * capability, grouped into the hands-on cockpit and the autonomous fleet. The
 * in-app home for "what is all this?" — deeper config-by-config help lives behind
 * the `?` inside each feature's own panel (Dispatch, Workflows, …).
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
            A quick tour of every feature. Each special panel has its own{" "}
            <span className="font-medium">?</span> for the details.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5 overflow-y-auto py-3">
          <Group title="The cockpit — you drive" items={COCKPIT} />
          <Group
            title="The autonomous fleet — it runs itself (opt-in)"
            items={FLEET}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
