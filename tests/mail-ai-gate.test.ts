import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { saveBrandProfile } from "@/lib/crm/brand";
import { createContact } from "@/lib/crm/contacts";
import { scopesForRole } from "@/lib/crm/scopes";
import { createWorkspace } from "@/lib/crm/workspaces";
import { saveMailbox } from "@/lib/crm/inbox";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { summariseThread } from "@/lib/mail/ai";
import { prepareMail, setMailHelp } from "@/lib/mail/prepare";
import { syncMail } from "@/lib/mail/sync";
import { fileMailOnTimeline } from "@/lib/mail/timeline";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const GRAPH = "https://graph.microsoft.com/v1.0";
const WEB = { operation: "mail_ai_gate_test", source: "web" };
const CLASSIFIER = "You decide whether an email belongs in a CRM";

function ago(minutes: number) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function message(id: string, from: string, subject: string, text: string, minutes = 30) {
  return {
    id,
    internetMessageId: `<${id}@gate.test>`,
    conversationId: `conv-${id}`,
    subject,
    bodyPreview: "",
    body: { contentType: "text", content: text },
    from: { emailAddress: { name: from.split("@")[0], address: from } },
    toRecipients: [{ emailAddress: { name: "Mark", address: "mark@ridgeon-gate.test" } }],
    ccRecipients: [],
    bccRecipients: [],
    sentDateTime: ago(minutes),
    receivedDateTime: ago(minutes),
    isRead: false,
    isDraft: false,
    flag: { flagStatus: "notFlagged" },
    importance: "normal",
    hasAttachments: false,
    categories: [],
    webLink: null,
  };
}

const FORM_SPAM = "Name: Olivia Jackson\nEmail: venesa03@siu.example\nCompany / context: Not provided\nEnquiry type: Not sure yet\nCurrent stage: Not provided\nTarget timing: Not provided\nReceived: 2026-11-30T19:46:09.909Z\n\nWhat is happening?\nI would like more information. Please contact me by email, fractional coo for saas & tech companies.";
const FORM_REAL =
  "Name: Priya Shah\nEmail: priya@northwind.example\nCompany / context: Northwind, B2B SaaS\nEnquiry type: Fix an operating problem\nCurrent stage: Series A\nTarget timing: This quarter\nReceived: 2026-11-30T10:12:44.120Z\n\nWhat is happening?\nWe've grown to 40 people and our month end close takes three weeks. Could we talk next week about a fractional COO for six months?";

function world(inbox: unknown[]) {
  const asked: { kind: "classify" | "reply" | "summary" | "other"; from: string | null; text: string }[] = [];
  const spam = (text: string) => /more information\. Please contact me|jackpot|Bitcoin/i.test(text);
  const mode = { classifier: "up" as "up" | "down", drafts: "up" as "up" | "down" };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith(GRAPH)) {
      if (url.includes("internetMessageHeaders")) return Response.json({ internetMessageHeaders: [] });
      const named = url.match(/\/me\/mailFolders\/(inbox|sentitems|drafts|archive|deleteditems|junkemail|outbox)\?\$select=id$/);
      if (named) {
        const ids: Record<string, string> = { inbox: "f-inbox", sentitems: "f-sent" };
        return ids[named[1]] ? Response.json({ id: ids[named[1]] }) : Response.json({ error: { code: "ErrorFolderNotFound" } }, { status: 404 });
      }
      if (url.startsWith(`${GRAPH}/me/mailFolders?$top=100`)) {
        return Response.json({ value: [{ id: "f-inbox", displayName: "Inbox", childFolderCount: 0 }, { id: "f-sent", displayName: "Sent Items", childFolderCount: 0 }] });
      }
      if (url.includes("inferenceClassification") && !url.includes("delta")) return Response.json({ value: [] });
      const folder = url.match(/\/me\/mailFolders\/([^/]+)\/messages\/delta/)?.[1];
      return Response.json({ value: folder === "f-inbox" ? inbox : [], "@odata.deltaLink": `${GRAPH}/me/mailFolders/${folder}/messages/delta?$deltatoken=${Math.random()}` });
    }
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    const [system, user] = body.messages.map((item) => item.content);
    const answer = (content: unknown) => Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] });
    if (system.startsWith(CLASSIFIER)) {
      if (mode.classifier === "down") return new Response("down", { status: 400 });
      const state = JSON.parse(user) as { email: { fromAddress: string; body?: string; snippet?: string } };
      const text = `${state.email.body ?? ""} ${state.email.snippet ?? ""}`;
      asked.push({ kind: "classify", from: state.email.fromAddress, text });
      if (/School/.test(text)) return answer({ category: "personal", confidence: 0.95, reason: "Test." });
      if (/Weekly deals/.test(text)) return answer({ category: "newsletter", confidence: 0.9, reason: "Test." });
      if (/Member update/.test(text)) return answer({ category: "newsletter", confidence: 0.5, reason: "Test." });
      if (/more information\. Please contact me/.test(text)) return answer({ category: "spam", confidence: 0.5, reason: "Test." });
      return answer({ category: spam(text) ? "spam" : "business", confidence: 0.95, reason: "Test." });
    }
    if (system.startsWith("You prepare email replies")) {
      if (mode.drafts === "down") return new Response("busy", { status: 500 });
      asked.push({ kind: "reply", from: null, text: user });
      return answer({ needsReply: true, body: "Hi, thanks for getting in touch.\n\nMark" });
    }
    if (system.startsWith("You summarise an email conversation")) {
      asked.push({ kind: "summary", from: null, text: user });
      return answer({ summary: "They asked for help.", todo: "Reply to them" });
    }
    asked.push({ kind: "other", from: null, text: user });
    return answer({ title: "Reply to them", pitches: [], expectReply: [] });
  };
  return { fetchImpl, asked, mode };
}

describe("AI work on mail is judged one email at a time", () => {
  let owner: UserActor;
  const inbox: unknown[] = [];
  const env = world(inbox);
  const soon = () => Date.now() + 60_000;
  const admin = () => getAdminPool();

  async function sync() {
    await syncMail(owner, { budgetMs: 30_000, fetchImpl: env.fetchImpl });
  }

  async function prepared(providerId: string) {
    const result = await admin().query<{ state: string; body: string | null }>(
      "select p.state, p.body from crm.mail_prepared p join crm.mail_messages m on m.id = p.message_id where m.provider_message_id = $1 and p.kind = 'reply'",
      [providerId],
    );
    return result.rows[0] ?? null;
  }

  async function threadKeyOf(providerId: string) {
    const result = await admin().query<{ key: string }>("select source_id::text || '|' || thread_key as key from crm.mail_messages where provider_message_id = $1", [providerId]);
    return result.rows[0].key;
  }

  before(async () => {
    process.env.LLM_API_KEY = "test-llm-key";
    await resetDatabase();
    owner = await createUser("mark@ridgeon-gate.test", "Mark Ridgeon");
    await saveBrandProfile(owner, { website: "", whatYouSell: "Fractional COO support.", whoItsFor: "Founder-led SaaS companies.", tone: "", ownDomains: "ridgeon-gate.test" }, WEB);
    await saveMailbox(owner, { email: "mark@ridgeon-gate.test", refreshToken: "refresh", accessToken: "access", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    await setMailHelp(owner, { autoRemindDays: null });
    await createContact(owner, { firstName: "Jane", lastName: "Client", email: "jane@client-gate.test" });
  });

  useServerlessPool();

  after(async () => {
    delete process.env.LLM_API_KEY;
    await getPool().end();
  });

  it("writes no reply draft for spam, writes one for a real enquiry, and asks nothing before drafting for someone in the CRM", async () => {
    inbox.push(
      message("spam-1", "winner@prizes-gate.test", "Claim your jackpot", "Your jackpot of $50,000,000 is waiting. Click here.", 50),
      message("real-1", "priya@northwind-gate.test", "Operations help", "We've grown to 40 people and month end takes three weeks. Could we talk next week?", 40),
      message("crm-1", "jane@client-gate.test", "Next phase", "Can you send me the plan for next quarter?", 30),
    );
    await sync();
    env.asked.length = 0;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.deepEqual(await prepared("spam-1"), { state: "skipped", body: null });
    assert.equal((await prepared("real-1"))?.state, "ready");
    assert.equal((await prepared("crm-1"))?.state, "ready");
    const replies = env.asked.filter((call) => call.kind === "reply");
    assert.equal(replies.length, 2);
    assert.ok(replies.every((call) => !/jackpot/i.test(call.text)), "spam never reaches the reply prompt");
    assert.ok(!env.asked.some((call) => call.kind === "classify" && call.from === "jane@client-gate.test"));
    const again = env.asked.length;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.equal(env.asked.length, again, "nothing is judged or drafted twice");
  });

  it("still drafts replies to personal mail, and drafts none for a newsletter", async () => {
    inbox.push(
      message("school-1", "office@school-gate.test", "Parents evening", "Danebury School: can you confirm a slot for parents evening on Thursday?", 20),
      message("news-1", "deals@shop-gate.test", "This week", "Weekly deals on everything in store, this week only.", 19),
    );
    await sync();
    env.asked.length = 0;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.equal((await prepared("school-1"))?.state, "ready");
    assert.deepEqual(await prepared("news-1"), { state: "skipped", body: null });
    assert.equal(env.asked.filter((call) => call.kind === "reply").length, 1);
  });

  it("never carries a sender's business verdict to their next email", async () => {
    inbox.push(message("mixed-2", "priya@northwind-gate.test", "Quick one", "Bitcoin doubling offer, send 1 BTC and get 2 back today.", 10));
    await sync();
    env.asked.length = 0;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.deepEqual(await prepared("mixed-2"), { state: "skipped", body: null });
    assert.equal(env.asked.filter((call) => call.kind === "reply").length, 0);
    assert.equal(env.asked.filter((call) => call.kind === "classify" && call.from === "priya@northwind-gate.test").length, 1);
  });

  it("judges each website form email from your own domain on what was written: no draft or task for spam, even when unsure, and both for a real enquiry", async () => {
    inbox.push(
      message("form-spam", "website@ridgeon-gate.test", "Not sure yet enquiry from Olivia Jackson", FORM_SPAM, 8),
      message("form-real", "website@ridgeon-gate.test", "Fix an operating problem enquiry from Priya Shah", FORM_REAL, 6),
      message("form-spam-2", "website@ridgeon-gate.test", "Not sure yet enquiry from Joshua Harris", FORM_SPAM.replace("Olivia Jackson", "Joshua Harris"), 4),
    );
    await sync();
    env.asked.length = 0;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    await fileMailOnTimeline(owner, { fetchImpl: env.fetchImpl, deadline: soon() });
    assert.deepEqual(await prepared("form-spam"), { state: "skipped", body: null });
    assert.deepEqual(await prepared("form-spam-2"), { state: "skipped", body: null });
    assert.equal((await prepared("form-real"))?.state, "ready");
    const replies = env.asked.filter((call) => call.kind === "reply");
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /month end close/);
    const tasks = async (providerId: string) => (await admin().query("select 1 from crm.tasks where mail_thread_key = $1", [await threadKeyOf(providerId)])).rowCount;
    assert.equal(await tasks("form-spam"), 0);
    assert.equal(await tasks("form-spam-2"), 0);
    assert.equal(await tasks("form-real"), 1);
  });

  it("summarises no spam thread, and summarises a thread you are part of without judging it", async () => {
    env.asked.length = 0;
    assert.equal(await summariseThread(owner, await threadKeyOf("form-spam"), { fetchImpl: env.fetchImpl }), null);
    assert.equal(env.asked.filter((call) => call.kind === "summary").length, 0);
    assert.deepEqual(await summariseThread(owner, await threadKeyOf("form-real"), { fetchImpl: env.fetchImpl }), { summary: "They asked for help.", todo: "Reply to them" });
    assert.equal(env.asked.filter((call) => call.kind === "summary").length, 1);
    const before = env.asked.length;
    assert.deepEqual(await summariseThread(owner, await threadKeyOf("crm-1"), { fetchImpl: env.fetchImpl }), { summary: "They asked for help.", todo: "Reply to them" });
    assert.ok(!env.asked.slice(before).some((call) => call.kind === "classify"), "no judgement for someone in the CRM");
  });
  it("still drafts when the classifier is unsure an email is a newsletter", async () => {
    inbox.push(message("unsure-1", "chair@club-gate.test", "Member update", "Member update: can you confirm you'll chair the session on the 12th?", 3));
    await sync();
    env.asked.length = 0;
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.equal((await prepared("unsure-1"))?.state, "ready");
  });

  it("still drafts and summarises when the classifier is down", async () => {
    inbox.push(message("down-1", "lee@acme-down-gate.test", "Pricing question", `${"We are comparing options for next year and would like to understand how your pricing works for a team of ten. ".repeat(3)}Could you send a quote?`, 2));
    await sync();
    env.mode.classifier = "down";
    try {
      env.asked.length = 0;
      await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
      assert.equal((await prepared("down-1"))?.state, "ready");
      await getAdminPool().query("delete from crm.mail_thread_relevance where thread_key = (select thread_key from crm.mail_messages where provider_message_id = 'down-1')");
      assert.deepEqual(await summariseThread(owner, await threadKeyOf("down-1"), { fetchImpl: env.fetchImpl }), { summary: "They asked for help.", todo: "Reply to them" });
    } finally {
      env.mode.classifier = "up";
    }
  });

  it("judges a summary in the thread's own workspace, whichever workspace the person is in", async () => {
    const created = await createWorkspace(owner, { name: "Second Gate" });
    const elsewhere: UserActor = { ...owner, workspaceId: created.id, workspaceName: "Second Gate", role: "owner", scopes: scopesForRole("owner") };
    const key = await threadKeyOf("form-spam");
    const row = async () => (await admin().query<{ workspace_id: string; category: string; decided_at: Date }>("select workspace_id, category, decided_at from crm.mail_thread_relevance where thread_key = $1", [key.split("|")[1]])).rows[0];
    const before = await row();
    assert.equal(before.workspace_id, owner.workspaceId);
    env.asked.length = 0;
    assert.equal(await summariseThread(elsewhere, key, { fetchImpl: env.fetchImpl }), null);
    assert.equal(env.asked.length, 0, "Capture's decision is reused, with no classifier or summary call");
    assert.deepEqual(await row(), before);
  });

  it("never lets a skipped email count as a working draft model during an outage", async () => {
    inbox.push(
      message("outage-real", "sam@outage-gate.test", "Budget question", "Could you tell me what a three month engagement would cost?", 2),
      message("outage-spam", "promo@outage-gate.test", "Jackpot", "Your jackpot is waiting, claim it now.", 1),
    );
    await sync();
    env.mode.drafts = "down";
    try {
      await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    } finally {
      env.mode.drafts = "up";
    }
    assert.deepEqual(await prepared("outage-spam"), { state: "skipped", body: null });
    const failed = await admin().query(
      "select 1 from crm.mail_prepared p join crm.mail_messages m on m.id = p.message_id where m.provider_message_id = 'outage-real' and p.kind = 'reply_failed'",
    );
    assert.equal(failed.rowCount, 0, "the real email is retried on the next run with no strike");
    await prepareMail(owner, { deadline: soon(), fetchImpl: env.fetchImpl });
    assert.equal((await prepared("outage-real"))?.state, "ready");
  });
});
