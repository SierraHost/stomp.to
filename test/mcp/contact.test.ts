import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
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

describe("contact cards from AI", () => {
  it("add_contact_card adds the card, get_my_page lists it, update_block edits it", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpc"));
    const client = await ownerClient(userId);
    const added = text(await client.callTool({ name: "add_contact_card", arguments: { name: "Maya Lin", phone: "503 555 0123", email: "maya@example.com" } }));
    expect(added).toContain("Save contact");
    const listed = text(await client.callTool({ name: "get_my_page", arguments: {} }));
    expect(listed).toMatch(/contact card "Maya Lin": \(503\) 555-0123 · maya@example\.com/);
    const id = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact")!.id;
    await client.callTool({ name: "update_block", arguments: { id, jobTitle: "Potter", phone: null } });
    const card = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact");
    expect(card && card.type === "contact" && card.card).toMatchObject({ jobTitle: "Potter", phone: null, email: "maya@example.com" });
    const again = await client.callTool({ name: "add_contact_card", arguments: { email: "x@example.com" } });
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already has a contact card");
  });

  it("add_contact_card and update_block take weekly times; get_my_page lists them", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpt"));
    const client = await ownerClient(userId);
    const times = { timeZone: "America/Chicago", entries: [{ day: 0, start: "09:00" }, { day: 0, start: "11:00" }, { day: 3, start: "19:00", label: "Bible study" }] };
    const added = await client.callTool({ name: "add_contact_card", arguments: { name: "Grace Church", website: "", address: "1 Main St, Austin, TX", times } });
    expect(added.isError).toBeFalsy();
    expect(text(added)).toContain('It shows "Service times" on the page: Sundays 9:00 and 11:00 AM; Wednesdays 7:00 PM (Bible study).');
    expect(text(await client.callTool({ name: "get_my_page", arguments: {} }))).toContain(
      'contact card "Grace Church": 1 Main St, Austin, TX · Service times: Sundays 9:00 and 11:00 AM; Wednesdays 7:00 PM (Bible study) (America/Chicago)',
    );
    const id = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact")!.id;

    const bad = await client.callTool({ name: "update_block", arguments: { id, times: { timeZone: "Central", entries: [{ day: 0, start: "9am" }] } } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('Use 24-hour times, like "09:30" or "18:00".');
    expect(text(bad)).toContain("Use a place-based time zone, like America/New_York.");

    await client.callTool({ name: "update_block", arguments: { id, times: { title: "Mass times", timeZone: "America/Chicago", entries: [{ day: 6, start: "17:00", end: "18:00" }] } } });
    let card = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact");
    expect(card?.type === "contact" && card.card.times).toEqual({ title: "Mass times", timeZone: "America/Chicago", entries: [{ day: 6, start: "17:00", end: "18:00" }] });
    await client.callTool({ name: "update_block", arguments: { id, times: null } });
    card = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact");
    expect(card?.type === "contact" && card.card.times).toBeNull();
  });
});

describe("the Full card look and swap from AI", () => {
  it("add_contact_card leaves swap off and the card in the Button look", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcps"));
    const client = await ownerClient(userId);
    const added = await client.callTool({ name: "add_contact_card", arguments: { name: "Ana Ruiz", email: "ana@acme.example" } });
    expect(added.isError).toBeFalsy();
    const card = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact");
    expect(card).toMatchObject({ type: "contact", layout: "button", swap: false, logoUrl: null });
  });

  it("add_contact_card stores the Full card look; swap left out stays off", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpf"));
    const client = await ownerClient(userId);
    const added = await client.callTool({ name: "add_contact_card", arguments: { name: "Ana Ruiz", email: "ana@acme.example", layout: "card" } });
    expect(added.isError).toBeFalsy();
    expect(text(added)).toContain("shown in full on the page");
    expect(text(added)).toMatch(/contact card "Ana Ruiz": .*Full card/);
    const card = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact");
    expect(card).toMatchObject({ type: "contact", layout: "card", swap: false });
  });

  it("update_block turns swap on and off, switches the look, and sets and removes the logo", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("mcpu"));
    const client = await ownerClient(userId);
    await client.callTool({ name: "add_contact_card", arguments: { email: "ana@acme.example" } });
    const id = (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact")!.id;
    const card = async () => (await svc.getPageById(getDb(env.DB), page.id)).blocks.find((b) => b.type === "contact")!;

    const on = await client.callTool({ name: "update_block", arguments: { id, layout: "card", swap: true } });
    expect(on.isError).toBeFalsy();
    expect(text(on)).toMatch(/Full card.*swap contacts on/);
    expect(await card()).toMatchObject({ layout: "card", swap: true });

    const swipe = await client.callTool({ name: "update_block", arguments: { id, layout: "swipe" } });
    expect(swipe.isError).toBe(true);
    expect(text(swipe)).toContain("A contact card shows as a button or as a full card.");

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(png, { headers: { "content-type": "image/png" } }));
    try {
      const logo = await client.callTool({ name: "update_block", arguments: { id, logoUrl: "https://acme.example/logo.png" } });
      expect(logo.isError).toBeFalsy();
      expect(text(logo)).toContain("with logo");
    } finally {
      vi.restoreAllMocks();
    }
    const withLogo = await card();
    expect(withLogo.type === "contact" && withLogo.logoUrl).toMatch(/^\/media\/thumbs\/.+\.png$/);
    expect(withLogo.type === "contact" && withLogo.photoUrl).toBeNull();

    await client.callTool({ name: "update_block", arguments: { id, logoUrl: "", swap: false, layout: "button" } });
    expect(await card()).toMatchObject({ layout: "button", swap: false, logoUrl: null });
  });
});
