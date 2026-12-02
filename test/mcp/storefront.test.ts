import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { addProduct, paidOrder, pdf, shop, type Shop, upload } from "../fixtures/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { call, ORIGIN } from "../helpers";
import { connect, text } from "./helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
});

type Json = Record<string, unknown>;
const profileJson = async (s: Shop) => (await (await call(`/${s.handle}/profile.json`)).json()) as { blocks: Json[]; links: { title: string; url: string }[] };
const llms = async (s: Shop) => (await call(`/${s.handle}/llms.txt`)).text();
const visitor = (s: Shop) => connect(`${ORIGIN}/${s.handle}/mcp`);
const linkOf = (s: Shop, slug: string) => `${ORIGIN}/${s.handle}/p/${slug}`;
const BUY_NOTE = "Open this link to buy. You choose any options, agree to the refund policy and pay on Stripe there. Selling is for US buyers.";

describe("products in what visitors' AI reads", () => {
  it("lists products the page shows, with their price and absolute link, and nothing about files, sales or buyers", async () => {
    const s = await shop();
    const guide = await addProduct(s, { title: "Bread guide", priceCents: 1200, compareAtCents: 1500, description: "Forty loaves, step by step.\n\nThe second paragraph stays on its page." });
    const photo = await call(`/api/page/blocks/${guide.id}/gallery`, { method: "POST", cookie: s.cookie, headers: { "content-type": "image/png" }, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
    expect(photo.status).toBe(200);
    const basket = await addProduct(s, { kind: "physical", title: "Banneton", description: "A cane proofing basket.", priceCents: 3000, shippingCents: 650, quantity: 1 }, []);
    await paidOrder(fake, s, basket, { buyer: { email: "cy@example.com", shipping: { name: "Cy", city: "Portland", state: "OR" } } });
    // What the page doesn't show: a draft (no file yet), a hidden one, one that starts tomorrow, and one removed after it sold.
    await addProduct(s, { title: "Draft guide" }, []);
    const hidden = await addProduct(s, { title: "Hidden guide" });
    expect((await call(`/api/page/blocks/${hidden.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: false } })).status).toBe(200);
    await addProduct(s, { title: "Later guide", startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    const retired = await addProduct(s, { title: "Retired guide" });
    await paidOrder(fake, s, retired, { buyer: { email: "di@example.com" } });
    expect((await call(`/api/page/blocks/${retired.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);

    const json = await profileJson(s);
    const listed = json.blocks.filter((b) => b.type === "product");
    expect(listed).toEqual([
      { type: "product", kind: "physical", title: "Banneton", description: "A cane proofing basket.", price: "$30.00", soldOut: true, shipping: "$6.50", url: linkOf(s, basket.slug) },
      {
        type: "product",
        kind: "download",
        title: "Bread guide",
        description: "Forty loaves, step by step.\n\nThe second paragraph stays on its page.",
        price: "$12.00",
        compareAt: "$15.00",
        image: expect.stringMatching(new RegExp(`^${ORIGIN}/media/gallery/${s.pageId}/`)),
        url: linkOf(s, guide.slug),
      },
    ]);
    expect(json.links).toEqual(expect.arrayContaining([{ title: "Banneton", url: linkOf(s, basket.slug) }, { title: "Bread guide", url: linkOf(s, guide.slug) }]));
    const raw = JSON.stringify(json);
    for (const hiddenFromMachines of ["Draft guide", "Hidden guide", "Later guide", "Retired guide", '"sold"', "quantity", "guide.pdf", "@example.com", "products/"]) expect(raw).not.toContain(hiddenFromMachines);

    const txt = await llms(s);
    expect(txt).toContain(`- [Bread guide](${linkOf(s, guide.slug)}): $12.00 (was $15.00)\n  Forty loaves, step by step.\n`);
    expect(txt).toContain(`- [Banneton](${linkOf(s, basket.slug)}): $30.00, sold out\n  A cane proofing basket.\n`);
    expect(txt).toContain("MCP tool `buy`");
    for (const hiddenFromMachines of ["second paragraph", "Draft guide", "Hidden guide", "Later guide", "Retired guide", "@example.com"]) expect(txt).not.toContain(hiddenFromMachines);

    const profile = JSON.parse(text(await (await visitor(s)).callTool({ name: "get_profile", arguments: {} }))) as { products: Json[] };
    expect(profile.products).toEqual(listed);
  });

  it("keeps a long description to its first 300 characters in llms.txt", async () => {
    const s = await shop();
    await addProduct(s, { title: "Long read", description: `${"Bread ".repeat(80)}\n\nMore.` });
    const line = (await llms(s)).split("\n").find((l) => l.startsWith("  Bread"))!;
    expect(line.length).toBeLessThanOrEqual(2 + 300);
    expect(line.endsWith("…")).toBe(true);
  });

  it("shows no products to machines while the store is off", async () => {
    const s = await shop();
    await addProduct(s, { title: "Bread guide" });
    setStoreEnabledForTests(false);
    expect(JSON.stringify(await profileJson(s))).not.toContain("Bread guide");
    const txt = await llms(s);
    expect(txt).not.toContain("Bread guide");
    expect(txt).not.toContain("`buy`");
    const { tools } = await (await visitor(s)).listTools();
    expect(tools.map((t) => t.name)).not.toContain("buy");
  });
});

describe("the visitor's buy tool", () => {
  it("gives the product's page to open, matched by title, link or slug, and never calls Stripe", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    const before = fake.requests.length;
    const client = await visitor(s);
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "buy")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(client.getInstructions()).toContain("buy");
    const found = { product: "Bread guide", price: "$12.00", url: linkOf(s, p.slug), howToBuy: BUY_NOTE };
    for (const product of ["bread GUIDE", p.slug, linkOf(s, p.slug)]) {
      expect(JSON.parse(text(await client.callTool({ name: "buy", arguments: { product } })))).toEqual(found);
    }
    const unknown = JSON.parse(text(await client.callTool({ name: "buy", arguments: { product: "Rye starter" } }))) as { products: Json[]; note: string };
    expect(unknown.products).toEqual([{ product: "Bread guide", price: "$12.00", url: linkOf(s, p.slug) }]);
    expect(unknown.note).toContain("No product called that");
    expect(fake.requests.length).toBe(before);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE page_id = ?").bind(s.pageId).first<{ n: number }>())!.n).toBe(0);
  });

  it("says when a product is sold out", async () => {
    const s = await shop();
    const p = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650, quantity: 1 }, []);
    await paidOrder(fake, s, p, { buyer: { shipping: { name: "Cy", city: "Portland", state: "OR" } } });
    const out = JSON.parse(text(await (await visitor(s)).callTool({ name: "buy", arguments: { product: "Banneton" } })));
    expect(out).toEqual({ product: "Banneton", price: "$30.00", shipping: "$6.50", soldOut: true, url: linkOf(s, p.slug), howToBuy: "It's sold out right now." });
  });

  it("is only there while the store is on and the page has something it shows for sale", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" }, []);
    const names = async () => (await (await visitor(s)).listTools()).tools.map((t) => t.name);
    expect(await names()).not.toContain("buy");
    await upload(s, p.id, pdf("guide.pdf"));
    expect(await names()).toContain("buy");
    setStoreEnabledForTests(false);
    expect(await names()).not.toContain("buy");
  });
});
