import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { offersDraftThose } from "@/lib/assistant/brief-dock";
import { openBrief } from "@/lib/assistant/chat";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { encryptSecret } from "@/lib/crypto/secret";
import { createOpportunity } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { suggestsDrafts } from "@/lib/learning/brief-format";
import { latestBrief, londonDay, runNightlyLearning, runUnit } from "@/lib/learning/nightly";
import { runReading, saidByUs } from "@/lib/worth-sending/engine";
import { loadLibrary, publicUrl, sourceKey } from "@/lib/worth-sending/library";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const admin = () => getAdminPool();
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const lookup = async () => ["93.184.216.34"];
const WORRY = "I don't know how we would get the front desk to actually use it";
const ADVICE = "Start with one task and one person, and add the next only when the first is a habit";
const ARTICLE = "https://reading.test/why-new-tools-fail";

type Highlight = { id: number; text: string; note?: string; created_at?: string };
type Book = { title: string; source_url: string | null; highlights: Highlight[] };
type World = { books: Book[]; pages: Record<string, string>; confirm: { helps: boolean; shareable: boolean }; match: boolean; asked: Record<string, unknown>[]; exports: string[]; recallDown: boolean; cutOff: boolean; inventQuote: boolean };

describe("worth sending", () => {
  let mark: UserActor;
  let sam: UserActor;
  let sarah = "";
  let deal = "";
  let companyId = "";
  let box = { source: "", inbox: "", sent: "" };
  let world: World;
  let mails = 0;
  const savedKey = process.env.LLM_API_KEY;

  const answer = (value: unknown) => Response.json({ model: "test", choices: [{ message: { content: JSON.stringify(value) }, finish_reason: "stop" }] });

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://readwise.io/api/v2/export/")) {
      world.exports.push(url);
      return Response.json({ count: world.books.length, nextPageCursor: null, results: world.books });
    }
    if (url.startsWith("https://backend.getrecall.ai/")) return world.recallDown ? Response.json({}, { status: 503, headers: { "retry-after": "0" } }) : Response.json({ documents: [], total_cards: 0 });
    if (url.endsWith("/embeddings")) {
      const { input: texts } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: texts.map((_, index) => ({ index, embedding: Array.from({ length: 1536 }, () => 1) })) });
    }
    if (url.endsWith("/chat/completions")) {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      const system = body.messages[0].content;
      if (world.cutOff) return Response.json({ model: "test", choices: [{ message: { content: "{" }, finish_reason: "length" }] });
      if (!body.messages[1].content.startsWith("{")) return answer({ brief: "", suggestions: [] });
      const user = JSON.parse(body.messages[1].content) as Record<string, unknown>;
      world.asked.push(user);
      if (system.includes('"points": [{"person"')) {
        const text = (user.conversation as { text: string }).text;
        const quote = world.inventQuote ? "nobody here will ever touch this new system" : WORRY;
        return answer({ points: text.includes(WORRY) ? [{ person: "p1", quote, about: "Staff at reception do not take up new tools" }] : [] });
      }
      if (system.includes('{"match": null}')) return answer({ match: world.match ? { point: "q1", source: "s1", words: ADVICE } : null });
      return answer({ ...world.confirm, why: "It gives a way to start small — one task and one person." });
    }
    const page = world.pages[url];
    return page ? new Response(`<html><title>Page</title><body><article><p>${page}</p></article></body></html>`, { headers: { "content-type": "text/html" } }) : new Response("Missing", { status: 404 });
  }) as typeof fetch;

  const run = (actor = mark, now = new Date()) => runReading(actor, { deadline: Date.now() + 240_000, now, day: londonDay(now), fetchImpl, lookup, render: null });
  const matches = async (actor = mark) => (await admin().query("select * from crm.worth_sending where user_id = $1 order by created_at", [actor.userId])).rows;

  const setChecked = (at: Date | null) =>
    admin().query("update crm.worth_sending_reads set points = (select jsonb_agg(p || jsonb_build_object('checkedAt', $1::text)) from jsonb_array_elements(points) p)", [at?.toISOString() ?? null]);

  const sharedDone = (now: Date) =>
    admin().query("insert into crm.learning_runs (workspace_id, kind, status, started_at, finished_at, summary) select $1, k, 'done', $2, $2, '{}' from unnest(array['business', 'market']) k", [mark.workspaceId, new Date(now.getTime() - 60_000)]);

  async function call(text: string, at = ago(9), contactId = sarah) {
    const id = (await createActivity(mark, { type: "call", title: "Intro call", body: "Call", occurredAt: at.toISOString(), contactId, companyId })).body.activity.id;
    await admin().query("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, status, summary) values ($1, $2, $3, $4, 'teams', $5, 'ready', 'Call.')", [mark.workspaceId, id, contactId, companyId, text]);
    return id;
  }

  async function mail(direction: "in" | "out", body: string, at: Date, thread = `t${mails}`) {
    mails += 1;
    const them = { name: "Sarah Cole", address: "sarah@northgate.test" };
    const me = { name: "Mark", address: "mark@worth.test" };
    const [from, to] = direction === "in" ? [them, me] : [me, them];
    await admin().query(
      `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, internet_message_id, thread_key, subject, snippet, body_text, from_email, from_name, to_recipients, sent_at, received_at, focused)
       values ($1, $2, $3, $4, $5, $5, $6, 'Reception', $7, $7, $8, $9, $10::jsonb, $11, $11, true)`,
      [mark.workspaceId, mark.userId, box.source, direction === "in" ? box.inbox : box.sent, `m${mails}`, thread, body, from.address, from.name, JSON.stringify([to]), at],
    );
  }

  before(async () => {
    process.env.LLM_API_KEY = "llm-test";
    await resetDatabase();
    mark = await createUser("mark@worth.test", "Mark Ridgeon");
    const person = await createUser("sam@worth.test", "Sam Colleague");
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [mark.workspaceId, person.userId]);
    sam = { ...person, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role: "admin", scopes: scopesForRole("admin") };
    const account = (await admin().query<{ id: string }>("insert into crm.calendar_accounts (workspace_id, user_id, provider, email, status, refresh_token, can_send) values ($1, $2, 'microsoft', 'mark@worth.test', 'connected', 'x', true) returning id", [mark.workspaceId, mark.userId])).rows[0].id;
    const source = (await admin().query<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, account_id, email) values ($1, $2, $3, 'mark@worth.test') returning id", [mark.workspaceId, mark.userId, account])).rows[0].id;
    const folder = async (role: string) =>
      (await admin().query<{ id: string }>("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, name, role) values ($1, $2, $3, $4, $4, $4) returning id", [mark.workspaceId, mark.userId, source, role])).rows[0].id;
    box = { source, inbox: await folder("inbox"), sent: await folder("sent") };
    for (const actor of [mark, sam]) {
      await admin().query("insert into crm.readwise_keys (workspace_id, user_id, token_cipher, connected_at) values ($1, $2, $3, now() - interval '60 days')", [mark.workspaceId, actor.userId, encryptSecret("rw_token_000000000")]);
    }
    companyId = (await createCompany(mark, { name: "Northgate Clinics", domain: "northgate.test" })).body.company.id;
    sarah = (await createContact(mark, { companyId, firstName: "Sarah", lastName: "Cole", email: "sarah@northgate.test" })).body.contact.id;
    deal = (await createOpportunity(mark, { companyId, name: "Front desk", primaryContactId: sarah, ownerId: mark.userId })).body.opportunity.id;
  });

  beforeEach(async () => {
    await admin().query("delete from crm.worth_sending; delete from crm.worth_sending_reads; delete from crm.daily_briefs; delete from crm.learning_runs; delete from crm.activities; delete from crm.mail_messages; delete from crm.suppressions; delete from crm.recall_keys");
    await admin().query("update crm.opportunities set status = 'open', owner_id = $2 where id = $1", [deal, mark.userId]);
    world = {
      books: [{ title: "Why new tools fail (at reception)", source_url: `${ARTICLE}?utm_source=x`, highlights: [{ id: 1, text: `${ADVICE}.`, note: "SECRET NOTE about Sarah", created_at: ago(2).toISOString() }] }],
      pages: { [ARTICLE]: `Most tools fail at reception. ${ADVICE}. ${"More about habits and front desks. ".repeat(40)}` },
      confirm: { helps: true, shareable: true },
      match: true,
      asked: [],
      exports: [],
      recallDown: false,
      cutOff: false,
      inventQuote: false,
    };
  });

  after(async () => {
    if (savedKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = savedKey;
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("matches what someone said on a call to something read, and never shows the model a private note", async () => {
    await call(`Mark Ridgeon: How is it going?\nSarah Cole: ${WORRY}.`);
    assert.deepEqual(await run(), { read: 1, found: 1 });
    const [match] = await matches();
    assert.equal(match.quote, WORRY);
    assert.equal(match.contact_id, sarah);
    assert.equal(match.source_url, ARTICLE);
    assert.equal(match.why, "It gives a way to start small, one task and one person.");
    assert.doesNotMatch(JSON.stringify(world.asked), /SECRET NOTE/);
  });

  it("writes the brief section, keeps that opportunity out of gone quiet and offers Draft those", async () => {
    await admin().query("update crm.opportunities set created_at = now() - interval '30 days' where id = $1", [deal]);
    await admin().query("update crm.audit_events set created_at = now() - interval '30 days' where entity_id = $1", [deal]).catch(() => undefined);
    await call(`Sarah Cole: ${WORRY}.`);
    await run();
    const result = await runUnit(mark, "brief", { deadline: Date.now() + 120_000, fetchImpl, trigger: "manual" });
    assert.equal(result.brief, true, JSON.stringify(result));
    const brief = (await latestBrief(mark))!;
    assert.match(brief.body, /^### Worth sending\n- \[Sarah Cole\]\(\/contacts\/[0-9a-f-]+\) \(Northgate Clinics, [^)]+, quiet 9 days\)\n {2}- On the call on \d+ \w+: “I don't know how/);
    assert.match(brief.body, /\n {2}- \[Why new tools fail \(at reception\)\]\(https:\/\/reading\.test\/why-new-tools-fail\), your Readwise highlight from /);
    assert.doesNotMatch(brief.body, /gone quiet/);
    assert.ok(suggestsDrafts(brief.body));
    const opened = await openBrief(mark, brief.id, { model: "claude/claude-sonnet-5-5", reasoning: "low" });
    assert.equal(offersDraftThose({ messages: opened.messages, busy: false, working: false }), true);
    assert.equal(offersDraftThose({ messages: [...opened.messages, { role: "user" }], busy: false, working: false }), false);
  });

  it("never sends the same source to the same person twice, and reads each conversation once", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    await run();
    await admin().query("update crm.worth_sending set created_at = now() - interval '10 days', day = day - 10");
    await setChecked(null);
    world.asked = [];
    assert.deepEqual(await run(), { read: 0, found: 0 });
    assert.equal((await matches()).length, 1);
    assert.deepEqual(world.asked, []);
  });

  it("only looks at what was saved since the last check, and picks up a new highlight", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    world.match = false;
    assert.equal((await run()).found, 0);
    await setChecked(ago(1));
    world.match = true;
    world.asked = [];
    assert.equal((await run()).found, 0);
    assert.deepEqual(world.asked, []);
    assert.match(world.exports.at(-1)!, /updatedAfter=/);
    await setChecked(ago(1));
    world.books[0].highlights[0].created_at = new Date().toISOString();
    assert.equal((await run()).found, 1);
  });

  it("checks again tomorrow when Recall couldn't be reached", async () => {
    await admin().query("insert into crm.recall_keys (workspace_id, user_id, key_cipher, connected_at) values ($1, $2, $3, now() - interval '60 days')", [mark.workspaceId, mark.userId, encryptSecret("sk_test_0000000000")]);
    await call(`Sarah Cole: ${WORRY}.`);
    world.recallDown = true;
    world.match = false;
    await run();
    const checked = async () => (await admin().query("select points->0->>'checkedAt' as at from crm.worth_sending_reads")).rows[0].at;
    assert.equal(await checked(), null);
    world.recallDown = false;
    await run();
    assert.notEqual(await checked(), null);
  });

  it("reads a conversation again when the model's answer was cut off", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    world.cutOff = true;
    assert.equal((await run()).read, 0);
    const asked = world.asked.length;
    world.cutOff = false;
    assert.deepEqual(await run(), { read: 0, found: 0 });
    assert.equal(world.asked.length, asked);
    assert.deepEqual(await run(mark, new Date(Date.now() + DAY)), { read: 1, found: 1 });
  });

  it("keeps what it already knew when reading a changed transcript fails", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    world.match = false;
    await run();
    await admin().query("update crm.call_insights set transcript = transcript || ' Thanks.'");
    world.cutOff = true;
    await run();
    world.cutOff = false;
    const row = (await admin().query("select text_hash, points from crm.worth_sending_reads")).rows[0];
    assert.match(row.text_hash, /^tried /);
    assert.equal(row.points[0].quote, WORRY);
  });

  it("carries on with unfinished reading until 5am", async () => {
    const at = (time: string) => new Date(`${londonDay(new Date())}T${time}:00Z`);
    const reads = async (hour: string, now: string) => {
      await admin().query("delete from crm.learning_runs");
      await sharedDone(at(now));
      await admin().query("insert into crm.learning_runs (workspace_id, user_id, kind, status, started_at, finished_at, summary) values ($1, $2, 'reading', 'done', $3, $3, '{\"more\": true}')", [mark.workspaceId, mark.userId, at(hour)]);
      const { report } = await runNightlyLearning({ deadline: Date.now() + 240_000, fetchImpl, now: at(now) });
      return report.some((item) => item.kind === "reading" && item.userId === mark.userId);
    };
    assert.equal(await reads("03:10", "03:20"), true);
    assert.equal(await reads("06:10", "06:20"), false);
  });

  it("drops an invented quote, our own words, a page that no longer says it, a page that won't open and a source that fails the check", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    const fresh = async () => {
      await admin().query("delete from crm.worth_sending; delete from crm.worth_sending_reads");
      return (await run()).found;
    };
    world.inventQuote = true;
    assert.equal(await fresh(), 0);
    world.inventQuote = false;
    world.confirm = { helps: false, shareable: true };
    assert.equal(await fresh(), 0);
    world.confirm = { helps: true, shareable: false };
    assert.equal(await fresh(), 0);
    world.confirm = { helps: true, shareable: true };
    const page = world.pages[ARTICLE];
    world.pages = { [ARTICLE]: "Subscribe to keep reading this story. ".repeat(40) };
    assert.equal(await fresh(), 0);
    world.pages = {};
    assert.equal(await fresh(), 0);
    world.pages = { [ARTICLE]: page };
    assert.equal(await fresh(), 1);
    await admin().query("update crm.call_insights set transcript = $1", [`Sarah Cole: Go on.\nMark Ridgeon: ${WORRY}.`]);
    assert.equal(await fresh(), 0);
  });

  it("skips Do not contact, someone waiting on a reply, someone just emailed and a closed opportunity", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    const found = async () => {
      await admin().query("delete from crm.worth_sending; delete from crm.worth_sending_reads");
      return (await run()).found;
    };
    await admin().query("insert into crm.suppressions (workspace_id, contact_id, kind, value, reason, source) values ($1, $2, 'email', 'sarah@northgate.test', 'manual', 'orbit')", [mark.workspaceId, sarah]);
    assert.equal(await found(), 0);
    await admin().query("delete from crm.suppressions");
    await mail("in", "Could you send me the dates we talked about?", ago(5), "waiting");
    assert.equal(await found(), 0);
    await mail("out", "Here are the dates.", ago(4), "waiting");
    assert.equal(await found(), 1);
    await mail("out", "One more thing.", ago(1), "waiting");
    assert.equal(await found(), 0);
    await admin().query("delete from crm.mail_messages");
    await admin().query("update crm.opportunities set status = 'lost' where id = $1", [deal]);
    assert.equal(await found(), 0);
  });

  it("uses a person's own emails only for them, and keeps matches private from an admin", async () => {
    await admin().query("update crm.opportunities set owner_id = null where id = $1", [deal]);
    await mail("in", `Hi Mark, ${WORRY}. Any ideas?`, ago(6), "ask");
    await mail("out", "Let me think about that one.", ago(5), "ask");
    assert.equal((await run(sam)).found, 0);
    assert.equal((await run(mark)).found, 1);
    assert.equal((await matches())[0].said_in, "email");
    for (const table of ["worth_sending", "worth_sending_reads"]) {
      assert.equal((await withActor(sam, (db) => db.query(`select 1 from crm.${table}`))).rowCount, 0);
      assert.ok((await withActor(mark, (db) => db.query(`select 1 from crm.${table}`))).rowCount);
    }
  });

  it("keeps the whole library open for someone left alone the night their colleague on the call was matched", async () => {
    const tom = (await createContact(mark, { companyId, firstName: "Tom", lastName: "Reed", email: "tom@northgate.test" })).body.contact.id;
    const id = await call(`Sarah Cole: ${WORRY}.`);
    await run();
    await admin().query("delete from crm.worth_sending");
    await admin().query("insert into crm.activity_contacts (activity_id, contact_id) values ($1, $2) on conflict do nothing", [id, tom]);
    await admin().query(
      "update crm.worth_sending_reads set points = jsonb_build_array(jsonb_build_object('contactId', $1::text, 'quote', $3::text, 'about', 'a', 'checkedAt', null), jsonb_build_object('contactId', $2::text, 'quote', $3::text, 'about', 'b', 'checkedAt', null))",
      [sarah, tom, WORRY],
    );
    await mail("out", "Sent this morning.", ago(1), "recent");
    assert.equal((await run()).found, 1);
    const points = (await admin().query("select points from crm.worth_sending_reads")).rows[0].points as { contactId: string; checkedAt: string | null }[];
    assert.equal(points.find((point) => point.contactId === sarah)!.checkedAt, null);
    assert.notEqual(points.find((point) => point.contactId === tom)!.checkedAt, null);
    await admin().query("delete from crm.contacts where id = $1", [tom]);
  });

  it("leaves points open when there wasn't time for the whole library", async () => {
    const options = { deadline: Date.now() - 1, now: new Date(), fetchImpl, lookup, render: null };
    const whole = await loadLibrary(mark, null, { ...options, deadline: Date.now() + 60_000 });
    assert.equal(whole.complete, true);
    assert.equal(whole.passages.length, 1);
    assert.equal((await loadLibrary(mark, null, options)).complete, false);
    world.books[0].highlights = Array.from({ length: 1_000 }, (_, id) => ({ id, text: `Highlight number ${id} with enough words in it to be worth keeping`, created_at: new Date(Date.now() - id * 60_000).toISOString() }));
    const large = await loadLibrary(mark, null, { ...options, deadline: Date.now() + 60_000 });
    assert.deepEqual(large.passages.map((item) => item.passage.ref), Array.from({ length: 1_000 }, (_, id) => String(id)));
  });

  it("lets the brief go out when reading was cut short twice", async () => {
    const now = new Date(`${londonDay(new Date())}T01:40:00Z`);
    await sharedDone(now);
    for (const minutes of [15, 30]) {
      await admin().query("insert into crm.learning_runs (workspace_id, user_id, kind, trigger, started_at) values ($1, $2, 'reading', 'nightly', $3)", [mark.workspaceId, mark.userId, new Date(now.getTime() - minutes * 60_000)]);
    }
    const { report } = await runNightlyLearning({ deadline: Date.now() + 130_000, fetchImpl, now });
    const kinds = report.filter((item) => item.userId === mark.userId).map((item) => item.kind);
    assert.ok(kinds.includes("brief") && !kinds.includes("reading"), kinds.join());
  });

  it("waits for a pass with time to match, holds the brief for it, and lets the brief go at 5am", async () => {
    await call(`Sarah Cole: ${WORRY}.`);
    const at = (hour: number) => new Date(`${londonDay(new Date())}T0${hour}:30:00Z`);
    const kinds = async (hour: number, budget: number) => {
      await admin().query("delete from crm.learning_runs");
      await sharedDone(at(hour));
      const { report } = await runNightlyLearning({ deadline: Date.now() + budget, fetchImpl, now: at(hour) });
      return report.filter((item) => item.userId === mark.userId).map((item) => item.kind);
    };
    assert.deepEqual(await kinds(3, 130_000), ["personal"]);
    assert.deepEqual(await kinds(3, 240_000), ["personal", "reading", "brief"]);
    assert.deepEqual(await kinds(7, 130_000), ["personal", "brief"]);
  });

  it("knows who was speaking and which links can be shared", () => {
    assert.equal(saidByUs(`Them: Hello\nMe: ${WORRY}`, WORRY, []), true);
    assert.equal(saidByUs(`Me: Hello\nThem: ${WORRY}`, WORRY, []), false);
    assert.equal(saidByUs(`Mark Ridgeon: How is it going? Well, ${WORRY}. I see.`, WORRY, ["Mark Ridgeon"]), false);
    assert.equal(publicUrl("https://read.readwise.io/read/1"), null);
    assert.equal(publicUrl("mailto:reader-forwarded-email/1"), null);
    assert.equal(publicUrl(`${ARTICLE}?utm_source=a&id=2#top`), `${ARTICLE}?id=2`);
    assert.equal(sourceKey("https://www.reading.test/a/", "One"), sourceKey("http://reading.test/a", "Two"));
  });
});
