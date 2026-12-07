import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { readCampaigns } from "@/lib/campaigns/agent";
import { campaignBrief, changedSteps, findLiveCampaigns } from "@/lib/campaigns/brief";
import { noteParts } from "@/lib/campaigns/format";
import { addCampaignNote, deleteCampaignNote, setCampaignGoal } from "@/lib/campaigns/notes";
import { getCampaign, listCampaignNotes } from "@/lib/crm/campaigns";
import { createContact } from "@/lib/crm/contacts";
import { CrmError } from "@/lib/crm/errors";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { HEYREACH_POSITIVE_TAG_EVENT } from "@/lib/heyreach";
import { extractJson } from "@/lib/llm";
import { definitionFromInput, type WorkflowDefinition } from "@/lib/workflows/definition";
import { LONG_TICK_MS, runWorkflowTick } from "@/lib/workflows/engine";
import { createWorkflow, saveWorkflow, startRun } from "@/lib/workflows/store";
import { STARTER_TEMPLATES } from "@/lib/workflows/templates";
import { variableOptions } from "@/lib/workflows/variables";
import { createAgent, createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";

const STEPS = [
  { step: 1, variant: "A", subject: "Invite", body: "Hi {FIRST_NAME}, version A", delayDays: null },
  { step: 1, variant: "B", subject: "Invite", body: "Hi {FIRST_NAME}, version B", delayDays: null },
  { step: 2, variant: null, subject: "Message", body: "Thanks {FIRST_NAME}. It's £495 a month.", delayDays: 1 },
];

let owner: UserActor;
let member: UserActor;
let outsider: UserActor;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

function refused(code: string) {
  return (error: unknown) => error instanceof CrmError && error.code === code;
}

async function addCampaign(actor: UserActor, name: string, input: { channel?: "email" | "linkedin"; status?: string; stats?: Record<string, number> } = {}) {
  const channel = input.channel ?? "linkedin";
  const rows = await sql<{ id: string }>(
    `insert into crm.campaigns (workspace_id, provider, channel, external_id, name, status, sequence, stats)
     values ($1, $2, $3, $4, $4, $5, $6::jsonb, $7::jsonb) returning id`,
    [actor.workspaceId, channel === "linkedin" ? "heyreach" : "smartlead", channel, name, input.status ?? "active", JSON.stringify(STEPS), JSON.stringify(input.stats ?? { leads: 80, invites: 40, accepted: 4, replied: 2, messages: 3 })],
  );
  return rows[0].id;
}

async function addPerson(actor: UserActor, campaignId: string, first: string, input: { contactId?: string; events?: string[]; messages?: [string, string, string][] } = {}) {
  const rows = await sql<{ id: string }>(
    `insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id, linkedin, lead, state, last_event_at, created_at)
     values ($1, $2, $3, $4, $5::jsonb, 'pushed', now(), now() - interval '10 days') returning id`,
    [actor.workspaceId, campaignId, input.contactId ?? null, `linkedin.com/in/${first.toLowerCase()}`, JSON.stringify({ firstName: first, lastName: "Person", title: "Owner", companyName: `${first} Ltd` })],
  );
  const id = rows[0].id;
  for (const kind of input.events ?? []) {
    await sql("insert into crm.campaign_events (workspace_id, campaign_id, prospect_id, kind, occurred_at, dedupe_key, handled_at) values ($1, $2, $3, $4, now() - interval '5 days', $5, now())", [
      actor.workspaceId,
      campaignId,
      id,
      kind,
      `${id}:${kind}`,
    ]);
  }
  for (const [index, [direction, body, at]] of (input.messages ?? []).entries()) {
    await sql(
      `insert into crm.campaign_messages (workspace_id, campaign_id, prospect_id, channel, direction, body, sent_at, external_id)
       values ($1, $2, $3, 'linkedin', $4, $5, $6, $7)`,
      [actor.workspaceId, campaignId, id, direction, body, at, `${id}:${index}`],
    );
  }
  return id;
}

type Review = { change: boolean; headline: string; review: string };

function fakeAi(answer: (prompt: string) => Review) {
  const prompts: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: unknown }[] };
    const prompt = JSON.stringify(body.messages.filter((message) => message.role === "user"));
    prompts.push(prompt);
    return Response.json({ model: "claude-opus-5-5", choices: [{ message: { content: JSON.stringify(answer(prompt)) }, finish_reason: "stop" }] });
  }) as typeof fetch;
  return { prompts, fetchImpl };
}

function template() {
  return structuredClone(STARTER_TEMPLATES.find((item) => item.key === "campaign-review")!.definition);
}

async function run(actor: UserActor, definition: WorkflowDefinition, fetchImpl: typeof fetch) {
  const workflow = await createWorkflow(actor, { name: "Campaign review" });
  await saveWorkflow(actor, workflow.id, { definition });
  const rows = await sql<{ id: string }>(
    `insert into crm.workflow_runs (workspace_id, workflow_id, owner_id, definition, event) values ($1, $2, $3, $4::jsonb, $5::jsonb) returning id`,
    [actor.workspaceId, workflow.id, actor.userId, JSON.stringify(definition), JSON.stringify({ type: "schedule", at: new Date().toISOString() })],
  );
  for (let tick = 0; tick < 6; tick += 1) await runWorkflowTick({ long: true, budgetMs: LONG_TICK_MS, fetchImpl });
  const done = await sql<{ status: string; error: string | null }>("select status, error from crm.workflow_runs where id = $1", [rows[0].id]);
  return { workflowId: workflow.id, runId: rows[0].id, ...done[0] };
}

describe("campaign goals, notes and reviews", () => {
  let savedKey: string | undefined;
  let hvac: string;
  let founders: string;
  let paused: string;
  let theirs: string;

  before(async () => {
    await resetDatabase();
    savedKey = process.env.LLM_API_KEY;
    process.env.LLM_API_KEY = "test-key";
    owner = await createUser("mark@review.test", "Mark Ridgeon");
    const second = await createUser("mo@review.test", "Mo Member");
    outsider = await createUser("oscar@review-elsewhere.test", "Oscar Outsider");
    await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, second.userId]);
    member = { ...second, workspaceId: owner.workspaceId, role: "member", scopes: scopesForRole("member") };
    for (const actor of [owner, outsider]) {
      for (const provider of ["heyreach", "smartlead"]) {
        await sql("insert into crm.campaign_connections (workspace_id, provider, key_encrypted, key_fingerprint) values ($1, $2, 'x', $3)", [actor.workspaceId, provider, `${actor.workspaceId}:${provider}`]);
      }
    }
    hvac = await addCampaign(owner, "HVAC UK");
    founders = await addCampaign(owner, "Founders UK", { stats: { leads: 50, invites: 20, accepted: 5, replied: 1 } });
    paused = await addCampaign(owner, "Paused one", { status: "paused" });
    theirs = await addCampaign(outsider, "Outsider campaign");
    const contact = await createContact(owner, { firstName: "Karan", lastName: "Person" }, { provenance: { operation: "test", source: "web" } });
    await addPerson(owner, hvac, "Karan", {
      contactId: contact.body.contact.id,
      events: ["invite_sent", "invite_accepted", "replied"],
      messages: [
        ["outbound", "Hi Karan, version B", "2026-11-30T10:00:00Z"],
        ["outbound", "Hi Karan, version B", "2026-11-30T10:00:01Z"],
        ["inbound", "What AI have you built so far?", "2026-11-30T11:00:00Z"],
      ],
    });
    await addPerson(owner, hvac, "Silent", { events: ["invite_sent", "invite_accepted"] });
    await addPerson(owner, hvac, "Never", { events: ["invite_sent"] });
    await addPerson(outsider, theirs, "Secret", { events: ["invite_sent", "replied"], messages: [["inbound", "Outsider reply", "2026-11-30T11:00:00Z"]] });
  });

  after(async () => {
    if (savedKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = savedKey;
    await getPool().end();
    await getAdminPool().end();
  });

  beforeEach(async () => {
    await sql("delete from crm.campaign_notes");
    await sql("delete from crm.notifications");
    await sql("delete from crm.workflow_runs");
  });

  useServerlessPool();

  it("applies the migration twice", async () => {
    await reapplyMigrationsFrom("20270408100000_campaign_goals_and_notes.sql");
  });

  it("lets members set a goal, audits it, and refuses agents, outsiders and long text", async () => {
    const { actor: agent } = await createAgent(owner.workspaceId, ["crm:read", "campaigns:write"]);
    await assert.rejects(setCampaignGoal(agent, hvac, "Book calls"), refused("forbidden"));
    await assert.rejects(setCampaignGoal(outsider, hvac, "Book calls"), refused("not_found"));
    await assert.rejects(setCampaignGoal(member, hvac, "x".repeat(2001)), refused("invalid_input"));
    assert.equal(await setCampaignGoal(member, hvac, "  Book calls with owners  "), "Book calls with owners");
    await setCampaignGoal(member, hvac, "Book calls with owners");
    assert.equal((await getCampaign(owner, hvac)).goal, "Book calls with owners");
    const audits = await sql<{ changes: { before: { goal: string }; after: { goal: string } } }>("select changes from crm.audit_events where event_type = 'campaign.goal_changed' and entity_id = $1", [hvac]);
    assert.deepEqual(audits.map((row) => [row.changes.before.goal, row.changes.after.goal]), [["", "Book calls with owners"]]);
  });

  it("keeps notes inside the workspace and never lets one be changed or written as someone else", async () => {
    const workflow = await createWorkflow(owner, { name: "Campaign review" });
    const input = { title: "Finding", body: "Text", workflowId: workflow.id, dedupeKey: "run:step" };
    const provenance = { operation: "workflow_add_note", source: "workflow" };
    const first = await addCampaignNote(owner, hvac, input, provenance);
    assert.deepEqual(await addCampaignNote(owner, hvac, input, provenance), { id: first.id, added: false });
    assert.equal((await listCampaignNotes(member, hvac)).length, 1);
    assert.equal((await listCampaignNotes(outsider, hvac)).length, 0);
    await assert.rejects(addCampaignNote(outsider, hvac, input, provenance), refused("not_found"));
    const insert = "insert into crm.campaign_notes (workspace_id, campaign_id, body, dedupe_key, created_by) values ($1, $2, 'x', 'forged', $3)";
    await assert.rejects(queryAsUser(member.userId, insert, [owner.workspaceId, hvac, owner.userId]), /row-level security/);
    await assert.rejects(queryAsUser(outsider.userId, insert, [owner.workspaceId, hvac, outsider.userId]), /row-level security/);
    await assert.rejects(queryAsUser(owner.userId, "update crm.campaign_notes set body = 'y'"), /permission denied/);
    const { actor: agent } = await createAgent(owner.workspaceId, ["crm:read"]);
    const read = (await readCampaigns(agent, { view: "campaign", campaignId: hvac })) as { campaign: { goal: string; notes: { title: string }[] } };
    assert.deepEqual(read.campaign.notes.map((note) => note.title), ["Finding"]);
  });

  it("lets anyone in the workspace delete a note, once, and nobody else", async () => {
    const workflow = await createWorkflow(owner, { name: "Campaign review" });
    const provenance = { operation: "workflow_add_note", source: "workflow" };
    const bad = await addCampaignNote(owner, hvac, { title: "Bad advice", body: "Text", workflowId: workflow.id, dedupeKey: "delete:1" }, provenance);
    const kept = await addCampaignNote(owner, hvac, { title: "Good advice", body: "Text", workflowId: workflow.id, dedupeKey: "delete:2" }, provenance);
    const ids = async () => (await listCampaignNotes(owner, hvac)).map((note) => note.id);
    const { actor: agent } = await createAgent(owner.workspaceId, ["crm:read", "campaigns:write"]);
    await assert.rejects(deleteCampaignNote(agent, hvac, bad.id), refused("forbidden"));
    await assert.rejects(deleteCampaignNote(outsider, hvac, bad.id), refused("not_found"));
    await queryAsUser(outsider.userId, "delete from crm.campaign_notes where id = $1", [bad.id]);
    await deleteCampaignNote(owner, founders, bad.id);
    assert.ok((await ids()).includes(bad.id));
    await deleteCampaignNote(member, hvac, bad.id);
    await deleteCampaignNote(member, hvac, bad.id);
    const left = await ids();
    assert.ok(!left.includes(bad.id) && left.includes(kept.id));
    const audits = await sql<{ title: string }>("select changes->>'title' as title from crm.audit_events where event_type = 'campaign.note_deleted' and entity_id = $1", [hvac]);
    assert.deepEqual(audits.map((row) => row.title), ["Bad advice"]);
  });

  it("finds only live campaigns in the workspace, by channel and choice", async () => {
    const names = async (channel: "email" | "linkedin" | null, campaignIds: string[] = []) => (await findLiveCampaigns(owner, { channel, campaignIds })).map((item) => item.name).sort();
    assert.deepEqual(await names(null), ["Founders UK", "HVAC UK"]);
    assert.deepEqual(await names("email"), []);
    assert.deepEqual(await names(null, [hvac, paused, theirs]), ["HVAC UK"]);
  });

  it("gives the AI the goal, wording, replies and who went quiet, and nothing from another workspace", async () => {
    await setCampaignGoal(owner, hvac, "Book calls with owners");
    const { details } = await campaignBrief(owner, hvac);
    for (const text of ["Book calls with owners", "It's £495 a month.", "40 invites sent", "What AI have you built so far?", "Founders UK: ", "Karan Person (Owner, Karan Ltd); in Orbit as a contact", "Owner: 3"]) {
      assert.ok(details.includes(text), `${text}\n---\n${details}`);
    }
    assert.equal(details.split("Us: Hi Karan, version B").length, 2, "a message stored twice is shown once");
    assert.match(details, /## Accepted but haven't replied\nSilent Person/);
    assert.doesNotMatch(details, /Never Person|Outsider|Secret/);
    assert.match((await campaignBrief(owner, founders)).details, /No goal has been set/);
    await assert.rejects(campaignBrief(outsider, hvac), refused("not_found"));
  });

  it("compares LinkedIn campaigns on people, not HeyReach's message totals", async () => {
    await sql("update crm.campaigns set sync_state = sync_state || '{\"leadStateAt\": \"2026-12-01\"}', stats = stats || '{\"replied\": 9}' where id = any($1::uuid[])", [[hvac, founders]]);
    try {
      for (const [index, state] of [{ connection: "accepted", messaging: "replied" }, { connection: "accepted" }, { connection: "sent" }, { connection: "sent" }].entries()) {
        const id = await addPerson(owner, founders, `Funnel${index}`);
        await sql("update crm.campaign_prospects set provider_state = $2::jsonb where id = $1", [id, JSON.stringify(state)]);
      }
      const line = "4 contacted, 20 invites sent, 2 accepted the invite, 1 replied";
      assert.ok((await campaignBrief(owner, hvac)).details.includes(`Founders UK: 50 people in the campaign, ${line}; 50% of people contacted accepted, 25% of people contacted replied`));
      assert.ok((await campaignBrief(owner, founders)).details.includes(`${line}\n50% of people contacted accepted, 25% of people contacted replied`));
    } finally {
      await sql("update crm.campaigns set sync_state = sync_state - 'leadStateAt' where id = any($1::uuid[])", [[hvac, founders]]);
      await sql("delete from crm.campaign_prospects where campaign_id = $1", [founders]);
    }
  });

  it("keeps the Interested count on a campaign with nobody in it yet", async () => {
    const id = await addCampaign(owner, "Empty", { status: "paused" });
    await sql("update crm.campaigns set sync_state = '{\"leadStateAt\": \"2026-12-01\"}' where id = $1", [id]);
    await sql("update crm.campaign_connections set details = jsonb_build_object('webhooks', jsonb_build_object('events', jsonb_build_object($2::text, true))) where workspace_id = $1 and provider = 'heyreach'", [owner.workspaceId, HEYREACH_POSITIVE_TAG_EVENT]);
    assert.deepEqual((await getCampaign(owner, id)).leadFunnel, { contacted: 0, accepted: 0, replied: 0, interested: 0 });
    await sql("update crm.campaign_connections set details = '{}' where workspace_id = $1", [owner.workspaceId]);
  });

  it("skips one campaign's empty review and carries on with the rest", async () => {
    const ai = fakeAi((prompt) => (prompt.includes("# Founders UK") ? { change: true, headline: "Nothing", review: "  " } : { change: false, headline: "Fine", review: "Text" }));
    const done = await run(owner, template(), ai.fetchImpl);
    assert.equal(done.status, "succeeded");
    assert.match(done.error ?? "", /Founders UK \(The note is empty\.\)/);
    assert.equal((await listCampaignNotes(owner, hvac)).length, 1);
    assert.equal((await sql("select 1 from crm.notifications where title = 'Founders UK'")).length, 0);
  });

  it("counts messages against the message step, not the profile view before it", async () => {
    const id = await addCampaign(owner, "Warm up first", { status: "paused" });
    const steps = [{ ...STEPS[0], subject: "View profile", body: "", variant: null }, { ...STEPS[0], step: 2 }, { ...STEPS[1], step: 2 }, { ...STEPS[2], step: 3 }, { ...STEPS[2], step: 4, body: "Second" }];
    await sql("update crm.campaigns set sequence = $2::jsonb where id = $1", [id, JSON.stringify(steps)]);
    const person = await addPerson(owner, id, "Wes", { events: ["invite_sent", "message_sent"] });
    await sql("update crm.campaign_events set step = 1 where prospect_id = $1 and kind = 'message_sent'", [person]);
    assert.deepEqual((await getCampaign(owner, id)).stepStats.map((row) => [row.step, row.sent]), [[2, 1], [2, 1], [3, 1], [4, 0]]);
    assert.match((await campaignBrief(owner, id)).details, /Step 3, 1 day after the one before, sent to 1:/);
  });

  it("says which conversations didn't fit instead of dropping them silently", async () => {
    const busy = await addCampaign(owner, "Busy", { status: "paused" });
    for (const name of ["Ann", "Bob", "Cat", "Dee"]) await addPerson(owner, busy, name, { events: ["invite_sent", "replied"], messages: [["inbound", `${name} ${name === "Ann" ? "short answer" : "word ".repeat(12_000)}`, "2026-11-30T11:00:00Z"]] });
    const { details } = await campaignBrief(owner, busy);
    assert.ok(details.length < 150_000, String(details.length));
    assert.match(details, /\d more conversations didn't fit here\./);
    assert.match(details, /Ann short answer/, "a short conversation still fits after long ones");
  });

  it("lists what changed in the steps since a note", () => {
    const now = [STEPS[0], { ...STEPS[2], body: "New words" }, { ...STEPS[2], step: 3 }];
    assert.deepEqual(changedSteps(STEPS, now), ["Step 1B was removed. It said: Invite\nHi {FIRST_NAME}, version B", "Step 2 was rewritten. It used to say: Message\nThanks {FIRST_NAME}. It's £495 a month.", "Step 3 was added."]);
    assert.deepEqual(changedSteps(STEPS, STEPS), []);
  });

  it("reads an AI answer that has backticks inside it, fenced or not", () => {
    const answer = { review: "Try:\n```\nHi {FIRST_NAME}\n```\nDone" };
    const json = JSON.stringify(answer);
    for (const reply of [json, `Here it is:\n${json}`, `\`\`\`json\n${json}\n\`\`\``]) assert.deepEqual(extractJson(reply), answer);
    assert.deepEqual(extractJson('Uses {braces}.\n```json\n{"a": 1}\n```\nDone {ok}'), { a: 1 });
  });

  it("splits wording to copy out of a note", () => {
    assert.deepEqual(noteParts("Why.\n```\nHi {FIRST_NAME}\n\nMore\n```\nAfter"), [
      { wording: false, text: "Why." },
      { wording: true, text: "Hi {FIRST_NAME}\n\nMore" },
      { wording: false, text: "After" },
    ]);
    assert.deepEqual(noteParts("Plain"), [{ wording: false, text: "Plain" }]);
  });

  it("runs the template: a note on every live campaign, a notification only where something should change", async () => {
    const ai = fakeAi((prompt) =>
      prompt.includes("# HVAC UK") ? { change: true, headline: "Price comes too early", review: "Try this:\n```\nHi {{first_name}} {FIRST_NAME}\n```" } : { change: false, headline: "Too early to say", review: "Leave it running." },
    );
    const done = await run(owner, template(), ai.fetchImpl);
    assert.deepEqual([done.status, done.error], ["succeeded", null]);
    assert.equal(ai.prompts.length, 2);
    const [note] = await listCampaignNotes(owner, hvac);
    assert.deepEqual([note.title, note.workflowName, note.results.invites, note.steps.length], ["Price comes too early", "Campaign review", 40, 3]);
    assert.match(note.body, /Hi \{\{first_name\}\} \{FIRST_NAME\}/);
    assert.equal((await listCampaignNotes(owner, founders))[0].title, "Too early to say");
    assert.equal((await listCampaignNotes(owner, paused)).length, 0);
    const alerts = await sql<{ title: string; body: string; href: string; user_id: string }>("select title, body, href, user_id from crm.notifications");
    assert.deepEqual(alerts, [{ title: "HVAC UK", body: "Price comes too early", href: `/campaigns/${hvac}`, user_id: owner.userId }]);
    const audits = await sql<{ source: string }>("select source from crm.audit_events where event_type = 'campaign.note_added' and entity_id = $1 and changes->>'noteId' = $2", [hvac, note.id]);
    assert.deepEqual(audits.map((row) => row.source), ["workflow"]);

    await sql("update crm.campaigns set sequence = $2::jsonb where id = $1", [hvac, JSON.stringify([STEPS[0], STEPS[1], { ...STEPS[2], body: "Softer message" }])]);
    const again = fakeAi(() => ({ change: false, headline: "Better", review: "It helped." }));
    await run(owner, template(), again.fetchImpl);
    const second = again.prompts.find((prompt) => prompt.includes("# HVAC UK"))!;
    for (const text of ["Price comes too early", "Step 2 was rewritten. It used to say: Message", "Softer message", "Results then: 80 people in the campaign"]) assert.ok(second.includes(text), text);
    await sql("update crm.campaigns set sequence = $2::jsonb where id = $1", [hvac, JSON.stringify(STEPS)]);
  });

  it("works when campaigns are reviewed at the same time", async () => {
    const definition = template();
    const loop = definition.nodes.find((node) => node.id === "loop_1")!;
    loop.config = { ...loop.config, parallel: true, atOnce: 5 };
    const ai = fakeAi((prompt) => ({ change: true, headline: prompt.includes("# HVAC UK") ? "For HVAC" : "For Founders", review: "Text" }));
    const done = await run(owner, definition, ai.fetchImpl);
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.deepEqual((await listCampaignNotes(owner, hvac)).map((note) => note.title), ["For HVAC"]);
    assert.deepEqual((await listCampaignNotes(owner, founders)).map((note) => note.title), ["For Founders"]);
  });

  it("skips a campaign deleted part way through and finishes the rest", async () => {
    for (const parallel of [false, true]) {
      const doomed = await addCampaign(owner, "Aardvark doomed");
      const definition = template();
      const loop = definition.nodes.find((node) => node.id === "loop_1")!;
      loop.config = { items: `{{steps.find_campaigns_1.campaigns}}`, limit: 100, parallel, atOnce: 1 };
      const items = [{ type: "campaign", id: doomed, name: "Aardvark doomed" }, { type: "campaign", id: hvac, name: "HVAC UK" }];
      await sql("delete from crm.campaigns where id = $1", [doomed]);
      definition.nodes = definition.nodes.filter((node) => node.id !== "find_campaigns_1");
      definition.edges = definition.edges.filter((edge) => edge.source !== "trigger" && edge.target !== "loop_1").concat({ source: "trigger", handle: "out", target: "loop_1" });
      const ai = fakeAi(() => ({ change: false, headline: "Fine", review: "Text" }));
      const workflow = await createWorkflow(owner, { name: "Campaign review" });
      const rows = await sql<{ id: string }>(
        "insert into crm.workflow_runs (workspace_id, workflow_id, owner_id, definition, event, state) values ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb) returning id",
        [owner.workspaceId, workflow.id, owner.userId, JSON.stringify(definition), JSON.stringify({ type: "schedule" }), JSON.stringify({ started: true, at: "loop_1", frames: [], vars: { steps: { find_campaigns_1: { campaigns: items } } } })],
      );
      for (let tick = 0; tick < 6; tick += 1) await runWorkflowTick({ long: true, budgetMs: LONG_TICK_MS, fetchImpl: ai.fetchImpl });
      const done = (await sql<{ status: string; error: string }>("select status, error from crm.workflow_runs where id = $1", [rows[0].id]))[0];
      assert.equal(done.status, "succeeded", done.error);
      assert.match(done.error, /Aardvark doomed.*no longer in Orbit/);
      assert.equal(ai.prompts.length, 1);
      assert.equal((await listCampaignNotes(owner, hvac)).length, parallel ? 2 : 1);
    }
  });

  it("writes nothing in a test run", async () => {
    const workflow = await createWorkflow(owner, { name: "Campaign review" });
    await saveWorkflow(owner, workflow.id, { definition: template() });
    const ai = fakeAi(() => ({ change: true, headline: "Change it", review: "Text" }));
    await startRun(owner, workflow.id, { test: true, fetchImpl: ai.fetchImpl, deadline: Date.now() + LONG_TICK_MS });
    for (let tick = 0; tick < 6; tick += 1) await runWorkflowTick({ long: true, budgetMs: LONG_TICK_MS, fetchImpl: ai.fetchImpl });
    assert.equal(ai.prompts.length, 2);
    assert.equal((await listCampaignNotes(owner, hvac)).length, 0);
    assert.equal((await sql("select 1 from crm.notifications")).length, 0);
  });

  it("offers the template and its fields in the editor", () => {
    const definition = template();
    assert.ok("definition" in definitionFromInput(definition));
    const paths = variableOptions(definition, "ai_1").map((option) => option.path);
    for (const path of ["campaign.name", "campaign.goal", "campaign.details", "steps.find_campaigns_1.campaigns"]) assert.ok(paths.includes(path), path);
    assert.equal(new Set(paths).size, paths.length);
  });
});
