"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUserActor } from "@/lib/auth/user";
import { sourcesOf } from "@/lib/assistant/chat";
import { removeTaskRunRule, saveAgentYolo, saveTaskRunModel, type TaskRunSettings } from "@/lib/assistant/task-run-settings";
import { createPairingCode, listCompanions, removeAgentRule, revokeCompanion, type CompanionSummary } from "@/lib/companion/pairing";
import { CrmError } from "@/lib/crm/errors";
import { SETTINGS_PATHS } from "@/lib/settings-nav";

async function requireUser() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  return user;
}

export async function createPairingCodeAction(): Promise<{ code: string; expiresAt: string } | { error: string }> {
  const user = await requireUser();
  try {
    return await createPairingCode(user);
  } catch (error) {
    console.error("Could not create a pairing code", error);
    return { error: "Couldn't make a pairing code. Try again." };
  }
}

export async function listCompanionsAction(): Promise<CompanionSummary[]> {
  const user = await requireUser();
  return listCompanions(user);
}

export async function revokeCompanionAction(id: string): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await revokeCompanion(user, id);
    revalidatePath(SETTINGS_PATHS.connections);
    return {};
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't remove that Mac." };
  }
}

type TaskRunResult = { settings?: TaskRunSettings; error?: string };

export async function saveTaskRunModelAction(model: string, reasoning: string): Promise<TaskRunResult> {
  const user = await requireUser();
  try {
    const settings = await saveTaskRunModel(user, { model, reasoning }, sourcesOf(await listCompanions(user)));
    revalidatePath(SETTINGS_PATHS.connections);
    return { settings };
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't save. Try again." };
  }
}

export async function saveAgentYoloAction(on: boolean): Promise<TaskRunResult> {
  const user = await requireUser();
  try {
    const settings = await saveAgentYolo(user, on === true);
    revalidatePath(SETTINGS_PATHS.connections);
    return { settings };
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't save. Try again." };
  }
}

export async function removeTaskRunRuleAction(rule: unknown): Promise<TaskRunResult> {
  const user = await requireUser();
  try {
    const settings = await removeTaskRunRule(user, rule);
    revalidatePath(SETTINGS_PATHS.connections);
    return { settings };
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't remove that rule. Try again." };
  }
}

export async function removeAgentRuleAction(companionId: string, rule: string[]): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await removeAgentRule(user, companionId, rule);
    revalidatePath(SETTINGS_PATHS.connections);
    return {};
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't remove that rule. Try again." };
  }
}
