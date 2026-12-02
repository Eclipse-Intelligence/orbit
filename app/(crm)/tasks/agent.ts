"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import type { AgentAnswer } from "@/lib/assistant/agent";
import { AssistantError } from "@/lib/assistant/types";
import {
  answerTaskRunCard,
  closeTaskFromAgentOffer,
  dismissAgentOffer,
  dismissTaskRun,
  dismissTaskRunOutput,
  handTaskToAgent,
  postTaskRunOutput,
  postTaskRunSummary,
  seriesHandsToAgent,
  setSeriesHandsToAgent,
  stopTaskRun,
  taskRunHistory,
  taskAgentStates,
  taskRunView,
  type TaskRunRecord,
  type TaskRunView,
} from "@/lib/assistant/task-run";
import { clickupToken } from "@/lib/clickup";
import { pushClickUpTask } from "@/lib/crm/clickup";
import { CrmError } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import { TASKS_PATH } from "@/lib/crm/task-views";
import type { TaskAgentState, UserActor } from "@/lib/crm/types";
import { actorForTask } from "@/lib/crm/workspaces";

type RunResult = { run?: TaskRunView | null; error?: string };

async function signedIn(taskId: unknown): Promise<UserActor | string> {
  if (typeof taskId !== "string" || !isUuid(taskId)) return "Couldn't find that task. Try again.";
  const user = await getUserActor();
  return user ?? "Sign in again.";
}

function failed(error: unknown, fallback: string) {
  if (error instanceof CrmError || error instanceof AssistantError) return error.message;
  console.error(fallback, error);
  return fallback;
}

function refresh() {
  revalidatePath(TASKS_PATH);
  revalidatePath("/calendar");
}

export async function taskRunAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't load Orbit Agent. Try again.") };
  }
}

export async function taskAgentStatesAction(taskIds: string[]): Promise<{ states?: Record<string, TaskAgentState>; error?: string }> {
  if (!Array.isArray(taskIds)) return { error: "Couldn't load Orbit Agent. Try again." };
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return { states: await taskAgentStates(user, taskIds.filter((id): id is string => typeof id === "string")) };
  } catch (error) {
    return { error: failed(error, "Couldn't load Orbit Agent. Try again.") };
  }
}

export async function handTaskToAgentAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    const run = await handTaskToAgent(user, taskId);
    refresh();
    return { run };
  } catch (error) {
    return { error: failed(error, "Couldn't hand it to Orbit Agent. Try again.") };
  }
}

export async function stopTaskRunAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    const run = await stopTaskRun(user, taskId);
    refresh();
    return { run };
  } catch (error) {
    return { error: failed(error, "Couldn't stop Orbit Agent. Try again.") };
  }
}

export async function answerTaskRunCardAction(taskId: string, cardId: string, answer: AgentAnswer): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  if (typeof cardId !== "string" || !cardId) return { error: "Couldn't send that. Try again." };
  try {
    await answerTaskRunCard(user, taskId, cardId, {
      approve: answer?.approve === true,
      always: answer?.always === true,
      answers: answer?.answers && typeof answer.answers === "object" ? answer.answers : undefined,
      variant: answer?.variant === "send" ? "send" : undefined,
      message: typeof answer?.message === "string" ? answer.message.slice(0, 4_000) : undefined,
    });
    refresh();
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't send that. Try again.") };
  }
}

export async function dismissTaskRunAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    const run = await dismissTaskRun(user, taskId);
    refresh();
    return { run };
  } catch (error) {
    return { error: failed(error, "Couldn't dismiss it. Try again.") };
  }
}

export async function postTaskRunOutputAction(taskId: string, messageId: string, text?: string | null): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    await postTaskRunOutput(user, taskId, String(messageId), typeof text === "string" ? text : null);
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't post it. Try again.") };
  }
}

export async function dismissTaskRunOutputAction(taskId: string, messageId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    await dismissTaskRunOutput(user, taskId, String(messageId));
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't dismiss it. Try again.") };
  }
}

function pushLater(actor: UserActor, taskId: string) {
  if (!clickupToken()) return;
  try {
    after(async () => {
      try {
        await pushClickUpTask(actor, taskId);
      } catch (error) {
        console.error("ClickUp push failed", error);
      }
    });
  } catch (error) {
    console.error("ClickUp push failed", error);
  }
}

export async function closeFromAgentOfferAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    await closeTaskFromAgentOffer(user, taskId);
    pushLater(await actorForTask(user, taskId), taskId);
    refresh();
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't close the task. Try again.") };
  }
}

export async function dismissAgentOfferAction(taskId: string): Promise<RunResult> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    await dismissAgentOffer(user, taskId);
    refresh();
    return { run: await taskRunView(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't save. Try again.") };
  }
}

export async function taskRunHistoryAction(taskId: string): Promise<{ runs?: TaskRunRecord[]; error?: string }> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    return { runs: await taskRunHistory(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't load Orbit Agent's runs. Try again.") };
  }
}

export async function postTaskRunSummaryAction(taskId: string, jobId: string): Promise<{ runs?: TaskRunRecord[]; error?: string }> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    await postTaskRunSummary(user, taskId, String(jobId));
    return { runs: await taskRunHistory(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't post it. Try again.") };
  }
}

export async function seriesAgentAction(taskId: string): Promise<{ on?: boolean | null; error?: string }> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    return { on: await seriesHandsToAgent(user, taskId) };
  } catch (error) {
    return { error: failed(error, "Couldn't load it. Try again.") };
  }
}

export async function setSeriesAgentAction(taskId: string, on: boolean): Promise<{ on?: boolean | null; error?: string }> {
  const user = await signedIn(taskId);
  if (typeof user === "string") return { error: user };
  try {
    return { on: await setSeriesHandsToAgent(user, taskId, on === true) };
  } catch (error) {
    return { error: failed(error, "Couldn't save. Try again.") };
  }
}
