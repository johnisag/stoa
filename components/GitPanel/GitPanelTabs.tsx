"use client";

import { cn } from "@/lib/utils";

export type GitTab = "changes" | "history";

interface GitPanelTabsProps {
  activeTab: GitTab;
  onTabChange: (tab: GitTab) => void;
  changesCount?: number;
}

export function GitPanelTabs({
  activeTab,
  onTabChange,
  changesCount,
}: GitPanelTabsProps) {
  return (
    <div className="border-border/50 flex shrink-0 border-b">
      <button
        type="button"
        aria-pressed={activeTab === "changes"}
        onClick={() => onTabChange("changes")}
        className={cn(
          "flex flex-1 items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium transition-colors",
          activeTab === "changes"
            ? "text-foreground border-primary border-b-2"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        Changes
        {typeof changesCount === "number" && changesCount > 0 && (
          <span className="bg-muted rounded-full px-1.5 py-0.5 text-xs">
            {changesCount}
          </span>
        )}
      </button>
      <button
        type="button"
        aria-pressed={activeTab === "history"}
        onClick={() => onTabChange("history")}
        className={cn(
          "flex-1 px-4 py-2 text-sm font-medium transition-colors",
          activeTab === "history"
            ? "text-foreground border-primary border-b-2"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        History
      </button>
    </div>
  );
}
