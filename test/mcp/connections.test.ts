import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb, newId } from "../../src/worker/db/client";
import { subscribers } from "../../src/worker/db/schema";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import { startBackfill } from "../../src/worker/services/backfill";
import { addConnection, setConnectionFetcher } from "../../src/worker/services/connections";
import * as svc from "../../src/worker/services/pages";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { text } from "./helpers";

afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

async function ownerClient(userId: string) {
  const server = buildOwnerMcpServer(env, userId, ORIGIN);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}

describe("connections for AI apps", () => {
  it("list_connections says who each one gets and how sending everyone so far is going, never the key", async () => {
    fakeMailchimp({ batchPolls: 99 });
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpc"));
    const { connection } = await addConnection(env, page.id, { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" }, sends: ["swaps", "subscribers"], optIn: true }, { userId, passkey: false });
    await getDb(env.DB).insert(subscribers).values({ id: newId(), pageId: page.id, email: "fan@example.com", status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now() - 60_000, confirmedAt: Date.now() - 60_000 });
    await startBackfill(env, page.id, connection.id, { userId, passkey: false }, ORIGIN);

    const result = text(await (await ownerClient(userId)).callTool({ name: "list_connections", arguments: {} }));
    expect(result).not.toContain("abc123");
    expect(JSON.parse(result)).toEqual([
      expect.objectContaining({
        id: connection.id,
        tool: "mailchimp",
        sendsTo: "Mailchimp: Fans",
        sends: ["subscribers", "swaps"],
        optIn: true,
        coversPages: null,
        sendingEveryoneSoFar: { status: "running", done: 0, total: 1 },
      }),
    ]);
  });
});
