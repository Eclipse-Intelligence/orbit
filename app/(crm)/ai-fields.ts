"use server";

import { revalidatePath } from "next/cache";
import { getUserActor } from "@/lib/auth/user";
import { CrmError } from "@/lib/crm/errors";
import { createCompanyView, deleteCompanyView, updateCompanyView } from "@/lib/crm/company-views";
import { companyHref, dealHref } from "@/lib/crm/hrefs";
import { getAnswer, markCompanyDue, setManualAnswer, revertToWebAnswer } from "@/lib/ai-fields/answers";
import { checkRecordConversations, type CheckedRecord } from "@/lib/ai-fields/conversations";
import {
  aiFieldEditImpact,
  checkFieldAgain,
  listAiFields,
  publicField,
  removeAiField,
  saveAiField,
  scopeCounts,
  setAiFieldHidden,
  setAiFieldPaused,
  showRuleAsColumn,
  type AiFieldInput,
} from "@/lib/ai-fields/fields";
import { checkCompanyNow, checkNowMessage, kickAiFields } from "@/lib/ai-fields/runner";
import type { AiAnswer, AiField, AiFieldObject, CompanyView } from "@/lib/ai-fields/types";
import { SETTINGS_PATHS } from "@/lib/settings-nav";

type Failure = { error: string; field?: string };

function failure(error: unknown, fallback: string): Failure {
  if (error instanceof CrmError) return { error: error.message, field: typeof error.details?.field === "string" ? error.details.field : undefined };
  console.error(fallback, error);
  return { error: fallback };
}

function refreshLists() {
  revalidatePath("/");
  revalidatePath(SETTINGS_PATHS.aiFields);
}

function refreshRecord(object: AiFieldObject, recordId: string) {
  revalidatePath(object === "opportunity" ? dealHref(recordId) : companyHref(recordId));
  if (object === "company") revalidatePath("/");
}

async function signedIn() {
  const user = await getUserActor();
  if (!user) throw new CrmError("unauthorized", "Sign in again.", 401);
  return user;
}

export async function saveAiFieldAction(input: AiFieldInput & { fill?: boolean }): Promise<{ field: AiField } | Failure> {
  try {
    const user = await signedIn();
    const field = await saveAiField(user, input);
    if (input.fill !== false) kickAiFields(user, { fieldIds: [field.id] });
    refreshLists();
    return { field: publicField(field) };
  } catch (error) {
    return failure(error, "Couldn't save the AI field. Try again.");
  }
}

export async function removeAiFieldAction(id: string): Promise<{ ok: true } | Failure> {
  try {
    await removeAiField(await signedIn(), id);
    refreshLists();
    return { ok: true };
  } catch (error) {
    return failure(error, "Couldn't delete the AI field. Try again.");
  }
}

export async function setAiFieldPausedAction(id: string, paused: boolean): Promise<{ ok: true } | Failure> {
  try {
    const user = await signedIn();
    await setAiFieldPaused(user, id, paused);
    if (!paused) kickAiFields(user, { fieldIds: [id] });
    refreshLists();
    return { ok: true };
  } catch (error) {
    return failure(error, "Couldn't change the AI field. Try again.");
  }
}

export async function checkFieldAgainAction(id: string): Promise<{ ok: true } | Failure> {
  try {
    const user = await signedIn();
    await checkFieldAgain(user, id);
    kickAiFields(user, { fieldIds: [id] });
    refreshLists();
    return { ok: true };
  } catch (error) {
    return failure(error, "Couldn't start the checks. Try again.");
  }
}

export async function showRuleAsColumnAction(webCheckId: string): Promise<{ field: AiField } | Failure> {
  try {
    const user = await signedIn();
    const field = await showRuleAsColumn(user, webCheckId);
    kickAiFields(user, { fieldIds: [field.id] });
    refreshLists();
    return { field: publicField(field) };
  } catch (error) {
    return failure(error, "Couldn't add the column. Try again.");
  }
}

export async function setAiFieldHiddenAction(fieldId: string, hidden: boolean): Promise<{ ok: true } | Failure> {
  try {
    await setAiFieldHidden(await signedIn(), fieldId, hidden);
    revalidatePath("/");
    return { ok: true };
  } catch (error) {
    return failure(error, "Couldn't change the column. Try again.");
  }
}

export async function aiFieldScopeCountsAction(): Promise<{ all: number; fit: number; views: Record<string, number> } | Failure> {
  try {
    return await scopeCounts(await signedIn());
  } catch (error) {
    return failure(error, "Couldn't count companies.");
  }
}

export async function aiFieldEditImpactAction(fieldId: string): Promise<{ web: number; manual: number } | Failure> {
  try {
    return await aiFieldEditImpact(await signedIn(), fieldId);
  } catch (error) {
    return failure(error, "Couldn't count the answers.");
  }
}

export async function getAnswerAction(fieldId: string, recordId: string): Promise<{ answer: AiAnswer } | Failure> {
  try {
    const { answer } = await getAnswer(await signedIn(), fieldId, recordId);
    return { answer };
  } catch (error) {
    return failure(error, "Couldn't load the answer.");
  }
}

export async function setManualAnswerAction(fieldId: string, recordId: string, value: unknown): Promise<{ answer: AiAnswer } | Failure> {
  try {
    const { field, answer } = await setManualAnswer(await signedIn(), fieldId, recordId, value);
    refreshRecord(field.object, recordId);
    return { answer };
  } catch (error) {
    return failure(error, "Couldn't save the answer. Try again.");
  }
}

export async function restoreAnswerAction(fieldId: string, recordId: string): Promise<{ answer: AiAnswer } | Failure> {
  try {
    const user = await signedIn();
    const { field, answer } = await revertToWebAnswer(user, fieldId, recordId);
    refreshRecord(field.object, recordId);
    if (field.source === "conversations") {
      await checkRecordConversations(user, field.object, recordId, { fieldIds: [fieldId] });
      return { answer: (await getAnswer(user, fieldId, recordId)).answer };
    }
    if (answer.state === "checking") kickAiFields(user, { companyId: recordId, fieldIds: [fieldId] });
    return { answer };
  } catch (error) {
    return failure(error, "Couldn't clear your answer. Try again.");
  }
}

async function checkWeb(user: Awaited<ReturnType<typeof signedIn>>, companyId: string, fieldIds: string[]): Promise<CheckedRecord> {
  await markCompanyDue(user, companyId, fieldIds);
  return checkNowMessage(await checkCompanyNow(user, companyId, { fieldIds }), user);
}

export async function checkRecordAgainAction(object: AiFieldObject, recordId: string, fieldIds?: string[]): Promise<{ ok: true; message: string } | Failure> {
  try {
    const user = await signedIn();
    const fields = (await listAiFields(user, object)).filter((field) => !fieldIds || fieldIds.includes(field.id));
    const web = fields.filter((field) => field.source === "web").map((field) => field.id);
    const conversations = fields.filter((field) => field.source === "conversations").map((field) => field.id);
    const results = await Promise.all([
      ...(web.length > 0 ? [checkWeb(user, recordId, web)] : []),
      ...(conversations.length > 0 ? [checkRecordConversations(user, object, recordId, { fieldIds: conversations })] : []),
    ]);
    refreshRecord(object, recordId);
    const failed = results.find((result) => "error" in result);
    if (failed) return failed;
    const messages = results.flatMap((result) => ("message" in result ? [result.message] : []));
    return { ok: true, message: ["Checking…", "Checked."].find((message) => messages.includes(message)) ?? messages[0] ?? "Nothing to check" };
  } catch (error) {
    return failure(error, "Couldn't check again. Try again.");
  }
}

export async function createCompanyViewAction(name: string, params: string): Promise<{ view: CompanyView } | Failure> {
  try {
    const view = await createCompanyView(await signedIn(), { name, params });
    refreshLists();
    return { view };
  } catch (error) {
    return failure(error, "Couldn't save the view. Try again.");
  }
}

export async function updateCompanyViewAction(id: string, input: { name?: string; params?: string }): Promise<{ view: CompanyView } | Failure> {
  try {
    const view = await updateCompanyView(await signedIn(), id, input);
    refreshLists();
    return { view };
  } catch (error) {
    return failure(error, "Couldn't change the view. Try again.");
  }
}

export async function deleteCompanyViewAction(id: string): Promise<{ ok: true } | Failure> {
  try {
    await deleteCompanyView(await signedIn(), id);
    refreshLists();
    return { ok: true };
  } catch (error) {
    return failure(error, "Couldn't delete the view. Try again.");
  }
}
