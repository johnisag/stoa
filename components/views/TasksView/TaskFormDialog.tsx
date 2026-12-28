"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  SESSION_AGENT_IDS,
  type SessionAgentId,
  type TaskDefinition,
} from "@/lib/schedule-contract";
import {
  ACTION_KIND_LABELS,
  AUTO_APPROVE_OFF_NOTE,
  MISSED_POLICY_LABELS,
  MISSED_POLICY_NOTES,
  SCHEDULE_KIND_LABELS,
  WEEKDAY_LABELS,
  buildTaskWriteBody,
  emptyTaskForm,
  formFromTask,
  validateTaskForm,
  type ScheduleKind,
  type TaskFormErrors,
  type TaskFormState,
} from "@/lib/schedule-form";
import { getModelOptions } from "@/lib/model-catalog";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import { useCreateTask, useUpdateTask } from "@/data/tasks/queries";

const SELECT_CLASS =
  "border-input bg-background h-9 w-full rounded-md border px-2 text-sm";

export function TaskFormDialog({
  open,
  mode,
  task,
  sessions,
  projects,
  onClose,
  onSaved,
}: {
  open: boolean;
  mode: "create" | "edit";
  task: TaskDefinition | null;
  sessions: Array<{ id: string; name: string; status?: string }>;
  projects: Array<{ id: string; name: string }>;
  onClose: () => void;
  onSaved: (saved: TaskDefinition) => void;
}) {
  const [form, setForm] = useState<TaskFormState>(() => emptyTaskForm());
  const [errors, setErrors] = useState<TaskFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const create = useCreateTask();
  const update = useUpdateTask();

  useEffect(() => {
    if (!open) return;
    setForm(mode === "edit" && task ? formFromTask(task) : emptyTaskForm());
    setErrors({});
    setServerError(null);
  }, [open, mode, task]);

  function patch(partial: Partial<TaskFormState>) {
    setForm((prev) => ({ ...prev, ...partial }));
  }

  const modelOptions = getModelOptions(form.agentType);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const nowMs = Date.now();
    const validation = validateTaskForm(form, nowMs);
    setErrors(validation);
    if (Object.keys(validation).length > 0) return;

    const { body } = buildTaskWriteBody(form, nowMs);
    if (!body) return;
    setServerError(null);
    try {
      const saved =
        mode === "edit" && task
          ? await update.mutateAsync({
              id: task.id,
              body: { ...body, version: task.version },
            })
          : await create.mutateAsync(body);
      onSaved(saved);
    } catch (err) {
      setServerError(
        err instanceof Error && err.message
          ? err.message
          : "Failed to save task"
      );
    }
  }

  const pending = create.isPending || update.isPending;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (!next ? onClose() : undefined)}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {mode === "edit" ? "Edit task" : "New task"}
          </DialogTitle>
          <DialogDescription>
            Pick one of two targets and a simple schedule. Tasks run only while
            Stoa is running.
          </DialogDescription>
        </DialogHeader>

        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          {serverError ? (
            <p role="alert" className="text-destructive text-xs">
              {serverError}
            </p>
          ) : null}

          <label className="flex flex-col gap-1 text-xs font-medium">
            Name
            <Input
              value={form.name}
              onChange={(e) => patch({ name: e.target.value })}
              placeholder="e.g. Morning summary"
            />
            {errors.name ? <FieldError msg={errors.name} /> : null}
          </label>

          <fieldset className="flex flex-col gap-2 text-xs">
            <legend className="font-medium">Target (one of two)</legend>
            <div className="flex flex-wrap gap-4">
              {(["queue_prompt", "create_session"] as const).map((kind) => (
                <label key={kind} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="task-action-kind"
                    value={kind}
                    checked={form.kind === kind}
                    onChange={() => patch({ kind })}
                  />
                  {ACTION_KIND_LABELS[kind]}
                </label>
              ))}
            </div>
          </fieldset>

          {form.kind === "queue_prompt" ? (
            <label className="flex flex-col gap-1 text-xs font-medium">
              Target session
              <select
                className={SELECT_CLASS}
                value={form.sessionId}
                onChange={(e) => patch({ sessionId: e.target.value })}
              >
                <option value="">Choose a session…</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {errors.sessionId ? <FieldError msg={errors.sessionId} /> : null}
            </label>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Project
                  <select
                    className={SELECT_CLASS}
                    value={form.projectId}
                    onChange={(e) => patch({ projectId: e.target.value })}
                  >
                    <option value="">Choose a project…</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  {errors.projectId ? (
                    <FieldError msg={errors.projectId} />
                  ) : null}
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  Agent
                  <select
                    className={SELECT_CLASS}
                    value={form.agentType}
                    onChange={(e) =>
                      patch({
                        agentType: e.target.value as SessionAgentId,
                        model: "",
                      })
                    }
                  >
                    {SESSION_AGENT_IDS.map((id) => (
                      <option key={id} value={id}>
                        {AGENT_OPTIONS.find((a) => a.value === id)?.label ?? id}
                      </option>
                    ))}
                  </select>
                  {errors.agentType ? (
                    <FieldError msg={errors.agentType} />
                  ) : null}
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Model (optional)
                  {modelOptions.length > 0 ? (
                    <select
                      className={SELECT_CLASS}
                      value={form.model}
                      onChange={(e) => patch({ model: e.target.value })}
                    >
                      <option value="">Agent default</option>
                      {modelOptions.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      value={form.model}
                      onChange={(e) => patch({ model: e.target.value })}
                      placeholder="Agent default"
                    />
                  )}
                  {errors.model ? <FieldError msg={errors.model} /> : null}
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  Session name (optional)
                  <Input
                    value={form.sessionName}
                    onChange={(e) => patch({ sessionName: e.target.value })}
                    placeholder="Auto-named when blank"
                  />
                </label>
              </div>
            </div>
          )}

          <label className="flex flex-col gap-1 text-xs font-medium">
            {form.kind === "queue_prompt" ? "Prompt" : "Initial prompt"}
            <Textarea
              rows={4}
              value={form.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
              placeholder={
                form.kind === "queue_prompt"
                  ? "Prompt to deliver when the session is idle"
                  : "First prompt queued for the new session"
              }
            />
            {errors.prompt ? <FieldError msg={errors.prompt} /> : null}
            {form.kind === "create_session" ? (
              <span className="text-muted-foreground font-normal">
                {AUTO_APPROVE_OFF_NOTE}
              </span>
            ) : null}
          </label>

          <fieldset className="flex flex-col gap-3 rounded-md border p-3 text-xs">
            <legend className="px-1 font-medium">Schedule</legend>
            <label className="flex flex-col gap-1 font-medium">
              Repeat
              <select
                className={SELECT_CLASS}
                value={form.scheduleKind}
                onChange={(e) =>
                  patch({ scheduleKind: e.target.value as ScheduleKind })
                }
              >
                {SCHEDULE_KIND_LABELS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>

            {form.scheduleKind === "once" ? (
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 font-medium">
                  Date
                  <Input
                    type="date"
                    value={form.onceDate}
                    onChange={(e) => patch({ onceDate: e.target.value })}
                  />
                  {errors.onceDate ? (
                    <FieldError msg={errors.onceDate} />
                  ) : null}
                </label>
                <label className="flex flex-col gap-1 font-medium">
                  Time
                  <Input
                    type="time"
                    value={form.onceTime}
                    onChange={(e) => patch({ onceTime: e.target.value })}
                  />
                  {errors.onceTime ? (
                    <FieldError msg={errors.onceTime} />
                  ) : null}
                </label>
              </div>
            ) : null}

            {form.scheduleKind === "interval" ? (
              <label className="flex flex-col gap-1 font-medium">
                Every N minutes (5–43,200)
                <Input
                  type="number"
                  min={5}
                  max={43200}
                  value={form.intervalMinutes}
                  onChange={(e) => patch({ intervalMinutes: e.target.value })}
                />
                {errors.intervalMinutes ? (
                  <FieldError msg={errors.intervalMinutes} />
                ) : null}
              </label>
            ) : null}

            {form.scheduleKind === "daily" ? (
              <label className="flex flex-col gap-1 font-medium">
                Time of day
                <Input
                  type="time"
                  value={form.dailyTime}
                  onChange={(e) => patch({ dailyTime: e.target.value })}
                />
                {errors.dailyTime ? (
                  <FieldError msg={errors.dailyTime} />
                ) : null}
              </label>
            ) : null}

            {form.scheduleKind === "weekly" ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap gap-2">
                  {[1, 2, 3, 4, 5, 6, 7].map((day) => {
                    const checked = form.weeklyDays.includes(day);
                    return (
                      <label
                        key={day}
                        className="flex items-center gap-1 rounded border px-2 py-1"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            patch({
                              weeklyDays: checked
                                ? form.weeklyDays.filter((d) => d !== day)
                                : [...form.weeklyDays, day],
                            })
                          }
                        />
                        {WEEKDAY_LABELS[day]}
                      </label>
                    );
                  })}
                </div>
                {errors.weeklyDays ? (
                  <FieldError msg={errors.weeklyDays} />
                ) : null}
                <label className="flex flex-col gap-1 font-medium">
                  Time of day
                  <Input
                    type="time"
                    value={form.weeklyTime}
                    onChange={(e) => patch({ weeklyTime: e.target.value })}
                  />
                  {errors.weeklyTime ? (
                    <FieldError msg={errors.weeklyTime} />
                  ) : null}
                </label>
              </div>
            ) : null}

            <label className="flex flex-col gap-1 font-medium">
              IANA timezone (for wall-clock rules and display)
              <Input
                value={form.timezone}
                onChange={(e) => patch({ timezone: e.target.value })}
                placeholder="UTC or Europe/Athens"
              />
              {errors.timezone ? <FieldError msg={errors.timezone} /> : null}
            </label>

            <label className="flex flex-col gap-1 font-medium">
              Missed runs while Stoa was stopped
              <select
                className={SELECT_CLASS}
                value={form.missedPolicy}
                onChange={(e) =>
                  patch({
                    missedPolicy: e.target
                      .value as TaskFormState["missedPolicy"],
                  })
                }
              >
                <option value="skip">{MISSED_POLICY_LABELS.skip}</option>
                <option value="catchup_once">
                  {MISSED_POLICY_LABELS.catchup_once}
                </option>
              </select>
              <span className="text-muted-foreground font-normal">
                {MISSED_POLICY_NOTES[form.missedPolicy]}
              </span>
            </label>
          </fieldset>

          <label className="flex items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            Enabled (fire on schedule)
          </label>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending
                ? "Saving…"
                : mode === "edit"
                  ? "Save changes"
                  : "Create task"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FieldError({ msg }: { msg: string }) {
  return <span className="text-destructive font-normal">{msg}</span>;
}
