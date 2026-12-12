"use client";

import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { DevServerStatus } from "@/lib/db";

interface ProjectServersRowProps {
  servers: readonly { status: DevServerStatus }[];
  /** The DevServerCards, rendered only while expanded. */
  children: ReactNode;
}

/**
 * A project's dev servers folded into one quiet "Servers (N)" row that expands
 * in place to the cards. Starts collapsed on every load (not persisted).
 */
export function ProjectServersRow({
  servers,
  children,
}: ProjectServersRowProps) {
  const [open, setOpen] = useState(false);

  if (servers.length === 0) return null;

  // One dot that says something: red when any server failed, else green when
  // one runs. Stopped and starting servers show no dot.
  const failed = servers.some((s) => s.status === "failed");
  const running = !failed && servers.some((s) => s.status === "running");

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-200",
            open && "rotate-90"
          )}
        />
        {`Servers (${servers.length})`}
        {failed && (
          <span
            aria-hidden="true"
            className="bg-status-error ml-auto h-1.5 w-1.5 rounded-full"
          />
        )}
        {running && (
          <span
            aria-hidden="true"
            className="bg-status-running ml-auto h-1.5 w-1.5 rounded-full"
          />
        )}
        <span className="sr-only">
          {failed ? ", a server failed" : running ? ", running" : ""}
        </span>
      </button>
      {open && <div className="space-y-1 py-1 pl-2">{children}</div>}
    </div>
  );
}
