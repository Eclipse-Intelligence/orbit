import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { contextText, fullContext, inParts, wholeContext, withoutRepeats, withWholeContext } from "@/lib/crm/full-context";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import { prepareTask, startMorningPass } from "@/lib/crm/task-prepare";
import { taskDetail } from "@/lib/crm/task-detail";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { LlmError, refusedByGateway } from "@/lib/llm";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const saved = { key: process.env.LLM_API_KEY, secret: process.env.CRON_SECRET, site: process.env.SITE_URL };
const long = (label: string, length: number) => `${label} starts. ${"They talked it through at length. ".repeat(Math.ceil(length / 33))}${label} ends.`;

let mark: UserActor;
let sam: UserActor;
let company: string;
let jane: string;
let opportunity: string;
let source: string;
const folders: Record<string, string> = {};
let counter = 0;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function box(actor: UserActor) {
  const connection = (await sql<{ id: string }>("insert into crm.mailbox_connections (workspace_id, user_id, provider, email, status, refresh_token) values ($1, $2, 'microsoft', $3, 'connected', 'x') returning id", [actor.workspaceId, actor.userId, actor.email]))[0].id;
  const id = (await sql<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, connection_id, email) values ($1, $2, $3, $4) returning id", [actor.workspaceId, actor.userId, connection, actor.email]))[0].id;
  for (const role of ["inbox", "junk", "trash"]) {
    folders[`${actor.userId}:${role}`] = (await sql<{ id: string }>("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, name, role) values ($1, $2, $3, $4, $4, $4) returning id", [actor.workspaceId, actor.userId, id, role]))[0].id;
  }
  return id;
}

async function email(actor: UserActor, sourceId: string, values: { from?: string; to?: string; subject?: string; body: string; at?: string; role?: string; thread?: string; messageId?: string }) {
  counter += 1;
  await sql(
    `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, internet_message_id, thread_key, subject, body_text, from_email, to_recipients, cc_recipients, sent_at, received_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, '[]'::jsonb, $12, $12)`,
    [actor.workspaceId, actor.userId, sourceId, folders[`${actor.userId}:${values.role ?? "inbox"}`], `full-${counter}`, values.messageId ?? `<full-${counter}@mail.test>`, values.thread ?? `t-${counter}`, values.subject ?? "Hello", values.body,
      values.from ?? "jane@full-context.test", JSON.stringify([{ name: "", address: values.to ?? actor.email }]), values.at ?? "2026-11-05T09:00:00Z"],
  );
}

async function read(actor: UserActor, scope: Partial<Parameters<typeof fullContext>[1]> = {}) {
  return contextText(await fullContext(actor, { contactIds: [jane], companyIds: [], opportunityIds: [], ...scope }, { deadline: Date.now() + 60_000 }));
}

function model(reply: (system: string) => unknown) {
  const calls: { model: string; max_tokens: number; reasoning_effort?: string; messages: { content: string }[] }[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(reply(body.messages[0].content)) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, calls };
}

before(async () => {
  process.env.LLM_API_KEY = "test-key";
  await resetDatabase();
  mark = await createUser("mark@full.test", "Mark Ridgeon");
  const joined = await createUser("sam@full.test", "Sam Okafor");
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, joined.userId]);
  sam = { ...joined, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role: "member", scopes: scopesForRole("member") };
  company = (await createCompany(mark, { name: "Full Context Ltd", domain: "full-context.test" })).body.company.id;
  jane = (await createContact(mark, { companyId: company, firstName: "Jane", lastName: "Cooper", email: "jane@full-context.test" })).body.contact.id;
  await createContact(mark, { companyId: company, firstName: "Raj", lastName: "Mehta", email: "raj@full-context.test" });
  opportunity = (await createOpportunity(mark, { companyId: company, name: "Full rollout", stageId: (await listPipeline(mark)).stages[0].id, value: 48000, currency: "GBP", primaryContactId: jane })).body.opportunity.id;
  source = await box(mark);
  const theirs = await box(sam);
  for (let index = 0; index < 30; index += 1) {
    const activity = (await createActivity(mark, { type: "call", title: `Call ${index}`, body: long(`Note ${index}`, 9_000), contactId: jane, occurredAt: new Date(Date.UTC(2026, 9, 1 + index)).toISOString() })).body.activity.id;
    if (index === 0) {
      await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, summary, status) values ($1, $2, $3, $4, 'manual', $5, 'Short summary.', 'ready')", [mark.workspaceId, activity, jane, company, long("Transcript", 200_000)]);
    }
  }
  for (let index = 0; index < 25; index += 1) await email(mark, source, { body: long(`Email ${index}`, 9_000) });
  await email(mark, source, { from: "raj@full-context.test", body: "Raj says finance signs on the 12th." });
  await email(mark, source, { from: mark.email, to: "Jane@Full-Context.TEST", body: "Sent to an address in capitals." });
  await email(mark, source, { role: "junk", body: "Junk mail body." });
  await email(mark, source, { from: "someone@else.test", thread: "linked", body: "The linked conversation." });
  await email(mark, source, { from: "someone@unrelated.test", body: "A different client's secret." });
  await email(mark, source, { messageId: "<twice@mail.test>", body: "Filed twice." });
  await email(mark, source, { messageId: "<twice@mail.test>", body: "Filed twice." });
  await email(sam, theirs, { body: "Only Sam may read this." });
});

after(async () => {
  for (const [name, value] of [["LLM_API_KEY", saved.key], ["CRON_SECRET", saved.secret], ["SITE_URL", saved.site]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await getPool().end();
  await getAdminPool().end();
});

describe("everything about a relationship", () => {
  it("reads every note, email and transcript to its last word", async () => {
    const text = await read(mark);
    for (let index = 0; index < 30; index += 1) assert.ok(text.includes(`Note ${index} ends.`), `note ${index}`);
    for (let index = 0; index < 25; index += 1) assert.ok(text.includes(`Email ${index} ends.`), `email ${index}`);
    assert.ok(text.includes("Transcript starts.") && text.includes("Transcript ends."));
  });

  it("reads email with everyone at the company, whatever the task is linked to", async () => {
    for (const scope of [{}, { contactIds: [], companyIds: [company] }, { contactIds: [], opportunityIds: [opportunity] }]) {
      const text = await read(mark, scope);
      assert.match(text, /Raj says finance signs on the 12th\./);
      assert.match(text, /Sent to an address in capitals\./);
      assert.match(text, /Full rollout: open/);
      assert.equal(text.split("Filed twice.").length, 2);
      assert.doesNotMatch(text, /Junk mail body|different client's secret/);
    }
  });

  it("adds the conversation a task came from", async () => {
    assert.doesNotMatch(await read(mark), /The linked conversation\./);
    assert.match(await read(mark, { thread: { sourceId: source, key: "linked" } }), /The linked conversation\./);
  });

  it("never reads a teammate's mailbox, tasks or private docs", async () => {
    await createTask(mark, { title: "Mark's private task", ownerId: mark.userId, contactId: jane });
    const page = (await sql<{ id: string }>("insert into crm.pages (workspace_id, user_id, kind, title, content) values ($1, $2, 'note', 'Private doc', 'Mark wrote this privately.') returning id", [mark.workspaceId, mark.userId]))[0].id;
    await sql("insert into crm.page_links (workspace_id, page_id, target_kind, target_record_id, label) values ($1, $2, 'contact', $3, 'Jane')", [mark.workspaceId, page, jane]);
    const own = await read(mark);
    assert.match(own, /Mark's private task/);
    assert.match(own, /Mark wrote this privately\./);
    assert.doesNotMatch(own, /Only Sam may read this/);
    const other = await read(sam);
    assert.match(other, /Only Sam may read this/);
    assert.doesNotMatch(other, /Mark's private task|Mark wrote this privately|Email 1 ends/);
  });
});

describe("fields and notes people type", () => {
  it("reads the opportunity's description, company news and untimed daily notes", async () => {
    await sql("update crm.opportunities set description = 'Wants the Leeds site first.' where id = $1", [opportunity]);
    await sql("insert into crm.market_notes (workspace_id, kind, headline, summary, company_id) values ($1, 'signal', 'Fourth clinic opens', 'In March.', $2)", [mark.workspaceId, company]);
    const daily = (await sql<{ id: string }>("insert into crm.pages (workspace_id, user_id, kind, daily_date, title, content) values ($1, $2, 'daily', '2026-11-20', '', $3) returning id", [mark.workspaceId, mark.userId, `Ring @[Jane](contact:${jane}) first.\n\nAnother client's plan.\n\n09:00 Saw @[Jane](contact:${jane}).\n10:00 Someone else.`]))[0].id;
    await sql("insert into crm.page_links (workspace_id, page_id, target_kind, target_record_id, label) values ($1, $2, 'contact', $3, 'Jane')", [mark.workspaceId, daily, jane]);
    const text = await read(mark);
    for (const expected of ["Wants the Leeds site first.", "Fourth clinic opens", ") first.", "09:00 Saw"]) assert.ok(text.includes(expected), expected);
    assert.doesNotMatch(text, /Another client's plan|Someone else/);
  });
});

describe("emails without repeats", () => {
  it("drops quoted lines it has already read and keeps forwarded text and replies inside a quote", () => {
    const read = (...bodies: string[]) => withoutRepeats(bodies.map((body) => ({ thread: "one", body })));
    assert.deepEqual(read("Can you do Friday?", "Yes.\n\nOn 5 Nov Jane wrote:\n> Can you do\n> Friday?"), ["Can you do Friday?", "Yes."]);
    const inline = "Answers inline.\n\nOn 5 Nov Jane wrote:\n> Can we move to 20 seats?\nYes.\n> Can you start in January?\nNo, February.";
    assert.equal(read("Yes.", "Can we move to 20 seats?\nCan you start in January?", inline)[2], inline);
    const forwarded = "See below.\n\nFrom: Lena Finance\nSubject: Limit\nThe limit is 15,000.";
    assert.equal(read("Hello", forwarded)[1], forwarded);
    assert.equal(withoutRepeats([{ thread: "one", body: "Hi" }, { thread: "two", body: "A\n\nOn 5 Nov Jane wrote:\nHi" }])[1], "A\n\nOn 5 Nov Jane wrote:\nHi");
  });
});

describe("more than the model can take at once", () => {
  it("splits without losing a character", () => {
    const text = `${"a".repeat(50)}\n${"b".repeat(500)}\nend`;
    const parts = inParts(text, 100);
    assert.equal(parts.join(""), text);
    assert.ok(parts.every((part) => part.length <= 100));
  });

  it("reads every part, and fails rather than leave one out", async () => {
    const sections = [{ title: "Calls", items: Array.from({ length: 40 }, (_, index) => `Fact ${index}.`) }];
    const { fetchImpl, calls } = model(() => ({ notes: "Kept." }));
    const whole = await wholeContext(mark, sections, { deadline: Date.now() + 60_000, purpose: "a brief.", limit: 200, fetchImpl });
    const seen = whole + calls.map((call) => call.messages[1].content).join("\n");
    for (let index = 0; index < 40; index += 1) assert.ok(seen.includes(`Fact ${index}.`));
    assert.ok(calls.length > 1);
    await assert.rejects(wholeContext(mark, sections, { deadline: Date.now() + 60_000, purpose: "a brief.", limit: 200, fetchImpl: async () => new Response("down", { status: 400 }) }));
  });
});

describe("a context the model refuses", () => {
  it("is read again in smaller parts", async () => {
    const sections = [{ title: "Calls", items: Array.from({ length: 40 }, (_, index) => `Fact ${index}.`) }];
    const { fetchImpl, calls } = model(() => ({ notes: "Kept." }));
    const tried: string[] = [];
    const result = await withWholeContext(mark, sections, { deadline: Date.now() + 60_000, purpose: "a brief.", limit: 1_000, fetchImpl }, async (context) => {
      tried.push(context);
      if (tried.length === 1) throw new LlmError("Too long", false, false, 400);
      return "written";
    });
    assert.equal(result, "written");
    const seen = tried[1] + calls.map((call) => call.messages[1].content).join("\n");
    for (let index = 0; index < 40; index += 1) assert.ok(seen.includes(`Fact ${index}.`));
  });
});

describe("a refused request", () => {
  it("counts as refused only when no part was paid for", async () => {
    const sections = [{ title: "Calls", items: Array.from({ length: 40 }, (_, index) => `Fact ${index}.`) }];
    const { fetchImpl } = model(() => ({ notes: "Kept." }));
    const refusal = (limit: number, status = 503, part = fetchImpl) =>
      withWholeContext(mark, sections, { deadline: Date.now() + 60_000, purpose: "a brief.", limit, fetchImpl: part }, async () => {
        throw new LlmError("Refused", true, false, status);
      }).then(() => assert.fail("it should fail"), (error) => refusedByGateway(error));
    assert.equal(await refusal(10_000), true);
    assert.equal(await refusal(200), false);
    assert.equal(await refusal(200, 503, async () => new Response("busy", { status: 429 })), false);
    for (const status of [500, 502, 504, 400]) assert.equal(await refusal(10_000, status), false, String(status));
  });
});

describe("Prepare with full context", () => {
  it("runs on Opus 5.5 with 64,000 tokens, sends everything and keeps the whole answer", async () => {
    const points = Array.from({ length: 14 }, (_, index) => long(`Point ${index}`, 900));
    const id = (await createTask(mark, { title: "Call Full Context Ltd", ownerId: mark.userId, companyId: company })).body.task.id;
    const { fetchImpl, calls } = model(() => ({ who: long("Who", 2_000), lastContact: "Call.", stage: null, openPoints: points, talkingPoints: points }));
    const prepared = await prepareTask(mark, id, { fetchImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, "anthropic/claude-opus-5-5");
    assert.equal(calls[0].max_tokens, 64_000);
    assert.equal(calls[0].reasoning_effort, "high");
    assert.match(calls[0].messages[1].content, /Transcript ends\./);
    assert.deepEqual(prepared.brief?.openPoints, points);
    assert.match(prepared.brief!.who, /Who ends\.$/);
    assert.equal((await taskDetail(mark, id)).preparation?.stale, false);
    const activity = (await sql<{ id: string }>("select id from crm.activities where title = 'Call 5'"))[0].id;
    await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, summary, status) values ($1, $2, $3, $4, 'manual', 'Late transcript.', 'Late.', 'ready')", [mark.workspaceId, activity, jane, company]);
    assert.equal((await taskDetail(mark, id)).preparation?.stale, true);
    await sql("delete from crm.call_insights where activity_id = $1", [activity]);
  });

  it("starts the morning run as its own job", async () => {
    process.env.CRON_SECRET = "cron";
    process.env.SITE_URL = "https://orbit.test";
    const asked: string[] = [];
    const started = await startMorningPass({
      now: new Date("2026-12-07T09:00:00Z"),
      fetchImpl: async (input, init) => {
        asked.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
        return Response.json({ started: true }, { status: 202 });
      },
    });
    assert.equal(started, true);
    assert.deepEqual(asked, ["https://orbit.test/api/tasks/prepare/worker Bearer cron"]);
    assert.equal(await startMorningPass({ from: "tasks", now: new Date("2026-12-07T03:59:00Z"), fetchImpl: async () => assert.fail("too early") }), false);
  });

  useServerlessPool();
});
