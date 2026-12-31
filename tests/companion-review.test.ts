import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createSdkMcpServer, tool, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiError, createApi } from "@/companion/src/api";
import { NO_ANSWER, startAppServer, type Transport } from "@/companion/src/app-server";
import { withDeadline } from "@/companion/src/deadline";
import { createDrafts } from "@/companion/src/drafts";
import { IMAGE_MAX_BYTES, imageBlock } from "@/companion/src/images";
import { startOrbitMcp } from "@/companion/src/orbit-mcp";
import type { CompanionInput, CompanionJob, CompanionPermission, CompanionPost } from "@/companion/src/protocol";
import { inputProblem, shapeFor } from "@/companion/src/schema";
import { runSession, transient, type Sdk, type SessionApi } from "@/companion/src/turn";
import { SUBAGENT_LINE, buildAgentInput } from "@/lib/assistant/agent";
import { agentToolDetail, agentToolLabel } from "@/lib/assistant/agent-labels";
import { MESSAGE_COLUMNS, getConversation, sendMessage, stopConversation, type AssistantEvent, type MessageRow } from "@/lib/assistant/chat";
import { EMAIL_POLICY, docIdsIn, needsEmailConfirm } from "@/lib/assistant/email-policy";
import { readPageInput } from "@/lib/assistant/page-context";
import { pageContext } from "./page-context-text";
import { fenceText, fenceUntrusted, withoutMarkers } from "@/lib/assistant/untrusted";
import { LOST_MESSAGE, StoppedConversation, enqueueCompanionJob, nextCompanionJob } from "@/lib/companion/jobs";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { withActor } from "@/lib/crm/context";
import { createTask, listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { agentJob, claimJob, pairMac, runningJob } from "./agent-helpers";

const TASK_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    priority: { type: "string", enum: ["low", "normal", "high"] },
    durationMinutes: { type: "integer", minimum: 5 },
    companyId: { type: "string", description: "The company's id." },
    dueDate: { type: "string", description: "A day, or null to clear it." },
    details: { type: "object", properties: { note: { type: "string" } } },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["title"],
};

const INPUTS: Record<string, unknown>[] = [
  { title: "Call Jo" },
  { title: "Call Jo", companyId: null },
  { title: "Call Jo", dueDate: null },
  { title: "Call Jo", priority: "urgent" },
  { title: "Call Jo", priority: "high" },
  { title: "Call Jo", durationMinutes: "30" },
  { title: "Call Jo", durationMinutes: 1 },
  { title: "Call Jo", durationMinutes: 30.5 },
  { title: "Call Jo", stray: true },
  { title: "Call Jo", details: { note: 4 } },
  { title: "Call Jo", details: { other: 4 } },
  { title: "Call Jo", tags: ["a", 2] },
  { title: 7 },
  {},
];

const frame = (value: Record<string, unknown>) => ({ parent_tool_use_id: null, session_id: "s", uuid: "u", ...value }) as unknown as SDKMessage;

function fakeSdk(script: (options: Record<string, unknown>) => AsyncGenerator<SDKMessage>): Sdk {
  return {
    tool: (name: string) => ({ name }),
    createSdkMcpServer: (options: unknown) => ({ type: "sdk", name: "orbit", instance: options }),
    query: ({ options }: { options: Record<string, unknown> }) => script(options),
  } as unknown as Sdk;
}

function fakeApi(input: CompanionInput = { messages: [{ id: "m-1", text: "Add a task", images: [], composed: false }], through: 3, fresh: true }) {
  const posts: CompanionPost[] = [];
  const permissions: CompanionPermission[] = [];
  const api: SessionApi = {
    open: async () => input,
    steps: async (batch) => {
      posts.push(...batch);
      return {};
    },
    permission: async (permission) => {
      permissions.push(permission);
      return { decision: { behavior: "allow" } };
    },
    wait: async () => ({ decision: null }),
    tool: async () => ({ content: "stored", isError: false }),
  };
  return { api, posts, permissions };
}

const job = (overrides: Partial<CompanionJob> = {}): CompanionJob => ({
  id: "job-1",
  conversationId: "00000000-0000-4000-8000-000000000001",
  sessionId: null,
  request: {
    model: "claude-opus-5-5",
    effort: "high",
    webSearch: false,
    system: "",
    granted: [],
    tools: [{ name: "create_task", description: "Create", parameters: TASK_SCHEMA, write: true }],
  },
  ...overrides,
});

describe("An approved Orbit change runs once", () => {
  it("asks for approval only for input the SDK's MCP server will pass to the tool, so an approved change is never refused afterwards", async () => {
    let ran = 0;
    const server = createSdkMcpServer({
      name: "orbit",
      version: "1",
      tools: [
        tool("create_task", "Create", shapeFor(TASK_SCHEMA), async () => {
          ran += 1;
          return { content: [{ type: "text", text: "ok" }] };
        }),
      ],
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await (server as unknown as { instance: { connect: (transport: unknown) => Promise<void> } }).instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    for (const input of INPUTS) {
      const before = ran;
      await client.callTool({ name: "create_task", arguments: input });
      const handled = ran > before;
      assert.equal(inputProblem({ name: "create_task", parameters: TASK_SCHEMA }, input) === null, handled, JSON.stringify(input));
    }
    await client.close();
  });

  it("refuses an Orbit write with input the tool would reject before Orbit is asked, and asks for valid input", async () => {
    const decisions: unknown[] = [];
    const sdk = fakeSdk(async function* (options) {
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      for (const [index, input] of INPUTS.entries()) {
        decisions.push(await canUseTool("mcp__orbit__create_task", input, { signal: new AbortController().signal, toolUseID: `t${index}`, mcpServer: { name: "orbit", source: "sdk" } }));
      }
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const { api, permissions } = fakeApi();
    await runSession(job(), { sdk, api, folder: tmpdir(), sessionExists: async () => false, env: {} });
    const asked = new Set(permissions.map((permission) => permission.toolUseId));
    for (const [index, input] of INPUTS.entries()) {
      const valid = inputProblem({ name: "create_task", parameters: TASK_SCHEMA }, input) === null;
      assert.equal(asked.has(`t${index}`), valid, JSON.stringify(input));
      const decision = decisions[index] as { behavior: string; message?: string };
      assert.equal(decision.behavior, valid ? "allow" : "deny");
      if (!valid) assert.match(decision.message!, /^Invalid arguments for create_task, so nothing ran\./);
    }
  });

  it("passes any arguments Codex sends to an Orbit tool through to Orbit, which returns the approved change's stored result", async () => {
    const calls: Record<string, unknown>[] = [];
    const mcp = await startOrbitMcp([{ name: "create_task", description: "Create", parameters: TASK_SCHEMA, write: true }], async (_meta, _name, args) => {
      calls.push(args);
      return { content: "stored", isError: false };
    });
    try {
      for (const input of INPUTS) {
        const response = await fetch(mcp.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...mcp.headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_task", arguments: input, _meta: { callId: "c", threadId: "t" } } }),
        });
        assert.equal(((await response.json()) as { result: { content: { text: string }[] } }).result.content[0].text, "stored");
      }
      assert.deepEqual(calls, INPUTS);
    } finally {
      await mcp.close();
    }
  });
});

describe("Orbit Agent's own plumbing", () => {
  it("treats a success whose body can't be read as a dropped connection to retry, never as an empty answer", async () => {
    for (const body of ["", "<html>Gateway</html>", "null", "[]"]) {
      const api = createApi("https://orbit.test", "oa_x", async () => new Response(body, { status: 200 }));
      const error = await api.open("00000000-0000-4000-8000-000000000001", true).catch((caught: unknown) => caught);
      assert.ok(error instanceof ApiError, body);
      assert.equal(error.status, 0);
      assert.equal(transient(error), true);
    }
    const ok = createApi("https://orbit.test", "oa_x", async () => Response.json({ messages: [], through: 0, fresh: false }));
    assert.deepEqual(await ok.open("00000000-0000-4000-8000-000000000001", true), { messages: [], through: 0, fresh: false });
  });

  it("never sends a draft after the step that saved the same text", async () => {
    const order: string[] = [];
    let release = () => {};
    const drafts = createDrafts({
      send: (text) => {
        order.push(`draft:${text}`);
        return new Promise<void>((resolve) => {
          release = () => {
            order.push(`landed:${text}`);
            resolve();
          };
        });
      },
      everyMs: 60_000,
      stopped: () => false,
    });
    drafts.set("Hel");
    drafts.set("Hello");
    drafts.set("Hello there");
    const settled = drafts.settle().then(() => order.push("step"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ["draft:Hel"], "the step waits for the draft already on its way");
    release();
    await settled;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ["draft:Hel", "landed:Hel", "step"], "the text the step saved is never sent as a draft afterwards");
    drafts.stop();
  });

  it("leaves no timer running once a deadline race settles, so a finished command exits at once", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
    const before = timers();
    assert.equal(await withDeadline(Promise.resolve("done"), 45_000, "Too slow."), "done");
    await assert.rejects(withDeadline(Promise.reject(new Error("Failed.")), 45_000, "Too slow."), /Failed\./);
    await assert.rejects(withDeadline(new Promise(() => undefined), 5, "Too slow."), /Too slow\./);
    const stop = new AbortController();
    const stopped = withDeadline(new Promise(() => undefined), 45_000, "Too slow.", stop.signal);
    stop.abort(new Error("Stopped."));
    await assert.rejects(stopped, /Stopped\./);
    assert.equal(timers(), before);
  });

  it("gives up on a Codex that starts but never answers, or when the job is stopped, and stops it", async () => {
    const silent = () => {
      let killed = false;
      const transport: Transport = {
        write: () => undefined,
        lines: (async function* () {
          await new Promise(() => undefined);
        })(),
        exited: new Promise(() => undefined),
        kill: () => {
          killed = true;
        },
      };
      return { transport, killed: () => killed };
    };
    const late = silent();
    await assert.rejects(startAppServer(late.transport, { timeoutMs: 20 }), { message: NO_ANSWER });
    assert.equal(late.killed(), true);
    const stopped = silent();
    const stop = new AbortController();
    const starting = startAppServer(stopped.transport, { signal: stop.signal });
    stop.abort(new Error("Stopped."));
    await assert.rejects(starting, /Stopped\./);
    assert.equal(stopped.killed(), true);
  });

  it("saves a command's output as a step where it was produced, so it reads in order with the text around it", async () => {
    const texts = (posts: CompanionPost[]) => posts.flatMap((post) => (post.kind === "step" && post.text ? [post.text] : []));
    const sdk = fakeSdk(async function* () {
      yield frame({ type: "assistant", message: { id: "a1", model: "claude-opus-5-5", content: [{ type: "text", text: "Caught up." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Caught up.", usage: {} });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Total cost: $0.12", usage: {} });
    });
    const first = fakeApi({
      messages: [
        { id: "m-1", text: "Earlier message", images: [], composed: true },
        { id: "m-2", text: "/cost", images: [], composed: false },
      ],
      through: 3,
      fresh: true,
    });
    const ending = await runSession(job(), { sdk, api: first.api, folder: tmpdir(), sessionExists: async () => false, env: {} });
    assert.deepEqual(texts(first.posts), ["Caught up.", "Total cost: $0.12"]);
    assert.equal(ending.reply, null);

    const wrote = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Total cost: $0.12", usage: {} });
      yield frame({ type: "assistant", message: { id: "a2", model: "claude-opus-5-5", content: [{ type: "text", text: "Answer." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Answer.", usage: {} });
    });
    const second = fakeApi({
      messages: [
        { id: "m-1", text: "/cost", images: [], composed: false },
        { id: "m-2", text: "Question", images: [], composed: false },
      ],
      through: 3,
      fresh: true,
    });
    await runSession(job(), { sdk: wrote, api: second.api, folder: tmpdir(), sessionExists: async () => false, env: {} });
    assert.deepEqual(texts(second.posts), ["Total cost: $0.12", "Answer."], "the command's output comes before the steer's answer");
    const keys = second.posts.flatMap((post) => (post.kind === "step" ? [post.key] : []));
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys[0].includes(job().id), "an output's step key belongs to its job, so another job's output never replaces it");

    const plain = fakeSdk(async function* () {
      yield frame({ type: "assistant", message: { id: "a3", model: "claude-opus-5-5", content: [{ type: "text", text: "Answer." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Answer.", usage: {} });
    });
    const third = fakeApi();
    await runSession(job(), { sdk: plain, api: third.api, folder: tmpdir(), sessionExists: async () => false, env: {} });
    assert.deepEqual(texts(third.posts), ["Answer."], "text already saved as a step isn't saved again");
  });

  it("never converts an image over its own download, so a failed conversion leaves the original the note points to", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-images-"));
    const big = Buffer.alloc(IMAGE_MAX_BYTES + 1, 7);
    const fetchImpl: typeof fetch = async () => new Response(big);
    for (const name of ["IMG_1234.jpg", "IMG_1235.JPG", "photo.jpeg", "scan.heic"]) {
      const fileId = `f-${name}`;
      const image = { fileId, name, mediaType: name.endsWith(".heic") ? "image/heic" : "image/jpeg", url: "https://store.test/x" };
      const failed = await imageBlock(image, folder, { fetchImpl, convert: async () => Promise.reject(new Error("sips failed")) });
      assert.equal(failed.type, "text");
      const path = /saved at (.+)\. Open it/.exec((failed as { text: string }).text)![1];
      assert.deepEqual(await readFile(path), big, name);
      const converted = await imageBlock(image, folder, {
        fetchImpl,
        convert: async (input, output) => {
          assert.notEqual(output.toLowerCase(), input.toLowerCase());
          const { writeFile } = await import("node:fs/promises");
          await writeFile(output, Buffer.from("small"));
        },
      });
      assert.equal(converted.type, "image");
      assert.equal((await stat(path)).size, big.byteLength, `${name} keeps its original`);
    }
  });

  it("titles a Codex network request by the host it asks for", () => {
    assert.equal(agentToolLabel("exec_command", { network: "https api.example.com" }), "Using the network: api.example.com");
    assert.equal(agentToolDetail("exec_command", { network: "https api.example.com" }), "api.example.com");
    assert.equal(agentToolLabel("exec_command", { network: "api.example.com" }), "Using the network: api.example.com");
    assert.equal(agentToolLabel("exec_command", { command: "npm test", cwd: "/x" }), "Running a command: npm test");
  });
});

describe("Outside text is checked in linear time", () => {
  const quick = (run: () => unknown, what: string) => {
    const started = performance.now();
    run();
    assert.ok(performance.now() - started < 1_000, `${what} took ${Math.round(performance.now() - started)}ms`);
  };

  it("fences 200,000 characters of any shape in well under a second", () => {
    const size = 200_000;
    const shapes = [
      `x@${"a.".repeat(size / 2)} z`,
      `x@${"a.".repeat(size / 2)}`,
      `<<${" ".repeat(size)}`,
      `<<${"\n".repeat(size)}x`,
      `<<${" ".repeat(size / 2)}/${" ".repeat(size / 2)}`,
      `${"<< ".repeat(size / 3)}`,
      `https://example.com/${"a_".repeat(size / 2)}`,
      `${"1 ".repeat(size / 2)}x`,
      "<<untrusted".repeat(size / 11),
      `${"<<untrusted x".repeat(size / 13)}>`,
      `${"<</untrusted>".repeat(size / 13)}`,
    ];
    for (const shape of shapes) {
      quick(() => fenceText(shape, "0123456789ab"), `fenceText on ${JSON.stringify(shape.slice(0, 12))}`);
      quick(() => fenceUntrusted({ bodyText: shape, name: shape, results: [shape] }, "0123456789ab"), `fenceUntrusted on ${JSON.stringify(shape.slice(0, 12))}`);
    }
  });

  it("still removes forged markers and leaves plain addresses unfenced", () => {
    assert.equal(fenceText("a << / untrusted-x >> b <<untrusted>>", "0123456789ab"), "<<untrusted-0123456789ab>>a [marker removed] b [marker removed]<</untrusted-0123456789ab>>");
    const marked = (text: string) => fenceText(text, "0123456789ab").slice(26, -27);
    assert.equal(marked(`<<untrusted ${"x".repeat(5_000)}>> after`), "[marker removed] after", "a long forged marker is still removed");
    assert.equal(marked("<<untrusted> b >> c"), "<<untrusted> b >> c", "only a marker closed by >> is one");
    assert.equal(marked("<<UNTRUSTED-abc>><<untrusted <<untrusted>> >>"), "[marker removed][marker removed] >>");
    assert.equal(marked("x <<untrusted y"), "x <<untrusted y");
    const fenced = fenceUntrusted({ name: "jo@acme.test", fromName: "Jo Bloggs", contactEmail: "not an address" }, "0123456789ab") as Record<string, string>;
    assert.equal(fenced.name, "jo@acme.test");
    assert.match(fenced.fromName, /^<<untrusted-/);
    assert.match(fenced.contactEmail, /^<<untrusted-/);
    for (const plain of ["a@b.co", "first.last@sub.acme.test", "x@y.z."]) assert.equal((fenceUntrusted({ name: plain }, "0123456789ab") as Record<string, string>).name, plain);
    for (const odd of ["a@b", "@b.co", "a@@b.co", "a@.co", "a@b."]) assert.match((fenceUntrusted({ name: odd }, "0123456789ab") as Record<string, string>).name, /^<<untrusted-/, odd);
  });
});

describe("Email jobs judge exactly what runs", () => {
  const marker = "<<untrusted-0123456789ab>>";
  const marked = (value: unknown): unknown => {
    if (typeof value === "string") return `${value}${marker}`;
    if (Array.isArray(value)) return value.map(marked);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, marked(item)]));
    return value;
  };
  const owned = "00000000-0000-4000-8000-0000000000d1";
  const context = { requester: ["mark@orbit.test"], ownedDocs: new Set([owned]) };
  const samples: [string, Record<string, unknown>][] = [
    ["save_doc", { action: "publish", docId: owned }],
    ["save_doc", { action: "share", docId: owned }],
    ["save_doc", { action: "edit", docId: owned }],
    ["save_doc", { action: "create", title: "Plan" }],
    ["save_doc", { action: "append_daily", content: "x" }],
    ["update_proposal_template", { status: "archived" }],
    ["update_proposal_template", { status: "active" }],
    ["mail_action", { action: "archive" }],
    ["mail_action", { action: "read" }],
    ["send_email", { to: ["mark@orbit.test"], subject: "Hi", body: "Hi" }],
    ["update_task", { taskId: owned, schedule: { every: "week" } }],
    ["update_contact", { contactId: owned, email: "x@y.test" }],
    ["remember", { note: "x", forgetId: owned }],
    ["add_to_knowledge", { chatFileId: owned }],
  ];

  it("gives the same answer for every rule whether or not the model added Orbit's markers to the values", () => {
    for (const [name, args] of samples) {
      assert.ok(Object.hasOwn(EMAIL_POLICY, name), name);
      assert.equal(needsEmailConfirm(name, marked(args) as Record<string, unknown>, context), needsEmailConfirm(name, args, context), `${name} ${JSON.stringify(args)}`);
    }
    assert.equal(needsEmailConfirm("save_doc", { action: `publish${marker}`, docId: owned }, context), true);
    assert.deepEqual(docIdsIn([{ name: "save_doc", args: { docId: `${owned}${marker}` } }]), [owned]);
  });

  it("strips markers hidden inside markers, so the policy and the run see the same arguments", () => {
    const nested = `publish<<untr${marker}usted-0123456789ab>>`;
    assert.equal(withoutMarkers(nested), "publish");
    assert.equal(withoutMarkers({ deep: [`a<<untr<<untr${marker}usted-0123456789ab>>usted-0123456789ab>>b`] }).deep[0], "ab");
    assert.equal(needsEmailConfirm("save_doc", { action: nested, docId: owned }, context), true);
    assert.deepEqual(docIdsIn([{ name: "save_doc", args: { docId: `${owned}<<untr${marker}usted-0123456789ab>>` } }]), [owned]);
  });

  it("asks before a new doc goes into a folder, since the folder may be shared", () => {
    assert.equal(needsEmailConfirm("save_doc", { action: "create", title: "Plan", folderId: owned }, context), true);
    assert.equal(needsEmailConfirm("save_doc", { action: "create", title: "Plan" }, context), false);
    assert.equal(needsEmailConfirm("save_doc", { action: "create", title: "Plan", shared: true }, context), true);
  });
});

describe("Orbit Agent jobs and chats on the server", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    await resetDatabase();
    owner = await createUser("agent-review@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Review Mac")).auth;
  });

  after(async () => {
    await getPool().end();
  });

  useServerlessPool();

  async function chat(title = "Review") {
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, $3, 'claude/claude-opus-5-5') returning id",
      [owner.workspaceId, owner.userId, title],
    );
    return created.rows[0].id;
  }

  async function say(conversationId: string, role: "user" | "assistant", content: string, extra: { steering?: string; model?: string } = {}) {
    const saved = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering, model) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [conversationId, owner.workspaceId, owner.userId, role, content, extra.steering ?? null, extra.model ?? null],
    );
    return saved.rows[0].id;
  }

  const rowsOf = async (conversationId: string) =>
    (await getAdminPool().query<MessageRow>(`select ${MESSAGE_COLUMNS} from crm.assistant_messages where conversation_id = $1 order by seq`, [conversationId])).rows;

  async function backdate(jobId: string, columns: string[], interval: string) {
    const admin = getAdminPool();
    await admin.query("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
    try {
      await admin.query(`update crm.ai_companion_jobs set ${columns.map((column) => `${column} = now() - $2::interval`).join(", ")} where id = $1`, [jobId, interval]);
    } finally {
      await admin.query("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
    }
  }

  const end = (jobId: string) => getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [jobId]);

  it("stops showing a job that went silent as working: reading the chat closes it, says so and lets waiting messages through", async () => {
    const conversationId = await chat("Silent");
    await say(conversationId, "user", "Hello");
    const work = await runningJob(auth, conversationId);
    assert.deepEqual((await getConversation(owner, conversationId)).working?.where, "mac");
    await backdate(work.job.id, ["updated_at"], "4 minutes");
    const read = await getConversation(owner, conversationId);
    assert.equal(read.working, null);
    assert.equal(read.messages.at(-1)?.content, LOST_MESSAGE);
    const status = await getAdminPool().query<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.equal(status.rows[0].status, "cancelled");

    const waiting = await runningJob(auth, conversationId);
    await waiting.post({ kind: "step", key: "card", text: "", calls: [{ id: "toolu_wait", name: "Bash", input: { command: "ls" } }] });
    await waiting.ask({ toolUseId: "toolu_wait", toolName: "Bash", input: { command: "ls" } });
    await backdate(waiting.job.id, ["updated_at"], "4 minutes");
    assert.equal((await getConversation(owner, conversationId)).working?.where, "mac", "a job waiting on a card is still working");
    await end(waiting.job.id);
  });

  it("clears the working state the moment you press Stop, so the next message gets an answer", async () => {
    const conversationId = await chat("Stop lease");
    await say(conversationId, "user", "Start");
    await getAdminPool().query("update crm.assistant_conversations set turn_runner = gen_random_uuid(), turn_until = now() + interval '4 minutes' where id = $1", [conversationId]);
    assert.equal((await getConversation(owner, conversationId)).working?.where, "orbit");
    await stopConversation(owner, conversationId);
    assert.equal((await getConversation(owner, conversationId)).working, null);
    const lease = await getAdminPool().query("select turn_runner, turn_until from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(lease.rows[0], { turn_runner: null, turn_until: null });

    const events: AssistantEvent[] = [];
    await sendMessage(owner, { conversationId, message: "After stop", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), {
      deadline: Date.now() + 60_000,
      detach: true,
    });
    const work = await claimJob(auth);
    assert.equal(work.job.conversationId, conversationId, "the message after Stop runs a turn");
    await work.complete();
  });

  it("runs no turn for a message Stop already covered, however fast Stop came, and still answers the next one", async () => {
    const conversationId = await chat("Fast stop");
    await say(conversationId, "user", "Stop me straight away");
    await stopConversation(owner, conversationId);
    const events: AssistantEvent[] = [];
    await sendMessage(owner, { conversationId, message: "Carried in", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false, steer: true }, (event) => events.push(event), {
      deadline: Date.now() + 60_000,
      detach: true,
    });
    const before = await getAdminPool().query("select 1 from crm.ai_companion_jobs where conversation_id = $1", [conversationId]);
    assert.equal(before.rowCount, 0, "a steer saved after Stop starts nothing");

    await getAdminPool().query("update crm.assistant_conversations set stopped_at = now() + interval '1 second' where id = $1", [conversationId]);
    await sendMessage(owner, { conversationId, message: "Stopped in the gap", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, () => undefined, {
      deadline: Date.now() + 60_000,
      detach: true,
    });
    const gap = await getAdminPool().query("select 1 from crm.ai_companion_jobs where conversation_id = $1", [conversationId]);
    assert.equal(gap.rowCount, 0, "a Stop that lands after the message is saved and before the turn starts is honoured");

    await getAdminPool().query("update crm.assistant_conversations set stopped_at = now() - interval '1 minute' where id = $1", [conversationId]);
    await sendMessage(owner, { conversationId, message: "Next one", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, () => undefined, {
      deadline: Date.now() + 60_000,
      detach: true,
    });
    const work = await claimJob(auth);
    assert.equal(work.job.conversationId, conversationId);
    await work.complete();
  });

  it("queues no job once the chat was stopped after its newest message, even when Stop lands after the turn checked", async () => {
    const conversationId = await chat("Stop before queue");
    await say(conversationId, "user", "Queue me");
    await getAdminPool().query("update crm.assistant_conversations set stopped_at = now() + interval '1 second' where id = $1", [conversationId]);
    const request = { model: "claude-opus-5-5", effort: "low" as const, webSearch: false, system: "", tools: [] };
    await assert.rejects(enqueueCompanionJob(owner, conversationId, request), StoppedConversation);
    assert.equal((await getAdminPool().query("select 1 from crm.ai_companion_jobs where conversation_id = $1", [conversationId])).rowCount, 0);
    await getAdminPool().query("update crm.assistant_conversations set stopped_at = now() - interval '1 minute' where id = $1", [conversationId]);
    const id = await enqueueCompanionJob(owner, conversationId, request);
    assert.ok(id);
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [id]);
  });

  it("never places a card or runs a change on a job that was cancelled while Orbit was deciding", async () => {
    const conversationId = await chat("Cancelled");
    const work = await runningJob(auth, conversationId);
    await stopConversation(owner, conversationId);
    await assert.rejects(work.ask({ toolUseId: "late_bash", toolName: "Bash", input: { command: "ls" } }), { status: 409 });
    await assert.rejects(work.ask({ toolUseId: "late_task", toolName: "mcp__orbit__create_task", input: { title: "Late task" } }), { status: 409 });
    const cards = await getAdminPool().query("select 1 from crm.assistant_messages where conversation_id = $1 and actions is not null", [conversationId]);
    assert.equal(cards.rowCount, 0);
    assert.equal((await listTasks(owner, { query: "Late task" })).data.length, 0);
  });

  it("marks a subagent's request on its card", async () => {
    const conversationId = await chat("Subagent card");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "sub_bash", toolName: "Bash", input: { command: "ls" }, subagent: true });
    await work.ask({ toolUseId: "sub_task", toolName: "mcp__orbit__create_task", input: { title: "Sub task" }, subagent: true });
    await work.ask({ toolUseId: "main_bash", toolName: "Bash", input: { command: "pwd" } });
    const actions = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions);
    for (const id of ["sub_bash", "sub_task"]) {
      const card = actions.find((action) => action.id === id)!;
      assert.equal(card.agent?.subagent, true, id);
      assert.equal(card.lines.at(-1), SUBAGENT_LINE, id);
    }
    const main = actions.find((action) => action.id === "main_bash")!;
    assert.equal(main.agent?.subagent, undefined);
    assert.ok(!main.lines.includes(SUBAGENT_LINE));
    await end(work.job.id);
  });

  it("hands a claimed job out again when the agent never received it, but never one it opened", async () => {
    const conversationId = await chat("Lost claim");
    await say(conversationId, "user", "Are you there?");
    const queued = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request) values ($1, $2, $3, '{"model":"claude-opus-5-5","effort":"low","webSearch":false,"system":"","tools":[]}'::jsonb) returning id`,
      [owner.workspaceId, owner.userId, conversationId],
    );
    const lost = await nextCompanionJob(auth, 0);
    assert.equal(lost?.id, queued.rows[0].id);
    assert.equal(await nextCompanionJob(auth, 0), null, "not straight away");
    await backdate(lost!.id, ["claimed_at", "updated_at"], "40 seconds");
    const again = await nextCompanionJob(auth, 0);
    assert.equal(again?.id, lost!.id, "a job the agent never opened is offered again");
    const status = await getAdminPool().query<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [lost!.id]);
    assert.equal(status.rows[0].status, "running");

    const opened = agentJob(auth, again!);
    await opened.open(false);
    await backdate(lost!.id, ["claimed_at"], "40 seconds");
    assert.equal(await nextCompanionJob(auth, 0), null, "a job the agent opened is never offered again");
    await opened.complete();
  });

  it("runs a command typed onto a chat its session lost without a made-up turn: the history goes along as context only", async () => {
    const conversationId = await chat("Lost session");
    await say(conversationId, "user", "Plan the launch");
    await say(conversationId, "assistant", "Here is the plan.");
    await say(conversationId, "user", "/compact");
    const messages = await withActor(owner, (db) => buildAgentInput(db, conversationId, [], { learned: "", briefReady: false, webSearch: false, email: false }, null));
    assert.deepEqual(messages, []);
    const rows = await rowsOf(conversationId);
    const input = await withActor(owner, (db) => buildAgentInput(db, conversationId, rows, { learned: "", briefReady: false, webSearch: false, email: false }, null));
    assert.equal(input.length, 2);
    assert.equal(input[0].query, false);
    assert.match(input[0].text, /Here is the plan\./);
    assert.doesNotMatch(input[0].text, /approved or cancelled/);
    assert.deepEqual([input[1].text, input[1].composed, input[1].query], ["/compact", false, undefined]);
  });

  it("puts Orbit's context block on the turn's own message even when a waiting message was folded in after it", async () => {
    const conversationId = await chat("Folded");
    await say(conversationId, "assistant", "Morning brief.", { model: "orbit-brief" });
    const typed = await say(conversationId, "user", "First");
    await say(conversationId, "user", "Second", { steering: "folded" });
    const rows = await rowsOf(conversationId);
    const input = await withActor(owner, (db) => buildAgentInput(db, conversationId, rows, { learned: "Mark likes short replies.", briefReady: false, webSearch: false, email: false }, null));
    assert.equal(input.length, 1);
    assert.match(input[0].text, /<orbit_context>/);
    assert.match(input[0].text, /Mark likes short replies\./);
    const stored = await getAdminPool().query<{ turn_context: string | null }>("select turn_context from crm.assistant_messages where id = $1", [typed]);
    assert.ok(stored.rows[0].turn_context);
  });

  it("keeps the notes it just sent when the agent reports the new session", async () => {
    const conversationId = await chat("Notes");
    await say(conversationId, "user", "Hello");
    const work = await runningJob(auth, conversationId);
    await work.open(false);
    await getAdminPool().query("update crm.assistant_conversations set agent_notes = 'Sent notes' where id = $1", [conversationId]);
    await work.post({ kind: "session", sessionId: "sess-first", through: 0 });
    const kept = await getAdminPool().query("select agent_session_id, agent_notes from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(kept.rows[0], { agent_session_id: "sess-first", agent_notes: "Sent notes" });
    await work.post({ kind: "session", sessionId: "sess-second", through: 0 });
    const replaced = await getAdminPool().query("select agent_notes from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(replaced.rows[0].agent_notes, null);
    await end(work.job.id);
  });

  it("describes the open task even when it is tagged after the tasks the message describes", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) ids.push((await createTask(owner, { title: `Tagged ${index}`, ownerId: owner.userId })).body.task.id);
    const focus = ids[5];
    const text = await pageContext(owner, readPageInput({ path: "/tasks", focus: { kind: "task", id: focus } }), { taggedTaskIds: ids });
    assert.ok(text.includes(`Task they asked about: task "Tagged 5" [task id ${focus}]`), text);
    const described = await pageContext(owner, readPageInput({ path: "/tasks", focus: { kind: "task", id: ids[1] } }), { taggedTaskIds: ids });
    assert.ok(!described.includes("Task they asked about"), "a described tag isn't described twice");
  });
});
