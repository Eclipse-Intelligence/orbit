"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUserActor } from "@/lib/auth/user";
import { boardCardContext, boardChangeMarker, EMPTY_CARD_CONTEXT, type CardContext } from "@/lib/crm/board-cards";
import { archiveBoard, createBoard, updateBoard } from "@/lib/crm/boards";
import { CrmError } from "@/lib/crm/errors";
import { archiveOpportunity, updateOpportunity } from "@/lib/crm/opportunities";
import type { BoardSummary, Opportunity, OpportunityWrite } from "@/lib/crm/types";

async function requireUser() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  return user;
}

function failure(error: unknown, fallback: string) {
  return { error: error instanceof CrmError ? error.message : fallback };
}

function refresh() {
  revalidatePath("/", "layout");
}

export async function createBoardAction(name: string): Promise<{ board?: BoardSummary; error?: string }> {
  const user = await requireUser();
  try {
    const board = await createBoard(user, { name });
    refresh();
    return { board };
  } catch (error) {
    return failure(error, "Couldn't create the board. Try again.");
  }
}

export async function updateBoardAction(
  id: string,
  input: { name?: string; addOnWon?: boolean },
): Promise<{ board?: BoardSummary; error?: string }> {
  const user = await requireUser();
  try {
    const board = await updateBoard(user, id, input);
    refresh();
    return { board };
  } catch (error) {
    return failure(error, "Couldn't save the board. Try again.");
  }
}

export async function archiveBoardAction(id: string): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await archiveBoard(user, id);
    refresh();
    return {};
  } catch (error) {
    return failure(error, "Couldn't delete the board. Try again.");
  }
}

export async function removeCardAction(id: string): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await archiveOpportunity(user, id, { provenance: { operation: "remove_from_board", source: "web" } });
    refresh();
    return {};
  } catch (error) {
    return failure(error, "Couldn't remove it from the board. Try again.");
  }
}

export async function cardContextAction(opportunityId: string): Promise<CardContext & { error?: string }> {
  const user = await requireUser();
  try {
    return await boardCardContext(user, opportunityId);
  } catch (error) {
    return { ...EMPTY_CARD_CONTEXT, ...failure(error, "Couldn't open this card. Try again.") };
  }
}

export type CardPatch = Pick<
  OpportunityWrite,
  "companyId" | "primaryContactId" | "stageId" | "name" | "value" | "currency" | "expectedCloseDate" | "ownerId" | "description"
>;

const CARD_FIELDS: (keyof CardPatch)[] = [
  "companyId",
  "primaryContactId",
  "stageId",
  "name",
  "value",
  "currency",
  "expectedCloseDate",
  "ownerId",
  "description",
];

export async function saveCardAction(id: string, patch: CardPatch): Promise<{ opportunity?: Opportunity; error?: string }> {
  const user = await requireUser();
  const write: OpportunityWrite = {};
  for (const key of CARD_FIELDS) {
    if (patch[key] !== undefined) Object.assign(write, { [key]: patch[key] });
  }
  try {
    const result = await updateOpportunity(user, id, write, { provenance: { operation: "update_opportunity", source: "web" } });
    refresh();
    return { opportunity: result.body.opportunity };
  } catch (error) {
    return failure(error, "Couldn't save. Try again.");
  }
}

export async function boardChangesAction(pipelineId: string): Promise<{ marker?: string; error?: string }> {
  const user = await requireUser();
  try {
    return { marker: await boardChangeMarker(user, pipelineId) };
  } catch (error) {
    return failure(error, "Couldn't check for changes.");
  }
}
