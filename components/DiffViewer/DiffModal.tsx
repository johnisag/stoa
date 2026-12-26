"use client";

import { useMemo } from "react";
import { UnifiedDiff } from "./UnifiedDiff";
import { parseDiff, getDiffFileName } from "@/lib/diff-parser";

interface DiffViewProps {
  diff: string;
  fileName?: string;
}

/**
 * Inline single-file diff view (non-modal). For multi-file unified diffs use
 * `DiffFileList`, which splits per file before parsing.
 */
export function DiffView({ diff, fileName }: DiffViewProps) {
  const parsedDiff = useMemo(() => parseDiff(diff || ""), [diff]);

  if (!diff) {
    return (
      <div className="text-muted-foreground p-4 text-center">
        <p className="text-sm">No changes to display</p>
      </div>
    );
  }

  const displayName = fileName || getDiffFileName(parsedDiff);

  return (
    <UnifiedDiff diff={parsedDiff} fileName={displayName} expanded={true} />
  );
}
