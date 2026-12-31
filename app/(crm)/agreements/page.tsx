import { redirect } from "next/navigation";
import AgreementsScreen from "@/components/proposals/agreements-screen";
import { getUserActor } from "@/lib/auth/user";
import { listDocuments } from "@/lib/proposals/documents";
import { AGREEMENT_KINDS } from "@/lib/proposals/model";

export const dynamic = "force-dynamic";

export const metadata = { title: "Agreements" };

export default async function AgreementsPage() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const documents = await listDocuments(user, { kinds: AGREEMENT_KINDS });
  return (
    <AgreementsScreen
      viewer={{ id: user.userId, name: user.fullName || user.email, email: user.email, role: user.role, workspaceName: user.workspaceName }}
      documents={documents}
    />
  );
}
