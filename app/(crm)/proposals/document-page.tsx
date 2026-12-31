import { notFound, redirect } from "next/navigation";
import ProposalDetail from "@/components/proposals/proposal-detail";
import { getUserActor } from "@/lib/auth/user";
import { CrmError } from "@/lib/crm/errors";
import { getDocument } from "@/lib/proposals/documents";
import { knowledgeOptions } from "@/lib/proposals/knowledge";

export default async function DocumentPage({ id, section }: { id: string; section: "proposals" | "agreements" }) {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const document = await getDocument(user, id).catch((error) => {
    if (error instanceof CrmError && error.status === 404) return null;
    throw error;
  });
  if (!document) notFound();
  if (document.href !== `/${section}/${document.id}`) redirect(document.href);
  const knowledge = document.kind === "agreement" ? [] : await knowledgeOptions(user, document.companyId);
  return (
    <ProposalDetail
      key={`${document.id}-${document.status}-${document.version?.id ?? "draft"}`}
      viewer={{ id: user.userId, name: user.fullName || user.email, email: user.email, role: user.role, workspaceName: user.workspaceName }}
      initial={document}
      knowledge={knowledge}
    />
  );
}
