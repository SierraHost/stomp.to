import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageMembers } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import { buildOwnerMcpServer } from "../../src/worker/mcp/owner";
import { LISTING_REFUSED, setContentChecker, type Verdict } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { addProduct, checkout, mailEnv, orderById, paidOrder, pdf, shop, type ProductBlock, type Shop } from "../fixtures/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { call, db, makeUser, ORIGIN } from "../helpers";
import { text } from "./helpers";

/** The owner tools with the store off (STORE_ENABLED "0"); the store adds STORE_TOOLS. */
const TODAY = [
  "add_app", "add_book", "add_contact", "add_contact_card", "add_embed", "add_faq", "add_feed", "add_gallery", "add_header", "add_link", "add_music", "add_posts", "add_shop",
  "add_social", "choose_page", "claim_handle", "get_media_kit", "get_my_page", "get_stats", "import_from_linktree", "list_connections", "list_contacts", "list_messages",
  "list_pages", "list_subscribers", "remove_block", "remove_contact", "remove_social", "reorder_blocks", "set_theme", "start_business_card", "start_church_page", "update_block", "update_contact", "update_media_kit", "update_profile",
];
const STORE_TOOLS = ["add_product", "export_dispute_evidence", "list_sales", "resend_purchase"];

/** The checker test/setup.ts installs (it has no listing check). */
const BASE_CHECKER = {
  text: async (_p: string, t: string): Promise<Verdict> => (t.includes("unsafe-test") ? "unsafe" : t.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_p: string, _t: string, body: ArrayBuffer): Promise<Verdict> => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};

async function client(userId: string, e: Env = env) {
  const server = buildOwnerMcpServer(e, userId, ORIGIN);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "test", version: "1.0.0" });
  await c.connect(b);
  return c;
}

const userIdOf = async (email: string) => (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>())!.id;
const ownerOf = async (s: Shop, e?: Env) => client(await userIdOf(s.email), e);
/** Someone the owner added to the page (editor or admin), with an AI app of their own. */
async function helperOn(s: Shop, role: "editor" | "admin") {
  const id = await makeUser();
  await db().insert(pageMembers).values({ pageId: s.pageId, userId: id, role, addedBy: await userIdOf(s.email), addedAt: Date.now() });
  return client(id);
}
const productRow = async (id: string) => {
  const row = await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(id).first<{ data_json: string }>();
  return row ? (JSON.parse(row.data_json) as Record<string, unknown>) : null;
};
const products = async (s: Shop) => (await svc.getPageById(db(), s.pageId)).blocks.filter((b): b is ProductBlock => b.type === "product");
const call_ = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const res = await c.callTool({ name, arguments: args });
  return { error: res.isError === true, text: text(res) };
};

describe("the owner's AI tools while the store is off", () => {
  // Off whatever STORE_ENABLED says in wrangler.jsonc: this tests the switch, not production's value.
  beforeEach(() => setStoreEnabledForTests(false));
  afterEach(() => setStoreEnabledForTests(null));

  it("are the 36 tools without the store, and none of them mentions selling", async () => {
    const s = await shop();
    const { tools } = await (await ownerOf(s)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TODAY);
    expect(JSON.stringify(tools)).not.toMatch(/stripe|selling|\bsell\b|pay what you want|add_product|list_sales|for products/i);
    const update = tools.find((t) => t.name === "update_block")!;
    expect(Object.keys((update.inputSchema as { properties: object }).properties)).not.toContain("price");
  });
});

describe("the owner's AI tools while the store is on", () => {
  let fake: FakeStripe;
  beforeEach(() => {
    fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
  });
  afterEach(() => {
    setStripeFetch(offlineStripeFetch);
    setStoreEnabledForTests(false);
    setContentChecker(BASE_CHECKER);
    vi.restoreAllMocks();
  });

  it("add exactly four tools, product fields on update_block, and ask to confirm prices", async () => {
    const s = await shop();
    const client = await ownerOf(s);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TODAY, ...STORE_TOOLS].sort());
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const props = Object.keys((tool("update_block").inputSchema as { properties: object }).properties);
    for (const field of ["description", "price", "pwyw", "compareAt", "quantity", "question", "serviceNote", "shipping", "slug", "bump", "images", "addImageUrls"]) expect(props).toContain(field);
    expect(client.getInstructions()).toMatch(/confirm a price with the user before setting or changing it/i);
    expect(tool("add_product").annotations).toMatchObject({ readOnlyHint: false });
    for (const name of ["list_sales", "export_dispute_evidence"]) expect(tool(name).annotations).toMatchObject({ readOnlyHint: true });
    // Nothing connects, replaces or disconnects Stripe, and nothing refunds.
    expect(tools.map((t) => t.name).join(" ")).not.toMatch(/stripe|connect_|refund/i);
  });

  describe("add_product", () => {
    it("takes dollars, adds the product as the editor's Publish does, and says what's still missing", async () => {
      const s = await shop({ seller: false });
      const c = await ownerOf(s);
      const made = await call_(c, "add_product", { kind: "download", title: "Bread guide", description: "Forty loaves, step by step.", price: 12.5 });
      expect(made.error).toBe(false);
      const [p] = await products(s);
      expect(p).toMatchObject({ kind: "download", title: "Bread guide", description: "Forty loaves, step by step.", slug: "bread-guide", priceCents: 1250, ready: false });
      expect(made.text).toContain("$12.50");
      // Its page only answers once it can be bought, so the reply says so instead of giving a link that 404s.
      expect(made.text).toContain(`Once it's ready to sell, its page will be ${ORIGIN}/${s.handle}/p/bread-guide`);
      expect(made.text).not.toContain("Its page:");
      expect((await call(`/${s.handle}/p/bread-guide`)).status).toBe(404);
      expect(made.text).toContain("Connect Stripe to start selling");
      expect(made.text).toContain("Settings → Selling");
      expect(made.text).toContain("Add a file");
      expect(made.text).toContain(`${ORIGIN}/edit/block/${p!.id}`);

      // The same title gets its own link; 0 is free; more than two decimals is refused before anything is added.
      await call_(c, "add_product", { kind: "download", title: "Bread guide", price: 0 });
      expect((await products(s)).map((x) => [x.slug, x.priceCents])).toEqual([
        ["bread-guide-2", null],
        ["bread-guide", 1250],
      ]);
      const fussy = await call_(c, "add_product", { kind: "download", title: "Rye", price: 12.505 });
      expect(fussy).toMatchObject({ error: true, text: expect.stringContaining("Use dollars and cents, like 12.50.") });
      expect(await products(s)).toHaveLength(2);
    });

    it("turns every amount into cents: sale price, pay what you want, shipping", async () => {
      const s = await shop();
      const c = await ownerOf(s);
      await call_(c, "add_product", { kind: "physical", title: "Banneton", price: 30, compareAt: 36.5, shipping: 6.5, quantity: 5, question: "Engraving?" });
      await call_(c, "add_product", { kind: "service", title: "Sourdough call", pwyw: { min: 25, suggested: [40, 60] }, serviceNote: "Book a time: https://cal.example.com/rae" });
      const [call, basket] = await products(s);
      expect(basket).toMatchObject({ kind: "physical", priceCents: 3000, compareAtCents: 3650, shippingCents: 650, quantity: 5, question: "Engraving?", ready: true });
      expect(call).toMatchObject({ kind: "service", priceCents: null, pwyw: { minCents: 2500, suggestedCents: [4000, 6000] }, serviceNote: "Book a time: https://cal.example.com/rae", ready: true });
    });

    it("gives a tip jar the editor's defaults, and a ready product its page", async () => {
      const s = await shop();
      const made = await call_(await ownerOf(s), "add_product", { kind: "tip" });
      expect(made.error).toBe(false);
      const [tip] = await products(s);
      expect(tip).toMatchObject({ kind: "tip", title: "Buy me a coffee", pwyw: { minCents: 100, suggestedCents: [300, 500, 1000] }, price: "Pay what you want, from $1.00", ready: true });
      expect(made.text).toContain("Pay what you want, from $1.00");
      expect(made.text).toContain(`Its page: ${ORIGIN}/${s.handle}/p/buy-me-a-coffee`);
      expect(made.text).toContain("On sale now");
      expect((await call(`/${s.handle}/p/buy-me-a-coffee`)).status).toBe(200);
    });

    it("ignores a price on a tip jar: tips are pay what you want, so the defaults apply unless pwyw is given", async () => {
      const s = await shop();
      const c = await ownerOf(s);
      for (const price of [0, 5]) expect((await call_(c, "add_product", { kind: "tip", title: `Tip ${price}`, price })).error).toBe(false);
      expect((await call_(c, "add_product", { kind: "tip", title: "Tip own", price: 5, pwyw: { min: 2, suggested: [4] } })).error).toBe(false);
      const [own, five, zero] = await products(s);
      for (const t of [zero, five]) expect(t).toMatchObject({ priceCents: null, pwyw: { minCents: 100, suggestedCents: [300, 500, 1000] } });
      expect(own).toMatchObject({ priceCents: null, pwyw: { minCents: 200, suggestedCents: [400] } });
      const { tools } = await c.listTools();
      expect(tools.find((t) => t.name === "add_product")!.inputSchema).toMatchObject({ properties: { price: { description: expect.stringMatching(/tip jars use pwyw/i) } } });
    });

    it("refuses what Stripe doesn't allow, with the plain reason", async () => {
      setContentChecker({ ...BASE_CHECKER, listing: async (_p, t) => (t.includes("signals") ? "unsafe" : "safe") });
      const s = await shop();
      const refused = await call_(await ownerOf(s), "add_product", { kind: "download", title: "Daily trading signals", price: 20 });
      expect(refused).toEqual({ error: true, text: LISTING_REFUSED });
      expect(await products(s)).toHaveLength(0);
    });

    it("adds photos from https links, checked like any photo", async () => {
      const png = (head: string) => new Response(new TextEncoder().encode(`${head}png`), { headers: { "content-type": "image/png" } });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => png(String(input).includes("bad") ? "UNSAFE" : "\x89PNG"));
      const s = await shop();
      const made = await call_(await ownerOf(s), "add_product", { kind: "physical", title: "Mug", price: 18, shipping: 0, imageUrls: ["https://img.example/one.png", "https://img.example/bad.png"] });
      expect(made.error).toBe(false);
      const [mug] = await products(s);
      expect(mug!.images).toHaveLength(1);
      expect(made.text).toContain("1 photo wasn't added");
      const http = await call_(await ownerOf(s), "add_product", { kind: "physical", title: "Plate", price: 18, shipping: 0, imageUrls: ["http://img.example/one.png"] });
      expect(http).toMatchObject({ error: true, text: "Use an https:// link to the image." });
      expect(await products(s)).toHaveLength(1);
    });
  });

  describe("roles", () => {
    it("refuses editors the store tools and selling fields; they still edit a product's words", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      const editor = await helperOn(s, "editor");
      const NOT_EDITORS = "Only the page's owner or an admin can do that; you're an editor on this page.";
      for (const [name, args] of [
        ["add_product", { kind: "download", title: "Mine" }],
        ["list_sales", {}],
        ["resend_purchase", { orderId: "anything" }],
        ["export_dispute_evidence", { orderId: "anything" }],
      ] as const) {
        expect(await call_(editor, name, args)).toEqual({ error: true, text: NOT_EDITORS });
      }
      expect(await call_(editor, "update_block", { id: p.id, price: 5 })).toEqual({ error: true, text: "Only the page's owner or an admin can change a product's price, files and selling details." });
      expect(await call_(editor, "remove_block", { id: p.id })).toEqual({ error: true, text: "Only the page's owner or an admin can remove products." });
      expect((await call_(editor, "update_block", { id: p.id, title: "Bread guide, second edition", description: "Now with rye." })).error).toBe(false);
      expect(await productRow(p.id)).toMatchObject({ title: "Bread guide, second edition", description: "Now with rye.", priceCents: 1200 });
    });

    it("lets admins do what owners do with products and sales", async () => {
      const s = await shop();
      const admin = await helperOn(s, "admin");
      expect((await call_(admin, "add_product", { kind: "download", title: "Admin's guide", price: 9 })).error).toBe(false);
      expect((await call_(admin, "list_sales")).error).toBe(false);
    });
  });

  describe("update_block on a product", () => {
    it("changes the price and selling details in dollars", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      const other = await addProduct(s, { title: "Starter" });
      const c = await ownerOf(s);
      expect((await call_(c, "update_block", { id: p.id, price: 15, compareAt: 20, quantity: 50, bump: other.id, slug: "bread" })).error).toBe(false);
      expect(await productRow(p.id)).toMatchObject({ priceCents: 1500, compareAtCents: 2000, quantity: 50, bumpBlockId: other.id, slug: "bread" });
      await call_(c, "update_block", { id: p.id, pwyw: { min: 5, suggested: [8] }, compareAt: null, bump: null, quantity: null });
      const now = await productRow(p.id);
      expect(now).toMatchObject({ pwyw: { minCents: 500, suggestedCents: [800] } });
      expect(now).not.toHaveProperty("priceCents");
      expect(now).not.toHaveProperty("bumpBlockId");
      await call_(c, "update_block", { id: p.id, price: 0 });
      expect(await productRow(p.id)).not.toHaveProperty("pwyw");
      expect(await productRow(p.id)).not.toHaveProperty("priceCents");
      expect(await call_(c, "update_block", { id: p.id, shipping: 5 })).toEqual({ error: true, text: "Only physical products have shipping." });
      expect(await call_(c, "update_block", { id: p.id, price: 0.25 })).toEqual({ error: true, text: "price: Paid prices start at $0.50." });
    });

    it("lists a product's photos with their ids, so one can be dropped and the rest kept in order", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      for (const alt of ["Loaf", "Crumb", "Crust"]) {
        const res = await call(`/api/page/blocks/${p.id}/gallery?alt=${alt}`, { method: "POST", cookie: s.cookie, headers: { "content-type": "image/png" }, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
        expect(res.status).toBe(200);
      }
      const [loaf, crumb, crust] = (await products(s))[0]!.images;
      const c = await ownerOf(s);
      const listed = (await call_(c, "get_my_page")).text;
      expect(listed).toContain(`with 3 images: [${loaf!.id}] "Loaf" · [${crumb!.id}] "Crumb" · [${crust!.id}] "Crust"`);
      const kept = await call_(c, "update_block", { id: p.id, images: [{ id: crust!.id, alt: "Crust" }, { id: loaf!.id, alt: "The loaf" }] });
      expect(kept.error).toBe(false);
      expect(kept.text).toContain(`with 2 images: [${crust!.id}] "Crust" · [${loaf!.id}] "The loaf"`);
      expect((await products(s))[0]!.images.map((i) => [i.id, i.alt])).toEqual([
        [crust!.id, "Crust"],
        [loaf!.id, "The loaf"],
      ]);
    });

    it("answers a clash with another change to the product with the service's words", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      // Someone else changes the product just before each of the edit's two writes (not its reads of the page), as in
      // services/products.test.ts.
      let left = 2;
      const writes = (statements: D1PreparedStatement[]) => /^update "blocks"/.test((statements[0] as unknown as { statement: string }).statement);
      const DB = new Proxy(env.DB, {
        get: (t, k) =>
          k === "batch"
            ? async (statements: D1PreparedStatement[]) => {
                if (writes(statements) && left-- > 0) await t.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.question', ?) WHERE id = ?").bind(`Changed ${left}`, p.id).run();
                return t.batch(statements);
              }
            : typeof Reflect.get(t, k) === "function"
              ? Reflect.get(t, k).bind(t)
              : Reflect.get(t, k),
      });
      const c = await ownerOf(s, { ...env, DB });
      expect(await call_(c, "update_block", { id: p.id, price: 15 })).toEqual({ error: true, text: "This product just changed. Try again." });
      expect(await productRow(p.id)).toMatchObject({ priceCents: 1200 });
    });
  });

  describe("remove_block on a product", () => {
    it("says what the service did: deleted, hidden for buyers (in words that fit what they bought), or hidden for a checkout", async () => {
      const s = await shop();
      const unsold = await addProduct(s, { title: "Unsold" });
      const guide = await addProduct(s, { title: "Bought guide" });
      const basket = await addProduct(s, { kind: "physical", title: "Bought basket", priceCents: 3000, shippingCents: 650 }, []);
      const pending = await addProduct(s, { title: "In a checkout" });
      await paidOrder(fake, s, guide);
      await paidOrder(fake, s, basket, { buyer: { shipping: { name: "Cy", city: "Portland", state: "OR" } } });
      await checkout(s, pending); // Stripe's page is open; nobody has paid.
      const c = await ownerOf(s);
      const reply = async (id: string) => (await call_(c, "remove_block", { id })).text.split("\n")[0];
      expect(await reply(unsold.id)).toBe("Removed.");
      expect(await productRow(unsold.id)).toBeNull();
      expect(await reply(guide.id)).toBe("Hidden. Buyers keep their downloads.");
      expect(await reply(basket.id)).toBe("Hidden. Past buyers' orders are kept.");
      expect(await reply(pending.id)).toBe("Hidden. Someone started checking out but hasn't paid, so it's kept for their order.");
      for (const p of [guide, basket, pending]) expect(await productRow(p.id)).toMatchObject({ retired: true });
      expect(await products(s)).toHaveLength(0);
      // Other blocks still just go.
      const link = (await svc.addBlock(db(), s.pageId, { type: "header", text: "Old" })).blocks[0]!;
      expect(await reply(link.id)).toBe("Block removed.");
    });
  });

  describe("list_sales", () => {
    it("gives the owner the 30-day totals and every order in the editor's words, a page at a time, never a download secret", async () => {
      const s = await shop();
      const guide = await addProduct(s, { title: "Bread guide" }, [pdf("guide.pdf")]);
      const basket = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
      const a = await paidOrder(fake, s, guide, { buyer: { email: "ann@example.com" } });
      const b = await paidOrder(fake, s, guide, { buyer: { email: "bo@example.com" } });
      const shipped = await paidOrder(fake, s, basket, { buyer: { email: "cy@example.com", shipping: { name: "Cy", city: "Portland", state: "OR" } } });
      const waiting = await paidOrder(fake, s, basket, { buyer: { email: "di@example.com", shipping: { name: "Di", city: "Austin", state: "TX" } } });
      await env.DB.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").bind(a.order.id).run();
      await env.DB.prepare("UPDATE orders SET status = 'disputed' WHERE id = ?").bind(b.order.id).run();
      await env.DB.prepare("UPDATE orders SET shipped_at = ? WHERE id = ?").bind(Date.now(), shipped.order.id).run();
      // Newest first, whatever the clock did between the orders.
      for (const [i, o] of [a, b, shipped, waiting].entries()) await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(Date.now() - (4 - i) * 60_000, o.order.id).run();

      const c = await ownerOf(s);
      const first = await call_(c, "list_sales", { limit: 3 });
      expect(first.error).toBe(false);
      // Paid in the last 30 days: the two baskets, $36.50 each, 4% of $30 each to stomp.to.
      expect(first.text).toContain("2 sales");
      expect(first.text).toContain("Gross $73.00");
      expect(first.text).toContain("stomp.to fee $2.40");
      expect(first.text).toContain("You keep $70.60");
      expect(first.text).toContain("Stripe's processing fees come out in Stripe.");
      const line = (id: string, t: string) => t.split("\n").find((l) => l.includes(id)) ?? "";
      expect(line(waiting.order.id, first.text)).toMatch(/^- \d{4}-\d\d-\d\d · .*Banneton · \$36\.50 · Paid, To ship · di@example\.com · ships to TX, not shipped yet$/);
      expect(line(shipped.order.id, first.text)).toMatch(/Banneton · \$36\.50 · Paid · cy@example\.com · ships to OR, shipped \d{4}-\d\d-\d\d$/);
      expect(line(b.order.id, first.text)).toMatch(/Bread guide · \$12\.00 · Under review · bo@example\.com$/);
      expect(first.text).not.toContain(a.order.id);
      const cursor = /cursor "([^"]+)"/.exec(first.text)?.[1];
      expect(cursor).toBeTruthy();

      const rest = await call_(c, "list_sales", { limit: 3, cursor });
      expect(line(a.order.id, rest.text)).toMatch(/Bread guide · \$12\.00 · Refunded · ann@example\.com$/);
      expect(rest.text).not.toContain(waiting.order.id);
      expect(rest.text).not.toMatch(/cursor/);

      for (const t of [first.text, rest.text]) {
        for (const o of [a, b, shipped, waiting]) expect(t).not.toContain(o.order.token);
        expect(t).not.toContain("/d/");
      }
    });

    it("says so when there are no sales yet", async () => {
      const s = await shop();
      expect(await call_(await ownerOf(s), "list_sales")).toMatchObject({ error: false, text: expect.stringContaining("No sales yet.") });
    });
  });

  describe("resend_purchase and export_dispute_evidence", () => {
    it("send the buyer's email again, as the editor's Resend does", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      const { order } = await paidOrder(fake, s, p, { buyer: { email: "ann@example.com" } });
      const { env: e, sent } = mailEnv();
      const res = await call_(await ownerOf(s, e), "resend_purchase", { orderId: order.id });
      expect(res).toEqual({ error: false, text: "Sent the purchase email again to ann@example.com (Bread guide)." });
      const mails = (sent as unknown as { to: string; subject: string; text: string }[]).filter((m) => m.to === "ann@example.com");
      expect(mails).toHaveLength(1);
      expect(mails[0]!.subject).toBe("Your purchase from Rae Bakes");
      expect(mails[0]!.text).toContain(`/d/${order.token}/`);
      // Its link went to the buyer by email, never back to the AI.
      expect(res.text).not.toContain(order.token);
      expect(await call_(await ownerOf(s, e), "resend_purchase", { orderId: "nope" })).toEqual({ error: true, text: "Order not found." });
    });

    it("give the same dispute evidence as the editor's download, to paste into Stripe", async () => {
      const s = await shop();
      const p = await addProduct(s, { title: "Bread guide" });
      const { order } = await paidOrder(fake, s, p, { buyer: { email: "ann@example.com" } });
      const res = await call_(await ownerOf(s), "export_dispute_evidence", { orderId: order.id });
      expect(res.error).toBe(false);
      const [head, ...body] = res.text.split("\n");
      expect(head).toBe("Paste this into the dispute's evidence in Stripe: https://dashboard.stripe.com/payments");
      const fromApi = await (await call(`/api/page/store/orders/${order.id}/evidence`, { cookie: s.cookie })).json();
      expect(JSON.parse(body.join("\n"))).toEqual(fromApi);
      expect(res.text).not.toContain(order.token);
      expect(res.text).not.toContain(order.checkout_session_id);
      expect(res.text).not.toContain("products/");
      expect((await orderById(order.id))!.status).toBe("paid");
    });
  });

  it("never touches another page's sales", async () => {
    const mine = await shop();
    const theirs = await shop();
    const p = await addProduct(theirs, { title: "Their guide" });
    const { order } = await paidOrder(fake, theirs, p);
    const c = await ownerOf(mine);
    expect(await call_(c, "export_dispute_evidence", { orderId: order.id })).toEqual({ error: true, text: "Order not found." });
    expect((await call_(c, "list_sales")).text).not.toContain(order.id);
  });
});

