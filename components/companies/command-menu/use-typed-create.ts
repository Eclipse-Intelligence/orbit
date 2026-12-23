"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addReminderAction, deleteReminderAction } from "@/app/(crm)/reminders";
import { addPadTaskAction, undoPadTaskAction } from "@/app/(crm)/task-pad";
import { addTask, showAdded } from "@/components/crm/add-task-event";
import { taskPanelHref } from "@/lib/chat/discussions";
import { readAddLine, reminderInputOf } from "@/lib/reminders-card";
import { lineNeedsLook, readTaskLine, type TaskLineSetup } from "@/lib/task-line";
import { useCompaniesStore } from "@/stores/companies-store";

export type TypedKind = "task" | "reminder";

const UNDO_FAILED = "Couldn't undo. Try again.";

export function useTypedCreate({ text, setup, onAdded, onCard }: { text: string; setup: TaskLineSetup | null; onAdded: () => void; onCard: (open: () => void) => void }) {
  const router = useRouter();
  const touchReminders = useCompaniesStore((state) => state.touchReminders);
  const [busy, setBusy] = useState<TypedKind | null>(null);
  const [failure, setFailure] = useState<{ text: string; message: string } | null>(null);
  const saving = useRef(false);
  const closing = useRef(false);
  const attempt = useRef<{ id: string; key: string } | null>(null);
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  });
  useEffect(() => {
    closing.current = false;
  }, [text]);

  const task = useMemo(() => (text ? readTaskLine(text, setup) : null), [text, setup]);
  const reminder = useMemo(() => {
    const read = text ? readAddLine(text, { kept: [] }) : null;
    return read?.title.trim() ? read : null;
  }, [text]);

  function editTask() {
    const guess = task?.guessed ? { title: task.title, start: { due: task.due, durationMinutes: task.durationMinutes, repeat: task.repeat } } : { title: text };
    onCard(() => void addTask({ ...guess, link: null }));
  }

  async function save(kind: TypedKind, input: unknown, send: (key: string) => Promise<{ message: string; href?: string; undo: () => Promise<string | null> } | { error: string; retry: boolean }>) {
    if (saving.current || closing.current) return;
    saving.current = true;
    setBusy(kind);
    setFailure(null);
    const id = JSON.stringify([kind, input]);
    if (attempt.current?.id !== id) attempt.current = { id, key: crypto.randomUUID() };
    const result = await send(attempt.current.key);
    saving.current = false;
    setBusy(null);
    if ("error" in result) {
      if (!result.retry) attempt.current = null;
      setFailure({ text, message: result.error });
      return;
    }
    attempt.current = null;
    if (latest.current === text) {
      closing.current = true;
      onAdded();
    }
    showAdded(result);
    router.refresh();
  }

  function submitTask() {
    if (!task) return;
    if (task.question) {
      editTask();
      return;
    }
    void save("task", task.input, async (key) => {
      const result = await addPadTaskAction({ ...task.input, key }).catch(() => null);
      const id = result?.taskId;
      if (!id) return { error: result?.error ?? "Couldn't add the task. Try again.", retry: !result };
      return {
        message: result.warning ?? "Task added",
        href: taskPanelHref(id),
        undo: async () => {
          const undone = await undoPadTaskAction(id).catch(() => null);
          router.refresh();
          return undone?.ok ? null : (undone?.error ?? UNDO_FAILED);
        },
      };
    });
  }

  function submitReminder() {
    if (!reminder) return;
    const input = reminderInputOf(reminder);
    void save("reminder", input, async (key) => {
      const result = await addReminderAction(input, key).catch(() => null);
      if (!result || "error" in result) return { error: result?.error ?? "Couldn't add the reminder. Try again.", retry: !result };
      const { id } = result.reminder;
      touchReminders("palette");
      return {
        message: "Reminder added",
        undo: async () => {
          const undone = await deleteReminderAction(id).catch(() => null);
          touchReminders("palette");
          return undone && !("error" in undone) ? null : (undone?.error ?? UNDO_FAILED);
        },
      };
    });
  }

  return {
    task,
    reminder,
    busy,
    error: failure?.text === text ? failure.message : null,
    needsLook: task ? lineNeedsLook(task, setup?.found ?? null) : false,
    submitTask,
    submitReminder,
    editTask,
  };
}
