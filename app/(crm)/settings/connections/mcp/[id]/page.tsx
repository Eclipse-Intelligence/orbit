import { notFound, redirect } from "next/navigation";
import McpServerDetail from "@/components/crm/mcp-server-detail";
import { getUserActor } from "@/lib/auth/user";
import { CrmError } from "@/lib/crm/errors";
import { getMcpServer } from "@/lib/mcp/servers";
import { toServerView } from "@/lib/mcp/view";

export const dynamic = "force-dynamic";

export default async function McpServerPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const { id } = await params;
  const server = await getMcpServer(user, id).catch((error) => {
    if (error instanceof CrmError && error.code === "not_found") return null;
    throw error;
  });
  if (!server) notFound();
  return <McpServerDetail key={`${server.id}-${server.updatedAt}-${server.checkedAt}`} initial={toServerView(server)} />;
}
