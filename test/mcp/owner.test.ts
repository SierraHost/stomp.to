import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import * as svc from "../../src/worker/services/pages";
import { confirmSubscription, sendMessage, subscribe } from "../../src/worker/services/visitors";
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

describe("owner MCP tools", () => {
  // Anthropic's directory asks that tool descriptions hold no instructions about the AI's behaviour or other tools, and that
  // no tool makes images with AI. The guidance lives in the server's instructions instead.
  it("describe only what they do: no other tool's name and no instructions to the AI, in descriptions or parameters", async () => {
    const client = await ownerClient(await makeUser());
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    const texts = (schema: unknown, at: string): [string, string][] => {
      const s = schema as { description?: string; properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[] };
      const own: [string, string][] = s.description ? [[at, s.description]] : [];
      const props = Object.entries(s.properties ?? {}).flatMap(([k, v]) => texts(v, `${at}.${k}`));
      const items = s.items ? texts(s.items, `${at}[]`) : [];
      const any = (s.anyOf ?? []).flatMap((v) => texts(v, at));
      return [...own, ...props, ...items, ...any];
    };
    const directive = /\b(ask (the user|for)|never make up|confirm the price|unless the owner asks|only when the owner|call it again|write the title)\b/i;
    for (const tool of tools) {
      for (const [where, text] of [[tool.name, tool.description ?? ""] as [string, string], ...texts(tool.inputSchema, tool.name)]) {
        for (const other of names.filter((n) => n !== tool.name)) expect(text, `${where} names ${other}`).not.toMatch(new RegExp(`\\b${other}\\b`));
        expect(text, where).not.toMatch(directive);
      }
    }
  });

  it("make no images with AI", async () => {
    const { tools } = await (await ownerClient(await makeUser())).listTools();
    const profile = tools.find((t) => t.name === "update_profile");
    expect(Object.keys((profile?.inputSchema as { properties: object }).properties)).not.toContain("aiPhoto");
    expect(profile?.description).not.toMatch(/with AI/);
  });

  it("carry their title in annotations too, where directories read it", async () => {
    const client = await ownerClient(await makeUser());
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
    }
  });

  it("introduce the server with stomp.to's website and icons", async () => {
    const info = (await ownerClient(await makeUser())).getServerVersion();
    expect(info).toMatchObject({ name: "stomp.to", title: "stomp.to page editor", websiteUrl: ORIGIN });
    expect(info?.icons).toEqual([
      { src: `${ORIGIN}/icon-48.png`, mimeType: "image/png", sizes: ["48x48"] },
      { src: `${ORIGIN}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${ORIGIN}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
      { src: `${ORIGIN}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ]);
  });

  it("never take a page or user id as input", async () => {
    const client = await ownerClient(await makeUser());
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(12);
    for (const tool of tools) {
      const props = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      expect(props).not.toContain("pageId");
      expect(props).not.toContain("userId");
      // claim_handle names a new page; choose_page picks among pages the user already manages (checked below).
      if (tool.name !== "claim_handle" && tool.name !== "choose_page") expect(props).not.toContain("handle");
    }
  });

  it("choose_page only switches to pages the user manages, and editors can't reach admin tools", async () => {
    const { pageMembers } = await import("../../src/worker/db/schema");
    const db = getDb(env.DB);
    const ownerId = await makeUser();
    const stranger = await svc.createPage(db, await makeUser(), uniqueHandle("other"));
    const mine = await svc.createPage(db, ownerId, uniqueHandle("mine"));
    const helperId = await makeUser();
    await db.insert(pageMembers).values({ pageId: mine.id, userId: helperId, role: "editor", addedBy: ownerId, addedAt: Date.now() });
    const client = await ownerClient(helperId);
    const refused = await client.callTool({ name: "choose_page", arguments: { handle: stranger.handle } });
    expect(refused.isError).toBe(true);
    expect(text(await client.callTool({ name: "choose_page", arguments: {} }))).toContain(`@${mine.handle}`);
    expect(text(await client.callTool({ name: "choose_page", arguments: { handle: mine.handle } }))).toContain("as editor");
    expect(text(await client.callTool({ name: "get_my_page", arguments: {} }))).toContain(mine.handle);
    const subs = await client.callTool({ name: "list_subscribers", arguments: {} });
    expect(subs.isError).toBe(true);
    expect(text(subs)).toContain("owner or an admin");
    const seo = await client.callTool({ name: "update_profile", arguments: { seoTitle: "Hi" } });
    expect(seo.isError).toBe(true);
    expect((await client.callTool({ name: "update_profile", arguments: { bio: "From the helper" } })).isError).toBeFalsy();
  });

  it("guides users without a page to claim a handle, then lets them", async () => {
    const client = await ownerClient(await makeUser());
    const before = await client.callTool({ name: "get_my_page", arguments: {} });
    expect(before.isError).toBe(true);
    expect(text(before)).toMatch(/claim_handle/);
    const handle = uniqueHandle("ai");
    const claimed = await client.callTool({ name: "claim_handle", arguments: { handle } });
    expect(claimed.isError).toBeFalsy();
    expect(text(claimed)).toContain(`${ORIGIN}/${handle}`);
  });

  it("claims pages up to PLAN_LIMITS' number for one account", async () => {
    const userId = await makeUser();
    await svc.createPage(getDb(env.DB), userId, uniqueHandle("first"));
    const server = buildOwnerMcpServer({ ...env, PLAN_LIMITS: '{"free":{"pagesOwned":1}}' }, userId, ORIGIN);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(b);
    const claimed = await client.callTool({ name: "claim_handle", arguments: { handle: uniqueHandle("second") } });
    expect(claimed.isError).toBe(true);
    expect(text(claimed)).toBe("An account can own up to 1 page. Agency allows 100 client pages.");
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "claim_handle")?.description).toContain("up to 1 per account");
  });

  it("claims another page for someone who has one, works on it, and switches back", async () => {
    const userId = await makeUser();
    const first = await svc.createPage(getDb(env.DB), userId, uniqueHandle("first"));
    const client = await ownerClient(userId);
    const handle = uniqueHandle("second");
    const claimed = await client.callTool({ name: "claim_handle", arguments: { handle } });
    expect(claimed.isError).toBeFalsy();
    expect(text(claimed)).toContain(`Every tool now works on @${handle}`);
    expect(text(await client.callTool({ name: "get_my_page", arguments: {} }))).toContain(`${ORIGIN}/${handle}`);
    await client.callTool({ name: "update_profile", arguments: { bio: "The second page" } });
    const list = text(await client.callTool({ name: "choose_page", arguments: {} }));
    expect(list).toContain(`  @${first.handle}`);
    expect(list).toContain(`→ @${handle}`);
    expect(text(await client.callTool({ name: "choose_page", arguments: { handle: first.handle } }))).toContain("as owner");
    expect(text(await client.callTool({ name: "get_my_page", arguments: {} }))).toContain(`${ORIGIN}/${first.handle}`);
    expect((await svc.getPageById(getDb(env.DB), first.id)).bio).toBe("");
    expect((await svc.getPageByHandle(getDb(env.DB), handle))!.bio).toBe("The second page");
    // A taken handle is refused and changes nothing.
    const taken = await client.callTool({ name: "claim_handle", arguments: { handle } });
    expect(taken.isError).toBe(true);
    expect(text(await client.callTool({ name: "get_my_page", arguments: {} }))).toContain(`${ORIGIN}/${first.handle}`);
  });

  it("adds and edits an FAQ, and edits a gallery's images", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("faq"));
    const client = await ownerClient(userId);
    const added = await client.callTool({ name: "add_faq", arguments: { title: "FAQ", items: [{ question: "Shipping?", answer: "Worldwide." }] } });
    expect(text(added)).toContain('FAQ "FAQ" with 1 questions: "Shipping?"');
    const faqId = (await svc.getPageById(getDb(env.DB), page.id)).blocks[0]!.id;
    await client.callTool({ name: "update_block", arguments: { id: faqId, faqs: [{ question: "Returns?", answer: "30 days." }, { question: "Shipping?", answer: "Worldwide." }] } });
    const faq = (await svc.getPageById(getDb(env.DB), page.id)).blocks[0]!;
    expect(faq.type === "faq" && faq.items.map((i) => i.q)).toEqual(["Returns?", "Shipping?"]);

    const gid = (await svc.addBlock(getDb(env.DB), page.id, { type: "gallery", title: "" })).blocks[0]!.id;
    const png = new Uint8Array([1, 2, 3]).buffer;
    await svc.addGalleryImage(getDb(env.DB), env.MEDIA, page.id, gid, "image/png", png);
    const g = (await svc.addGalleryImage(getDb(env.DB), env.MEDIA, page.id, gid, "image/png", png)).blocks[0]!;
    if (g.type !== "gallery") throw new Error("not a gallery");
    const listed = text(await client.callTool({ name: "get_my_page", arguments: {} }));
    expect(listed).toContain(`gallery with 2 images: [${g.images[0]!.id}]`);
    const trimmed = await client.callTool({ name: "update_block", arguments: { id: gid, images: [{ id: g.images[1]!.id, alt: "Kiln" }] } });
    expect(text(trimmed)).toContain(`gallery with 1 images: [${g.images[1]!.id}] "Kiln"`);
  });

  it("puts an animation on a link and takes it off", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("anim"));
    const id = (await svc.addBlock(getDb(env.DB), page.id, { type: "link", title: "Merch", url: "https://merch.example/" })).blocks[0]!.id;
    const client = await ownerClient(userId);
    const on = await client.callTool({ name: "update_block", arguments: { id, animation: "wobble" } });
    expect(text(on)).toContain("animation: wobble");
    const off = await client.callTool({ name: "update_block", arguments: { id, animation: null } });
    expect(text(off)).not.toContain("animation:");
    const locked = await client.callTool({ name: "update_block", arguments: { id, code: "vip2026" } });
    expect(text(locked)).toContain("locked with a code");
    const open = await client.callTool({ name: "update_block", arguments: { id, code: null } });
    expect(text(open)).not.toContain("locked with a code");
  });

  it("shows a link with an image as a big card, and takes the image off", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("card"));
    const id = (await svc.addBlock(getDb(env.DB), page.id, { type: "link", title: "Podcast", url: "https://pod.example/" })).blocks[0]!.id;
    const client = await ownerClient(userId);
    const early = await client.callTool({ name: "update_block", arguments: { id, layout: "card" } });
    expect(early.isError).toBe(true);
    expect(text(early)).toContain("Add an image");
    await svc.setBlockImage(getDb(env.DB), env.MEDIA, page.id, id, "image/png", new Uint8Array([1, 2, 3]).buffer);
    const card = await client.callTool({ name: "update_block", arguments: { id, layout: "card" } });
    expect(text(card)).toContain("big card with image");
    const swipe = await client.callTool({ name: "update_block", arguments: { id, layout: "swipe" } });
    expect(text(swipe)).toContain("swipeable card");
    const off = await client.callTool({ name: "update_block", arguments: { id, imageUrl: "" } });
    expect(text(off)).not.toContain("with image");
    const bad = await client.callTool({ name: "update_block", arguments: { id, imageUrl: "http://insecure.example/x.png" } });
    expect(bad.isError).toBe(true);
  });

  it("gives church links a plain title when none is given, and writes gift options into giving links", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("church"));
    const client = await ownerClient(userId);
    const groups = await client.callTool({ name: "add_link", arguments: { url: "grace.churchcenter.com/groups" } });
    expect(groups.isError).toBeFalsy();
    expect(text(groups)).toContain('Added link "Join a group".');

    const give = await client.callTool({ name: "add_link", arguments: { url: "https://pushpay.com/g/gracechurch", giving: { fund: "Missions", amount: 25, recurring: true } } });
    expect(give.isError).toBeFalsy();
    expect(text(give)).toContain('Pushpay giving link (fund "Missions", suggested amount 25, recurring (Monthly))');
    let view = await svc.getPageById(getDb(env.DB), page.id);
    const link = view.blocks[0]!;
    expect(link).toMatchObject({ type: "link", title: "Give", url: "https://pushpay.com/g/gracechurch?fnd=Missions&a=25&r=Monthly" });

    // An owner's own title wins.
    await client.callTool({ name: "add_link", arguments: { title: "Tithes and offerings", url: "https://grace.churchcenter.com/giving" } });
    view = await svc.getPageById(getDb(env.DB), page.id);
    expect(view.blocks[0]).toMatchObject({ title: "Tithes and offerings" });

    // update_block changes only the options it's given.
    await client.callTool({ name: "update_block", arguments: { id: link.id, giving: { amount: null } } });
    view = await svc.getPageById(getDb(env.DB), page.id);
    expect(view.blocks.find((b) => b.id === link.id)).toMatchObject({ url: "https://pushpay.com/g/gracechurch?fnd=Missions&r=Monthly" });

    // Other links still need a title, and can't carry gift options.
    const untitled = await client.callTool({ name: "add_link", arguments: { url: "https://gracechurch.example/" } });
    expect(untitled.isError).toBe(true);
    expect(text(untitled)).toContain("Add a title.");
    const notGiving = await client.callTool({ name: "add_link", arguments: { url: "grace.churchcenter.com/groups", giving: { fund: "x" } } });
    expect(notGiving.isError).toBe(true);
    expect(text(notGiving)).toContain("Gift options only work on");
  });

  it("edits only the token owner's page", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const pageA = await svc.createPage(getDb(env.DB), a, uniqueHandle("a"));
    const pageB = await svc.createPage(getDb(env.DB), b, uniqueHandle("b"));
    const client = await ownerClient(a);
    const res = await client.callTool({ name: "add_link", arguments: { title: "New video", url: "youtube.com/watch?v=dQw4w9WgXcQ" } });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("New video");
    expect((await svc.getPageById(getDb(env.DB), pageA.id)).blocks).toHaveLength(1);
    expect((await svc.getPageById(getDb(env.DB), pageB.id)).blocks).toHaveLength(0);

    const bBlock = (await svc.addBlock(getDb(env.DB), pageB.id, { type: "header", text: "B's" })).blocks[0]!;
    const steal = await client.callTool({ name: "remove_block", arguments: { id: bBlock.id } });
    expect(steal.isError).toBe(true);
    expect((await svc.getPageById(getDb(env.DB), pageB.id)).blocks).toHaveLength(1);
  });

  it("covers the editor: profile, socials, theme, order, stats", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("full"));
    const client = await ownerClient(userId);
    await client.callTool({ name: "update_profile", arguments: { displayName: "Maya", bio: "Pots", showBadge: false } });
    await client.callTool({ name: "add_social", arguments: { url: "tiktok.com/@maya" } });
    await client.callTool({ name: "add_header", arguments: { text: "Shop" } });
    await client.callTool({ name: "add_link", arguments: { title: "Store", url: "https://store.example/", position: "bottom" } });
    await client.callTool({ name: "set_theme", arguments: { preset: "ocean", font: "serif" } });
    let view = await svc.getPageById(getDb(env.DB), page.id);
    expect(view).toMatchObject({ displayName: "Maya", bio: "Pots", showBadge: false });
    expect(view.socials[0]!.platform).toBe("tiktok");
    expect(view.theme).toMatchObject({ preset: "ocean", font: "serif" });
    const ids = view.blocks.map((b) => b.id).reverse();
    await client.callTool({ name: "reorder_blocks", arguments: { ids } });
    view = await svc.getPageById(getDb(env.DB), page.id);
    expect(view.blocks.map((b) => b.id)).toEqual(ids);
    const stats = await client.callTool({ name: "get_stats", arguments: { days: 7 } });
    expect(text(stats)).toContain('"views": 0');
    const bad = await client.callTool({ name: "add_link", arguments: { title: "x", url: "javascript:alert(1)" } });
    expect(bad.isError).toBe(true);
  });

  it("manages visitor features and reads subscribers and messages", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(getDb(env.DB), userId, uniqueHandle("fans"));
    const client = await ownerClient(userId);
    const off = await client.callTool({ name: "update_profile", arguments: { allowMessages: false } });
    expect(text(off)).toContain("Visitors can send messages: no");
    expect(text(off)).toContain("Visitors can subscribe by email: yes");

    const { devLink } = await subscribe(env, { ...page, allowSubscribe: true }, "fan@example.com", "mcp", ORIGIN);
    await confirmSubscription(getDb(env.DB), new URL(devLink!).searchParams.get("t")!);
    await subscribe(env, page, "pending@example.com", "web", ORIGIN);
    const subs = JSON.parse(text(await client.callTool({ name: "list_subscribers", arguments: {} })));
    expect(subs).toMatchObject({ subscribing: "on", confirmed: 1, pending: 1, subscribers: [{ email: "fan@example.com", source: "ai" }] });

    await sendMessage(env, page, { fromName: "Sam", fromEmail: "sam@example.com", message: "Hi" }, "web", ORIGIN);
    const msgs = JSON.parse(text(await client.callTool({ name: "list_messages", arguments: {} })));
    expect(msgs).toMatchObject({ messaging: "off", messages: [{ from: "Sam", email: "sam@example.com", message: "Hi", sentBy: "the web form" }] });

    const stats = JSON.parse(text(await client.callTool({ name: "get_stats", arguments: { days: 7 } })));
    expect(stats).toHaveProperty("weeklySummary", null);
  });
});
