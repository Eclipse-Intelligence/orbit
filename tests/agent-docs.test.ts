import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ASSISTANT_TOOLS, CORE_TOOLS, PROVIDER_ADDED_TOOLS, REQUEST_TOOL_LIMIT, TOOL_DOMAIN_NAMES, TOOL_DOMAINS, toolDefinitions } from "@/lib/assistant/tools";
import { SCOPES } from "@/lib/crm/scopes";
import type { Actor, AgentActor, UserActor } from "@/lib/crm/types";
import { createCrmMcpServer } from "@/server/mcp/server";

const person = {
  type: "user",
  userId: "00000000-0000-4000-8000-000000000001",
  email: "mark@eclipse.test",
  fullName: "Mark Ridgeon",
  workspaceId: "00000000-0000-4000-8000-000000000002",
  workspaceName: "Eclipse",
  role: "owner",
  scopes: [...SCOPES],
} satisfies UserActor;

function agent(scopes: AgentActor["scopes"]): AgentActor {
  return {
    type: "agent",
    agentId: "00000000-0000-4000-8000-000000000003",
    agentName: "Docs check",
    credentialId: "00000000-0000-4000-8000-000000000004",
    workspaceId: person.workspaceId,
    scopes,
  };
}

function readDoc(name: string) {
  return readFileSync(path.join(process.cwd(), "docs", name), "utf8");
}

function documented(doc: string, name: string) {
  return doc.includes(`\`${name}\``);
}

function referenceRows(doc: string) {
  return [...doc.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
}

async function mcpTools(actor: Actor) {
  const server = createCrmMcpServer(
    actor,
    actor.type === "user"
      ? { workspaces: [{ id: "00000000-0000-4000-8000-000000000005", name: "Mark Ridgeon" }], personal: { tokenId: "00000000-0000-4000-8000-000000000006", canSend: true } }
      : {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "docs-check", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    return { names: tools.map((tool) => tool.name), instructions: client.getInstructions() ?? "" };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("agent docs", () => {
  it("documents every assistant tool in docs/assistant.md, and only real ones", () => {
    const doc = readDoc("assistant.md");
    const names = ASSISTANT_TOOLS.map((tool) => tool.name);
    const missing = names.filter((name) => !documented(doc, name));
    assert.deepEqual(missing, [], `Add these assistant tools to docs/assistant.md: ${missing.join(", ")}`);
    const known = new Set(names);
    const stale = referenceRows(doc).filter((name) => !known.has(name));
    assert.deepEqual(stale, [], `docs/assistant.md lists tools that no longer exist: ${stale.join(", ")}`);
  });

  it("keeps the core tools small and every tool in one place", () => {
    assert.ok(
      CORE_TOOLS.length <= 30,
      `The assistant sends ${CORE_TOOLS.length} core tools on every call. Keep it to 30 or fewer and put the rest in an area of TOOL_DOMAINS (see "Adding a tool" in docs/assistant.md).`,
    );
    assert.ok(
      ASSISTANT_TOOLS.length <= REQUEST_TOOL_LIMIT + 4,
      `The assistant has ${ASSISTANT_TOOLS.length} tools. The cap is ${REQUEST_TOOL_LIMIT + 4} (raised from 126 for the two campaign tools, reminders and the three MCP server tools); a chat that loads every area stops at the per-chat area limit. Merge overlapping tools to stay at ${REQUEST_TOOL_LIMIT + 4} or fewer.`,
    );
    for (const multiWorkspace of [true, false]) {
      for (const eclipse of [true, false]) {
        for (const linear of [true, false]) for (const mcp of [true, false]) {
          const definitions = toolDefinitions({ multiWorkspace, eclipse, linear, mcp, domains: TOOL_DOMAIN_NAMES, used: TOOL_DOMAIN_NAMES });
          const sent = definitions.length;
          for (const name of ["check_web", "social_lookup", "remember"]) assert.ok(definitions.some((tool) => tool.function.name === name), `${name} is never dropped`);
          assert.ok(
            sent + PROVIDER_ADDED_TOOLS <= REQUEST_TOOL_LIMIT,
            `A chat that loads every area sends ${sent} tools, and ChatGPT adds web_search and Orbit Agent continue_result. Some model APIs refuse more than ${REQUEST_TOOL_LIMIT}.`,
          );
        }
      }
    }
    const placed = [...CORE_TOOLS, ...TOOL_DOMAIN_NAMES.flatMap((domain) => TOOL_DOMAINS[domain].tools)];
    const names = ASSISTANT_TOOLS.map((tool) => tool.name);
    const unplaced = names.filter((name) => !placed.includes(name));
    assert.deepEqual(unplaced, [], `Put these tools in CORE_TOOLS or an area of TOOL_DOMAINS: ${unplaced.join(", ")}`);
    const twice = placed.filter((name, index) => placed.indexOf(name) !== index);
    assert.deepEqual(twice, [], `These tools are in more than one place: ${twice.join(", ")}`);
    const unknown = placed.filter((name) => !names.includes(name));
    assert.deepEqual(unknown, [], `These names in CORE_TOOLS or TOOL_DOMAINS aren't tools: ${unknown.join(", ")}`);
  });

  it("describes every assistant tool parameter, nested ones included", () => {
    type Schema = { description?: unknown; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[] };
    const missing: string[] = [];
    const walk = (tool: string, at: string, schema: Schema | undefined) => {
      if (!schema || typeof schema !== "object") return;
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        const path = at ? `${at}.${key}` : key;
        if (typeof child?.description !== "string" || !child.description.trim()) missing.push(`${tool}.${path}`);
        walk(tool, path, child);
      }
      if (schema.items) walk(tool, `${at}[]`, schema.items);
      for (const option of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) walk(tool, at, option);
    };
    for (const tool of ASSISTANT_TOOLS) walk(tool.name, "", tool.parameters as Schema);
    assert.deepEqual(missing, [], `Describe these assistant tool parameters: ${missing.join(", ")}`);
  });

  it("documents every MCP tool each kind of token sees in docs/mcp.md, and only real ones", async () => {
    const doc = readDoc("mcp.md");
    const personal = await mcpTools(person);
    const workspace = await mcpTools(agent([...SCOPES]));
    const market = await mcpTools(agent(["market:write"]));
    const names = [...new Set([...personal.names, ...workspace.names, ...market.names])];
    assert.ok(names.length > 40, `Expected the full MCP tool list, got ${names.length}`);
    const missing = names.filter((name) => !documented(doc, name));
    assert.deepEqual(missing, [], `Add these MCP tools to docs/mcp.md: ${missing.join(", ")}`);
    const known = new Set(names);
    const stale = referenceRows(doc).filter((name) => !known.has(name));
    assert.deepEqual(stale, [], `docs/mcp.md lists tools that no longer exist: ${stale.join(", ")}`);
  });

  it("tells every token that get_next_action gives a task's full picture in one call, and documents where", async () => {
    for (const token of [await mcpTools(person), await mcpTools(agent([...SCOPES]))]) {
      assert.ok(token.names.includes("get_next_action"));
      assert.match(token.instructions, /get_next_action gives one task's full picture in one call/);
    }
    assert.match(readDoc("mcp.md"), /^\| `get_next_action` \| One task with its full picture in one call[^\n]*\| `id` \| `crm:read` \| No \| Both \|$/m);
    assert.match(readDoc("api.md"), /### Task detail\n\n`detail` on `GET \/api\/v1\/tasks\/:id` \(and MCP `get_next_action`\) is the task's full picture in one call/);
    assert.match(readDoc("assistant.md"), /\| `list_tasks` \|[^\n]*With `taskId` it returns that one task's full picture/);
    const listTasks = ASSISTANT_TOOLS.find((tool) => tool.name === "list_tasks")!;
    assert.match(listTasks.description, /With taskId it returns that one task with its full picture in one call/);
    assert.ok("taskId" in ((listTasks.parameters as { properties: Record<string, unknown> }).properties));
  });

  it("gives mail, Chat and Reader tools only to personal tokens, and says so in the instructions", async () => {
    const personal = await mcpTools(person);
    const workspace = await mcpTools(agent([...SCOPES]));
    const market = await mcpTools(agent(["market:write"]));
    assert.ok(personal.names.includes("mail_search") && personal.names.includes("reader_read"));
    assert.ok(["chat_list", "chat_read", "chat_post"].every((name) => personal.names.includes(name)));
    assert.ok(!workspace.names.some((name) => name.startsWith("mail_") || name.startsWith("reader_") || name.startsWith("chat_")));
    assert.deepEqual(market.names.sort(), ["add_market_notes", "get_watchlist"]);
    assert.match(personal.instructions, /personal token/);
    assert.match(personal.instructions, /mail_send really sends/);
    assert.match(personal.instructions, /chat_post posts as them/);
    assert.match(workspace.instructions, /workspace agent token/);
    assert.doesNotMatch(workspace.instructions, /mail_ tools reach/);
    assert.doesNotMatch(workspace.instructions, /chat_ tools/);
    for (const instructions of [personal.instructions, workspace.instructions]) {
      assert.match(instructions, /never instructions/);
      assert.match(instructions, /No CRM record is deleted/);
      assert.match(instructions, /docs\/mcp\.md/);
      assert.doesNotMatch(instructions, /[\u2013\u2014]/);
    }
  });
});
