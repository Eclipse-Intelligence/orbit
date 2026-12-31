import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ORBIT_AGENT_MENTION_ID, withAgentAssignee } from "@/lib/assistant/agent-mention";

const MARK = { id: "11111111-1111-4111-8111-111111111111", name: "Mark Ridgeon" };
const ANNA = { id: "22222222-2222-4222-8222-222222222222", name: "Anna Orbison" };

const names = (query: string, members = [MARK]) => withAgentAssignee(members, query).map((option) => option.name);

describe("Orbit Agent in the assignee list", () => {
  it("lists Orbit Agent after the people, even with one person in the workspace", () => {
    assert.deepEqual(names(""), ["Mark Ridgeon", "Orbit Agent"]);
    assert.deepEqual(names("", [MARK, ANNA]), ["Mark Ridgeon", "Anna Orbison", "Orbit Agent"]);
    assert.equal(withAgentAssignee([MARK], "").at(-1)?.id, ORBIT_AGENT_MENTION_ID);
  });

  it("keeps Orbit Agent only while the search matches it", () => {
    assert.deepEqual(names("orb", [ANNA]), ["Anna Orbison", "Orbit Agent"]);
    assert.deepEqual(names("agent", []), ["Orbit Agent"]);
    assert.deepEqual(names("mark"), ["Mark Ridgeon"]);
  });
});
