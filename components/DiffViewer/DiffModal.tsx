"use client";

import { UnifiedDiff } from "./UnifiedDiff";
import { parseDiff, getDiffFileName } from "@/lib/diff-parser";

interface DiffViewProps {
  diff: string;
  fileName?: string;
}

/**
 * Inline diff view (non-modal)
 * For embedding in other components
 */
export function DiffView({ diff, fileName }: DiffViewProps) {
  const parsedDiff = parseDiff(diff);
  const displayName = fileName || getDiffFileName(parsedDiff);

  if (!diff) {
    return (
      <div className="text-muted-foreground p-4 text-center">
        <p className="text-sm">No changes to display</p>
      </div>
    );
  }

  return (
    <UnifiedDiff diff={parsedDiff} fileName={displayName} expanded={true} />
  );
}
