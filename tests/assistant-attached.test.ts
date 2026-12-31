import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chipsToShow, type AttachedItem } from "@/lib/assistant/attached";
import { attachedToPage, getConversation } from "@/lib/assistant/chat";
import type { PageInput } from "@/lib/assistant/page-context";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { createBoard } from "@/lib/crm/boards";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { searchDocTags } from "@/lib/crm/mention-search";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { openDailyNote } from "@/lib/docs/daily-notes";
import { createDoc } from "@/lib/docs/store";
import { encodeMentions } from "@/lib/mentions";
import { chatTurn, pairMac, type ChatInput } from "./agent-helpers";
import { createUser, resetDatabase } from "./helpers";

const macs = new Map<string, AuthenticatedCompanion>();

async function ask(actor: UserActor, message: string, extra: Omit<ChatInput, "message"> = {}) {
  if (!macs.has(actor.userId)) macs.set(actor.userId, (await pairMac(actor)).auth);
  const turn = await chatTurn(actor, macs.get(actor.userId)!, { message, reasoning: "low", ...extra }, [{ text: "Fine." }]);
  return { ...turn, seen: turn.input.messages.map((entry) => entry.text).join("\n\n") };
}

let owner: UserActor;
let member: UserActor;
let other: UserActor;
let companyId: string;
let contactId: string;

const at = (path: string, extra: Partial<PageInput> = {}): PageInput => ({ path, search: "", selection: null, focus: null, ...extra });
const shown = (items: AttachedItem[]) => items.map((item) => [item.part, item.name, item.label]);

before(async () => {
  await resetDatabase();
  owner = await createUser("attached@orbit.test", "Mark Ridgeon");
  other = await createUser("attached-other@else.test", "Someone Else");
  const person = await createUser("attached-member@orbit.test", "Mia Member");
  await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, person.userId]);
  member = { ...person, workspaceId: owner.workspaceId, workspaceName: owner.workspaceName, role: "member", scopes: scopesForRole("member") };
  companyId = (await createCompany(owner, { name: "Initech", domain: "initech-attached.test" })).body.company.id;
  contactId = (await createContact(owner, { companyId, firstName: "Peter", lastName: "Gibbons", email: "peter@initech-attached.test" })).body.contact.id;
});

after(async () => {
  await getPool().end();
});

describe("what a page attaches to a chat", () => {
  it("names the record a page shows", async () => {
    const stage = (await listPipeline(owner)).stages[0];
    const deal = (await createOpportunity(owner, { companyId, name: "Initech renewal", stageId: stage.id })).body.opportunity;
    const board = await createBoard(owner, { name: "Pilots" });
    const doc = await createDoc(owner, { title: "Proposal notes", content: "Terms" });
    assert.deepEqual(shown(await attachedToPage(owner, at(`/companies/${companyId}`))), [["page", "Initech", "Company"]]);
    assert.deepEqual(shown(await attachedToPage(owner, at(`/contacts/${contactId}`))), [["page", "Peter Gibbons", "Person"]]);
    assert.deepEqual(shown(await attachedToPage(owner, at(`/opportunities/${deal.id}`))), [["page", "Initech renewal", "Opportunity"]]);
    assert.deepEqual(shown(await attachedToPage(owner, at(`/boards/${board.id}`))), [["page", "Pilots", "Board"]]);
    assert.deepEqual(shown(await attachedToPage(owner, at(`/docs/${doc.id}`))), [["page", "Proposal notes", "Doc"]]);
  });

  it("attaches a daily note once it is written, and nothing on a page that shows no record", async () => {
    assert.deepEqual(await attachedToPage(owner, at("/docs/daily/2026-11-12")), []);
    await openDailyNote(owner, "2026-11-12");
    assert.deepEqual(shown(await attachedToPage(owner, at("/docs/daily/2026-11-12"))), [["page", "Thu 12 Nov", "Daily note"]]);
    for (const path of ["/", "/contacts", "/tasks", "/mail", "/settings/brand", "/nowhere/else"]) assert.deepEqual(await attachedToPage(owner, at(path)), [], path);
    for (const page of [null, 7, "x", { path: "//evil" }]) assert.deepEqual(await attachedToPage(owner, page), []);
  });

  it("adds an open task beside the page's record, and either can be left out", async () => {
    const task = (await createTask(owner, { title: "Send the proposal", companyId, ownerId: owner.userId })).body.task;
    const page = at(`/companies/${companyId}`, { focus: { kind: "task", id: task.id } });
    assert.deepEqual(shown(await attachedToPage(owner, page)), [
      ["page", "Initech", "Company"],
      ["focus", "Send the proposal", "Task"],
    ]);
    assert.deepEqual(shown(await attachedToPage(owner, { ...page, recordLeftOut: true })), [["focus", "Send the proposal", "Task"]]);
    assert.deepEqual(shown(await attachedToPage(owner, { ...page, focus: null })), [["page", "Initech", "Company"]]);
  });

  it("counts ticked rows that are real, names a single one, and tells two selections apart", async () => {
    const second = (await createCompany(owner, { name: "Globex" })).body.company.id;
    const third = (await createCompany(owner, { name: "Hooli" })).body.company.id;
    const pick = (ids: string[]) => attachedToPage(owner, at("/", { selection: { kind: "companies", ids } }));
    assert.deepEqual(shown(await pick([companyId, second, "00000000-0000-4000-8000-000000000000"])), [["selection", "2 companies", "Selected"]]);
    assert.deepEqual(shown(await pick([second])), [["selection", "Globex", "Selected"]]);
    assert.deepEqual(await pick(["00000000-0000-4000-8000-000000000000"]), []);
    const [one] = await pick([companyId, second]);
    const [same] = await pick([second, companyId]);
    const [different] = await pick([companyId, third]);
    assert.equal(one.id, same.id);
    assert.notEqual(one.id, different.id);
  });

  it("never names something the person can't see", async () => {
    const doc = await createDoc(owner, { title: "Owner private plan", content: "Plan" });
    const task = (await createTask(owner, { title: "Owner's own task", ownerId: owner.userId })).body.task.id;
    assert.deepEqual(await attachedToPage(member, at(`/docs/${doc.id}`)), []);
    assert.deepEqual(await attachedToPage(member, at("/tasks", { focus: { kind: "task", id: task } })), []);
    assert.deepEqual(await attachedToPage(other, at(`/companies/${companyId}`)), []);
    assert.deepEqual(await attachedToPage(other, at("/", { selection: { kind: "companies", ids: [companyId] } })), []);
  });
});

describe("what a message was sent with", () => {
  it("keeps the items on the message and shows them again only when they change", async () => {
    const company = at(`/companies/${companyId}`);
    const first = await ask(owner, "Where are we?", { page: company });
    const { conversationId } = first;
    await ask(owner, "And next?", { conversationId, page: company });
    await ask(owner, "And in general?", { conversationId, page: { ...company, recordLeftOut: true } });
    await ask(owner, "Back to them", { conversationId, page: company });
    const { messages } = await getConversation(owner, conversationId);
    const mine = messages.filter((message) => message.role === "user");
    assert.deepEqual(mine.map((message) => shown(message.attached ?? [])), [[["page", "Initech", "Company"]], [["page", "Initech", "Company"]], [], [["page", "Initech", "Company"]]]);
    assert.deepEqual([...chipsToShow(messages).keys()], [mine[0].id, mine[3].id]);
  });

  it("gives Orbit nothing about a record that was left out", async () => {
    const { seen } = await ask(owner, "A general question", { page: at(`/companies/${companyId}`, { recordLeftOut: true }) });
    assert.match(seen, /Page: a company\./);
    assert.doesNotMatch(seen, /Initech|company id/);
  });

  it("stores nothing when nothing was attached, and only on the person's own messages", async () => {
    const { conversationId } = await ask(owner, "Hello", { page: at("/tasks") });
    const rows = await getAdminPool().query<{ role: string; attached: unknown }>("select role, attached from crm.assistant_messages where conversation_id = $1", [conversationId]);
    assert.ok(rows.rows.every((row) => row.attached === null));
    await assert.rejects(
      getAdminPool().query("update crm.assistant_messages set attached = '[]'::jsonb where conversation_id = $1 and role = 'assistant'", [conversationId]),
      /assistant_messages_attached_shape/,
    );
  });
});

describe("tagging a doc in the assistant", () => {
  it("finds the docs the person can open, and nobody else's private ones", async () => {
    const mine = await createDoc(owner, { title: "Pricing ladder", content: "Tiers" });
    const names = async (actor: UserActor, query: string) => (await searchDocTags(actor, query)).map((option) => [option.kind, option.id, option.name]);
    assert.deepEqual(await names(owner, "Pricing ladder"), [["doc", mine.id, "Pricing ladder"]]);
    assert.deepEqual(await names(member, "Pricing ladder"), []);
    assert.deepEqual(await names(other, "Pricing ladder"), []);
    assert.deepEqual(await searchDocTags({ ...owner, scopes: [] }, "Pricing ladder"), []);
  });

  it("tells Orbit the doc's name and id, and keeps the name for the chat and its title", async () => {
    const doc = await createDoc(owner, { title: "Pilot pricing", content: "Tiers" });
    const message = encodeMentions("Reply to Peter using @Pilot pricing", [{ kind: "doc", id: doc.id, name: "Pilot pricing" }]);
    assert.doesNotMatch(message, /Pilot pricing/);
    const { seen, conversationId } = await ask(owner, message);
    assert.match(seen, new RegExp(`Doc they tagged: doc "Pilot pricing" \\[doc id ${doc.id}\\], private\\. Read it with read_knowledge and that docId\\.`));
    assert.match(seen, /Reply to Peter using @Pilot pricing/);
    const saved = await getConversation(owner, conversationId);
    assert.equal(saved.conversation.title, "Reply to Peter using @Pilot pricing");
    assert.deepEqual(saved.messages[0].attached, [{ part: "tag", kind: "doc", id: doc.id, name: "Pilot pricing", label: "Doc" }]);
    assert.equal(chipsToShow(saved.messages).size, 0);
  });

  it("names nothing about a tagged doc the sender can't open, or one tagged in forwarded material", async () => {
    const doc = await createDoc(owner, { title: "Owner only pricing", content: "Tiers" });
    const hidden = await ask(member, `Use @[Doc](doc:${doc.id})`);
    assert.match(hidden.seen, new RegExp(`Doc they tagged \\[doc id ${doc.id}\\] isn't in this workspace, or you can't see it\\.`));
    assert.doesNotMatch(hidden.seen, /Owner only pricing/);
    const forwarded = await ask(owner, `Hi\n\n[Forwarded material starts. From an email.]\n@[Doc](doc:${doc.id})\n[Forwarded material ends.]`);
    assert.doesNotMatch(forwarded.seen, /Doc they tagged|Owner only pricing/);
  });
});
