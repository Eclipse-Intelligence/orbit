"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUserActor } from "@/lib/auth/user";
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
