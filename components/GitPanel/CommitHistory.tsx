"use client";

import { useEffect, useState } from "react";
import { Loader2, History, ArrowLeft, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CommitItem } from "./CommitItem";
import { DiffView } from "@/components/DiffViewer/DiffModal";
import { useCommitHistory, useCommitFileDiff } from "@/data/git/queries";
import type { CommitFile } from "@/lib/git-history";

interface CommitHistoryProps {
  workingDirectory: string;
}

interface SelectedFileDiff {
  hash: string;
  file: CommitFile;
}

export function CommitHistory({ workingDirectory }: CommitHistoryProps) {
  const {
    data: commits,
    isLoading,
    isError,
    error,
  } = useCommitHistory(workingDirectory);
  const [selectedFile, setSelectedFile] = useState<SelectedFileDiff | null>(
    null
  );

  // Never carry a selected commit file from one checkout into another.
  useEffect(() => {
    setSelectedFile(null);
  }, [workingDirectory]);

  // Fetch diff when file is selected
  const {
    data: diff,
    isLoading: loadingDiff,
    error: diffError,
  } = useCommitFileDiff(
    workingDirectory,
    selectedFile?.hash ?? null,
    selectedFile?.file.path ?? null
  );

  const handleFileClick = (hash: string, file: CommitFile) => {
    setSelectedFile({ hash, file });
  };

  if (isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center py-8">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (isError || error) {
    return (
      <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center p-4">
        <History className="mb-2 h-8 w-8 opacity-50" />
        <p className="text-center text-sm">Failed to load commit history</p>
        <p role="alert" className="mt-1 text-center text-xs text-red-500">
          {error instanceof Error ? error.message : "Unknown git history error"}
        </p>
      </div>
    );
  }

  if (!commits?.length) {
    return (
      <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center p-4">
        <History className="mb-2 h-8 w-8 opacity-50" />
        <p className="text-sm">No commits yet</p>
      </div>
    );
  }

  // Full-screen/inline diff view when a commit file is selected
  if (selectedFile) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="bg-muted/30 flex items-center gap-2 p-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Back to commits"
            onClick={() => setSelectedFile(null)}
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">
              {selectedFile.file.path}
            </p>
            <p className="text-muted-foreground text-xs">
              {selectedFile.hash.slice(0, 7)}
            </p>
          </div>
        </div>
        <div className="flex-1 overflow-auto p-3">
          {loadingDiff ? (
            <div className="flex h-32 items-center justify-center">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : diffError ? (
            <div
              role="alert"
              className="flex items-center gap-2 p-3 text-sm text-red-500"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              {diffError instanceof Error
                ? diffError.message
                : "Failed to load commit file diff"}
            </div>
          ) : (
            <DiffView diff={diff || ""} fileName={selectedFile.file.path} />
          )}
        </div>
      </div>
    );
  }

  // Commit list (on this checkout's HEAD)
  return (
    <div className="flex-1 overflow-y-auto py-2 pr-1">
      {commits.map((commit, index) => (
        <CommitItem
          key={commit.hash}
          commit={commit}
          workingDir={workingDirectory}
          onFileClick={handleFileClick}
          isLast={index === commits.length - 1}
        />
      ))}
    </div>
  );
}
