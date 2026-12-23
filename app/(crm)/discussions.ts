"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import type { ChatResult, ChatSubject } from "@/lib/chat/types";
import { clickupToken } from "@/lib/clickup";
import { actionError } from "@/lib/companies";
import { openDiscussion } from "@/lib/crm/chat";
import { discussionDocPicks, docMentionTitles } from "@/lib/crm/chat-docs";
import { pushClickUpTask } from "@/lib/crm/clickup";
import { CrmError } from "@/lib/crm/errors";
import type { TagOption } from "@/lib/crm/mention-search";
import { isUuid } from "@/lib/crm/mutate";
import { TASKS_PATH } from "@/lib/crm/task-views";
import { getTask, listTaskParticipants, removeTaskParticipant, updateTask } from "@/lib/crm/tasks";
import { REPEAT_SCOPES, updateOccurrence, type RepeatScope } from "@/lib/crm/task-series";
import type { Task, TaskWrite, UserActor } from "@/lib/crm/types";
import { revalidateRecordPages } from "@/lib/revalidate";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { toIsoInstant } from "@/lib/time";
import { taskActorOrError } from "@/lib/crm/workspaces";

const SESSION_ENDED = "Your session ended. Sign in again.";

async function taskActor(id: unknown): Promise<{ actor: UserActor; error?: undefined } | { actor?: undefined; error: string }> {
  const actor = await getUserActor();
  if (!actor) return { error: SESSION_ENDED };
  return taskActorOrError(actor, id);
}

export async function openDiscussionAction(subject: ChatSubject): Promise<ChatResult<{ conversationId: string }>> {
  try {
    const resolved: { actor?: UserActor | null; error?: string } = subject?.kind === "task" ? await taskActor(subject.id) : { actor: await getUserActor() };
    if (!resolved.actor) return { error: resolved.error ?? SESSION_ENDED };
    const actor = resolved.actor;
    return { ok: true, ...(await openDiscussion(actor, subject)) };
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error("Opening a discussion failed", error);
    return { error: "Couldn't open the discussion. Try again." };
  }
}

export type TaskDetails = Pick<TaskWrite, "title" | "description" | "dueAt" | "dueDate" | "dueHasTime" | "deadline" | "remindMinutes" | "durationMinutes">;
export type SavedTiming = Pick<Task, "dueAt" | "dueDate" | "dueHasTime" | "deadline" | "remindMinutes" | "durationMinutes">;

function timingOf(task: Task): SavedTiming {
  return { dueAt: task.dueAt, dueDate: task.dueDate, dueHasTime: task.dueHasTime, deadline: task.deadline, remindMinutes: task.remindMinutes, durationMinutes: task.durationMinutes };
}

function details(input: TaskDetails): TaskDetails {
  const write: TaskDetails = {};
  if (typeof input?.title === "string") write.title = input.title;
  if (input?.description === null || typeof input?.description === "string") write.description = input.description;
  if (input?.dueAt === null || typeof input?.dueAt === "string") {
    write.dueAt = input.dueAt;
    if (typeof input.dueAt === "string" && input.dueHasTime === true) write.dueHasTime = true;
  } else if (input?.dueDate === null || typeof input?.dueDate === "string") write.dueDate = input.dueDate;
  if (input?.deadline === null || typeof input?.deadline === "string") write.deadline = input.deadline;
  if (typeof input?.durationMinutes === "number") write.durationMinutes = input.durationMinutes;
  if (input?.remindMinutes === null || typeof input?.remindMinutes === "number") write.remindMinutes = input.remindMinutes;
  return write;
}

function sameInstant(left: string | null, right: string | null) {
  if (left === null || right === null) return left === right;
  return toIsoInstant(left) === toIsoInstant(right) || left === right;
}

function changed(task: Task, write: TaskDetails): TaskDetails {
  const next: TaskDetails = {};
  if (write.title !== undefined && write.title.trim() !== task.title) next.title = write.title;
  if (write.description !== undefined && (write.description?.trim() || null) !== (task.description?.trim() || null)) next.description = write.description;
  if (write.dueAt !== undefined && (!sameInstant(write.dueAt, task.dueAt) || (write.dueAt !== null && !task.dueHasTime))) {
    next.dueAt = write.dueAt;
    if (write.dueHasTime) next.dueHasTime = true;
  }
  if (write.dueDate !== undefined && (write.dueDate === null ? task.dueAt !== null : task.dueHasTime || write.dueDate !== task.dueDate)) next.dueDate = write.dueDate;
  if (write.deadline !== undefined && write.deadline !== task.deadline) next.deadline = write.deadline;
  if (write.durationMinutes !== undefined && write.durationMinutes !== task.durationMinutes) next.durationMinutes = write.durationMinutes;
  if (write.remindMinutes !== undefined && write.remindMinutes !== task.remindMinutes) next.remindMinutes = write.remindMinutes;
  return next;
}

function refresh() {
  revalidatePath("/");
  revalidateRecordPages();
  revalidatePath("/contacts");
  revalidatePath("/opportunities");
  revalidatePath("/boards", "layout");
  revalidatePath(SETTINGS_PATHS.activity);
  revalidatePath(TASKS_PATH);
  revalidatePath("/calendar");
}

export async function saveTaskDetailsAction(id: string, input: TaskDetails, scope?: RepeatScope): Promise<{ ok?: true; error?: string; saved?: SavedTiming }> {
  const resolved = await taskActor(id);
  if (!resolved.actor) return { error: resolved.error };
  const actor = resolved.actor;
  if (!isUuid(id)) return { error: "Couldn't save. Try again." };
  try {
    const current = await getTask(actor, id);
    const write = changed(current, details(input));
    if (Object.keys(write).length === 0) return { ok: true, saved: timingOf(current) };
    const options = { provenance: { operation: "update_task", source: "web" } };
    const updated = current.seriesId
      ? await updateOccurrence(actor, { taskId: id }, write, REPEAT_SCOPES.includes(scope as RepeatScope) ? scope : "this", options)
      : await updateTask(actor, id, write, options);
    if (clickupToken()) {
      try {
        after(async () => {
          try {
            await pushClickUpTask(actor, id);
          } catch (error) {
            console.error("ClickUp push failed", error);
          }
        });
      } catch (error) {
        console.error("ClickUp push failed", error);
      }
    }
    refresh();
    return { ok: true, saved: timingOf(updated.body.task) };
  } catch (error) {
    return { error: actionError(error).error };
  }
}

export async function untagTaskAction(taskId: string, userId: string): Promise<{ ok?: true; error?: string }> {
  const resolved = await taskActor(taskId);
  if (!resolved.actor) return { error: resolved.error };
  const actor = resolved.actor;
  if (!isUuid(taskId) || !isUuid(userId)) return { error: "Couldn't remove them. Try again." };
  try {
    await removeTaskParticipant(actor, taskId, userId, { operation: "untag_task", source: "web" });
    refresh();
    return { ok: true };
  } catch (error) {
    return { error: actionError(error).error };
  }
}

export async function taskTaggedAction(taskId: string): Promise<{ tagged?: string[]; error?: string }> {
  const resolved = await taskActor(taskId);
  if (!resolved.actor) return { error: resolved.error };
  const actor = resolved.actor;
  if (!isUuid(taskId)) return { tagged: [] };
  try {
    return { tagged: (await listTaskParticipants(actor, [taskId]))[taskId] ?? [] };
  } catch (error) {
    return { error: actionError(error).error };
  }
}

export async function docMentionTitlesAction(conversationId: string, ids: string[]): Promise<{ titles?: Record<string, string | null> }> {
  const actor = await getUserActor();
  if (!actor) return {};
  try {
    return { titles: await docMentionTitles(actor, conversationId, ids) };
  } catch (error) {
    if (!(error instanceof CrmError)) console.error("Reading doc references failed", error);
    return {};
  }
}

export async function searchDiscussionDocsAction(subject: ChatSubject, query: string): Promise<TagOption[]> {
  const actor = await getUserActor();
  if (!actor || (subject?.kind !== "task" && subject?.kind !== "doc") || typeof subject.id !== "string") return [];
  try {
    const docs = await discussionDocPicks(actor, { kind: subject.kind, id: subject.id }, typeof query === "string" ? query : "");
    return docs.map((doc) => ({ kind: "doc", id: doc.id, name: doc.title?.trim() || "Untitled", detail: [doc.shared ? "Shared" : "Private", doc.folderPath].filter(Boolean).join(" · ") }));
  } catch (error) {
    if (!(error instanceof CrmError)) console.error("Searching docs for a discussion failed", error);
    return [];
  }
}
