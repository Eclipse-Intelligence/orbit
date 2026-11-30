import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { POST as postComplete } from "@/app/api/companion/jobs/[id]/complete/route";
import { getConversation, stopConversation } from "@/lib/assistant/chat";
import { AGENT_VERSION_HEADER } from "@/companion/src/protocol";
import { AGENT_VERSION } from "@/companion/src/release";
import {
  CUT_OFF_REPLY,
  EXPIRED_MESSAGE,
  LOST_MESSAGE,
  checkCompanionJob,
  enqueueCompanionJob,
  nextCompanionJob,
  readCompanionJob,
  runCompanionTool,
} from "@/lib/companion/jobs";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import type { CompanionRequest } from "@/companion/src/protocol";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { agentJob, pairMac as pair } from "./agent-helpers";

const request = { model: "claude-haiku-5-5", effort: "low", webSearch: false, system: "", tools: [] } as unknown as Omit<CompanionRequest, "granted">;

async function chat(actor: UserActor, title: string) {
  const admin = getAdminPool();
  const created = await admin.query<{ id: string }>(
    "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search) values ($1, $2, $3, 'claude/claude-sonnet-5-5', 'low', false) returning id",
    [actor.workspaceId, actor.userId, title],
  );
  const id = created.rows[0].id;
  for (const [role, content] of [["user", title], ["assistant", "Hello."]]) {
    await admin.query("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, $4, $5)", [id, actor.workspaceId, actor.userId, role, content]);
  }
  return id;
}

async function status(jobId: string) {
  return (await getAdminPool().query<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [jobId])).rows[0]?.status;
}

async function contents(conversationId: string) {
  return (await getAdminPool().query<{ role: string; content: string }>("select role, content from crm.assistant_messages where conversation_id = $1 order by seq", [conversationId])).rows;
}

async function age(jobId: string, column: "created_at" | "updated_at", interval: string) {
  const admin = getAdminPool();
  await admin.query("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
  try {
    await admin.query(`update crm.ai_companion_jobs set ${column} = now() - $2::interval where id = $1`, [jobId, interval]);
  } finally {
    await admin.query("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
  }
}

async function clearJobs() {
  await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
}

before(async () => {
  await resetDatabase();
});

beforeEach(() => {
  process.env.LLM_API_KEY = "test-key";
});

after(async () => {
  await getPool().end();
});

describe("Stop and finishing an Orbit Agent job", () => {
  let owner: UserActor;
  let mac: AuthenticatedCompanion;
  let token = "";

  before(async () => {
    owner = await createUser("stop-finish@orbit.test", "Mark Ridgeon");
    const paired = await pair(owner, "Stop Mac");
    mac = paired.auth;
    token = paired.token;
  });

  useServerlessPool();

  afterEach(clearJobs);

  const complete = (jobId: string, body: unknown) =>
    postComplete(
      new Request(`https://orbit.test/api/companion/jobs/${jobId}/complete`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [AGENT_VERSION_HEADER]: AGENT_VERSION },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: jobId }) },
    );

  it("cancels the chat's Mac job when you stop, so the Mac is told and a late answer is refused and writes nothing", async () => {
    const id = await chat(owner, "Stop the Mac");
    const job = await enqueueCompanionJob(owner, id, request);
    assert.equal((await nextCompanionJob(mac, 5_000))?.id, job);
    const before = await contents(id);
    await stopConversation(owner, id);
    assert.equal(await status(job), "cancelled");
    assert.equal((await getConversation(owner, id)).working, null);
    await assert.rejects(checkCompanionJob(mac, job), /cancelled/);
    await assert.rejects(runCompanionTool(mac, job, { id: "late", name: "list_tags", arguments: "{}" }), /cancelled/);
    await assert.rejects(agentJob(mac, { id: job, conversationId: id, sessionId: null, request: { ...request, granted: [] } }).post({ kind: "step", key: "late", text: "Too late." }), /cancelled/);
    const late = await complete(job, { model: null });
    assert.equal(late.status, 409);
    assert.deepEqual(await contents(id), before);
    assert.equal(await status(job), "cancelled");
  });

  it("cancels a job the Mac hasn't picked up yet when you stop", async () => {
    const id = await chat(owner, "Stop before pickup");
    const job = await enqueueCompanionJob(owner, id, request);
    assert.equal((await getConversation(owner, id)).working?.where, "mac");
    await stopConversation(owner, id);
    assert.equal(await status(job), "cancelled");
    assert.equal((await getConversation(owner, id)).working, null);
    assert.equal(await nextCompanionJob(mac, 1_000), null);
  });

  it("finishes a job in one step, putting the sources and usage on its last step", async () => {
    const id = await chat(owner, "Finish it");
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering, created_at)
       values ($1, $2, $3, 'user', 'Sent while it worked', 'waiting', now() - interval '2 minutes')`,
      [id, owner.workspaceId, owner.userId],
    );
    const waitingConversations = async () =>
      (await getAdminPool().query("select 1 from private.assistant_waiting_conversations(10) where conversation_id = $1", [id])).rowCount;
    assert.equal(await waitingConversations(), 1);
    await enqueueCompanionJob(owner, id, request);
    const work = agentJob(mac, (await nextCompanionJob(mac, 5_000))!);
    await work.post({ kind: "step", key: "f1", text: "First." }, { kind: "step", key: "f2", text: "Second." });
    assert.equal((await getConversation(owner, id)).working?.where, "mac");
    assert.equal(await waitingConversations(), 0);
    const response = await complete(work.job.id, { model: "claude-haiku-5-5", usage: { output_tokens: 9 }, sources: [{ url: "https://news.test/a", title: "A" }], cutOff: true });
    assert.equal(response.status, 200);
    const finished = await readCompanionJob(owner, work.job.id);
    assert.equal(finished.status, "done");
    assert.equal(finished.result?.messageIds.length, 3);
    const rows = await getAdminPool().query<{ content: string; sources: unknown; model: string | null }>(
      "select content, sources, model from crm.assistant_messages where companion_job_id = $1 order by seq",
      [work.job.id],
    );
    assert.deepEqual(rows.rows.map((row) => row.content), ["First.", "Second.", CUT_OFF_REPLY]);
    assert.deepEqual(rows.rows[1].sources, [{ url: "https://news.test/a", title: "A" }]);
    assert.equal(rows.rows[1].model, "claude-haiku-5-5");
    assert.equal(rows.rows[2].model, "orbit-notice");
    assert.equal((await complete(work.job.id, {})).status, 409);
    let followOn: string | undefined;
    for (let tries = 0; tries < 100 && !followOn; tries += 1) {
      const found = await getAdminPool().query<{ id: string }>(
        `select j.id from crm.ai_companion_jobs j join crm.assistant_conversations c on c.id = j.conversation_id
         where j.conversation_id = $1 and j.status = 'queued' and c.turn_runner is null`,
        [id],
      );
      followOn = found.rows[0]?.id;
      if (!followOn) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(followOn, "the message sent while it worked gets a follow-on job");
    assert.equal((await getConversation(owner, id)).working?.where, "mac");
    const steered = await getAdminPool().query("select steering from crm.assistant_messages where conversation_id = $1 and content = 'Sent while it worked'", [id]);
    assert.equal(steered.rows[0].steering, null);
  });
});

describe("A new message and expired jobs", () => {
  let owner: UserActor;
  let mac: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("stale-order@orbit.test", "Mark Ridgeon");
    mac = (await pair(owner, "Order Mac")).auth;
  });

  useServerlessPool();

  afterEach(clearJobs);

  it("never writes a stale failure after the message you just sent in the same chat", async () => {
    const id = await chat(owner, "Ordering");
    const other = await chat(owner, "Another chat");
    const stale = await enqueueCompanionJob(owner, id, request);
    await age(stale, "created_at", "25 minutes");
    const otherStale = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, created_at)
       values ($1, $2, $3, '{}'::jsonb, now() - interval '25 minutes') returning id`,
      [owner.workspaceId, owner.userId, other],
    );
    await getAdminPool().query(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', 'My new question')",
      [id, owner.workspaceId, owner.userId],
    );
    const next = await enqueueCompanionJob(owner, id, request);
    assert.equal(await status(stale), "cancelled");
    assert.equal(await status(next), "queued");
    assert.equal(await status(otherStale.rows[0].id), "cancelled");
    const rows = await contents(id);
    assert.equal(rows.at(-1)!.content, "My new question");
    assert.ok(!rows.some((row) => row.content === EXPIRED_MESSAGE || row.content === LOST_MESSAGE));
    assert.equal((await contents(other)).at(-1)!.content, EXPIRED_MESSAGE);
    assert.equal((await nextCompanionJob(mac, 5_000))?.id, next);
  });

  it("never writes a lost-job message after the new message either", async () => {
    const id = await chat(owner, "Ordering running");
    const running = await enqueueCompanionJob(owner, id, request);
    await nextCompanionJob(mac, 5_000);
    await age(running, "updated_at", "10 minutes");
    await getAdminPool().query(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', 'Try something else')",
      [id, owner.workspaceId, owner.userId],
    );
    await enqueueCompanionJob(owner, id, request);
    assert.equal(await status(running), "cancelled");
    assert.equal((await contents(id)).at(-1)!.content, "Try something else");
  });
});

describe("Expired jobs in another workspace", () => {
  let eclipse: UserActor;
  let ridgeon: UserActor;

  before(async () => {
    const mark = await createUser("two-workspaces@orbit.test", "Mark Ridgeon");
    eclipse = mark;
    const created = await getAdminPool().query<{ id: string }>("select private.create_workspace($1, 'Mark Ridgeon', null) as id", [mark.userId]);
    ridgeon = { ...mark, workspaceId: created.rows[0].id, workspaceName: "Mark Ridgeon", role: "owner", scopes: scopesForRole("owner") };
    await pair(eclipse, "Workspace Mac");
  });

  useServerlessPool();

  afterEach(clearJobs);

  it("answers the messages left waiting there as that workspace, once the transaction has committed", async () => {
    const elsewhere = await chat(ridgeon, "Ridgeon chat");
    const here = await chat(eclipse, "Eclipse chat");
    await getAdminPool().query("update crm.assistant_conversations set model = 'claude/claude-haiku-5-5' where id = $1", [elsewhere]);
    const stale = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, created_at)
       values ($1, $2, $3, '{}'::jsonb, now() - interval '25 minutes') returning id`,
      [ridgeon.workspaceId, ridgeon.userId, elsewhere],
    );
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering)
       values ($1, $2, $3, 'user', 'Left waiting in Ridgeon', 'waiting')`,
      [elsewhere, ridgeon.workspaceId, ridgeon.userId],
    );
    await enqueueCompanionJob(eclipse, here, request);
    assert.equal(await status(stale.rows[0].id), "cancelled");
    let followOn: { workspace_id: string } | undefined;
    for (let tries = 0; tries < 100 && !followOn; tries += 1) {
      followOn = (await getAdminPool().query<{ workspace_id: string }>("select workspace_id from crm.ai_companion_jobs where conversation_id = $1 and status = 'queued'", [elsewhere])).rows[0];
      if (!followOn) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(followOn, "the waiting message gets a follow-on job");
    assert.equal(followOn.workspace_id, ridgeon.workspaceId);
    const rows = await contents(elsewhere);
    assert.ok(rows.some((row) => row.content === EXPIRED_MESSAGE));
    assert.equal((await getAdminPool().query("select steering from crm.assistant_messages where content = 'Left waiting in Ridgeon'")).rows[0].steering, null);
  });
});
