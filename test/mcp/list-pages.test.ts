import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb, newId } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import * as svc from "../../src/worker/services/pages";
import { usageToday } from "../../src/worker/services/usage";
import { giveAgency, givePro } from "../fixtures/plans";
import { makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { text } from "./helpers";

async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}
const db = () => getDb(env.DB);
const member = (pageId: string, userId: string, role: "admin" | "editor") =>
  env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)").bind(pageId, userId, role, userId, Date.now()).run();
const today = () => new Date().toISOString().slice(0, 10);

describe("list_pages", () => {
  it("lists each page the person runs on a line, with its numbers, and marks the one tools work on", async () => {
    const email = `${uniqueHandle("lp")}@example.com`;
    const userId = await makeUser(email);
    const own = await svc.createPage(db(), userId, uniqueHandle("own"));
    const agencyEmail = `${uniqueHandle("ag")}@example.com`;
    const agency = await makeUser(agencyEmail);
    await giveAgency(agency);
    const client = await svc.createPage(db(), agency, uniqueHandle("cl"));
    await member(client.id, userId, "editor");
    await env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, '', '', 120, 30)").bind(own.id, today()).run();
    await env.DB.prepare("INSERT INTO subscribers (id, page_id, email, status, token_hash, via, created_at) VALUES (?, ?, 'fan@example.com', 'confirmed', ?, 'web', ?)").bind(newId(), client.id, newId(), Date.now()).run();
    await env.DB.prepare("INSERT INTO page_activity (id, page_id, user_id, action, at) VALUES (?, ?, ?, 'edited a block', ?)").bind(newId(), own.id, userId, Date.now()).run();

    const ai = await connect(buildOwnerMcpServer(env, userId, ORIGIN));
    const lines = text(await ai.callTool({ name: "list_pages", arguments: {} })).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `→ @${own.handle} (${own.handle}) · owner ${email} · Owner · Free · 7 days: 120 views, 30 clicks · 30 days: 120 views, 30 clicks · 0 subscribers · last change ${today()} by ${email}: edited a block`,
    );
    // An editor sees no subscriber count.
    expect(lines[1]).toBe(`  @${client.handle} (${client.handle}) · owner ${agencyEmail} · Editor · Agency · 7 days: 0 views, 0 clicks · 30 days: 0 views, 0 clicks · no changes logged lately`);
  });

  it("shows no numbers on a page that requires a passkey the app was approved without", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("pk"));
    await env.DB.prepare("INSERT INTO page_security (page_id, require_passkey, changed_by, changed_at) VALUES (?, 1, ?, ?)").bind(page.id, userId, Date.now()).run();
    const ai = await connect(buildOwnerMcpServer(env, userId, ORIGIN));
    const out = text(await ai.callTool({ name: "list_pages", arguments: {} }));
    expect(out).toBe(`→ @${page.handle} (${page.handle}) · owner ${(await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>())!.email} · Owner · Free · requires a passkey`);
  });

  it("counts toward the person's own actions, even while a Pro page is the one tools work on", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("pro"));
    await givePro(page.id);
    const ai = await connect(buildOwnerMcpServer(env, userId, ORIGIN));
    expect((await ai.callTool({ name: "list_pages", arguments: {} })).isError).toBeFalsy();
    expect(await usageToday(db(), `api:user:${userId}`)).toBe(1);
    expect(await usageToday(db(), `api:page:${page.id}`)).toBe(0);
    expect((await ai.callTool({ name: "get_my_page", arguments: {} })).isError).toBeFalsy();
    expect(await usageToday(db(), `api:page:${page.id}`)).toBe(1);
  });

  it("is in the tool list with its title, read-only", async () => {
    const ai = await connect(buildOwnerMcpServer(env, await makeUser(), ORIGIN));
    const tool = (await ai.listTools()).tools.find((t) => t.name === "list_pages")!;
    expect(tool).toMatchObject({ title: "List my pages", annotations: { title: "List my pages", readOnlyHint: true } });
    const claim = (await ai.listTools()).tools.find((t) => t.name === "claim_handle")!;
    expect(claim.description).toContain("up to 25 per account, or 100 client pages with Agency");
  });
});
