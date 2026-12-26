"use client";

import { useState } from "react";
import { GitCommit, Send, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { commitGit, pushGitBranch } from "@/data/git/actions";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

interface CommitFormProps {
  workingDirectory: string;
  stagedCount: number;
  branch: string;
  onCommit?: () => void;
}

export function CommitForm({
  workingDirectory,
  stagedCount,
  onCommit,
}: CommitFormProps) {
  const [message, setMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canCommit = stagedCount > 0 && message.trim().length > 0;
  const busy = committing || pushing;

  const handleCommit = async (): Promise<boolean> => {
    if (!canCommit || busy) return false;

    setError(null);
    setCommitting(true);

    try {
      await commitGit(workingDirectory, message.trim());

      setMessage("");
      toast.success("Committed successfully!");
      onCommit?.();
      return true;
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : "Failed to commit";
      setError(msg);
      return false;
    } finally {
      setCommitting(false);
    }
  };

  const handlePush = async () => {
    if (pushing) return;
    setError(null);
    setPushing(true);

    try {
      const data = await pushGitBranch(workingDirectory);
      toast.success(
        data.pushed
          ? "Pushed successfully!"
          : data.message || "Already up to date"
      );
      onCommit?.();
    } catch (err) {
      // Surface push failures via toast as well as inline state: after a
      // successful Commit & Push the staged list clears and unmounts this form.
      const msg =
        err instanceof Error && err.message ? err.message : "Push failed";
      toast.error(msg);
      setError(msg);
    } finally {
      setPushing(false);
    }
  };

  const handleCommitAndPush = async () => {
    const commitSucceeded = await handleCommit();
    if (commitSucceeded) {
      await handlePush();
    }
  };

  // Only show commit form when there are staged files
  if (stagedCount === 0) {
    return null;
  }

  return (
    <div className="border-border/50 bg-muted/20 shrink-0 space-y-3 border-t p-3">
      {/* Commit message input */}
      <div className="space-y-1.5">
        <label
          htmlFor={`git-commit-message-${workingDirectory}`}
          className="text-muted-foreground flex items-center gap-1 text-xs"
        >
          <GitCommit className="h-3 w-3" />
          Commit message
        </label>
        <textarea
          id={`git-commit-message-${workingDirectory}`}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Describe your changes..."
          rows={3}
          className={cn(
            "w-full resize-none rounded-md px-3 py-2 text-sm",
            "bg-muted/50 border-border/50 border",
            "focus:ring-primary/50 focus:ring-2 focus:outline-none",
            "placeholder:text-muted-foreground/50"
          )}
        />
      </div>

      {/* Error message */}
      {error && (
        <p role="alert" className="px-1 text-xs text-red-500">
          {error}
        </p>
      )}

      {/* Buttons */}
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          size="default"
          onClick={handleCommit}
          disabled={!canCommit || busy}
          className="min-h-[44px] flex-1"
        >
          {committing ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" />
          ) : (
            <GitCommit className="mr-1 h-4 w-4" />
          )}
          Commit
        </Button>

        <Button
          type="button"
          variant="default"
          size="default"
          onClick={handleCommitAndPush}
          disabled={!canCommit || busy}
          className="min-h-[44px] flex-1"
        >
          {pushing ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" />
          ) : (
            <Send className="mr-1 h-4 w-4" />
          )}
          Commit & Push
        </Button>
      </div>
    </div>
  );
}
