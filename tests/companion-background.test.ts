import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { clip, createBackground, lastLine, taskType } from "@/companion/src/background";
import { BACKGROUND_STATUS_MAX, BACKGROUND_TASKS_MAX, BACKGROUND_TEXT_MAX, type BackgroundWork, type CompanionInput, type CompanionJob, type CompanionPost } from "@/companion/src/protocol";
import { CLAUDE_WORK_NOTE, runSession, type SessionApi, type Sdk } from "@/companion/src/turn";
import { listActiveChats } from "@/lib/assistant/active";
import { readBackgroundTasks, readCompanionPosts } from "@/lib/assistant/agent";
import { STOPPED_REPLY, companionPoll, getConversation, stopReply } from "@/lib/assistant/chat";
import type { UserActor } from "@/lib/crm/types";
import { REQUEUE } from "@/lib/companion/jobs";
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
        { replying: true, tasks: [] },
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
    let polls = 0;
    let closedAtEnd = false;
    const { sdk } = fakeSdk(
      async function* (prompt) {
        await prompt.next();
        yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the tongue" }]);
        yield reply("m1", "Starting on");
        await until(() => polls > 0, "the first poll");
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
    api.steers = async () => {
      polls += 1;
      return [];
    };
    api.interruptAt = () => interruptAt;
    const ending = await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, backgroundPostMs: 0, settleMs: 30 });
    assert.equal(interrupts, 1);
    assert.equal(closedAtEnd, true);
    assert.equal(ending.cutOff, false);
  });

  function interruptible(interruptAt: () => string | null, script: (prompt: AsyncIterator<unknown>, state: { polls: number; interrupts: number }) => AsyncGenerator<SDKMessage>) {
    const state = { polls: 0, interrupts: 0 };
    const { sdk } = fakeSdk((prompt) => script(prompt, state), {
      interrupt: async () => {
        state.interrupts += 1;
        return undefined;
      },
    });
    const api = fakeApi();
    api.steers = async () => {
      state.polls += 1;
      return [];
    };
    api.interruptAt = interruptAt;
    return { sdk, api, state };
  }

  it("ends without a failure when the last turn was the one stopped", async () => {
    let asked: string | null = null;
    const { sdk, api, state } = interruptible(
      () => asked,
      async function* (prompt, seen) {
        await prompt.next();
        yield reply("m1", "Starting on");
        await until(() => seen.polls > 0, "the first poll");
        asked = "2026-12-23T10:00:00.000Z";
        await until(() => seen.interrupts === 1, "the interrupt");
        yield frame({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Interrupted"], usage: {}, user_message_uuids: [] });
        assert.equal((await prompt.next()).done, true);
      },
    );
    const ending = await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10 });
    assert.equal(state.interrupts, 1);
    assert.equal(ending.cutOff, false);
    assert.ok(!api.posts.some((post) => post.kind === "step" && post.text.startsWith("Couldn't finish")));
  });

  it("never acts on a Stop reply the session didn't see arrive, from before it started", async () => {
    const { sdk, api, state } = interruptible(
      () => "2026-12-20T10:00:00.000Z",
      async function* (prompt, seen) {
        await prompt.next();
        yield reply("m1", "Working on it");
        await until(() => seen.polls >= 3, "a few polls");
        yield reply("m2", "Done.");
        yield done(["m-1"]);
        assert.equal((await prompt.next()).done, true);
      },
    );
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10 });
    assert.equal(state.interrupts, 0);
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "step").map((post) => post.kind === "step" && post.text),
      ["Working on it", "Done."],
    );
  });

  it("ignores a Stop reply while no turn runs, and the helper keeps going", async () => {
    let asked: string | null = null;
    let closedAtEnd = false;
    const { sdk, api, state } = interruptible(
      () => asked,
      async function* (prompt, seen) {
        await prompt.next();
        yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the wings" }]);
        yield reply("m1", "On it.");
        yield done(["m-1"]);
        const next = prompt.next();
        await until(() => seen.polls > 0, "the first poll");
        asked = "2026-12-23T10:00:00.000Z";
        const polled = seen.polls;
        await until(() => seen.polls > polled + 2, "polls after the request");
        assert.equal(seen.interrupts, 0);
        assert.equal(await stillOpen(next), true);
        yield changed([]);
        yield reply("m2", "Wings fixed.");
        yield done();
        closedAtEnd = (await next).done === true;
      },
    );
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, backgroundPostMs: 0, settleMs: 30 });
    assert.equal(state.interrupts, 0);
    assert.equal(closedAtEnd, true);
  });

  it("answers a message sent after the reply while a helper still runs", async () => {
    let serve = false;
    let closedAtEnd = false;
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the wings" }]);
      yield reply("m1", "On it.");
      yield done(["m-1"]);
      serve = true;
      const steer = await prompt.next();
      assert.equal((steer.value as { uuid: string }).uuid, "steer-1");
      yield frame({ type: "command_lifecycle", command_uuid: "steer-1", state: "started" });
      yield reply("m2", "Left wing done, right wing next.");
      yield done(["steer-1"]);
      const next = prompt.next();
      assert.equal(await stillOpen(next), true, "still open for the helper");
      yield changed([]);
      yield reply("m3", "Both wings fixed.");
      yield done();
      closedAtEnd = (await next).done === true;
    });
    const api = fakeApi();
    let served = false;
    api.steers = async () => {
      if (!serve || served) return [];
      served = true;
      return [{ id: "steer-1", text: "How are the wings?", images: [], composed: true }];
    };
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, backgroundPostMs: 0, settleMs: 30 });
    assert.equal(closedAtEnd, true);
    assert.ok(api.posts.some((post) => post.kind === "steered" && post.id === "steer-1"));
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "step").map((post) => post.kind === "step" && post.text),
      ["On it.", "Left wing done, right wing next.", "Both wings fixed."],
    );
  });

  it("keeps the input open while Claude Code says a turn is running, and closes it as soon as the session is idle", async () => {
    let closedAtEnd = false;
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the eyes" }]);
      yield done(["m-1"]);
      const next = prompt.next();
      yield frame({ type: "system", subtype: "session_state_changed", state: "running" });
      yield changed([]);
      await sleep(80);
      assert.equal(await stillOpen(next), true, "a running turn holds the input past the settle time");
      yield reply("m2", "The eyes are fixed.");
      yield done();
      yield frame({ type: "system", subtype: "session_state_changed", state: "idle" });
      closedAtEnd = (await Promise.race([next.then((value) => value.done === true), sleep(200).then(() => false)])) === true;
    });
    const api = fakeApi();
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, backgroundPostMs: 0, settleMs: 40 });
    assert.equal(closedAtEnd, true, "idle closes the input");
  });

  it("posts a later turn's failure as a line in the chat and completes, with usage summed across turns", async () => {
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield changed([{ task_id: "t1", task_type: "local_agent", description: "Fix the legs" }]);
      yield reply("m1", "On it.");
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: { input_tokens: 10, output_tokens: 5 }, user_message_uuids: ["m-1"], queued_turn_count: 0 });
      yield changed([]);
      yield frame({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["The API went away"], usage: { input_tokens: 7, output_tokens: 1 }, user_message_uuids: [] });
      assert.equal((await prompt.next()).done, true);
    });
    const api = fakeApi();
    const ending = await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, backgroundPostMs: 0, settleMs: 20 });
    assert.deepEqual(ending.usage, { input_tokens: 17, output_tokens: 6 });
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "step").map((post) => post.kind === "step" && post.text),
      ["On it.", 'Couldn\'t finish: The API went away. Say "try again".'],
    );
  });

  it("still fails a job when no turn replied", async () => {
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield frame({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["The API went away"], usage: {}, user_message_uuids: [] });
      assert.equal((await prompt.next()).done, true);
    });
    await assert.rejects(runSession(job, { sdk, api: fakeApi(), folder, sessionExists: async () => false, env: {} }), /The API went away/);
  });

  function blockedCall(controls: Controls) {
    let serve = false;
    let served = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const { sdk } = fakeSdk(async function* (prompt) {
      await prompt.next();
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "rm -rf build && make" } }] } });
      serve = true;
      await released;
      yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: "Built" }] } });
      const steer = await prompt.next();
      yield frame({ type: "command_lifecycle", command_uuid: (steer.value as { uuid: string }).uuid, state: "started" });
      yield reply("m2", "Built.");
      yield done(["m-1", "steer-1"]);
      assert.equal((await prompt.next()).done, true);
    }, controls);
    const api = fakeApi();
    api.steers = async () => {
      if (!serve || served) return [];
      served = true;
      return [{ id: "steer-1", text: "Is it built?", images: [], composed: true }];
    };
    return { sdk, api, release };
  }

  it("backs off after the SDK declines to move a call to the background", async () => {
    const tries: number[] = [];
    const { sdk, api, release } = blockedCall({
      backgroundTasks: async () => {
        tries.push(Date.now());
        return false;
      },
    });
    const running = runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, foregroundAfterMs: 20, foregroundRetryMs: 60 });
    await sleep(300);
    release();
    await running;
    assert.ok(tries.length >= 2 && tries.length <= 4, `tried ${tries.length} times`);
    assert.ok(tries[1] - tries[0] >= 50, "waits before trying again");
  });

  it("stops trying to move a call once the SDK throws", async () => {
    let tries = 0;
    const { sdk, api, release } = blockedCall({
      backgroundTasks: async () => {
        tries += 1;
        throw new Error("Not supported");
      },
    });
    const running = runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, foregroundAfterMs: 20, foregroundRetryMs: 10 });
    await sleep(200);
    release();
    await running;
    assert.equal(tries, 1);
  });

  it("doesn't count time spent waiting on a card towards moving a call", async () => {
    let tries = 0;
    let serve = false;
    let served = false;
    const { sdk, seen } = fakeSdk(
      async function* (prompt) {
        await prompt.next();
        yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "rm -rf build && make" } }] } });
        serve = true;
        const canUseTool = seen.options?.canUseTool as (name: string, input: Record<string, unknown>, options: Record<string, unknown>) => Promise<unknown>;
        await canUseTool("Bash", { command: "rm -rf build && make" }, { toolUseID: "b1", signal: new AbortController().signal, suggestions: [] });
        await sleep(50);
        yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: "Built" }] } });
        const steer = await prompt.next();
        yield frame({ type: "command_lifecycle", command_uuid: (steer.value as { uuid: string }).uuid, state: "started" });
        yield reply("m2", "Built.");
        yield done(["m-1", "steer-1"]);
        assert.equal((await prompt.next()).done, true);
      },
      {
        backgroundTasks: async () => {
          tries += 1;
          return true;
        },
      },
    );
    const api = fakeApi();
    api.steers = async () => {
      if (!serve || served) return [];
      served = true;
      return [{ id: "steer-1", text: "Is it built?", images: [], composed: true }];
    };
    api.permission = async () => ({ decision: null });
    api.wait = async () => {
      await sleep(150);
      return { decision: { behavior: "allow" } };
    };
    await runSession(job, { sdk, api, folder, sessionExists: async () => false, env: {}, steerEveryMs: 10, foregroundAfterMs: 100 });
    assert.equal(tries, 0);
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

  it("posts changes at most once per interval, ending on the latest set", async () => {
    const posts: BackgroundWork[] = [];
    const tracker = createBackground({ post: (work) => posts.push(work), replying: () => false, postEveryMs: 50 });
    tracker.replace([{ task_id: "t1", task_type: "local_agent", description: "Fix the legs" }]);
    for (let step = 1; step <= 5; step += 1) tracker.progress({ task_id: "t1", usage: { tool_uses: step } });
    assert.equal(posts.length, 1);
    await sleep(90);
    tracker.stop();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].tasks[0].steps, 5);
  });

  it("never cuts a character in half when it shortens text", () => {
    const bees = "🐝".repeat(400);
    const short = clip(bees, BACKGROUND_STATUS_MAX);
    assert.equal(Array.from(short).length, BACKGROUND_STATUS_MAX);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(short));
    assert.equal(lastLine(`frame ${"🐝".repeat(300)}`)?.endsWith("…"), true);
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
        task({ id: "\uD83D" }),
        task({ id: "t4", description: `Bee ${"🐝".repeat(400)}\uD83D`, status: "\uDC1D half a bee" }),
        "junk",
      ],
      now,
    );
    assert.deepEqual(
      tasks.map((entry) => entry.id),
      ["t1", "t2", "t3", "t4"],
    );
    assert.equal(tasks[2].startedAt, "2026-12-23T10:00:00.000Z", "a bad start time becomes now instead of dropping the task");
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    assert.ok(!lone.test(tasks[3].description) && !lone.test(tasks[3].status ?? ""));
    assert.equal(Array.from(tasks[3].description).length, BACKGROUND_TEXT_MAX);
    assert.equal(tasks[3].status, "half a bee");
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
    const settling = await getConversation(owner, conversationId);
    assert.deepEqual(settling.working?.background, []);
    assert.equal(settling.working?.replying, false, "the wait after the last task shows no reply running");
    await work.repost([{ seq: 4, kind: "background", tasks: [], replying: true }]);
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

  it("applies a Stop reply only to the claim it was made against", async () => {
    const { auth } = await pairMac(owner, "Requeue Mac");
    const conversationId = await chat("Requeue");
    const work = await runningJob(auth, conversationId);
    await stopReply(owner, conversationId);
    assert.ok((await companionPoll(auth, work.job.id)).interruptAt);
    await getAdminPool().query(`update crm.ai_companion_jobs set ${REQUEUE} where id = $1`, [work.job.id]);
    const requeued = await getAdminPool().query<{ interrupt_at: Date | null; background: unknown }>("select interrupt_at, background from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.deepEqual(requeued.rows[0], { interrupt_at: null, background: null });
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'running', claimed_at = now() where id = $1", [work.job.id]);
    assert.equal((await companionPoll(auth, work.job.id)).interruptAt, null);
    await getAdminPool().query("update crm.ai_companion_jobs set interrupt_at = claimed_at - interval '1 minute' where id = $1", [work.job.id]);
    assert.equal((await companionPoll(auth, work.job.id)).interruptAt, null, "a request from before this claim is never returned");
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
