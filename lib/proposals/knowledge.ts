import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import { likePattern } from "@/lib/crm/normalize";
import type { UserActor } from "@/lib/crm/types";
import { listKnowledge } from "@/lib/knowledge/store";

export async function knowledgeOptions(actor: UserActor, companyId: string | null) {
  const [company, eclipse] = await Promise.all([
    companyId ? listKnowledge(actor, { companyId }).catch(() => []) : Promise.resolve([]),
    listKnowledge(actor, { eclipse: true }).catch(() => []),
  ]);
  const usable = (items: typeof eclipse) => items.filter((item) => item.status !== "failed" && !(item.kind === "file" && item.status === "pending"));
  return [
    ...usable(company).map((item) => ({ id: item.id, title: item.title, kind: item.kind, group: item.companyName ?? "Company" })),
    ...usable(eclipse).map((item) => ({ id: item.id, title: item.title, kind: item.kind, group: actor.workspaceName || "Your business" })),
  ];
}

export type PdfPick = { id: string; title: string; companyId: string | null; place: string };

const PDFS_SHOWN = 5;

export async function agreementPdfs(actor: UserActor, input: { query: string; companyId: string | null }): Promise<PdfPick[]> {
  const text = input.query.replace(/\s+/g, " ").trim().slice(0, 120);
  const companyId = input.companyId && isUuid(input.companyId) ? input.companyId : null;
  const found = await withActor(actor, (db) =>
    db.query<{ id: string; title: string; company_id: string | null; company_name: string | null }>(
      `select i.id, i.title, i.company_id, co.name as company_name
       from crm.knowledge_items i left join crm.companies co on co.id = i.company_id
       where i.workspace_id = $1 and i.archived_at is null and i.file_path is not null
         and (i.mime_type = 'application/pdf' or i.file_path ilike '%.pdf')
         and not (i.kind = 'file' and i.status = 'pending')
         and (i.scope = 'eclipse' or i.company_id = $2)
         and i.title ilike $3 escape '\\'
       order by i.company_id is null, i.created_at desc
       limit $4`,
      [actor.workspaceId, companyId, likePattern(text), PDFS_SHOWN],
    ),
  );
  return found.rows.map((row) => ({ id: row.id, title: row.title, companyId: row.company_id, place: row.company_name ?? (actor.workspaceName || "Your business") }));
}
