"use client";

import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
  WifiOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { AssistantConversation } from "@/lib/assistant/contract";
import {
  useArchiveAssistantConversation,
  useAssistantConversations,
  usePatchAssistantConversation,
  usePurgeAssistantConversation,
} from "@/data/assistant/queries";
import { clearDraft, hasDraft } from "./drafts";
import { conversationDetail, groupConversationsByRecency } from "./grouping";

const DEBOUNCE_MS = 300;

/** The 32px one-line conversation row (session-row pattern): title, one quiet
 * detail, actions on hover/focus. 44px tall on phones. */
const ROW =
  "text-foreground hover:bg-accent/60 focus-visible:bg-accent/60 group relative flex h-11 w-full items-center gap-2 rounded-md pl-2 pr-12 text-left text-sm outline-none transition-colors md:h-8 md:pr-2";

/**
 * The conversation list column: New conversation (primary), the bounded server
 * search, recency groups, and per-row rename / archive / permanent delete.
 * Loading, empty, error-with-retry and offline are distinct states (UI-008).
 */
export function ConversationList({
  selectedId,
  onSelect,
  onNewConversation,
  draftVersion,
}: {
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewConversation: () => void;
  /** Bumped whenever a draft is saved/cleared so row markers re-check. */
  draftVersion: number;
}) {
  const [rawSearch, setRawSearch] = useState("");
  const [search, setSearch] = useState("");
  const offline =
    typeof navigator !== "undefined" && navigator.onLine === false;

  useEffect(() => {
    const t = setTimeout(() => setSearch(rawSearch.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [rawSearch]);

  const list = useAssistantConversations(search || undefined);
  const archive = useArchiveAssistantConversation();
  const purge = usePurgeAssistantConversation();
  const patch = usePatchAssistantConversation();

  const [renaming, setRenaming] = useState<AssistantConversation | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [purging, setPurging] = useState<AssistantConversation | null>(null);

  const listRef = useRef<HTMLDivElement>(null);

  function commitRename() {
    const c = renaming;
    if (!c) return;
    const title = renameValue.trim();
    if (title && title !== c.title) {
      patch.mutate(
        { id: c.id, revision: c.revision, title },
        {
          // A refused rename (a stale revision) is said aloud; the row keeps
          // its title.
          onError: (err) =>
            toast.error(err instanceof Error ? err.message : "Rename failed"),
        }
      );
    }
    setRenaming(null);
  }

  // Roving arrow-key navigation across the rows (UI-004).
  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>(
        "button[data-conversation-row]"
      ) ?? []
    );
    if (rows.length === 0) return;
    e.preventDefault();
    const idx = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "ArrowDown"
        ? (rows[Math.min(idx + 1, rows.length - 1)] ?? rows[0])
        : (rows[Math.max(idx - 1, 0)] ?? rows[0]);
    next?.focus();
  }

  const groups = groupConversationsByRecency(list.data ?? []);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 w-full flex-col",
        // A 240px sidebar column on desktop; the phone shows this full width.
        "border-r md:w-60 md:shrink-0",
        "border-border"
      )}
    >
      <div className="space-y-2 p-2">
        <Button
          onClick={onNewConversation}
          className="h-11 w-full justify-start gap-2 md:h-8"
        >
          <MessageSquarePlus className="h-4 w-4" />
          New conversation
        </Button>
        <div className="relative">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2" />
          <Input
            value={rawSearch}
            onChange={(e) => setRawSearch(e.target.value)}
            placeholder="Search conversations"
            aria-label="Search conversations"
            className="h-8 pl-8 text-sm"
          />
        </div>
        {offline && (
          <p className="text-muted-foreground flex items-center gap-1.5 px-1 text-xs">
            <WifiOff className="h-3.5 w-3.5" />
            Offline — unsent text is kept as a local draft.
          </p>
        )}
      </div>

      <div
        ref={listRef}
        role="list"
        aria-label="Conversations"
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2"
      >
        {list.isLoading ? (
          <div className="space-y-1 px-0.5" aria-label="Loading conversations">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={i}
                className="bg-muted/60 h-8 animate-pulse rounded-md"
                aria-hidden="true"
              />
            ))}
            <p className="sr-only">Loading conversations…</p>
          </div>
        ) : list.isError ? (
          <div role="alert" className="space-y-2 px-2 py-3 text-sm">
            <p className="text-destructive">
              Could not load conversations
              {list.error instanceof Error ? `: ${list.error.message}` : "."}
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => list.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : groups.length === 0 ? (
          <p className="text-muted-foreground px-2 py-3 text-sm">
            {search
              ? "No conversations match that search."
              : "No conversations yet — start one above."}
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.label}>
              <div className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-medium tracking-wide uppercase">
                {group.label}
              </div>
              {group.conversations.map((c) => {
                const detail = conversationDetail(
                  c,
                  hasDraft(c.id),
                  Date.now()
                );
                const selected = c.id === selectedId;
                return (
                  <div key={c.id} className="group/row relative">
                    <button
                      type="button"
                      role="listitem"
                      data-conversation-row=""
                      aria-current={selected ? "true" : undefined}
                      onClick={() => onSelect(c.id)}
                      className={cn(ROW, selected && "bg-accent/70")}
                    >
                      <span
                        data-conversation-title=""
                        className="min-w-0 flex-1 truncate font-medium"
                      >
                        {c.title}
                      </span>
                      {detail ? (
                        <span
                          data-conversation-detail=""
                          className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums md:group-hover/row:opacity-0 md:group-has-[:focus-visible]/row:opacity-0 md:group-has-[[data-state=open]]:opacity-0"
                        >
                          {detail}
                        </span>
                      ) : null}
                    </button>
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`Actions for ${c.title}`}
                          className="text-muted-foreground hover:text-foreground absolute top-1/2 right-1 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-md outline-none md:h-6 md:w-6 md:opacity-0 md:group-hover/row:opacity-100 md:group-has-[:focus-visible]/row:opacity-100 md:focus-visible:opacity-100"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="w-48">
                        <DropdownMenuItem
                          onSelect={() => {
                            setRenaming(c);
                            setRenameValue(c.title);
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                          Rename
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() =>
                            archive.mutate(c.id, {
                              onError: (err) =>
                                toast.error(
                                  err instanceof Error
                                    ? err.message
                                    : "Archive failed"
                                ),
                            })
                          }
                          disabled={archive.isPending}
                        >
                          <Archive className="h-4 w-4" />
                          Archive
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={() => setPurging(c)}
                        >
                          <Trash2 className="h-4 w-4" />
                          Delete permanently…
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      {/* Rename — bounded title, optimistic-revision PATCH. */}
      <Dialog
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename conversation</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              }
            }}
            aria-label="Conversation title"
            maxLength={120}
            className="h-9 text-sm"
          />
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              className="h-9"
              onClick={() => setRenaming(null)}
            >
              Cancel
            </Button>
            <Button size="sm" className="h-9" onClick={commitRename}>
              {patch.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Permanent delete — confirmed, and it states what is KEPT. */}
      <Dialog
        open={purging !== null}
        onOpenChange={(open) => {
          if (!open) setPurging(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete “{purging?.title}” permanently?</DialogTitle>
            <DialogDescription>
              This deletes the conversation and its messages for good. Linked
              sessions and runs are kept.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              className="h-9"
              onClick={() => setPurging(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              className="h-9"
              disabled={purge.isPending}
              onClick={() => {
                if (!purging) return;
                purge.mutate(purging.id, {
                  onSuccess: () => {
                    // The conversation is gone for good; its unsent text
                    // must not linger as an orphan draft.
                    clearDraft(purging.id);
                    setPurging(null);
                  },
                });
              }}
            >
              {purge.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              Delete permanently
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
