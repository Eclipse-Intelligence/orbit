import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { lastLine, taskType } from "@/companion/src/background";
import { BACKGROUND_STATUS_MAX, BACKGROUND_TASKS_MAX, BACKGROUND_TEXT_MAX, type BackgroundWork, type CompanionInput, type CompanionJob, type CompanionPost } from "@/companion/src/protocol";
import { CLAUDE_WORK_NOTE, runSession, type SessionApi, type Sdk } from "@/companion/src/turn";
import { listActiveChats } from "@/lib/assistant/active";
import { readBackgroundTasks, readCompanionPosts } from "@/lib/assistant/agent";
import { STOPPED_REPLY, companionPoll, getConversation, stopReply } from "@/lib/assistant/chat";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { pairMac, runningJob } from "./agent-helpers";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

type Controls = { interrupt?: () => Promise<undefined>; backgroundTasks?: (id?: string) => Promise<boolean>; getTaskOutput?: (id: string) => Promise<{ output: string }> };

function fakeSdk(script: (prompt: AsyncIterator<unknown>) => AsyncGenerator<SDKMessage>, controls: Controls = {}) {
  const seen: { options?: Record<string, unknown> } = {};
  const sdk = {
    tool: (name: string) => ({ name }),
    createSdkMcpServer: (options: unknown) => ({ type: "sdk", name: "orbit", instance: options }),
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
      seen.options = options;
      return Object.assign(script(prompt[Symbol.asyncIterator]()), controls);
    },
  } as unknown as Sdk;
  return { sdk, seen };
}

const job: CompanionJob = {
  id: "job-bg",
  conversationId: "00000000-0000-4000-8000-0000000000b9",
  sessionId: null,
  request: { model: "claude-opus-5-5", effort: "high", webSearch: false, system: "Be Orbit.", granted: [], tools: [] },
};

function fakeApi(input: CompanionInput = { messages: [{ id: "m-1", text: "Fix the bee", images: [], composed: false }], through: 1, fresh: true }) {
  const posts: CompanionPost[] = [];
  const api: SessionApi & { posts: CompanionPost[] } = {
    posts,
    open: async () => input,
    steps: async (batch) => {
      posts.push(...batch);
      return {};
    },
    permission: async () => ({ decision: null }),
    wait: async () => ({ decision: { behavior: "allow" } }),
    tool: async () => ({ content: "", isError: false }),
  };
  return api;
}

const frame = (value: Record<string, unknown>) => ({ parent_tool_use_id: null, session_id: "s", uuid: "u", ...value }) as unknown as SDKMessage;
const reply = (id: string, text: string) => frame({ type: "assistant", message: { id, model: "claude-opus-5-5", content: [{ type: "text", text }] } });
const done = (answered: string[] = []) => frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {}, user_message_uuids: answered, queued_turn_count: 0 });
const changed = (tasks: Record<string, unknown>[]) => frame({ type: "system", subtype: "background_tasks_changed", tasks });

function backgroundPosts(posts: CompanionPost[]) {
  return posts.flatMap((post) => (post.kind === "background" ? [{ tasks: post.tasks, replying: post.replying }] : []));
}

async function stillOpen(next: Promise<IteratorResult<unknown>>) {
  return (await Promise.race([next.then(() => "closed"), sleep(80).then(() => "open")])) === "open";
}

describe("Background work in an Orbit Agent session", () => {
  let folder: string;

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "orbit-agent-background-"));
  });

  it("keeps the session open while a helper agent runs, posts what it is doing, and closes once it has reported", async () => {
    let closedAtEnd = false;
    const { sdk, seen } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield frame({ type: "system", subtype: "task_started", task_id: "t1", task_type: "local_agent", description: "Fix helmet, ear cups and glasses", tool_use_id: "a1" });
      yield changed([
        { task_id: "t1", task_type: "local_agent", description: "Fix helmet, ear cups and glasses" },
        { task_id: "w1", task_type: "monitor", description: "Watch the logs", ambient: true },
      ]);
      yield frame({ type: "system", subtype: "task_progress", task_id: "t1", description: "Fix helmet", summary: "Rebuilding the far side of the helmet", usage: { total_tokens: 10, tool_uses: 41, duration_ms: 5 } });
      yield reply("m1", "The helper is on it.");
      yield done(["m-1"]);
      const next = prompt.next();
      assert.equal(await stillOpen(next), true, "the input stays open while the helper runs");
      yield frame({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", output_file: "", summary: "Fixed" });
      yield changed([]);
      yield frame({ type: "stream_event", event: { type: "message_start", message: {} } });
      yield reply("m2", "The helper finished.");
      yield done();
      closedAtEnd = (await next).done === true;
    });
    const api = fakeApi();
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, backgroundPostMs: 0, settleMs: 40 });
    assert.equal(closedAtEnd, true, "the input closes after the report turn");
    assert.equal(seen.options?.agentProgressSummaries, true);
    assert.equal(seen.options?.perTaskStopAffordance, true);
    assert.deepEqual(seen.options?.systemPrompt, { type: "preset", preset: "claude_code", append: `Be Orbit.${CLAUDE_WORK_NOTE}` });
    const sets = backgroundPosts(api.posts);
    assert.deepEqual(
      sets.map((set) => ({ replying: set.replying, tasks: set.tasks.map(({ startedAt, ...task }) => (assert.ok(!Number.isNaN(Date.parse(startedAt))), task)) })),
      [
        { replying: true, tasks: [{ id: "t1", type: "agent", description: "Fix helmet, ear cups and glasses", status: null, steps: null }] },
        { replying: true, tasks: [{ id: "t1", type: "agent", description: "Fix helmet, ear cups and glasses", status: "Rebuilding the far side of the helmet", steps: 41 }] },
        { replying: false, tasks: [{ id: "t1", type: "agent", description: "Fix helmet, ear cups and glasses", status: "Rebuilding the far side of the helmet", steps: 41 }] },
        { replying: false, tasks: [] },
      ],
    );
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "step").map((post) => post.kind === "step" && post.text),
      ["The helper is on it.", "The helper finished."],
    );
  });

  it("closes at the result as before when nothing ran in the background", async () => {
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield reply("m1", "Done.");
      yield done(["m-1"]);
      assert.equal((await prompt.next()).done, true);
    });
    const api = fakeApi();
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, backgroundPostMs: 0 });
    assert.deepEqual(backgroundPosts(api.posts), []);
  });

  it("shows the last line a background command printed, without escape codes", async () => {
    const reads: string[] = [];
    const { sdk } = fakeSdk(
      async function* (prompt) {
        await prompt.next();
        yield changed([{ task_id: "s1", task_type: "local_bash", description: "blender --background build_bee.py" }]);
        yield done(["m-1"]);
        await until(() => reads.length > 0, "the output to be read");
        await sleep(20);
        yield changed([]);
        assert.equal((await prompt.next()).done, true);
      },
      {
        getTaskOutput: async (id) => {
          reads.push(id);
          return { output: "\u001b[32mRendered frame 37 of 72\u001b[0m\r\n\u001b[1mRendered frame 38 of 72\u001b[0m\n\n  \n" };
        },
      },
    );
    const api = fakeApi();
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, backgroundPostMs: 0, outputEveryMs: 10, settleMs: 20 });
    assert.ok(reads.every((id) => id === "s1"));
    const statuses = backgroundPosts(api.posts).flatMap((set) => set.tasks.map((task) => [task.type, task.status]));
    assert.deepEqual(statuses.at(-1), ["command", "Rendered frame 38 of 72"]);
  });

  it("moves a long foreground call to the background when a message arrives, so the turn reads it", async () => {
    const moved: (string | undefined)[] = [];
    let serve = false;
    let served = false;
    const { sdk } = fakeSdk(
      async function* (prompt) {
        await prompt.next();
        yield frame({
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-opus-5-5",
            content: [
              { type: "tool_use", id: "b0", name: "Bash", input: { command: "npm run watch", run_in_background: true } },
              { type: "tool_use", id: "b1", name: "Bash", input: { command: "blender --background build_bee.py" } },
            ],
          },
        });
        await sleep(60);
        assert.deepEqual(moved, [], "nothing moves until a message waits");
        serve = true;
        await until(() => moved.length > 0, "the call to move to the background");
        yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: "Running in the background" }] } });
        const steer = await prompt.next();
        assert.equal((steer.value as { uuid: string }).uuid, "steer-1");
        yield frame({ type: "command_lifecycle", command_uuid: "steer-1", state: "started" });
        yield reply("m2", "Still rendering, frame 38.");
        yield done(["m-1", "steer-1"]);
        assert.equal((await prompt.next()).done, true);
      },
      {
        backgroundTasks: async (id) => {
          moved.push(id);
          return true;
        },
      },
    );
    const api = fakeApi();
    api.steers = async () => {
      if (!serve || served) return [];
      served = true;
      return [{ id: "steer-1", text: "How far is the render?", images: [], composed: true }];
    };
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, foregroundAfterMs: 30 });
    assert.deepEqual(moved, ["b1"]);
    assert.ok(api.posts.some((post) => post.kind === "steered" && post.id === "steer-1"));
  });

  it("stops only the reply when Orbit asks, once per request, and keeps the helper running", async () => {
    let interruptAt: string | null = null;
    let interrupts = 0;
    let closedAtEnd = false;
    const { sdk } = fakeSdk(
      async function* (prompt) {
        await prompt.next();
        yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the tongue" }]);
        yield reply("m1", "Starting on");
        interruptAt = "2026-12-23T10:00:00.000Z";
        await until(() => interrupts === 1, "the interrupt");
        yield frame({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Interrupted"], usage: {}, user_message_uuids: [] });
        const next = prompt.next();
        assert.equal(await stillOpen(next), true, "the session stays open for the helper");
        assert.equal(interrupts, 1);
        yield changed([]);
        yield reply("m2", "The helper fixed the tongue.");
        yield done();
        closedAtEnd = (await next).done === true;
      },
      {
        interrupt: async () => {
          interrupts += 1;
          return undefined;
        },
      },
    );
    const api = fakeApi();
    api.steers = async () => [];
    api.interruptAt = () => interruptAt;
    const ending = await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, backgroundPostMs: 0, settleMs: 30 });
    assert.equal(interrupts, 1);
    assert.equal(closedAtEnd, true);
    assert.equal(ending.cutOff, false);
  });

  it("tears everything down when the job is stopped, even with a helper running", async () => {
    const controller = new AbortController();
    let closed = false;
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the wings" }]);
      yield done(["m-1"]);
      setTimeout(() => controller.abort(), 20);
      closed = (await prompt.next()).done === true;
    });
    await assert.rejects(runSession(job, { sdk, api: fakeApi(), folder, sessionExists: async () => false, env: {}, signal: controller.signal, backgroundPostMs: 0 }));
    assert.equal(closed, true);
  });

  it("keeps the last non-empty line of output, cleaned and capped", () => {
    assert.equal(lastLine("\u001b]0;title\u0007one\n\u001b[31mtwo\u001b[0m\r\n   \n"), "two");
    assert.equal(lastLine("50%\r75%\r100%"), "100%");
    assert.equal(lastLine("\n\n"), null);
    const long = lastLine("x".repeat(500));
    assert.equal(long?.length, BACKGROUND_STATUS_MAX);
    assert.deepEqual(["local_agent", "local_bash", "monitor", undefined].map(taskType), ["agent", "command", "other", "other"]);
  });
});

describe("Background work in Orbit", () => {
  let owner: UserActor;

  before(async () => {
    await resetDatabase();
    owner = await createUser("background-work@orbit.test", "Mark Ridgeon");
  });

  after(async () => {
    await getPool().end();
  });

  useServerlessPool();

  async function chat(title: string) {
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, $3, 'claude/claude-opus-5-5') returning id",
      [owner.workspaceId, owner.userId, title],
    );
    return created.rows[0].id;
  }

  const task = (overrides: Record<string, unknown> = {}) => ({ id: "t1", type: "agent", description: "Fix helmet", status: "Rebuilding the helmet", steps: 41, startedAt: "2026-12-23T09:00:00.000Z", ...overrides });

  it("reads only well formed background sets from the Mac, with every field capped", () => {
    const now = Date.parse("2026-12-23T10:00:00.000Z");
    const tasks = readBackgroundTasks(
      [
        task(),
        task(),
        task({ id: "t2", type: "rocket", description: `Line\none\u0007${"d".repeat(400)}`, status: "s".repeat(400), steps: -3, startedAt: "2027-01-01T00:00:00.000Z" }),
        task({ id: "" }),
        task({ id: "t3", startedAt: "yesterday" }),
        task({ id: 7 }),
        "junk",
      ],
      now,
    );
    assert.deepEqual(
      tasks.map((entry) => entry.id),
      ["t1", "t2"],
    );
    assert.equal(tasks[1].type, "other");
    assert.ok(!/[\n\u0007]/.test(tasks[1].description));
    assert.equal(tasks[1].description.length, BACKGROUND_TEXT_MAX);
    assert.equal(tasks[1].status?.length, BACKGROUND_STATUS_MAX);
    assert.equal(tasks[1].steps, null);
    assert.equal(tasks[1].startedAt, "2026-12-23T10:00:00.000Z", "a start in the future is clamped to now");
    const many = readBackgroundTasks(Array.from({ length: 50 }, (_, index) => task({ id: `t${index}` })));
    assert.equal(many.length, BACKGROUND_TASKS_MAX);
    const posts = readCompanionPosts({ posts: [{ seq: 1, kind: "background", tasks: [task()], replying: "yes" }, { seq: 2, kind: "background", tasks: "none" }] });
    assert.deepEqual(posts, [{ seq: 1, kind: "background", tasks: [task()], replying: false }]);
  });

  it("shows the live set on the chat while the job runs, keeps the chat working after the reply, and clears the set when it empties", async () => {
    const { auth } = await pairMac(owner, "Background Mac");
    const conversationId = await chat("Bee animation");
    const work = await runningJob(auth, conversationId);
    await work.repost([
      { seq: 1, kind: "step", key: "reply", text: "The helper is on it.", calls: [] },
      { seq: 2, kind: "background", tasks: [task() as BackgroundWork["tasks"][number]], replying: false },
    ]);
    const shown = await getConversation(owner, conversationId);
    assert.deepEqual(shown.working?.background, [task()]);
    assert.equal(shown.working?.replying, false);
    const active = await listActiveChats(owner);
    assert.equal(active.find((entry) => entry.id === conversationId)?.state, "working");
    await work.repost([{ seq: 3, kind: "background", tasks: [], replying: false }]);
    const cleared = await getConversation(owner, conversationId);
    assert.equal(cleared.working?.background, undefined);
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [work.job.id]);
  });

  it("asks the agent to stop only the reply, declines the reply's own cards but not a helper's, and leaves the job running", async () => {
    const { auth } = await pairMac(owner, "Stop reply Mac");
    const conversationId = await chat("Stop reply");
    const work = await runningJob(auth, conversationId);
    assert.deepEqual(await companionPoll(auth, work.job.id), { messages: [], interruptAt: null });
    await work.ask({ toolUseId: "main-card", toolName: "Bash", input: { command: "rm -rf build" } });
    await work.ask({ toolUseId: "helper-card", toolName: "Bash", input: { command: "rm -rf cache" }, subagent: true });
    assert.deepEqual(await stopReply(owner, conversationId), { everything: false });
    const polled = await companionPoll(auth, work.job.id);
    assert.ok(polled.interruptAt && !Number.isNaN(Date.parse(polled.interruptAt)));
    assert.deepEqual((await work.wait("main-card")).decision, { behavior: "deny", message: STOPPED_REPLY });
    assert.equal((await work.wait("helper-card")).decision, null);
    const state = await getAdminPool().query<{ status: string; stopped_at: Date | null }>(
      "select j.status, c.stopped_at from crm.ai_companion_jobs j join crm.assistant_conversations c on c.id = j.conversation_id where j.id = $1",
      [work.job.id],
    );
    assert.deepEqual(state.rows[0], { status: "running", stopped_at: null });
    await stopReply(owner, conversationId);
    const again = await companionPoll(auth, work.job.id);
    assert.notEqual(again.interruptAt, polled.interruptAt, "each Stop reply is a new request");
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [work.job.id]);
  });

  it("stops everything when the Mac's agent is older than 2.9.0", async () => {
    const person = await createUser("background-old@orbit.test", "Mark Ridgeon");
    const { auth } = await pairMac(person, "Old Mac");
    await getAdminPool().query("update crm.ai_companions set version = '2.8.0' where id = $1", [auth.companionId]);
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, 'Old', 'claude/claude-opus-5-5') returning id",
      [person.workspaceId, person.userId],
    );
    const work = await runningJob({ ...auth, version: "2.8.0" }, created.rows[0].id);
    assert.deepEqual(await stopReply(person, created.rows[0].id), { everything: true });
    const job = await getAdminPool().query<{ status: string; interrupt_at: Date | null }>("select status, interrupt_at from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.deepEqual(job.rows[0], { status: "cancelled", interrupt_at: null });
  });

  it("marks a message the agent read as seen", async () => {
    const { auth } = await pairMac(owner, "Seen Mac");
    const conversationId = await chat("Seen");
    const work = await runningJob(auth, conversationId);
    const inserted = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering) values ($1, $2, $3, 'user', 'Is the tongue done?', 'waiting') returning id",
      [conversationId, owner.workspaceId, owner.userId],
    );
    const before = await getConversation(owner, conversationId);
    assert.equal(before.messages.find((entry) => entry.id === inserted.rows[0].id)?.seen, undefined);
    await work.post({ kind: "steered", id: inserted.rows[0].id });
    const after = await getConversation(owner, conversationId);
    assert.equal(after.messages.find((entry) => entry.id === inserted.rows[0].id)?.seen, true);
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [work.job.id]);
  });
});
