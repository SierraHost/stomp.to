import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import { addConnection, setConnectionFetcher } from "../../src/worker/services/connections";
import { listContacts } from "../../src/worker/services/contacts";
import { fakeMailchimp } from "../fixtures/mailchimp";
import * as svc from "../../src/worker/services/pages";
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

describe("contacts from AI", () => {
  it("add_contact adds one that list_contacts returns; update_contact and remove_contact change it", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpk"));
    const client = await ownerClient(userId);

    const added = await client.callTool({ name: "add_contact", arguments: { name: "Jordan Lee", email: "jordan@acme.example", company: "Acme Co", tag: "SXSW" } });
    expect(added.isError).toBeFalsy();
    const [row] = await listContacts(getDb(env.DB), page.id);
    expect(row).toMatchObject({ name: "Jordan Lee", source: "mcp", tag: "SXSW" });
    expect(text(added)).toContain(row!.id);

    const listed = JSON.parse(text(await client.callTool({ name: "list_contacts", arguments: { search: "acme" } }))) as { contacts: { id: string; name: string; email: string; source: string }[] };
    expect(listed.contacts).toEqual([expect.objectContaining({ id: row!.id, name: "Jordan Lee", email: "jordan@acme.example", source: "added by AI" })]);
    expect(JSON.parse(text(await client.callTool({ name: "list_contacts", arguments: { tag: "nope" } }))).contacts).toEqual([]);

    expect((await client.callTool({ name: "update_contact", arguments: { id: row!.id, note: "Wants a demo" } })).isError).toBeFalsy();
    expect((await listContacts(getDb(env.DB), page.id))[0]!.note).toBe("Wants a demo");

    const noReach = await client.callTool({ name: "add_contact", arguments: { name: "Nobody" } });
    expect(noReach.isError).toBe(true);
    expect(text(noReach)).toContain("Add an email address or a phone number.");

    expect((await client.callTool({ name: "remove_contact", arguments: { id: row!.id } })).isError).toBeFalsy();
    expect(await listContacts(getDb(env.DB), page.id)).toEqual([]);
  });
});

describe("contacts from AI, sent to Mailchimp", () => {
  afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

  it("sends a contact add_contact makes once, as a contact who doesn't get the newsletter", async () => {
    const fake = fakeMailchimp();
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpm"));
    await addConnection(env, page.id, { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" }, sends: ["contacts"] }, { userId, passkey: false });
    const client = await ownerClient(userId);
    expect((await client.callTool({ name: "add_contact", arguments: { name: "Jordan Lee", email: "jordan@acme.example" } })).isError).toBeFalsy();
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/members")).length).toBe(1);
    expect(fake.members.get("jordan@acme.example")).toEqual({ status: "transactional", tags: ["stomp.to contact"], merge: { FNAME: "Jordan", LNAME: "Lee" } });
  });
});
