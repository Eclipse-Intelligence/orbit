"use server";

import { headers } from "next/headers";
import { getUserActor } from "@/lib/auth/user";
import { clientIp } from "@/lib/booking/book";
import { CrmError } from "@/lib/crm/errors";
import { listContacts } from "@/lib/crm/contacts";
import {
  createProduct,
  createTemplate,
  listProducts,
  listTemplates,
  updateProduct,
  updateTemplate,
  type Product,
  type ProductInput,
  type Template,
} from "@/lib/proposals/catalogue";
import {
  archiveDocument,
  countersignDocument,
  createAgreement,
  createDocument,
  getDocument,
  reviseDocument,
  sendDocument,
  updateDocument,
  withdrawDocument,
  type DocumentDetail,
} from "@/lib/proposals/documents";
import { agreementPdfs, type PdfPick } from "@/lib/proposals/knowledge";

import { prepareProposalImage } from "@/lib/proposals/media";
import { addStep, emailOpenSteps, moveStep, removeStep, updateStep } from "@/lib/proposals/steps";
import type { Step } from "@/lib/proposals/model";

type Result<T> = { data?: T; error?: string };

async function run<T>(work: (user: NonNullable<Awaited<ReturnType<typeof getUserActor>>>) => Promise<T>): Promise<Result<T>> {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return { data: await work(user) };
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error("Proposal action failed", error);
    return { error: "That didn't work. Try again." };
  }
}

export async function saveProductAction(id: string | null, input: ProductInput & { archived?: boolean }): Promise<Result<Product>> {
  return run((user) => (id ? updateProduct(user, id, input, { operation: "update_product", source: "web" }) : createProduct(user, input, { operation: "create_product", source: "web" })));
}

export async function createTemplateAction(input: { name?: string; kind?: string; starter?: string; copyOf?: string }): Promise<Result<Template>> {
  return run((user) => createTemplate(user, input, { operation: "create_template", source: "web" }));
}

export async function saveTemplateAction(id: string, input: { name?: string; status?: string; blocks?: unknown; settings?: unknown }): Promise<Result<Template>> {
  return run((user) => updateTemplate(user, id, input, { operation: "update_template", source: "web" }));
}

export async function createProposalAction(input: {
  templateId: string;
  companyId?: string;
  contactId: string;
  currency: string;
  items: { productId: string; quantity: number }[];
  title?: string;
}): Promise<Result<string>> {
  return run((user) => createDocument(user, input, { operation: "create_proposal", source: "web" }));
}

export async function createAgreementAction(input: { docId?: string; itemId?: string; contactId: string; title?: string }): Promise<Result<string>> {
  return run((user) => createAgreement(user, input, { operation: "create_agreement", source: "web" }));
}

export async function searchAgreementPdfsAction(query: string, companyId: string | null): Promise<Result<PdfPick[]>> {
  return run((user) => agreementPdfs(user, { query, companyId }));
}

export async function readProposalAction(id: string): Promise<Result<DocumentDetail>> {
  return run((user) => getDocument(user, id));
}

export async function saveProposalAction(id: string, input: Record<string, unknown>): Promise<Result<DocumentDetail>> {
  return run(async (user) => {
    await updateDocument(user, id, input, { operation: "update_proposal", source: "web" });
    return getDocument(user, id);
  });
}

export async function sendProposalAction(
  id: string,
  input: { subject?: string; message?: string; from?: string; email: boolean },
): Promise<Result<{ detail: DocumentDetail; url: string; warning: string | null }>> {
  return run(async (user) => {
    const sent = await sendDocument(user, id, input, { provenance: { operation: "send_proposal", source: "web" } });
    return { detail: await getDocument(user, id), url: sent.url, warning: sent.warning };
  });
}

export async function changeProposalAction(id: string, action: "revise" | "withdraw" | "archive" | "unarchive"): Promise<Result<DocumentDetail | null>> {
  return run(async (user) => {
    if (action === "revise") await reviseDocument(user, id, { operation: "revise_proposal", source: "web" });
    else if (action === "withdraw") await withdrawDocument(user, id, { operation: "withdraw_proposal", source: "web" });
    else {
      const detail = await getDocument(user, id);
      await archiveDocument(user, id, action === "archive");
      if (action === "archive" && detail.status === "draft") return null;
    }
    return getDocument(user, id);
  });
}

export async function countersignAction(id: string, input: { signatureText: string; title?: string; signatureImage?: string | null }): Promise<Result<DocumentDetail & { emailed: boolean }>> {
  const store = await headers();
  return run((user) => countersignDocument(user, id, input, { ip: clientIp(store), userAgent: store.get("user-agent") }));
}

export async function proposalOptionsAction(companyId: string | null): Promise<
  Result<{ templates: Template[]; products: Product[]; contacts: { id: string; name: string; email: string | null; jobTitle: string | null }[] }>
> {
  return run(async (user) => {
    const [templates, products, contacts] = await Promise.all([
      listTemplates(user, { status: "usable" }),
      listProducts(user),
      companyId ? listContacts(user, { companyId, limit: 100 }) : Promise.resolve({ data: [] }),
    ]);
    return {
      templates,
      products,
      contacts: contacts.data.map((contact) => ({ id: contact.id, name: contact.name, email: contact.email, jobTitle: contact.jobTitle })),
    };
  });
}

export async function prepareProposalImageAction(file: { name: string; size: number; contentType: string }): Promise<Result<{ uploadUrl: string; url: string }>> {
  return run((user) => prepareProposalImage(user, file));
}

export async function addStepAction(documentId: string, input: { title: string; side: "client" | "us"; dueDate: string | null }): Promise<Result<Step[]>> {
  return run((user) => addStep(user, documentId, input, { operation: "add_step", source: "web" }));
}

export async function updateStepAction(stepId: string, input: { title?: string; side?: "client" | "us"; dueDate?: string | null; done?: boolean }): Promise<Result<Step[]>> {
  return run((user) => updateStep(user, stepId, input, { operation: "update_step", source: "web" }));
}

export async function moveStepAction(stepId: string, by: -1 | 1): Promise<Result<Step[]>> {
  return run((user) => moveStep(user, stepId, by, { operation: "move_step", source: "web" }));
}

export async function removeStepAction(stepId: string): Promise<Result<Step[]>> {
  return run((user) => removeStep(user, stepId, { operation: "remove_step", source: "web" }));
}

export async function emailStepsAction(documentId: string): Promise<Result<{ warning: string | null }>> {
  return run(async (user) => {
    const document = await getDocument(user, documentId);
    if (!document.link) throw new CrmError("invalid_input", "Send the proposal first.", 400);
    return emailOpenSteps(user, documentId, document.link);
  });
}
