import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { sessionKeys } from "@/data/sessions/keys";

interface KillAllConfirmProps {
  onCancel: () => void;
  onComplete: () => void;
}

export function KillAllConfirm({ onCancel, onComplete }: KillAllConfirmProps) {
  const queryClient = useQueryClient();
  const [killing, setKilling] = useState(false);

  const handleKillAll = async () => {
    setKilling(true);
    try {
      await fetch("/api/tmux/kill-all", { method: "POST" });
      await queryClient.invalidateQueries({ queryKey: sessionKeys.list() });
      onComplete();
    } catch (error) {
      console.error("Failed to kill sessions:", error);
    } finally {
      setKilling(false);
    }
  };

  return (
    <div className="border-destructive/30 bg-destructive/10 mx-4 mb-3 rounded-lg border p-3">
      <p className="text-destructive mb-2 text-sm">Kill all tmux sessions?</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="destructive"
          onClick={handleKillAll}
          disabled={killing}
        >
          {killing ? "Killing..." : "Yes, kill all"}
        </Button>
        {/* autoFocus: the menu that asked for this returns focus to its trigger,
            several Tab stops away; the safe choice takes focus instead. */}
        <Button
          size="sm"
          variant="ghost"
          onClick={onCancel}
          disabled={killing}
          autoFocus
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
