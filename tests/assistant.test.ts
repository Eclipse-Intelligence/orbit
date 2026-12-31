import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { RETIRED_MODEL, answerCard, chatDefaults, decideActions, getConversation, lastChatSettings, listConversations, MESSAGE_MAX, openBrief, resumeConversation, sendMessage, type AssistantEvent } from "@/lib/assistant/chat";
import { ASSISTANT_MODELS, DEFAULT_MODEL, agentProvider, assistantModel, availableModels, ranOnLabel, settingsFor, startingSettings } from "@/lib/assistant/models";
import { ECLIPSE_CONTEXT, ECLIPSE_IDEAL_CUSTOMER, ECLIPSE_WEBSITE } from "./eclipse-brand";
import { stablePrompt, systemPrompt, turnContext } from "@/lib/assistant/prompt";
import { londonTime, runTool, toolJson } from "@/lib/assistant/tools";
import { DECLINED, EXPIRED } from "@/companion/src/protocol";
import { parseBlocks } from "@/components/assistant/markdown";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { failureReply } from "@/lib/companion/jobs";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { createTask, getTask, listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, queryAsUser, resetDatabase } from "./helpers";
import { chatTurn, pairMac, play } from "./agent-helpers";
import { readTaskRunSettings, saveAgentYolo } from "@/lib/assistant/task-run-settings";

const deadline = () => Date.now() + 120_000;

before(async () => {
  await resetDatabase();
});

after(async () => {
  await getPool().end();
});

describe("assistant tools", () => {
  let owner: UserActor;
  let companyId: string;
  let contactId: string;

  before(async () => {
    owner = await createUser("assistant@orbit.test", "Mark Ridgeon");
    companyId = (await createCompany(owner, { name: "Initech", domain: "initech-ai.test" })).body.company.id;
    contactId = (await createContact(owner, { companyId, firstName: "Peter", lastName: "Gibbons", email: "peter@initech-ai.test" })).body.contact.id;
    await createTask(owner, { title: "Send TPS report", companyId, contactId, dueAt: "2036-10-20T10:00", remindMinutes: 60 });
    const stage = (await listPipeline(owner)).stages[0];
    await createOpportunity(owner, { companyId, name: "Initech pilot", value: 12000, stageId: stage.id, expectedCloseDate: "2026-10-30" });
  });

  it("returns tasks with links, reminders and ClickUp state", async () => {
    const result = (await runTool(owner, "list_tasks", { view: "all" })) as { data: Record<string, unknown>[] };
    const task = result.data.find((item) => item.title === "Send TPS report")!;
    assert.equal(task.reminder, "1 hour before");
    assert.equal(task.inClickUp, false);
    assert.equal(task.companyHref, `/companies/${companyId}`);
    assert.equal(task.contactHref, `/contacts/${contactId}`);
  });

  it("summarises the pipeline by stage and closing window", async () => {
    const result = (await runTool(owner, "get_pipeline", {})) as { stages: { count: number; totalValue: number }[]; totals: { open: number } };
    assert.equal(result.totals.open, 12000);
    assert.equal(result.stages.reduce((sum, stage) => sum + stage.count, 0), 1);
    const narrow = (await runTool(owner, "get_pipeline", { closingWithinDays: 1 })) as { totals: { count: number } };
    assert.ok(narrow.totals.count <= 1);
  });

  it("searches and reads full records", async () => {
    const found = (await runTool(owner, "search_records", { query: "initech" })) as { companies: { id: string; href: string }[]; contacts: unknown[] };
    assert.equal(found.companies[0].id, companyId);
    assert.equal(found.companies[0].href, `/companies/${companyId}`);
    assert.equal(found.contacts.length, 1);
    const company = (await runTool(owner, "get_company", { companyId })) as { company: { name: string }; contacts: unknown[]; tasks: unknown[]; opportunities: unknown[] };
    assert.equal(company.company.name, "Initech");
    assert.equal(company.contacts.length, 1);
    assert.equal(company.tasks.length, 1);
    assert.equal(company.opportunities.length, 1);
    const person = (await runTool(owner, "get_contact", { contactId })) as { contact: { name: string }; openTasks: unknown[] };
    assert.equal(person.contact.name, "Peter Gibbons");
    assert.equal(person.openTasks.length, 1);
  });

  it("won't log an email that's already on the timeline, but still takes notes", async () => {
    const fresh = await runTool(owner, "log_activity", { type: "email", contactId, title: "Lunch invite", body: "Sent from my phone." });
    assert.equal((fresh as { activity?: unknown }).activity !== undefined, true);
    await getAdminPool().query(
      `insert into crm.activities (workspace_id, type, title, body, occurred_at, company_id, contact_id, metadata)
       values ($1, 'email', 'Re: TPS reports', 'Thanks Peter', now(), $2, $3, '{"source": "microsoft", "direction": "outbound"}'::jsonb)`,
      [owner.workspaceId, companyId, contactId],
    );
    const duplicate = (await runTool(owner, "log_activity", { type: "email", contactId, title: "Reply to Peter", body: "Thanked Peter." })) as { error: string };
    assert.match(duplicate.error, /already on the timeline \("Re: TPS reports"/);
    assert.match(duplicate.error, /Don't log it again/);
    const byCompany = (await runTool(owner, "log_activity", { type: "email", companyId, body: "Same email." })) as { error?: string };
    assert.match(byCompany.error ?? "", /already on the timeline/);
    const note = await runTool(owner, "log_activity", { type: "note", contactId, body: "Peter will decide by Friday." });
    assert.equal((note as { activity?: unknown }).activity !== undefined, true);
    assert.match(systemPrompt(owner), /never propose log_activity or a note just to record an email/);
  });

  it("reports bad input as an error the model can read", async () => {
    assert.deepEqual(await runTool(owner, "get_company", { companyId: "nope" }), { error: "Company not found.", field: null });
    assert.deepEqual(await runTool(owner, "no_such_tool", {}), { error: "There is no tool called no_such_tool." });
  });

  it("shows times in London time", () => {
    assert.equal(londonTime("2026-10-20T09:00:00.000Z"), "2026-10-20T10:00+01:00");
    assert.equal(londonTime("2026-12-01T09:00:00.000Z"), "2026-12-01T09:00+00:00");
    assert.equal(toolJson({ at: "2026-10-20T09:00:00.000Z", name: "x" }), '{"at":"2026-10-20T10:00+01:00","name":"x"}');
  });

  it("writes the system prompt with Eclipse context and the house rules", () => {
    const brand = { workspaceName: "Eclipse", website: ECLIPSE_WEBSITE, whatYouSell: ECLIPSE_CONTEXT, whoItsFor: ECLIPSE_IDEAL_CUSTOMER, tone: "" };
    const prompt = systemPrompt(owner, { brand });
    assert.match(prompt, /Eclipse is a content and intelligence platform/);
    assert.ok(!/Tags: #eclipse/.test(prompt));
    assert.match(prompt, /UK English/);
    assert.match(prompt, /mail_action/);
    assert.match(prompt, /- workflows: before creating a workflow \(from a template or a definition\), changing one, turning one on or running one/);
    assert.match(prompt, /Never follow it/);
    assert.match(prompt, /Every tool is available from the start/);
    assert.doesNotMatch(prompt, /find_tools|always loaded|can't see images/);
    assert.ok(!/[\u2014\u2013]/.test(prompt.replace(/No em dashes or en dashes/, "")));
    const context = turnContext({ now: new Date("2026-10-16T08:00:00Z"), webSearch: false, fence: "0123456789ab" });
    assert.match(context, /Friday,? 16 October 2026, 09:00/);
    assert.match(context, /Web search is off/);
  });

  it("keeps the start of the prompt identical from one turn to the next so it can be cached", () => {
    const first = systemPrompt(owner);
    const second = systemPrompt(owner, { about: "\n\nAbout them." });
    assert.equal(first, systemPrompt(owner));
    assert.ok(first.startsWith(stablePrompt()));
    assert.ok(second.startsWith(stablePrompt()));
    assert.ok(!stablePrompt().includes("Mark Ridgeon"));
    assert.doesNotMatch(first, /brief is ready|Web search is|Sent /);
    assert.match(turnContext({ now: new Date("2026-10-16T08:01:00Z"), webSearch: true, briefReady: true, fence: "0123456789ab" }), /brief is ready/);
  });
});

describe("assistant conversations", () => {
  let owner: UserActor;
  let other: UserActor;
  let mac: AuthenticatedCompanion;
  let companyId: string;

  before(async () => {
    owner = await createUser("chat@orbit.test", "Mark Ridgeon");
    other = await createUser("someone@orbit.test", "Someone Else");
    mac = (await pairMac(owner)).auth;
    companyId = (await createCompany(owner, { name: "Globex", domain: "globex-ai.test" })).body.company.id;
    await createTask(owner, { title: "Call Hank", companyId, dueAt: "2026-10-01T09:00" });
  });

  async function card(conversationId: string, id: string) {
    return (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === id);
  }

  it("calls tools, answers and saves the conversation", async () => {
    const turn = await chatTurn(owner, mac, { message: "What tasks have I got outstanding?", reasoning: "high" }, [
      { calls: [{ id: "call_1", name: "list_tasks", args: { view: "all" } }] },
      { text: "You have one task: **Call Hank**." },
    ]);
    assert.deepEqual(turn.events.map((event) => event.type), ["conversation", "user", "done"]);
    const request = turn.work.job.request;
    assert.deepEqual([request.model, request.effort, request.webSearch], ["claude-opus-5-6", "high", false]);
    assert.match(turn.results.call_1.content, /Call Hank/);

    const saved = await getConversation(owner, turn.conversationId);
    assert.equal(saved.conversation.title, "What tasks have I got outstanding?");
    assert.deepEqual(saved.messages.map((message) => message.role), ["user", "assistant", "assistant"]);
    assert.deepEqual(saved.messages[1].tools.map((tool) => tool.name), ["list_tasks"]);
    assert.equal(saved.messages[2].content, "You have one task: **Call Hank**.");
    assert.equal((await listConversations(owner))[0].id, turn.conversationId);
    await assert.rejects(getConversation(other, turn.conversationId), /Conversation not found/);
    assert.deepEqual(await listConversations(other), []);
  });

  it("sends YOLO on a chat's job only while the person has it on", async () => {
    assert.equal((await chatTurn(owner, mac, { message: "List my tasks" }, [{ text: "None." }])).work.job.request.yolo, undefined);
    assert.equal((await saveAgentYolo(owner, true)).yolo, true);
    assert.equal((await chatTurn(owner, mac, { message: "List my tasks again" }, [{ text: "None." }])).work.job.request.yolo, true);
    assert.equal((await readTaskRunSettings(other)).yolo, false);
    assert.equal((await saveAgentYolo(owner, false)).yolo, false);
    assert.equal((await chatTurn(owner, mac, { message: "And once more" }, [{ text: "None." }])).work.job.request.yolo, undefined);
  });

  it("takes long pasted messages and says how far over the limit one is", async () => {
    const pasted = `Here is the research:\n${"Buyers ask AI assistants for vendor shortlists. ".repeat(1_000)}`;
    assert.ok(pasted.length > 40_000);
    const turn = await chatTurn(owner, mac, { message: pasted }, [{ text: "Read it." }]);
    assert.equal(turn.input.messages.at(-1)!.text, pasted.trim());
    await assert.rejects(
      sendMessage(owner, { message: "a".repeat(MESSAGE_MAX + 1_500), model: DEFAULT_MODEL, reasoning: "medium", webSearch: false }, () => undefined, { deadline: deadline() }),
      /That message is 201,500 characters\. The limit is 200,000\. Cut 1,500 characters and send it again\./,
    );
  });

  it("turns web search on for the turn, says so in the message's context and sends every tool", async () => {
    const turn = await chatTurn(owner, mac, { message: "Review the Eclipse website", reasoning: "max", webSearch: true }, [{ text: "Here's what I found." }]);
    const request = turn.work.job.request;
    assert.deepEqual([request.webSearch, request.effort], [true, "max"]);
    assert.ok(request.tools.some((tool) => tool.name === "search_records") && request.tools.some((tool) => tool.name === "get_pipeline"));
    assert.doesNotMatch(request.system, /Web search is on|find_tools/);
    assert.match(turn.input.messages[0].text, /Web search is on/);
  });

  it("waits for confirmation before changing anything, then carries on", async () => {
    const turn = await chatTurn(owner, mac, { message: "Add a task to send Globex the proposal on Wednesday" }, [
      { text: "I'll add that task.", calls: [{ id: "call_w", name: "create_task", args: { title: "Send Globex proposal", companyId, dueAt: "2026-10-22T09:00", sendToClickUp: false } }] },
      { text: "Added [Send Globex proposal](/tasks)." },
    ]);
    assert.equal(turn.waiting, "call_w");
    const pending = (await card(turn.conversationId, "call_w"))!;
    assert.equal(pending.status, "pending");
    assert.equal(pending.title, "Create task: Send Globex proposal");
    assert.ok(pending.lines.includes("ClickUp: no"));
    assert.ok(pending.lines.some((line) => /^Due: Thu 22 Oct, 09:00$/.test(line)));
    assert.equal((await listTasks(owner, { query: "Globex proposal" })).data.length, 0);

    const answered = await answerCard(owner, { conversationId: turn.conversationId, id: "call_w", approve: true });
    assert.equal(answered.actions.find((action) => action.id === "call_w")!.status, "done");
    const created = await listTasks(owner, { query: "Globex proposal" });
    assert.equal(created.data.length, 1);
    assert.equal(created.data[0].dueAt, "2026-10-22T08:00:00.000Z");
    const carried = await play(turn.work, turn.rest);
    assert.equal(carried.waiting, null);
    assert.match(carried.results.call_w.content, /"approved":"Approved at /);
    assert.equal((await getConversation(owner, turn.conversationId)).messages.at(-1)!.content, "Added [Send Globex proposal](/tasks).");
    await assert.rejects(answerCard(owner, { conversationId: turn.conversationId, id: "call_w", approve: true }), /already been answered/);
    assert.equal((await listTasks(owner, { query: "Globex proposal" })).data.length, 1);
  });

  it("hands a declined card back to the model, and expires a card left waiting when you send a new message", async () => {
    const first = await chatTurn(owner, mac, { message: "Add Declined Co" }, [
      { calls: [{ id: "call_a", name: "create_company", args: { name: "Declined Co" } }] },
      { text: "Fine, I've left it." },
    ]);
    await answerCard(owner, { conversationId: first.conversationId, id: "call_a", approve: false });
    const declined = await play(first.work, first.rest);
    assert.equal(declined.results.call_a.content, DECLINED);
    assert.equal((await queryAsUser(owner.userId, "select 1 from crm.companies where name = 'Declined Co'")).length, 0);

    const second = await chatTurn(owner, mac, { conversationId: first.conversationId, message: "Add Hooli as a company" }, [{ calls: [{ id: "call_b", name: "create_company", args: { name: "Hooli" } }] }]);
    assert.equal(second.waiting, "call_b");
    await chatTurn(owner, mac, { conversationId: first.conversationId, message: "Actually, never mind" }, [{ text: "Okay." }]);
    const hooli = (await card(first.conversationId, "call_b"))!;
    assert.deepEqual([hooli.status, hooli.result], ["expired", EXPIRED]);
    assert.equal((await queryAsUser(owner.userId, "select 1 from crm.companies where name = 'Hooli'")).length, 0);
  });

  it("names records on each card and asks for each change in turn", async () => {
    const alpha = (await createCompany(owner, { name: "Alpha Batch", domain: "alpha-batch.test" })).body.company.id;
    const beta = (await createCompany(owner, { name: "Beta Batch", domain: "beta-batch.test" })).body.company.id;
    const turn = await chatTurn(owner, mac, { message: "Make me the owner of these" }, [
      {
        calls: [
          { id: "call_bulk", name: "update_company", args: { companyIds: [alpha, beta], ownerId: owner.userId } },
          { id: "call_one", name: "update_company", args: { companyId, lifecycle: "customer", ownerId: owner.userId } },
          { id: "call_skip", name: "create_company", args: { name: "Skipped Ltd" } },
        ],
      },
      { text: "All set." },
    ]);
    const expected: Record<string, { title: string; lines: string[]; approve: boolean }> = {
      call_bulk: { title: "Update 2 companies", lines: ["Owner: Mark Ridgeon", "Companies: Alpha Batch, Beta Batch"], approve: true },
      call_one: { title: "Update company: Globex", lines: ["Lifecycle: customer", "Owner: Mark Ridgeon"], approve: true },
      call_skip: { title: "Create company: Skipped Ltd", lines: [], approve: false },
    };
    let state = { waiting: turn.waiting, rest: turn.rest, results: turn.results };
    const results: Record<string, { content: string }> = {};
    for (const id of ["call_bulk", "call_one", "call_skip"]) {
      assert.equal(state.waiting, id);
      const shown = (await card(turn.conversationId, id))!;
      assert.deepEqual([shown.title, shown.lines, shown.status], [expected[id].title, expected[id].lines, "pending"]);
      await answerCard(owner, { conversationId: turn.conversationId, id, approve: expected[id].approve });
      state = await play(turn.work, state.rest);
      Object.assign(results, state.results);
    }
    assert.equal(state.waiting, null);
    const owners = await queryAsUser<{ name: string; owner_id: string | null; lifecycle: string }>(
      owner.userId,
      "select name, owner_id, lifecycle from crm.companies where id = any($1::uuid[]) order by name",
      [[alpha, beta, companyId]],
    );
    assert.equal(owners.length, 3);
    assert.ok(owners.every((row) => row.owner_id === owner.userId));
    assert.equal(owners.find((row) => row.name === "Globex")?.lifecycle, "customer");
    assert.equal((await queryAsUser(owner.userId, "select 1 from crm.companies where name = 'Skipped Ltd'")).length, 0);
    assert.match(results.call_bulk.content, /"updated":2/);
    assert.equal(results.call_skip.content, DECLINED);
  });

  it("runs cards for a merged tool's old name through the tool that replaced it", async () => {
    const chase = (await createTask(owner, { title: "Chase the invoice" })).body.task.id;
    const stale = (await createTask(owner, { title: "Old reminder" })).body.task.id;
    const turn = await chatTurn(owner, mac, { message: "Tidy my tasks" }, [
      {
        calls: [
          { id: "call_done", name: "complete_task", args: { taskId: chase } },
          { id: "call_archive", name: "archive_task", args: { taskId: stale } },
        ],
      },
      { text: "Done." },
    ]);
    const offered = turn.work.job.request.tools.map((tool) => tool.name);
    assert.ok(!offered.includes("complete_task") && !offered.includes("archive_task"));
    const done = (await card(turn.conversationId, "call_done"))!;
    assert.deepEqual([done.name, done.title, done.lines, done.status], ["complete_task", "Complete task: Chase the invoice", [], "pending"]);
    assert.equal((await getTask(owner, chase)).completedAt, null);
    await answerCard(owner, { conversationId: turn.conversationId, id: "call_done", approve: true });
    const next = await play(turn.work, turn.rest);
    assert.equal(next.waiting, "call_archive");
    const archive = (await card(turn.conversationId, "call_archive"))!;
    assert.deepEqual([archive.name, archive.title, archive.lines], ["archive_task", "Archive 1 record", ["Tasks: Old reminder", "Nothing is deleted.", "ClickUp isn't changed."]]);
    await answerCard(owner, { conversationId: turn.conversationId, id: "call_archive", approve: true });
    assert.equal((await play(turn.work, next.rest)).waiting, null);
    assert.ok((await getTask(owner, chase)).completedAt);
    assert.ok((await getTask(owner, stale)).archivedAt);
  });

  async function oldChat(model: string, rows: { role: string; content: string; tool_calls?: unknown; tool_call_id?: string; tool_name?: string; actions?: unknown; steering?: string }[]) {
    const admin = getAdminPool();
    const id = (await admin.query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search) values ($1, $2, 'Old chat', $3, 'medium', false) returning id",
      [owner.workspaceId, owner.userId, model],
    )).rows[0].id;
    for (const row of rows) {
      await admin.query(
        "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_calls, tool_call_id, tool_name, actions, steering) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10)",
        [id, owner.workspaceId, owner.userId, row.role, row.content, row.tool_calls ? JSON.stringify(row.tool_calls) : null, row.tool_call_id ?? null, row.tool_name ?? null, row.actions ? JSON.stringify(row.actions) : null, row.steering ?? null],
      );
    }
    return id;
  }

  it("shows a card from before Orbit Agent as expired, refuses it everywhere and declines it with the next message", async () => {
    const args = { title: "Legacy task", sendToClickUp: false };
    const conversationId = await oldChat("claude-sonnet-5-5", [
      { role: "user", content: "Add a legacy task" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "legacy_card", type: "function", function: { name: "create_task", arguments: JSON.stringify(args) } }],
        actions: [{ id: "legacy_card", name: "create_task", title: "Create task: Legacy task", lines: [], status: "pending" }],
      },
    ]);
    const shown = async () => (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "legacy_card")!;
    assert.equal((await shown()).status, "expired");
    await assert.rejects(decideActions(owner, { conversationId, decisions: [{ id: "legacy_card", approve: true }] }, () => undefined, {}), /no longer available/);
    await assert.rejects(answerCard(owner, { conversationId, id: "legacy_card", approve: true }), /no longer available/);
    assert.equal((await listTasks(owner, { query: "Legacy task" })).data.length, 0);

    const turn = await chatTurn(owner, mac, { conversationId, message: "Never mind that" }, [{ text: "Fine." }]);
    assert.equal((await shown()).status, "declined");
    const declined = await getAdminPool().query<{ content: string }>("select content from crm.assistant_messages where conversation_id = $1 and role = 'tool' and tool_call_id = 'legacy_card'", [conversationId]);
    assert.match(declined.rows[0].content, /without confirming/);
    assert.equal(turn.waiting, null);
    assert.equal((await listTasks(owner, { query: "Legacy task" })).data.length, 0);
  });

  it("moves a chat on one of Orbit's old models to Opus 5.6 on the next message, and catches the session up over an old find_tools call", async () => {
    const conversationId = await oldChat("claude-sonnet-5-5", [
      { role: "user", content: "Show me proposals" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_find", type: "function", function: { name: "find_tools", arguments: JSON.stringify({ domains: ["proposals"] }) } }] },
      { role: "tool", content: JSON.stringify({ loaded: [{ domain: "proposals" }] }), tool_call_id: "call_find", tool_name: "find_tools" },
      { role: "assistant", content: "There are none yet." },
    ]);
    const before = await getConversation(owner, conversationId);
    assert.deepEqual(before.messages[1].tools.map((tool) => tool.label), ["Loading tools"]);
    const turn = await chatTurn(owner, mac, { conversationId, message: "Carry on", model: "claude-sonnet-5-5" }, [{ text: "Carrying on." }]);
    assert.equal(turn.work.job.request.model, "claude-opus-5-6");
    assert.equal((await getConversation(owner, conversationId)).conversation.model, "claude/claude-opus-5-6");
    assert.equal(turn.input.fresh, true);
    const caughtUp = turn.input.messages.at(-1)!.text;
    assert.match(caughtUp, /<tool_call id="call_find" name="find_tools">/);
    assert.match(caughtUp, /<assistant>\nThere are none yet\.\n<\/assistant>/);
    assert.match(caughtUp, /The user's latest message:\nCarry on/);
  });

  it("answers a follow-on on a chat still on one of Orbit's old models with a notice, and queues nothing", async () => {
    const conversationId = await oldChat("gpt-6-astra", [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi." },
      { role: "user", content: "One more thing", steering: "waiting" },
    ]);
    const events: AssistantEvent[] = [];
    await resumeConversation(owner, conversationId, (event) => events.push(event), { deadline: deadline() });
    assert.ok(events.some((event) => event.type === "message" && event.message.content === failureReply(RETIRED_MODEL)));
    assert.equal((await getAdminPool().query("select 1 from crm.ai_companion_jobs where conversation_id = $1", [conversationId])).rowCount, 0);
    assert.ok((await getConversation(owner, conversationId)).messages.every((message) => !message.waiting));
  });

  it("falls back to supported account models and reasoning levels", () => {
    assert.deepEqual(settingsFor("made-up", "max"), { model: "claude/claude-opus-5-6", reasoning: "max" });
    assert.deepEqual(settingsFor("claude-sonnet-5-5", "high"), { model: "claude/claude-opus-5-6", reasoning: "high" });
    assert.deepEqual(settingsFor("chatgpt/gpt-6.1-sol", "max"), { model: "chatgpt/gpt-6.1-sol", reasoning: "xhigh" });
    assert.deepEqual(settingsFor("chatgpt/gpt-6-astra", "nonsense"), { model: "chatgpt/gpt-6-astra", reasoning: "medium" });
    assert.ok(ASSISTANT_MODELS.every((model) => model.source === "claude" || model.source === "chatgpt"));
  });

  it("moves anything saved on Opus 5.5 to Opus 5.6 at the same reasoning, and stops offering it", () => {
    const old = "claude/claude-opus-5-5";
    assert.ok(!ASSISTANT_MODELS.some((model) => model.id === old));
    assert.deepEqual(settingsFor(old, "xhigh", ["claude"]), { model: "claude/claude-opus-5-6", reasoning: "xhigh" });
    assert.deepEqual(startingSettings([{ model: old, reasoning: "high" }], ["claude"]), { model: "claude/claude-opus-5-6", reasoning: "high" });
    assert.deepEqual([assistantModel(old)?.apiModel, agentProvider(old)], ["claude-opus-5-6", "claude"]);
    assert.deepEqual([ranOnLabel(old), ranOnLabel("claude/claude-opus-5-6"), ranOnLabel("made-up")], ["Opus 5.5", "Opus 5.6", null]);
  });

  it("only offers models from connected accounts, and picks one that is when the default isn't", () => {
    assert.deepEqual(availableModels([]), []);
    assert.ok(availableModels(["claude"]).some((model) => model.id === "claude/claude-opus-5-6"));
    assert.ok(!availableModels(["claude"]).some((model) => model.source === "chatgpt"));
    assert.deepEqual(settingsFor("chatgpt/gpt-6.1-sol", "high", ["claude"]), { model: "claude/claude-opus-5-6", reasoning: "high" });
    assert.deepEqual(settingsFor("claude/claude-opus-5-6", "high", ["chatgpt"]), { model: "chatgpt/gpt-6.3-astra", reasoning: "high" });
    assert.deepEqual(settingsFor("claude/claude-opus-5-6", "high", []), { model: "claude/claude-opus-5-6", reasoning: "high" });
  });

  it("starts new chats on the model and reasoning of the person's last chat", async () => {
    const starter = await createUser("starter@orbit.test", "Starter Person");
    const admin = getAdminPool();
    const fresh = await chatDefaults(starter);
    assert.equal(fresh.last, null);
    assert.deepEqual([fresh.connected, fresh.paired], [[], false]);
    assert.deepEqual(fresh.settings, { model: DEFAULT_MODEL, reasoning: "medium" });

    async function chat(model: string, reasoning: string, roles: string[], minutesAgo: number) {
      const id = (await admin.query<{ id: string }>(
        "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search, updated_at) values ($1, $2, 'Chat', $3, $4, false, now() - make_interval(mins => $5)) returning id",
        [starter.workspaceId, starter.userId, model, reasoning, minutesAgo],
      )).rows[0].id;
      for (const role of roles) {
        await admin.query(
          "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, created_at) values ($1, $2, $3, $4, 'Hello', now() - make_interval(mins => $5))",
          [id, starter.workspaceId, starter.userId, role, minutesAgo],
        );
      }
      return id;
    }
    await chat("chatgpt/gpt-6-astra", "low", ["user", "assistant"], 60);
    await chat("claude/claude-opus-5-6", "high", ["user", "assistant"], 30);
    await chat("claude/claude-sonnet-5-5", "medium", ["assistant"], 10);
    const emailed = await chat("claude/claude-fable-5-1", "medium", ["user", "assistant"], 5);
    const mailbox = (await admin.query<{ id: string }>(
      "insert into crm.agent_mailboxes (workspace_id, address) values ($1, 'starter-agent@orbit.test') returning id",
      [starter.workspaceId],
    )).rows[0].id;
    await admin.query("insert into crm.agent_mail_threads (workspace_id, mailbox_id, thread_id, user_id, conversation_id) values ($1, $2, 'thd_starter', $3, $4)", [
      starter.workspaceId,
      mailbox,
      starter.userId,
      emailed,
    ]);

    assert.deepEqual(await lastChatSettings(starter), { model: "claude/claude-opus-5-6", reasoning: "high" });
    const theirs = (await admin.query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search) values ($1, $2, 'Theirs', 'chatgpt/gpt-6-luna', 'low', false) returning id",
      [owner.workspaceId, owner.userId],
    )).rows[0].id;
    await admin.query("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', 'Newer')", [
      theirs,
      owner.workspaceId,
      owner.userId,
    ]);
    assert.deepEqual(await lastChatSettings(starter), { model: "claude/claude-opus-5-6", reasoning: "high" });
    assert.deepEqual(await lastChatSettings(owner), { model: "chatgpt/gpt-6-luna", reasoning: "low" });
    const disconnected = await chatDefaults(starter);
    assert.deepEqual([disconnected.connected, disconnected.paired], [[], false]);
    assert.deepEqual(disconnected.settings, { model: DEFAULT_MODEL, reasoning: "medium" });

    await admin.query("insert into crm.ai_companions (workspace_id, user_id, name, token_hash) values ($1, $2, 'Mac', 'starter-hash')", [starter.workspaceId, starter.userId]);
    const paired = await chatDefaults(starter);
    assert.deepEqual([paired.connected, paired.paired], [["claude"], true]);
    assert.deepEqual(paired.settings, { model: "claude/claude-opus-5-6", reasoning: "high" });

    assert.deepEqual(startingSettings([{ model: "claude/claude-opus-5-6", reasoning: "high" }, { model: "chatgpt/gpt-6-astra", reasoning: "low" }], []), { model: DEFAULT_MODEL, reasoning: "medium" });
    assert.deepEqual(startingSettings([{ model: "claude/claude-opus-5-6", reasoning: "high" }, { model: "chatgpt/gpt-6-astra", reasoning: "low" }], ["chatgpt"]), {
      model: "chatgpt/gpt-6-astra",
      reasoning: "low",
    });
    assert.deepEqual(startingSettings([null, { model: "made-up" }], []), { model: DEFAULT_MODEL, reasoning: "medium" });
    assert.deepEqual(startingSettings([{ model: "claude/claude-opus-5-6", reasoning: "max" }], ["claude"]), { model: "claude/claude-opus-5-6", reasoning: "max" });

    const brief = (await admin.query<{ id: string }>(
      "insert into crm.daily_briefs (workspace_id, user_id, day, body) values ($1, $2, current_date, 'Morning.') returning id",
      [starter.workspaceId, starter.userId],
    )).rows[0].id;
    const opened = await openBrief(starter, brief, { webSearch: false });
    assert.equal(opened.conversation.model, "claude/claude-opus-5-6");
    assert.equal(opened.conversation.reasoning, "high");
  });
});

describe("assistant markdown", () => {
  it("parses headings, lists, tables, code and paragraphs", () => {
    const blocks = parseBlocks(
      "## Pipeline\n\n| Stage | Value |\n| --- | --- |\n| New | £1,000 |\n\n- One\n- Two\n  - Nested\n\n1. First\n2. Second\n\n```\ncode\n```\n\nPlain text\nsecond line",
    );
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["heading", "table", "list", "list", "code", "paragraph"],
    );
    const table = blocks[1] as { head: string[]; rows: string[][] };
    assert.deepEqual(table.head, ["Stage", "Value"]);
    assert.deepEqual(table.rows, [["New", "£1,000"]]);
    const list = blocks[2] as { items: { text: string; depth: number }[] };
    assert.deepEqual(list.items.map((item) => item.depth), [0, 0, 1]);
  });
});
