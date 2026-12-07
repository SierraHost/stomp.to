import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { meteredTools } from "../../src/worker/mcp/metering";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import * as svc from "../../src/worker/services/pages";
import { usageToday } from "../../src/worker/services/usage";
import { makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { text } from "./helpers";

async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}

/** One API or AI-app call a day on the free plan (Pro keeps the default 2,000, and the test env sells Pro). */
const oneADay = { ...env, PLAN_LIMITS: '{"free":{"apiCallsPerDay":1}}' };
const SPENT = "This account has used its 1 API and AI-app call for today. They start again at midnight UTC. Pro allows 2,000.";

describe("AI-app calls are counted", () => {
  it("run a tool while there are actions left today, and refuse it without running it after that", async () => {
    let ran = 0;
    const key = `api:user:${await makeUser()}`;
    const server = meteredTools(new McpServer({ name: "test", version: "1.0.0" }), async () => ({ key, limit: 1, plan: "free", scope: "account" }), oneADay);
    server.registerTool("count", { title: "Count", description: "Counts.", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: String(++ran) }] }));
    const client = await connect(server);
    expect(text(await client.callTool({ name: "count", arguments: {} }))).toBe("1");
    // Listing tools isn't an action.
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["count"]);
    const refused = await client.callTool({ name: "count", arguments: {} });
    expect(refused).toMatchObject({ isError: true, content: [{ type: "text", text: SPENT }] });
    expect(ran).toBe(1);
  });

  it("stop the owner's AI app at the day's limit, with a plain message", async () => {
    const userId = await makeUser();
    await svc.createPage(getDb(env.DB), userId, uniqueHandle("meter"));
    const client = await connect(buildOwnerMcpServer(oneADay, userId, ORIGIN));
    const first = await client.callTool({ name: "get_my_page", arguments: {} });
    expect(first.isError).toBeFalsy();
    const second = await client.callTool({ name: "get_my_page", arguments: {} });
    expect(second).toMatchObject({ isError: true, content: [{ type: "text", text: SPENT }] });
    expect(await usageToday(getDb(env.DB), `api:user:${userId}`)).toBe(1);
  });

  it("charge a person with no page yet to their own count, without refusing them", async () => {
    const userId = await makeUser();
    const client = await connect(buildOwnerMcpServer(env, userId, ORIGIN));
    expect((await client.callTool({ name: "choose_page", arguments: {} })).isError).toBeFalsy();
    expect((await client.callTool({ name: "claim_handle", arguments: { handle: uniqueHandle("meter") } })).isError).toBeFalsy();
    expect(await usageToday(getDb(env.DB), `api:user:${userId}`)).toBe(2);
  });
});

describe("an agency's AI apps", () => {
  it("count toward the agency's pool when its staff use them, not toward their own", async () => {
    const { giveAgency } = await import("../fixtures/plans");
    const agency = await makeUser();
    await giveAgency(agency);
    await svc.createPage(getDb(env.DB), agency, uniqueHandle("pool"));
    const staff = await makeUser();
    await env.DB.prepare("INSERT INTO agency_staff (account_id, staff_user_id, added_at) VALUES (?, ?, ?)").bind(agency, staff, Date.now()).run();
    const before = await usageToday(getDb(env.DB), `api:acct:${agency}`);
    const client = await connect(buildOwnerMcpServer(env, staff, ORIGIN));
    expect((await client.callTool({ name: "get_my_page", arguments: {} })).isError).toBeFalsy();
    expect(await usageToday(getDb(env.DB), `api:acct:${agency}`)).toBe(before + 1);
    expect(await usageToday(getDb(env.DB), `api:user:${staff}`)).toBe(0);
  });
});
