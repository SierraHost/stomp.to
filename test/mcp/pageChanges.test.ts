import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import { NOT_PAGE_CHANGE_TOOLS, PAGE_CHANGE_TOOLS } from "../../src/worker/mcp/pageChanges";
import { setPublicOrigin } from "../../src/worker/origin";
import { createPage } from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { addEndpoint, setWebhookFetcher } from "../../src/worker/services/webhooks";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

beforeEach(() => {
  setPublicOrigin(env, ORIGIN);
  setStoreEnabledForTests(true);
});
afterEach(() => {
  setWebhookFetcher(noWebhookNetwork);
  setStoreEnabledForTests(false);
});

async function ownerApp(email = `${uniqueHandle("ai")}@example.com`) {
  const userId = await makeUser(email);
  const page = await createPage(db(), userId, uniqueHandle("ai"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildOwnerMcpServer(env, userId, ORIGIN).connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return { client, page, userId, email };
}

describe("AI apps' page changes", () => {
  it("every write tool is classed", async () => {
    const { client } = await ownerApp();
    const tools = (await client.listTools()).tools;
    const names = new Set(tools.map((t) => t.name));
    for (const t of tools.filter((x) => x.annotations?.readOnlyHint === false)) {
      expect([PAGE_CHANGE_TOOLS.has(t.name), NOT_PAGE_CHANGE_TOOLS.has(t.name)].filter(Boolean), t.name).toHaveLength(1);
    }
    for (const name of [...PAGE_CHANGE_TOOLS, ...NOT_PAGE_CHANGE_TOOLS]) expect(names.has(name), name).toBe(true);
    for (const t of tools.filter((x) => x.annotations?.readOnlyHint === true)) expect(PAGE_CHANGE_TOOLS.has(t.name), t.name).toBe(false);
  });

  it("an AI app's edit sends page.changed", async () => {
    const { client, page, userId, email } = await ownerApp();
    await addEndpoint(env, { pageId: page.id, userId, role: "owner" }, { url: "https://hooks.example.com/ai", events: ["page.changed", "contact.added"] });
    const title = (await client.listTools()).tools.find((t) => t.name === "add_link")!.title;
    const r = receiver();
    const added = await client.callTool({ name: "add_link", arguments: { title: "Shop", url: "https://shop.example.com/" } });
    expect(added.isError).toBeFalsy();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json).toMatchObject({ event: "page.changed", data: { changes: [{ action: title, by: { id: userId, email }, via: "ai" }] } });

    await client.callTool({ name: "add_contact", arguments: { name: "Pat Kim", email: "pat@example.com" } });
    expect(r.calls.map((c) => c.json.event)).toEqual(["page.changed", "contact.added"]);

    // A tool that fails changed nothing.
    const refused = await client.callTool({ name: "remove_block", arguments: { blockId: "missing" } });
    expect(refused.isError).toBe(true);
    expect(r.calls).toHaveLength(2);
  });
});
