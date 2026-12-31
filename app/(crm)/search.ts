"use server";

import { getUserActor } from "@/lib/auth/user";
import { listCompanies } from "@/lib/crm/companies";
import { findContactsToLink, listContacts } from "@/lib/crm/contacts";
import { searchDocTags, searchMentions, type MentionOption, type TagOption } from "@/lib/crm/mention-search";
import { getClickUpPicker } from "@/lib/crm/clickup";
import { listOpportunities } from "@/lib/crm/opportunities";
import { detectPadRecords } from "@/lib/crm/task-pad";
import { searchTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import type { TaskLineSetup } from "@/lib/task-line";

export async function searchMentionsAction(query: string): Promise<MentionOption[]> {
  const user = await getUserActor();
  if (!user) return [];
  return searchMentions(user, query);
}

export async function searchDocTagsAction(query: string): Promise<TagOption[]> {
  const user = await getUserActor();
  if (!user || typeof query !== "string") return [];
  return searchDocTags(user, query);
}

async function taskLineSetup(user: UserActor, text: string): Promise<TaskLineSetup> {
  const [found, picker] = await Promise.all([
    text.length >= 3 ? detectPadRecords(user, text).catch(() => null) : null,
    getClickUpPicker(user).catch(() => null),
  ]);
  const list = picker?.lists.find((item) => item.id === picker.listId);
  return { found, clickup: list ? { id: list.id, name: list.name } : null };
}

export async function searchWorkspaceAction(query: string) {
  const user = await getUserActor();
  if (!user || typeof query !== "string" || !query.trim()) return { companies: [], contacts: [], opportunities: [], tasks: [], taskLine: null };
  const [companies, contacts, opportunities, tasks, taskLine] = await Promise.all([
    listCompanies(user, { query, limit: 8, sort: "name", order: "asc" }),
    listContacts(user, { query, limit: 8 }),
    listOpportunities(user, { query, limit: 8 }),
    searchTasks(user, query),
    taskLineSetup(user, query.trim()),
  ]);
  return {
    companies: companies.data,
    contacts: contacts.data,
    opportunities: opportunities.data,
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      dueAt: task.dueAt,
      dueHasTime: task.dueHasTime,
      completedAt: task.completedAt,
      tagged: task.ownerId !== user.userId && task.createdByUserId !== user.userId,
    })),
    taskLine,
  };
}

export async function searchContactsToLinkAction(companyId: string, query: string) {
  const user = await getUserActor();
  if (!user) return { contacts: [] };
  return { contacts: await findContactsToLink(user, companyId, query, 8) };
}

export async function searchContactsToFileAction(query: string) {
  const user = await getUserActor();
  if (!user) return { contacts: [] };
  return { contacts: await findContactsToLink(user, null, query, 8) };
}

export async function searchCompanyContactsAction(companyId: string, query: string) {
  const user = await getUserActor();
  if (!user) return { contacts: [] };
  const text = query.trim().slice(0, 200);
  const listed = await listContacts(user, { companyId, ...(text ? { query: text } : { sort: "name", order: "asc" }), limit: 20 });
  return { contacts: listed.data };
}
