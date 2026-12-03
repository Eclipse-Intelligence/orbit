import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { AGENT_MENTION_TOKEN } from "@/lib/assistant/agent-mention";
import { stopTaskRun, TASK_RUN_REQUEST } from "@/lib/assistant/task-run";
import { formatMentions } from "@/lib/chat/markdown";
import { readTaskDiscussion } from "@/lib/chat/task-discussion";
import { chatWorkSettled, createRoom, editMessage, openDiscussion, openDm, postFromWeb, postMessage } from "@/lib/crm/chat";
import { AGENT_DOC_UNAVAILABLE, describeDocMentions, docMentionTitles, DOC_ELSEWHERE, DOC_NOT_FOUND, DOC_REFERENCE_MAX, DOC_TOO_MANY } from "@/lib/crm/chat-docs";
import { scheduleMessage } from "@/lib/crm/chat-scheduled";
import { postTaskDiscussion } from "@/lib/chat/task-discussion";
import { searchChat } from "@/lib/crm/chat-search";
import { CrmError } from "@/lib/crm/errors";
import { scopesForRole } from "@/lib/crm/scopes";
import { addTaskParticipants, createTask } from "@/lib/crm/tasks";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { createWorkspace, workspaceActors } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { parseMentions } from "@/lib/docs/markdown";
import { createDoc } from "@/lib/docs/store";
import { chipRangesIn, encodeChatMentions } from "@/lib/chat/compose";
import { docMentionIds, DOC_MENTION_NAME, editableMentions, encodeMentions, expandMentions, liveMentions, MENTION_KINDS, mentionsIn, namedMentions, plainMentions, safeDocMentions, splitMentions, type Mention } from "@/lib/mentions";
import { pairMac } from "./agent-helpers";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const PROVENANCE = { operation: "doc_mentions_test", source: "test" };

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, workspace: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [workspace.workspaceId, user.userId, role]);
  return { ...user, workspaceId: workspace.workspaceId, workspaceName: workspace.workspaceName, role, scopes: scopesForRole(role) };
}

function docTag(id: string) {
  return `@[${DOC_MENTION_NAME}](doc:${id})`;
}

function memberTag(person: UserActor) {
  return `@[${person.fullName}](member:${person.userId})`;
}

function refused(pattern: RegExp) {
  return (error: unknown) => error instanceof CrmError && pattern.test(error.message);
}

async function tablesHolding(text: string) {
  const tables = await sql<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'crm' and table_type = 'BASE TABLE' order by table_name",
  );
  const found: Record<string, number> = {};
  for (const { table_name } of tables) {
    const rows = await sql<{ count: number }>(`select count(*)::int as count from crm.${table_name} t where t::text ilike $1`, [`%${text}%`]);
    if (rows[0].count > 0) found[table_name] = rows[0].count;
  }
  return found;
}

describe("doc references in mentions", () => {
  it("stores a doc by id only and keeps every other mention exactly as before", () => {
    const id = randomUUID();
    const person: Mention = { kind: "member", id: randomUUID(), name: "Ross Burke" };
    const doc: Mention = { kind: "doc", id, name: "Q3 pricing plan" };
    const body = encodeMentions(`@Ross Burke see @Q3 pricing plan`, [person, doc]);
    assert.equal(body, `@[Ross Burke](member:${person.id}) see @[Doc](doc:${id})`);
    assert.doesNotMatch(body, /Q3 pricing plan/);
    assert.deepEqual(mentionsIn(body), [person, { kind: "doc", id, name: "Doc" }]);
    assert.equal(plainMentions(body), "@Ross Burke see @Doc");
    assert.deepEqual(
      formatMentions(`**${docTag(id)}** and \`${docTag(id)}\``, "markdown").map((mention) => mention.kind),
      ["doc"],
    );
    const company = `@[Halden](company:${randomUUID()})`;
    assert.deepEqual(splitMentions(`${company} x`), [{ mention: mentionsIn(company)[0] }, { text: " x" }]);
    assert.equal(encodeMentions(plainMentions(company), mentionsIn(company)), company);
    assert.ok(!(MENTION_KINDS as readonly string[]).includes("doc"), "Docs keep their own record kinds");
    assert.deepEqual(parseMentions(`See ${docTag(id)}`), [], "a doc reference is never a Docs record mention");
  });

  it("edits a message with docs under neutral labels and saves the same body back, repeats included", () => {
    const first = randomUUID();
    const second = randomUUID();
    const sam = randomUUID();
    const body = `@[Sam](member:${sam}) ${docTag(first)} then ${docTag(second)} and ${docTag(first)} again`;
    const editable = editableMentions(body);
    assert.equal(editable.text, "@Sam @Doc then @Doc 2 and @Doc again");
    assert.equal(editable.mentions.length, 3);
    assert.equal(encodeChatMentions(editable.text, editable.mentions), body);
    const titled = `@[Q3 pricing plan](doc:${first}) and @[Q3 pricing plan](DOC:${first.toUpperCase()})`;
    assert.equal(plainMentions(`@[Q3 pricing plan](doc:${first})`), "@Doc");
    assert.equal(plainMentions(safeDocMentions(titled)), "@Doc and @Doc");
    assert.equal(safeDocMentions(titled), `${docTag(first)} and ${docTag(first)}`);
    assert.doesNotMatch(namedMentions(titled.slice(0, titled.indexOf(" and"))), /Q3/);
    assert.doesNotMatch(expandMentions(titled), /Q3 pricing plan \[doc/);
  });

  it("tokenises exactly what the composer chips: every repeat, never inside code, whatever the labels hold", () => {
    const doc: Mention = { kind: "doc", id: randomUUID(), name: "Doc" };
    const other: Mention = { kind: "doc", id: randomUUID(), name: "Doc 2" };
    const odd: Mention = { kind: "contact", id: randomUUID(), name: "Ann `Bee` Co" };
    const pieces = ["@Doc", "@Doc 2", "`@Doc`", "@Ann `Bee` Co", "**@Doc**", "x", "\n", "```\n@Doc\n```\n", "@Doc,", "`code` @Doc 2 `more`"];
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647);
    for (let round = 0; round < 400; round += 1) {
      const text = Array.from({ length: 1 + (next() % 8) }, () => pieces[next() % pieces.length]).join(" ");
      const mentions = [doc, other, odd];
      const body = encodeChatMentions(text, mentions);
      const chips = chipRangesIn(text, mentions);
      assert.equal(mentionsIn(body).length, chips.length, text);
      assert.equal(chipRangesIn(body, [doc, other]).length, 0, `no doc label survives: ${text}`);
      const editable = editableMentions(body);
      assert.equal(encodeChatMentions(editable.text, editable.mentions), body, `edit round trip: ${text}`);
    }
    assert.equal(encodeChatMentions("Read @Q3 pricing plan", [{ kind: "doc", id: doc.id, name: "Q3 pricing plan" }]), `Read ${docTag(doc.id)}`);
    assert.equal(chipRangesIn("@Ann `Bee` Co and @Ann `Bee` Co", [odd]).length, 2);
    assert.equal(chipRangesIn("`@Doc` and @Doc", [doc]).length, 1);
  });

  const pick = (known: Mention[], chosen: Mention) => [...known.filter((mention) => mention.id !== chosen.id), chosen];
  const composed = (text: string, known: Mention[]) => encodeChatMentions(text, liveMentions(text, known));

  it("keeps a teammate and a contact with the same name apart, in a new message and on edit", () => {
    const teammate: Mention = { kind: "member", id: randomUUID(), name: "Sam Jones" };
    const contact: Mention = { kind: "contact", id: randomUUID(), name: "Sam Jones" };
    const text = "@Sam Jones meet @Sam Jones";
    const body = composed(text, pick(pick([], teammate), contact));
    assert.equal(body, `@[Sam Jones](member:${teammate.id}) meet @[Sam Jones](contact:${contact.id})`);
    assert.deepEqual(mentionsIn(body), [teammate, contact]);
    const editable = editableMentions(body);
    assert.equal(editable.text, text);
    assert.equal(composed(editable.text, editable.mentions), body);
    assert.equal(composed(`${editable.text} today`, editable.mentions), `${body} today`);
    assert.deepEqual(formatMentions(composed(editable.text, editable.mentions), "markdown").filter((mention) => mention.kind === "member").map((mention) => mention.id), [teammate.id]);
  });

  it("never matches a shorter label inside a longer word", () => {
    const doc: Mention = { kind: "doc", id: randomUUID(), name: "Doc" };
    const sam: Mention = { kind: "member", id: randomUUID(), name: "Sam" };
    assert.equal(composed("See @Docs page and @Samantha", [doc, sam]), "See @Docs page and @Samantha");
    assert.deepEqual(liveMentions("See @Docs page and @Samantha", [doc, sam]), []);
    assert.deepEqual(chipRangesIn("@Docs @Samantha @Sam_x @Sam2", [doc, sam]), []);
    assert.equal(composed("@Doc, @Sam.", [doc, sam]), `${docTag(doc.id)}, @[Sam](member:${sam.id}).`);
    assert.equal(composed("@Samantha and @Sam", [doc, sam]), `@Samantha and @[Sam](member:${sam.id})`);
  });

  it("sends plain @Doc text without a picked doc as text", () => {
    const sam: Mention = { kind: "member", id: randomUUID(), name: "Sam" };
    assert.equal(composed("Read @Doc first @Sam", [sam]), `Read @Doc first @[Sam](member:${sam.id})`);
    assert.deepEqual(docMentionIds(composed("Read @Doc and @Doc 2", [])), []);
  });
});

describe("doc references in discussions", () => {
  let mark: UserActor;
  let sam: UserActor;
  let priya: UserActor;
  let markElsewhere: UserActor;
  let privateDoc: { id: string; title: string };
  let sharedDoc: { id: string; title: string };
  let samDoc: { id: string; title: string };
  let otherWorkspaceDoc: { id: string; title: string };

  before(async () => {
    await resetDatabase();
    mark = await createUser("doc-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("doc-sam@orbit.test", "Sam Taylor"), mark, "member");
    priya = await join(await createUser("doc-priya@orbit.test", "Priya Shah"), mark, "member");
    const workspace = await createWorkspace(mark, { name: "Mark Ridgeon" });
    markElsewhere = (await workspaceActors(mark)).find((actor) => actor.workspaceId === workspace.id)!;
    const made = async (actor: UserActor, title: string, shared = false) => {
      const doc = await createDoc(actor, { title, content: "Notes", shared }, PROVENANCE);
      return { id: doc.id, title };
    };
    privateDoc = await made(mark, "Zebrafinch acquisition plan");
    sharedDoc = await made(mark, "Halden onboarding checklist", true);
    samDoc = await made(sam, "Sam's quiet notes");
    otherWorkspaceDoc = await made(markElsewhere, "Ridgeon side project");
  });

  after(async () => {
    await chatWorkSettled();
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  async function taskFor(title: string) {
    const created = (await createTask(mark, { title, ownerId: mark.userId }, { provenance: PROVENANCE })).body.task;
    await addTaskParticipants(mark, created.id, [sam.userId]);
    return created;
  }

  it("shows a doc's title only to people who can read it, resolved per viewer", async () => {
    const task = await taskFor("Prepare the Halden board pack");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    const post = await postMessage(mark, { conversationId, body: `${memberTag(sam)} read ${docTag(privateDoc.id)} and ${docTag(sharedDoc.id)}`, format: "markdown" });
    assert.doesNotMatch(post.message.body, new RegExp(privateDoc.title));
    assert.deepEqual(await docMentionTitles(mark, conversationId, [privateDoc.id, sharedDoc.id]), { [privateDoc.id]: privateDoc.title, [sharedDoc.id]: sharedDoc.title });
    assert.deepEqual(await docMentionTitles(sam, conversationId, [privateDoc.id, sharedDoc.id]), { [privateDoc.id]: null, [sharedDoc.id]: sharedDoc.title });
    assert.deepEqual(await docMentionTitles(priya, conversationId, [sharedDoc.id]), { [sharedDoc.id]: null }, "someone who can't see the task learns nothing");
    assert.deepEqual(await docMentionTitles(mark, conversationId, [otherWorkspaceDoc.id]), { [otherWorkspaceDoc.id]: null }, "a doc from another workspace never resolves here");
  });

  it("refuses a doc the sender can't read, one from another workspace, and docs outside task and doc discussions", async () => {
    const task = await taskFor("Draft Vela renewal terms");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    await assert.rejects(postMessage(mark, { conversationId, body: `See ${docTag(samDoc.id)}` }), refused(new RegExp(DOC_NOT_FOUND)));
    await assert.rejects(postMessage(mark, { conversationId, body: `See ${docTag(otherWorkspaceDoc.id)}` }), refused(new RegExp(DOC_NOT_FOUND)));
    await assert.rejects(postMessage(mark, { conversationId, body: `See ${docTag(randomUUID())}` }), refused(new RegExp(DOC_NOT_FOUND)));
    const dm = await openDm(mark, sam.userId);
    await assert.rejects(postMessage(mark, { conversationId: dm.id, body: `See ${docTag(sharedDoc.id)}` }), refused(new RegExp(DOC_ELSEWHERE)));
    const count = await sql<{ count: number }>("select count(*)::int as count from crm.chat_messages where conversation_id in ($1, $2)", [conversationId, dm.id]);
    assert.equal(count[0].count, 0, "nothing was saved");
  });

  it("lets an edit keep a doc the author can no longer read, but not add one", async () => {
    const task = await taskFor("Collect Leeds quotes");
    const { conversationId } = await openDiscussion(sam, { kind: "task", id: task.id });
    const post = await postMessage(sam, { conversationId, body: `Mine: ${docTag(samDoc.id)}` });
    await sql("update crm.pages set user_id = $2 where id = $1", [samDoc.id, mark.userId]);
    try {
      const kept = await editMessage(sam, post.message.id, `Mine, edited: ${docTag(samDoc.id)}`);
      assert.match(kept.body, /edited/);
      await assert.rejects(editMessage(sam, post.message.id, `Mine: ${docTag(samDoc.id)} and ${docTag(privateDoc.id)}`), refused(new RegExp(DOC_NOT_FOUND)));
    } finally {
      await sql("update crm.pages set user_id = $2 where id = $1", [samDoc.id, sam.userId]);
    }
  });

  it("never writes a private doc's title anywhere while posting, alerting and searching", async () => {
    const task = await taskFor("Send the Zebrafinch summary");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    const before = await tablesHolding(privateDoc.title);
    await postMessage(mark, { conversationId, body: `${memberTag(sam)} budget is in ${docTag(privateDoc.id)}`, format: "markdown" });
    await chatWorkSettled();
    const alerts = await sql<{ title: string; body: string | null }>("select title, body from crm.notifications where user_id = $1", [sam.userId]);
    assert.ok(alerts.length > 0, "Sam was alerted");
    assert.deepEqual(await tablesHolding(privateDoc.title), before);
    const found = await searchChat(sam, { text: "Zebrafinch acquisition" });
    assert.equal(found.hits.filter((hit) => hit.conversationId === conversationId).length, 0);
    const budget = await searchChat(sam, { text: "budget is in" });
    const hit = budget.hits.find((item) => item.conversationId === conversationId);
    assert.ok(hit);
    assert.doesNotMatch(`${hit.excerpt} ${hit.text ?? ""}`, new RegExp(privateDoc.title));
  });

  it("stores every doc reference as the neutral token from every writer, so no title reaches the database", async () => {
    const task = await taskFor("Price the Zebrafinch deal");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    const before = await tablesHolding(privateDoc.title);
    const titled = `@[${privateDoc.title}](doc:${privateDoc.id})`;
    const shouted = `@[${privateDoc.title}](DOC:${privateDoc.id.toUpperCase()})`;
    const composed = encodeChatMentions(`See @${privateDoc.title}`, [{ kind: "doc", id: privateDoc.id, name: privateDoc.title }]);
    const viaComposer = await postFromWeb(mark, { conversationId, body: composed, format: "markdown", clientKey: randomUUID() });
    assert.equal(viaComposer.message.body, `See ${docTag(privateDoc.id)}`);
    const direct = await postMessage(mark, { conversationId, body: `Raw ${titled} and ${shouted}`, format: "markdown" });
    assert.equal(direct.message.body, `Raw ${docTag(privateDoc.id)} and ${docTag(privateDoc.id)}`);
    const tool = await postTaskDiscussion(mark, { taskId: task.id, text: `Tool ${titled}` }, { mentions: "tag" });
    assert.equal(tool.message.text, `Tool ${docTag(privateDoc.id)}`);
    const edited = await editMessage(mark, direct.message.id, `Edited ${titled}`);
    assert.equal(edited.body, `Edited ${docTag(privateDoc.id)}`);
    const room = await createRoom(mark, { name: "Zebrafinch room", memberIds: [sam.userId] });
    await assert.rejects(
      scheduleMessage(mark, { id: randomUUID(), conversationId: room.id, body: `Later ${titled}`, format: "markdown", sendAt: new Date(Date.now() + 3_600_000).toISOString() }),
      refused(new RegExp(DOC_ELSEWHERE)),
    );
    await chatWorkSettled();
    assert.deepEqual(await tablesHolding(privateDoc.title), before);
    const search = await searchChat(sam, { text: "Zebrafinch acquisition" });
    assert.equal(search.hits.length, 0);
  });

  it("checks doc tokens with the same parser that resolves them, inside code and in any case", async () => {
    const task = await taskFor("Check Zebrafinch code refs");
    const { conversationId } = await openDiscussion(sam, { kind: "task", id: task.id });
    await assert.rejects(postMessage(sam, { conversationId, body: `\`${docTag(privateDoc.id)}\``, format: "markdown" }), refused(new RegExp(DOC_NOT_FOUND)));
    await assert.rejects(postMessage(sam, { conversationId, body: `@[x](DOC:${privateDoc.id.toUpperCase()})`, format: "markdown" }), refused(new RegExp(DOC_NOT_FOUND)));
    const many = Array.from({ length: DOC_REFERENCE_MAX + 1 }, () => docTag(randomUUID())).join(" ");
    await assert.rejects(postMessage(sam, { conversationId, body: `\`\`\`\n${many}\n\`\`\``, format: "markdown" }), refused(new RegExp(DOC_TOO_MANY.replace(/[.]/g, "\\."))));
  });

  it("names a doc to whoever reads the discussion for the agent only when they can read it", async () => {
    const task = await taskFor("Write the Zebrafinch brief");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    await postMessage(mark, { conversationId, body: `Use ${docTag(privateDoc.id)}`, format: "markdown" });
    const owner = await readTaskDiscussion(mark, { taskId: task.id });
    assert.equal(owner.messages?.[0].text, `Use doc "${privateDoc.title}" [docId ${privateDoc.id}]`);
    const tagged = await readTaskDiscussion(sam, { taskId: task.id });
    assert.equal(tagged.messages?.[0].text, `Use ${AGENT_DOC_UNAVAILABLE}`);
    assert.equal(await describeDocMentions(mark, mark.workspaceId, `x ${docTag(otherWorkspaceDoc.id)}`), `x ${AGENT_DOC_UNAVAILABLE}`);
  });

  it("tells Orbit Agent the doc's id when the owner mentions it with a doc", async () => {
    await pairMac(mark);
    const task = await taskFor("Prepare Zebrafinch call");
    const { conversationId } = await openDiscussion(mark, { kind: "task", id: task.id });
    await postFromWeb(mark, { conversationId, body: `${AGENT_MENTION_TOKEN} read ${docTag(privateDoc.id)} first`, format: "markdown", clientKey: randomUUID() });
    await chatWorkSettled();
    const rows = await sql<{ content: string }>(
      `select m.content from crm.assistant_messages m join crm.assistant_conversations c on c.id = m.conversation_id
       where c.task_id = $1 and m.role = 'user' order by m.seq`,
      [task.id],
    );
    assert.ok(rows[0]?.content.startsWith(TASK_RUN_REQUEST), rows.map((row) => row.content).join("\n"));
    assert.match(rows[0].content, new RegExp(`read doc "${privateDoc.title}" \\[docId ${privateDoc.id}\\] first`));
    await stopTaskRun(mark, task.id);
  });
});
