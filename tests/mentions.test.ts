import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getConversation, listConversations } from "@/lib/assistant/chat";
import { createCompany } from "@/lib/crm/companies";
import type { UserActor } from "@/lib/crm/types";
import { getPool } from "@/lib/db/pool";
import { encodeMentions, expandMentions, liveMentions, mentionsIn, plainMentions, splitMentions } from "@/lib/mentions";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { createUser, resetDatabase } from "./helpers";
import { chatTurn, pairMac } from "./agent-helpers";

const JANE = { kind: "contact" as const, id: "11111111-1111-4111-8111-111111111111", name: "Jane Doe" };
const ACME = { kind: "company" as const, id: "22222222-2222-4222-8222-222222222222", name: "Acme" };
const ACME_LTD = { kind: "company" as const, id: "33333333-3333-4333-8333-333333333333", name: "Acme Ltd" };

describe("mention tokens", () => {
  it("encodes typed @names, keeps only the ones still in the text and round-trips", () => {
    const typed = "Email @Jane Doe about the @Acme Ltd renewal";
    const live = liveMentions(typed, [JANE, ACME_LTD, { ...ACME, name: "Globex" }]);
    assert.deepEqual(live.map((mention) => mention.name), ["Jane Doe", "Acme Ltd"]);
    const encoded = encodeMentions(typed, [...live, ACME]);
    assert.equal(
      encoded,
      `Email @[Jane Doe](contact:${JANE.id}) about the @[Acme Ltd](company:${ACME_LTD.id}) renewal`,
    );
    assert.deepEqual(mentionsIn(encoded), [JANE, ACME_LTD]);
    assert.equal(plainMentions(encoded), typed);
    assert.equal(expandMentions(encoded), `Email Jane Doe [person id ${JANE.id}] about the Acme Ltd [company id ${ACME_LTD.id}] renewal`);
    assert.deepEqual(splitMentions("no tags here"), [{ text: "no tags here" }]);
    assert.equal(encodeMentions("@Acme and @Acme", [ACME]), `@[Acme](company:${ACME.id}) and @Acme`);
    const pilot = { kind: "proposal" as const, id: "44444444-4444-4444-8444-444444444444", name: "Acme pilot" };
    const tagged = encodeMentions("Chase the @Acme pilot", [pilot]);
    assert.deepEqual(mentionsIn(tagged), [pilot]);
    assert.equal(expandMentions(tagged), `Chase the Acme pilot [proposal id ${pilot.id}]`);
  });
});

describe("assistant with tagged records", () => {
  let owner: UserActor;
  let mac: AuthenticatedCompanion;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mentions@orbit.test", "Mark Ridgeon");
    mac = (await pairMac(owner)).auth;
  });

  after(async () => {
    await getPool().end();
  });

  it("gives the model the exact ids and keeps the chat title readable", async () => {
    const company = (await createCompany(owner, { name: "Initech", domain: "initech-mention.test" })).body.company;
    const message = encodeMentions("How is @Initech doing?", [{ kind: "company", id: company.id, name: "Initech" }]);
    const turn = await chatTurn(owner, mac, { message }, [{ text: "On it." }]);
    const [notes, typed] = turn.input.messages;
    assert.ok(notes.text.startsWith(`[Orbit note: the records tagged in "How is @Initech doing?": How is Initech [company id ${company.id}] doing?]\n\n<orbit_context>\n`), notes.text);
    assert.deepEqual([typed.text, typed.composed], ["How is @Initech doing?", false]);
    assert.match(turn.work.job.request.system, /tags a record with @/);
    const conversations = await listConversations(owner);
    assert.equal(conversations[0].title, "How is @Initech doing?");
    const saved = await getConversation(owner, conversations[0].id);
    assert.equal(saved.messages[0].content, message);
  });
});
