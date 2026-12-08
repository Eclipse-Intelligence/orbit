"use server";

import { redirect } from "next/navigation";
import { getUserActor } from "@/lib/auth/user";
import type { ClickUpFolder } from "@/lib/clickup";
import { actionError } from "@/lib/companies";
import { linkCompanyProject, listProjectFolders } from "@/lib/crm/clickup-projects";
import type { Company } from "@/lib/crm/types";
import { revalidateRecordPages } from "@/lib/revalidate";

async function requireUser() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  return user;
}

export async function projectFoldersAction(): Promise<{ folders: ClickUpFolder[] } | { error: string }> {
  const user = await requireUser();
  try {
    return { folders: await listProjectFolders(user) };
  } catch (error) {
    return { error: actionError(error).error };
  }
}

export async function linkCompanyProjectAction(companyId: string, folderId: string | null): Promise<{ company: Company } | { error: string }> {
  const user = await requireUser();
  try {
    const company = await linkCompanyProject(user, companyId, folderId, { operation: "link_clickup_project", source: "web" });
    revalidateRecordPages();
    return { company };
  } catch (error) {
    return { error: actionError(error).error };
  }
}
