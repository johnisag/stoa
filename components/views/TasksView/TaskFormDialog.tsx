"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import type { AgentType } from "@/lib/providers";
import { getModelOptions } from "@/lib/model-catalog";
import type { Session } from "@/lib/db/types";
import type { ProjectWithRepositories } from "@/lib/projects";
import type { AssistantConversation } from "@/lib/assistant/contract";
import type { SavedWorkflowWithSource } from "@/data/saved-workflows/queries";
import {
  ScheduleApiError,
  useCreateSchedule,
  useUpdateSchedule,
} from "@/data/schedules/queries";
import {
  ACTION_KIND_LABELS,
  MISSED_POLICY_LABELS,
  MISSED_POLICY_NOTES,
  OVERLAP_NOTE,
  SCHEDULE_KIND_LABELS,
  WEEKDAY_LABELS,
  buildWriteBody,
  emptyTaskForm,
  formFromSchedule,
  isTaskFormValid,
  validateTaskForm,
  type ScheduleKind,
  type TaskFormErrors,
  type TaskFormState,
} from "@/lib/schedule-form";
import type {
  ScheduleDefinition,
  ScheduleActionKind,
  ScheduleMissedPolicy,
} from "@/lib/schedule-contract";

export interface TaskFormDialogProps {
  open: boolean;
  mode: "create" | "edit";
  /** The definition being edited (mode "edit"). */
  schedule: ScheduleDefinition | null;
  sessions: Session[];
  projects: ProjectWithRepositories[];
  conversations: AssistantConversation[];
  workflows: SavedWorkflowWithSource[];
  onClose: () => void;
  onSaved: (schedule: ScheduleDefinition) => void;
}

function FieldError({
  errors,
  field,
  show,
}: {
  errors: TaskFormErrors;
  field: string;
  show: boolean;
}) {
  const message = show ? errors[field] : undefined;
  if (!message) return null;
  return (
    <p role="alert" className="text-destructive mt-0.5 text-xs">
      {message}
    </p>
  );
}

/**
 * New task / edit task (packet V3-10 §2). Editing shows that it creates a new
 * version; saving as enabled or paused is an explicit choice; overlap is
 * explained in one sentence instead of a second concurrency control.
 */
export function TaskFormDialog({
  open,
  mode,
  schedule,
  sessions,
  projects,
  conversations,
  workflows,
  onClose,
  onSaved,
}: TaskFormDialogProps) {
  const [form, setForm] = useState<TaskFormState>(() => emptyTaskForm());
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Field errors stay quiet until the first submit attempt — an untouched
  // form must not open as a wall of red.
  const [showErrors, setShowErrors] = useState(false);
  const create = useCreateSchedule();
  const update = useUpdateSchedule();

  // Fresh state per open — an edit re-reads the definition it was opened with.
  useEffect(() => {
    if (open) {
      setForm(
        mode === "edit" && schedule
          ? formFromSchedule(schedule)
          : emptyTaskForm()
      );
      setSubmitError(null);
      setShowErrors(false);
    }
  }, [open, mode, schedule]);

  // UI-009: no DialogTrigger here (controlled dialog), so Radix's default
  // close-focus would drop to <body> — capture what opened the dialog and
  // always return focus there.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }, [open]);
  // Repair pass: whichever path the dialog takes to close (Radix's focus
  // event, or a bare unmount), focus must land back on the opener.
  useEffect(() => {
    if (open) return;
    const el = returnFocusRef.current;
    if (!el) return;
    const repair = setTimeout(() => {
      const active = document.activeElement;
      const lost =
        active === document.body ||
        (active instanceof Element &&
          active.closest("[role='dialog']") !== null);
      if (lost && el.isConnected) el.focus();
      returnFocusRef.current = null;
    }, 0);
    return () => clearTimeout(repair);
  }, [open]);

  const errors: TaskFormErrors = open ? validateTaskForm(form, Date.now()) : {};
  const pending = create.isPending || update.isPending;

  function patch(next: Partial<TaskFormState>) {
    setForm((prev) => ({ ...prev, ...next }));
  }

  function pickWorkflow(id: string) {
    const wf = workflows.find((w) => w.id === id);
    patch({
      workflowId: id,
      workflowRevision: wf ? wf.revision : 1,
    });
  }

  function pickAgent(id: string) {
    // A model pinned to the previous agent's catalog never leaks across.
    patch({ agentType: id, model: "" });
  }

  function toggleWeekday(day: number) {
    patch({
      weeklyDays: form.weeklyDays.includes(day)
        ? form.weeklyDays.filter((d) => d !== day)
        : [...form.weeklyDays, day],
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setShowErrors(true);
    const { body, errors: buildErrors } = buildWriteBody(form, Date.now());
    if (!body || !isTaskFormValid(buildErrors)) return;
    if (mode === "create") {
      create.mutate(body, {
        onSuccess: (created) => {
          onSaved(created);
        },
        onError: (err) => setSubmitError(submitMessage(err)),
      });
    } else if (schedule) {
      update.mutate(
        { id: schedule.id, version: schedule.version, body },
        {
          onSuccess: (updated) => {
            onSaved(updated);
          },
          onError: (err) => setSubmitError(submitMessage(err)),
        }
      );
    }
  }

  const modelOptions = getModelOptions(form.agentType as AgentType);
  const legacy = Boolean(form.legacyRecurrence);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        // The built-in X is icon-sized on phones (under the 44px target
        // floor) — this dialog renders its own close control instead.
        showCloseButton={false}
        onCloseAutoFocus={(e) => {
          // Always take over: Radix would focus <body> (no trigger exists).
          e.preventDefault();
          const el = returnFocusRef.current;
          returnFocusRef.current = null;
          if (el?.isConnected) el.focus();
        }}
      >
        <DialogHeader>
          <div className="flex items-start justify-between gap-2">
            <DialogTitle>
              {mode === "create" ? "New task" : "Edit task"}
            </DialogTitle>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close dialog"
              onClick={onClose}
              className="-mt-1 -mr-2"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
          <DialogDescription>
            {mode === "edit"
              ? "Saving an edit creates a new version — past runs keep the version they ran with."
              : "A task fires a prompt, an assistant turn, a new session or a workflow on a schedule."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4 text-sm">
          {submitError ? (
            <p role="alert" className="text-destructive text-xs">
              {submitError}
            </p>
          ) : null}

          <div>
            <label htmlFor="task-name" className="mb-1 block font-medium">
              Name
            </label>
            <Input
              className="h-11 md:h-9"
              id="task-name"
              value={form.name}
              onChange={(e) => patch({ name: e.target.value })}
              maxLength={256}
              aria-invalid={(showErrors && !!errors.name) || undefined}
            />
            <FieldError errors={errors} field="name" show={showErrors} />
          </div>

          <div>
            <label htmlFor="task-kind" className="mb-1 block font-medium">
              What it does
            </label>
            <Select
              value={form.kind}
              onValueChange={(v) => patch({ kind: v as ScheduleActionKind })}
              aria-label="What it does"
            >
              <SelectTrigger id="task-kind" className="h-11 w-full md:h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(
                  Object.entries(ACTION_KIND_LABELS) as [
                    ScheduleActionKind,
                    string,
                  ][]
                ).map(([value, label]) => (
                  <SelectItem
                    key={value}
                    className="min-h-11 md:min-h-7"
                    value={value}
                  >
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {form.kind === "send_prompt" ? (
            <div>
              <label htmlFor="task-session" className="mb-1 block font-medium">
                Session
              </label>
              <Select
                value={form.sessionId}
                onValueChange={(v) => patch({ sessionId: v })}
                aria-label="Session"
              >
                <SelectTrigger id="task-session" className="h-11 w-full md:h-9">
                  <SelectValue placeholder="Pick a session" />
                </SelectTrigger>
                <SelectContent>
                  {sessions.map((s) => (
                    <SelectItem
                      key={s.id}
                      className="min-h-11 md:min-h-7"
                      value={s.id}
                    >
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError errors={errors} field="sessionId" show={showErrors} />
            </div>
          ) : null}

          {form.kind === "assistant_turn" ? (
            <div>
              <label
                htmlFor="task-conversation"
                className="mb-1 block font-medium"
              >
                Conversation
              </label>
              <Select
                value={form.conversationId}
                onValueChange={(v) => patch({ conversationId: v })}
                aria-label="Conversation"
              >
                <SelectTrigger
                  id="task-conversation"
                  className="h-11 w-full md:h-9"
                >
                  <SelectValue placeholder="Pick a conversation" />
                </SelectTrigger>
                <SelectContent>
                  {conversations.map((c) => (
                    <SelectItem
                      key={c.id}
                      className="min-h-11 md:min-h-7"
                      value={c.id}
                    >
                      {c.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError
                errors={errors}
                field="conversationId"
                show={showErrors}
              />
            </div>
          ) : null}

          {form.kind === "create_session" ? (
            <div className="flex flex-col gap-3">
              <div>
                <label
                  htmlFor="task-project"
                  className="mb-1 block font-medium"
                >
                  Project
                </label>
                <Select
                  value={form.projectId}
                  onValueChange={(v) => patch({ projectId: v })}
                  aria-label="Project"
                >
                  <SelectTrigger
                    id="task-project"
                    className="h-11 w-full md:h-9"
                  >
                    <SelectValue placeholder="Pick a project" />
                  </SelectTrigger>
                  <SelectContent>
                    {projects.map((p) => (
                      <SelectItem
                        key={p.id}
                        className="min-h-11 md:min-h-7"
                        value={p.id}
                      >
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError
                  errors={errors}
                  field="projectId"
                  show={showErrors}
                />
              </div>
              <div>
                <label htmlFor="task-agent" className="mb-1 block font-medium">
                  Agent
                </label>
                <Select
                  value={form.agentType}
                  onValueChange={pickAgent}
                  aria-label="Agent"
                >
                  <SelectTrigger id="task-agent" className="h-11 w-full md:h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_OPTIONS.map((a) => (
                      <SelectItem
                        key={a.value}
                        className="min-h-11 md:min-h-7"
                        value={a.value}
                      >
                        {a.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError
                  errors={errors}
                  field="agentType"
                  show={showErrors}
                />
              </div>
              {modelOptions.length > 0 ? (
                <div>
                  <label
                    htmlFor="task-model"
                    className="mb-1 block font-medium"
                  >
                    Model (optional)
                  </label>
                  <Select
                    value={form.model}
                    onValueChange={(v) =>
                      // "model-default" is the placeholder's item value; store
                      // the empty model (agent default), never the sentinel.
                      patch({ model: v === "model-default" ? "" : v })
                    }
                    aria-label="Model"
                  >
                    <SelectTrigger
                      id="task-model"
                      className="h-11 w-full md:h-9"
                    >
                      <SelectValue placeholder="Agent default" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem
                        className="min-h-11 md:min-h-7"
                        value="model-default"
                      >
                        Agent default
                      </SelectItem>
                      {modelOptions.map((m) => (
                        <SelectItem
                          key={m.value}
                          className="min-h-11 md:min-h-7"
                          value={m.value}
                        >
                          {m.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <p className="text-muted-foreground text-xs">
                  This agent picks its own model; the model field is hidden.
                </p>
              )}
              <div>
                <label
                  htmlFor="task-session-name"
                  className="mb-1 block font-medium"
                >
                  Session name (optional)
                </label>
                <Input
                  className="h-11 md:h-9"
                  id="task-session-name"
                  value={form.sessionName}
                  onChange={(e) => patch({ sessionName: e.target.value })}
                />
              </div>
            </div>
          ) : null}

          {form.kind === "start_workflow" ? (
            <div className="flex flex-col gap-3">
              <div>
                <label
                  htmlFor="task-workflow"
                  className="mb-1 block font-medium"
                >
                  Saved workflow
                </label>
                <Select
                  value={form.workflowId}
                  onValueChange={pickWorkflow}
                  aria-label="Saved workflow"
                >
                  <SelectTrigger
                    id="task-workflow"
                    className="h-11 w-full md:h-9"
                  >
                    <SelectValue placeholder="Pick a saved workflow" />
                  </SelectTrigger>
                  <SelectContent>
                    {workflows.map((w) => (
                      <SelectItem
                        key={w.id}
                        className="min-h-11 md:min-h-7"
                        value={w.id}
                      >
                        {w.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError
                  errors={errors}
                  field="workflowId"
                  show={showErrors}
                />
              </div>
              <div>
                <label
                  htmlFor="task-revision-mode"
                  className="mb-1 block font-medium"
                >
                  Revision
                </label>
                <Select
                  value={form.workflowRevisionMode}
                  onValueChange={(v) =>
                    patch({
                      workflowRevisionMode: v as "pinned" | "follow_latest",
                    })
                  }
                  aria-label="Revision"
                >
                  <SelectTrigger
                    id="task-revision-mode"
                    className="h-11 w-full md:h-9"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem className="min-h-11 md:min-h-7" value="pinned">
                      Pin revision {form.workflowRevision}
                    </SelectItem>
                    <SelectItem
                      className="min-h-11 md:min-h-7"
                      value="follow_latest"
                    >
                      Follow latest
                    </SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Pinned runs the exact revision chosen here. Following latest
                  runs whatever revision is current when the task fires — and
                  pauses with a visible error if that revision is broken or the
                  workflow is deleted.
                </p>
                <FieldError
                  errors={errors}
                  field="workflowRevision"
                  show={showErrors}
                />
              </div>
            </div>
          ) : null}

          {form.kind !== "start_workflow" ? (
            <div>
              <label htmlFor="task-prompt" className="mb-1 block font-medium">
                Prompt
              </label>
              <Textarea
                id="task-prompt"
                value={form.prompt}
                onChange={(e) => patch({ prompt: e.target.value })}
                rows={4}
                maxLength={20000}
                aria-invalid={(showErrors && !!errors.prompt) || undefined}
              />
              <FieldError errors={errors} field="prompt" show={showErrors} />
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">
              A workflow task starts the workflow as saved — there is no prompt.
            </p>
          )}

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 font-medium">Schedule</legend>
            {legacy ? (
              <p className="text-muted-foreground text-xs">
                This task keeps its legacy {form.legacyRecurrence} cadence — the
                new schedule kinds do not apply to it.
              </p>
            ) : (
              <>
                <div>
                  <label
                    htmlFor="task-schedule-kind"
                    className="mb-1 block text-sm"
                  >
                    Repeats
                  </label>
                  <Select
                    value={form.scheduleKind}
                    onValueChange={(v) =>
                      patch({ scheduleKind: v as ScheduleKind })
                    }
                    aria-label="Repeats"
                  >
                    <SelectTrigger
                      id="task-schedule-kind"
                      className="h-11 w-full md:h-9"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SCHEDULE_KIND_LABELS.map(({ value, label }) => (
                        <SelectItem
                          key={value}
                          className="min-h-11 md:min-h-7"
                          value={value}
                        >
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {form.scheduleKind === "once" ? (
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <label
                        htmlFor="task-once-date"
                        className="mb-1 block text-sm"
                      >
                        Date
                      </label>
                      <Input
                        className="h-11 md:h-9"
                        id="task-once-date"
                        type="date"
                        value={form.onceDate}
                        onChange={(e) => patch({ onceDate: e.target.value })}
                      />
                      <FieldError
                        errors={errors}
                        field="onceDate"
                        show={showErrors}
                      />
                    </div>
                    <div className="flex-1">
                      <label
                        htmlFor="task-once-time"
                        className="mb-1 block text-sm"
                      >
                        Time
                      </label>
                      <Input
                        className="h-11 md:h-9"
                        id="task-once-time"
                        type="time"
                        value={form.onceTime}
                        onChange={(e) => patch({ onceTime: e.target.value })}
                      />
                      <FieldError
                        errors={errors}
                        field="onceTime"
                        show={showErrors}
                      />
                    </div>
                  </div>
                ) : null}
                {form.scheduleKind === "interval" ? (
                  <div>
                    <label
                      htmlFor="task-interval"
                      className="mb-1 block text-sm"
                    >
                      Every (minutes, 5 to 43200)
                    </label>
                    <Input
                      className="h-11 md:h-9"
                      id="task-interval"
                      type="number"
                      min={5}
                      max={43200}
                      value={form.intervalMinutes}
                      onChange={(e) =>
                        patch({ intervalMinutes: e.target.value })
                      }
                    />
                    <FieldError
                      errors={errors}
                      field="intervalMinutes"
                      show={showErrors}
                    />
                  </div>
                ) : null}
                {form.scheduleKind === "daily" ? (
                  <div>
                    <label
                      htmlFor="task-daily-time"
                      className="mb-1 block text-sm"
                    >
                      Time of day
                    </label>
                    <Input
                      className="h-11 md:h-9"
                      id="task-daily-time"
                      type="time"
                      value={form.dailyTime}
                      onChange={(e) => patch({ dailyTime: e.target.value })}
                    />
                    <FieldError
                      errors={errors}
                      field="dailyTime"
                      show={showErrors}
                    />
                  </div>
                ) : null}
                {form.scheduleKind === "weekly" ? (
                  <div>
                    <span className="mb-1 block text-sm">Weekdays</span>
                    <div className="flex flex-wrap gap-1">
                      {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                        <Button
                          key={day}
                          type="button"
                          variant={
                            form.weeklyDays.includes(day)
                              ? "default"
                              : "outline"
                          }
                          size="sm"
                          aria-pressed={form.weeklyDays.includes(day)}
                          onClick={() => toggleWeekday(day)}
                        >
                          {WEEKDAY_LABELS[day]}
                        </Button>
                      ))}
                    </div>
                    <FieldError
                      errors={errors}
                      field="weeklyDays"
                      show={showErrors}
                    />
                    <label
                      htmlFor="task-weekly-time"
                      className="mt-2 mb-1 block text-sm"
                    >
                      Time of day
                    </label>
                    <Input
                      className="h-11 md:h-9"
                      id="task-weekly-time"
                      type="time"
                      value={form.weeklyTime}
                      onChange={(e) => patch({ weeklyTime: e.target.value })}
                    />
                    <FieldError
                      errors={errors}
                      field="weeklyTime"
                      show={showErrors}
                    />
                  </div>
                ) : null}
              </>
            )}
          </fieldset>

          <div>
            <label htmlFor="task-timezone" className="mb-1 block font-medium">
              Timezone
            </label>
            <Input
              className="h-11 md:h-9"
              id="task-timezone"
              value={form.timezone}
              onChange={(e) => patch({ timezone: e.target.value })}
              aria-invalid={(showErrors && !!errors.timezone) || undefined}
            />
            <p className="text-muted-foreground mt-0.5 text-xs">
              An IANA zone name, e.g. Europe/Athens. Defaults to this browser's
              zone.
            </p>
            <FieldError errors={errors} field="timezone" show={showErrors} />
          </div>

          <div>
            <label htmlFor="task-missed" className="mb-1 block font-medium">
              Missed runs
            </label>
            <Select
              value={form.missedPolicy}
              onValueChange={(v) =>
                patch({ missedPolicy: v as ScheduleMissedPolicy })
              }
              aria-label="Missed runs"
            >
              <SelectTrigger id="task-missed" className="h-11 w-full md:h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(
                  Object.entries(MISSED_POLICY_LABELS) as [
                    ScheduleMissedPolicy,
                    string,
                  ][]
                ).map(([value, label]) => (
                  <SelectItem
                    key={value}
                    className="min-h-11 md:min-h-7"
                    value={value}
                  >
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {MISSED_POLICY_NOTES[form.missedPolicy]}
            </p>
          </div>

          <p className="text-muted-foreground text-xs">{OVERLAP_NOTE}</p>

          <div>
            <span className="mb-1 block font-medium">Save as</span>
            <SegmentedTabs
              ariaLabel="Save the task as enabled or paused"
              value={form.enabled ? "enabled" : "paused"}
              onChange={(key) => patch({ enabled: key === "enabled" })}
              tabs={[
                { key: "enabled", label: "Enabled" },
                { key: "paused", label: "Paused" },
              ]}
              tabClassName="min-h-11 md:min-h-9"
            />
          </div>

          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending && <Loader2 className="h-4 w-4 animate-spin" />}
              {mode === "create" ? "Create task" : "Save changes"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function submitMessage(err: unknown): string {
  if (err instanceof ScheduleApiError) {
    if (err.status === 409 && err.code === "REVISION_CONFLICT") {
      return "This task changed elsewhere. Close this editor and reopen it to continue from the current version.";
    }
    if (err.status === 409 && err.code === "TARGET_UNAVAILABLE") {
      return "The target is unavailable — the session, conversation, project or workflow it points at could not be found.";
    }
    return err.message;
  }
  return typeof navigator !== "undefined" && navigator.onLine === false
    ? "Offline — try again when you are back online."
    : "The task could not be saved.";
}
