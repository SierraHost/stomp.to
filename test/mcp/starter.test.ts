import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import * as svc from "../../src/worker/services/pages";
import { MALICIOUS_LINK } from "../../src/worker/services/safety";
import { makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { text } from "./helpers";

async function ownerClient(userId: string) {
  const server = buildOwnerMcpServer(env, userId, ORIGIN);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}

describe("start_church_page", () => {
  it("is described by what it does; the server's instructions tell the AI to ask, not make things up", async () => {
    const client = await ownerClient(await makeUser());
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "start_church_page");
    expect(tool?.description).toContain("Every part is optional; only the parts given are added.");
    expect(client.getInstructions()).toContain("never make up contact details, times, links, prices or answers");
    expect(client.getInstructions()).toContain("start_church_page adds its blocks each time it's called, so call it once.");
    expect(Object.keys((tool?.inputSchema as { properties: object }).properties)).toEqual(
      expect.arrayContaining(["address", "phone", "dialCode", "email", "website", "times", "giveUrl", "planVisitUrl", "liveUrl", "sermonsUrl", "eventsUrl", "groupsUrl", "prayerUrl", "appUrl", "faqs"]),
    );
  });

  it("builds the page, and says what it added and what it skipped", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("church"));
    const client = await ownerClient(userId);
    const result = await client.callTool({
      name: "start_church_page",
      arguments: {
        giveUrl: "https://grace.test/give",
        planVisitUrl: "https://grace.test/visit",
        prayerUrl: "https://pray.malware.test/form",
        faqs: [{ question: "Is there something for kids?", answer: "Yes, every Sunday at 10." }],
      },
    });
    expect(result.isError).toBeFalsy();
    const out = text(result);
    expect(out).toContain("Added 3 blocks, top to bottom: Give (in the spotlight) · Plan a visit · FAQ (1 question).");
    expect(out).toContain(`Skipped 1:\n  - Prayer requests: ${MALICIOUS_LINK}`);
    expect(out).toMatch(/1\. \[[^\]]+\] link "Give" → https:\/\/grace\.test\/give \(spotlight/);
    expect((await svc.getPageById(getDb(env.DB), page.id)).blocks).toHaveLength(3);

    const empty = await client.callTool({ name: "start_church_page", arguments: {} });
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("Fill in at least one thing");
  });

  it('reads website "" as no website, and a left-out website as the page itself', async () => {
    const db = getDb(env.DB);
    const none = await makeUser();
    const nonePage = await svc.createPage(db, none, uniqueHandle("church"));
    await (await ownerClient(none)).callTool({ name: "start_church_page", arguments: { email: "office@grace.test", website: "" } });
    expect((await svc.getPageById(db, nonePage.id)).blocks[0]).toMatchObject({ type: "contact", card: { email: "office@grace.test", website: null } });

    const own = await makeUser();
    const ownPage = await svc.createPage(db, own, uniqueHandle("church"));
    await (await ownerClient(own)).callTool({ name: "start_church_page", arguments: { email: "office@grace.test" } });
    const card = (await svc.getPageById(db, ownPage.id)).blocks[0];
    expect(card?.type === "contact" && card.card.website).toContain(`/${ownPage.handle}`);
  });

  it("passes weekly service times to the contact card", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("church"));
    const times = { timeZone: "America/Chicago", entries: [{ day: 0, start: "10:30" }] };
    const result = await (await ownerClient(userId)).callTool({ name: "start_church_page", arguments: { address: "100 Main St", times } });
    expect(result.isError).toBeFalsy();
    expect((await svc.getPageById(getDb(env.DB), page.id)).blocks[0]).toMatchObject({ type: "contact", card: { address: "100 Main St", times: { title: "Service times", timeZone: "America/Chicago", entries: [{ day: 0, start: "10:30" }] } } });
    expect(text(result)).toContain("Contact card (Service times: Sundays 10:30 AM)");
  });
});

describe("start_business_card", () => {
  it("says what it needs, and takes the card's fields", async () => {
    const client = await ownerClient(await makeUser());
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "start_business_card");
    expect(tool?.description).toContain("Needs a name and at least one of phone, email or website.");
    expect(client.getInstructions()).toContain("add only what the owner wants public");
    expect(Object.keys((tool?.inputSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(["name", "jobTitle", "company", "phone", "dialCode", "email", "website"]));
  });

  it("puts a Full card with swap on first, like the editor's starter", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("bizcard"));
    await svc.addBlock(getDb(env.DB), page.id, { type: "link", title: "Portfolio", url: "https://anaruiz.design" });
    const client = await ownerClient(userId);
    const result = await client.callTool({ name: "start_business_card", arguments: { name: "Ana Ruiz", jobTitle: "Sales Director", company: "Acme Co", email: "ana@acme.example" } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Business card (the Full card, with Swap contacts on)");
    const after = await svc.getPageById(getDb(env.DB), page.id);
    expect(after.blocks.map((b) => b.type)).toEqual(["contact", "link"]);
    expect(after.blocks[0]).toMatchObject({ type: "contact", layout: "card", swap: true, card: { name: "Ana Ruiz", jobTitle: "Sales Director", company: "Acme Co", email: "ana@acme.example" } });

    const again = await client.callTool({ name: "start_business_card", arguments: { name: "Ana Ruiz", phone: "4075550100" } });
    expect(again.isError).toBeFalsy();
    expect((await svc.getPageById(getDb(env.DB), page.id)).blocks.filter((b) => b.type === "contact")).toHaveLength(1);

    const empty = await client.callTool({ name: "start_business_card", arguments: { name: "Ana Ruiz" } });
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("Add a phone number, email or website, so people can reach you.");
  });
});
