import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import * as svc from "../../src/worker/services/pages";
import { SHOP } from "../fixtures/shop";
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

describe("shop products from AI", () => {
  it("add_shop adds picked products, get_my_page lists them, update_block changes the picks", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcps"));
    const client = await ownerClient(userId);
    const added = text(await client.callTool({ name: "add_shop", arguments: { url: "shop.example.com", products: [`${SHOP}/products/mug-2`, "mug-1"] } }));
    expect(added).toContain("2 products from Example Shop");
    const listed = text(await client.callTool({ name: "get_my_page", arguments: {} }));
    expect(listed).toMatch(/shop "Example Shop" \(https:\/\/shop\.example\.com\): Sale mug \$105\.00 · Mug 1 \$11\.00/);
    const id = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "shop")!.id;
    await client.callTool({ name: "update_block", arguments: { id, shopProducts: ["mug-8"] } });
    const shop = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "shop");
    expect(shop && shop.type === "shop" && shop.items.map((i) => i.title)).toEqual(["Mug 8"]);
  });
});
