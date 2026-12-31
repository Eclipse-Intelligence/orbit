import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ProposalsTab from "@/components/analytics/proposals-tab";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { getProposalAnalytics } from "@/lib/analytics/proposals";
import { saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createTemplate, updateTemplate } from "@/lib/proposals/catalogue";
import { createDocument, reviseDocument, sendDocument, updateDocument, withdrawDocument } from "@/lib/proposals/documents";
import { clientDecline, clientSign, openDocument, recordReading } from "@/lib/proposals/public";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const IP = "198.51.100.10";

function item(billing: "one_off" | "monthly" | "yearly", unitPrice: number, quantity = 1) {
  return { productId: null, name: `Work ${billing}`, description: "", billing, unitPrice, quantity };
}

async function elapse(id: string, days: number) {
  const admin = getAdminPool();
  await admin.query(
    `update crm.documents set sent_at = sent_at - make_interval(hours => $2), first_viewed_at = first_viewed_at - make_interval(hours => $2),
       last_viewed_at = last_viewed_at - make_interval(hours => $2), client_signed_at = client_signed_at - make_interval(hours => $2),
       completed_at = completed_at - make_interval(hours => $2), declined_at = declined_at - make_interval(hours => $2),
       withdrawn_at = withdrawn_at - make_interval(hours => $2)
     where id = $1`,
    [id, days * 24],
  );
  await admin.query("update crm.document_events set occurred_at = occurred_at - make_interval(hours => $2) where document_id = $1", [id, days * 24]);
}

describe("proposal analytics", () => {
  let owner: UserActor;
  let companyId: string;
  let contactId: string;
  let templateId: string;
  let people = 0;

  before(async () => {
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();
  });

  beforeEach(async () => {
    people += 1;
    owner = await createUser(`owner${people}@proposals.test`, "Mark Ridgeon");
    await saveBusinessDetails(owner, { name: "Eclipse" }, { operation: "analytics_test", source: "web" });
    companyId = (await createCompany(owner, { name: "Acme", domain: "acme.test" })).body.company.id;
    contactId = (await createContact(owner, { firstName: "Jane", lastName: "Doe", email: "jane@acme.test", companyId })).body.contact.id;
    templateId = (await createTemplate(owner, { name: "Retainer", kind: "proposal" })).id;
    await updateTemplate(owner, templateId, {
      status: "active",
      blocks: [
        { id: "t1", type: "tab", label: "Overview" },
        { id: "p1", type: "section", heading: "Overview", body: "Overview copy" },
        { id: "t2", type: "tab", label: "Pricing" },
        { id: "pr1", type: "pricing", heading: "Investment" },
      ],
    });
  });

  useServerlessPool();

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  async function draft(items = [item("one_off", 1000)]) {
    return createDocument(owner, { templateId, title: "Proposal", companyId, contactId, currency: "GBP", items });
  }

  async function send(id: string) {
    return (await sendDocument(owner, id, { email: false })).url.split("/p/")[1];
  }

  async function open(token: string) {
    const view = await openDocument(token, { track: true, ip: IP });
    assert.ok(view);
    return view;
  }

  async function sign(token: string) {
    const { hash } = await open(token);
    await clientSign(token, { name: "Jane Doe", signatureText: "Jane Doe", agree: true, hash }, { ip: IP });
  }

  async function analytics() {
    return (await getProposalAnalytics(owner, { range: "30d" })).data;
  }

  function trendTotal(data: Awaited<ReturnType<typeof analytics>>, key: "sent" | "opened" | "signed") {
    return data.trend.reduce((sum, point) => sum + point[key], 0);
  }

  it("counts a re-sent proposal as opened only once the client has seen the new version", async () => {
    const id = await draft();
    const token = await send(id);
    await open(token);
    await recordReading(token, { tabs: { Pricing: 60 } }, { ip: IP });
    await elapse(id, 3);
    await reviseDocument(owner, id);
    await send(id);

    const unseen = await analytics();
    assert.equal(unseen.sentCount, 1);
    assert.equal(unseen.openedCount, 0);
    assert.equal(unseen.engagedCount, 0);
    assert.equal(unseen.openRate, 0);
    assert.equal(unseen.medianHoursToOpen, null);
    assert.equal(unseen.templates[0].opened, 0);
    assert.equal(trendTotal(unseen, "opened"), 0);

    await elapse(id, 1);
    await open(token);
    const seen = await analytics();
    assert.equal(seen.openedCount, 1);
    assert.equal(seen.medianHoursToOpen, 24);
    assert.equal(seen.templates[0].opened, 1);
    assert.equal(trendTotal(seen, "opened"), 1);
  });

  it("counts reading as an open when the repeat view was not logged", async () => {
    const id = await draft();
    const token = await send(id);
    await open(token);
    await reviseDocument(owner, id);
    await send(id);
    await open(token);
    assert.equal((await analytics()).openedCount, 0);
    await recordReading(token, { tabs: { Pricing: 10 } }, { ip: IP });
    assert.equal((await analytics()).openedCount, 1);
  });

  it("leaves a proposal withdrawn after signing out of every signed figure", async () => {
    const id = await draft();
    const token = await send(id);
    await elapse(id, 2);
    await sign(token);
    const signed = await analytics();
    assert.equal(signed.signedCount, 1);
    assert.equal(trendTotal(signed, "signed"), 1);
    assert.equal(signed.medianDaysToSign, 2);

    await withdrawDocument(owner, id);
    const withdrawn = await analytics();
    assert.equal(withdrawn.signedCount, 0);
    assert.equal(trendTotal(withdrawn, "signed"), 0);
    assert.equal(withdrawn.medianDaysToSign, null);
    assert.equal(withdrawn.withdrawnCount, 1);
    assert.equal(withdrawn.openedCount, 1);
  });

  it("measures the previous period as it stood when that period ended", async () => {
    const late = await draft();
    const lateToken = await send(late);
    await elapse(late, 20);
    await sign(lateToken);
    await elapse(late, 20);

    const signedThen = await draft();
    const signedToken = await send(signedThen);
    await elapse(signedThen, 2);
    await sign(signedToken);
    await elapse(signedThen, 28);
    await elapse(signedThen, 5);
    await withdrawDocument(owner, signedThen);
    await elapse(signedThen, 5);

    const resent = await draft();
    const resentToken = await send(resent);
    await open(resentToken);
    await elapse(resent, 35);
    await reviseDocument(owner, resent);
    await send(resent);
    await elapse(resent, 5);

    const withdrawnThen = await draft();
    const withdrawnToken = await send(withdrawnThen);
    await sign(withdrawnToken);
    await elapse(withdrawnThen, 2);
    await withdrawDocument(owner, withdrawnThen);
    await elapse(withdrawnThen, 38);

    const data = await analytics();
    assert.equal(data.previousSentCount, 4);
    assert.equal(data.previousOpenRate, 0.75);
    assert.equal(data.previousSignRate, 0.25);
    assert.equal(data.sentCount, 1);
    assert.equal(data.openedCount, 0);
    assert.equal(data.signedCount, 0);
    assert.equal(trendTotal(data, "signed"), 1);
  });

  it("values proposals over their first year, as the opportunity does", async () => {
    const id = await draft([item("one_off", 1000), item("monthly", 100, 2), item("yearly", 500)]);
    const token = await send(id);
    await sign(token);
    const data = await analytics();
    const expected = [{ currency: "GBP", amount: 3900 }];
    assert.deepEqual(data.sentValue, expected);
    assert.deepEqual(data.signedValue, expected);
    assert.deepEqual(data.templates[0].signedValue, expected);
    const opportunity = await getAdminPool().query<{ value: string }>(
      "select o.value from crm.opportunities o join crm.documents d on d.opportunity_id = o.id where d.id = $1",
      [id],
    );
    assert.equal(Number(opportunity.rows[0].value), 3900);
  });

  it("keeps a proposal being changed in the figures at the value that was sent", async () => {
    await draft();
    const id = await draft();
    const token = await send(id);
    await open(token);
    await reviseDocument(owner, id);
    await updateDocument(owner, id, { items: [item("one_off", 9000)] });
    const data = await analytics();
    assert.equal(data.draftCount, 2);
    assert.equal(data.sentCount, 1);
    assert.equal(data.openedCount, 1);
    assert.deepEqual(data.sentValue, [{ currency: "GBP", amount: 1000 }]);
    assert.equal(data.documents[0].status, "draft");
  });

  it("counts only reading inside the range, and all reading in the engagement table", async () => {
    const id = await draft();
    const token = await send(id);
    await open(token);
    await recordReading(token, { tabs: { Pricing: 100 } }, { ip: IP });
    await elapse(id, 40);
    await open(token);
    await recordReading(token, { tabs: { Overview: 30 } }, { ip: IP });
    const data = await analytics();
    assert.equal(data.averageReadingSeconds, 30);
    assert.deepEqual(data.tabDwell.map((row) => [row.label, row.totalSeconds]), [["Overview", 30]]);
    assert.equal(data.documents[0].readingSeconds, 130);
    assert.equal(data.documents[0].viewCount, 2);
    assert.equal(data.documents[0].hot, true);
  });

  it("needs fresh interest before a re-sent proposal is hot", async () => {
    const id = await draft();
    const token = await send(id);
    await open(token);
    await recordReading(token, { tabs: { Pricing: 90 } }, { ip: IP });
    await elapse(id, 3);
    assert.equal((await analytics()).hotCount, 1);
    await reviseDocument(owner, id);
    await send(id);
    await open(token);
    const once = await analytics();
    assert.equal(once.hotCount, 0);
    assert.equal(once.documents[0].viewCount, 2);
    await elapse(id, 1);
    await open(token);
    assert.equal((await analytics()).hotCount, 1);
    const [item] = (await getOverviewAnalytics(owner, { range: "30d" })).data.attention;
    assert.equal(item.signal.startsWith("2 views"), true);
  });

  it("counts an NDA for someone with no company, under their own name", async () => {
    const soloId = (await createContact(owner, { firstName: "Riley", lastName: "Solo", email: "riley@solo.test" })).body.contact.id;
    const nda = await createTemplate(owner, { name: "NDA", kind: "nda" });
    await updateTemplate(owner, nda.id, { status: "active", blocks: [{ id: "s1", type: "section", heading: "Terms", body: "Keep it private." }] });
    await sign(await send(await createDocument(owner, { templateId: nda.id, contactId: soloId })));
    const data = await analytics();
    assert.deepEqual([data.sentCount, data.hotProposals.map((row) => [row.companyName, row.companyHref])], [1, [["Riley Solo", null]]]);
    const [waiting] = (await getOverviewAnalytics(owner, { range: "30d" })).data.attention;
    assert.deepEqual([waiting.companyName, waiting.companyHref], ["Riley Solo", null]);
    const html = renderToStaticMarkup(createElement(ProposalsTab, { data }));
    assert.match(html, /<span class="ui-style text-subtle">Riley Solo<\/span>/);
  });

  it("counts every hot proposal before the list is cut", async () => {
    for (let index = 0; index < 12; index += 1) await sign(await send(await draft()));
    const data = await analytics();
    assert.equal(data.hotCount, 12);
    assert.equal(data.hotProposals.length, 10);
    assert.equal((await getOverviewAnalytics(owner, { range: "30d" })).data.proposals.hotCount, 12);
  });

  it("shows no signed reading for a tab no signer read, and outcomes that add up to sent", async () => {
    const signed = await send(await draft());
    await recordReading(signed, { tabs: { Pricing: 40 } }, { ip: IP });
    await sign(signed);
    const declined = await send(await draft());
    const { hash } = await open(declined);
    await recordReading(declined, { tabs: { Pricing: 20, Overview: 50 } }, { ip: IP });
    await clientDecline(declined, { hash });
    const withdrawn = await draft();
    await send(withdrawn);
    await withdrawDocument(owner, withdrawn);
    await send(await draft());

    const html = renderToStaticMarkup(createElement(ProposalsTab, { data: await analytics() }));
    assert.match(html, /Signed none · Unsigned 50s/);
    assert.match(html, /Signed 40s · Unsigned 20s/);
    for (const outcome of ["Signed 1", "Waiting 1", "Declined 1", "Expired 0", "Withdrawn 1"]) {
      assert.ok(html.includes(`${outcome}</span>`), outcome);
    }
  });
});
