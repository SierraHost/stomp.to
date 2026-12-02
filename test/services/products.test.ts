import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlockInput, blockInputSchema, blockPatchSchema, type BlockInputRequest, type BlockPatchRequest } from "../../src/shared/schema";
import { newId } from "../../src/worker/db/client";
import { ServiceError } from "../../src/worker/errors";
import { LISTING_REFUSED, listingVerdict, setContentChecker, TEXT_REFUSED, workersAiChecker, type Verdict } from "../../src/worker/services/guard";
import type { Role } from "../../src/worker/services/members";
import * as svc from "../../src/worker/services/pages";
import { addProductFile, productReady, removeProductFile } from "../../src/worker/services/products";
import { pageSummary } from "../../src/worker/mcp/owner";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { CAPS, today } from "../../src/worker/services/usage";
import { getDb } from "../../src/worker/db/client";
import { db, makeUser, uniqueHandle } from "../helpers";

/** The checker test/setup.ts installs: it has no listing check, like every checker written before products. */
const BASE_CHECKER = {
  text: async (_p: string, text: string): Promise<Verdict> => (text.includes("unsafe-test") ? "unsafe" : text.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_p: string, _t: string, body: ArrayBuffer): Promise<Verdict> => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};

beforeEach(() => setStoreEnabledForTests(true));
afterEach(() => {
  setStoreEnabledForTests(false);
  setContentChecker(BASE_CHECKER);
});

type ProductBlock = Extract<svc.BlockView, { type: "product" }>;

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("prod"));
const input = (over: Partial<Record<string, unknown>> = {}) =>
  blockInputSchema.parse({ type: "product", kind: "download", title: "Sourdough guide", priceCents: 1200, ...over } as BlockInputRequest) as Extract<BlockInput, { type: "product" }>;
const patch = (p: Record<string, unknown>) => blockPatchSchema.parse(p as BlockPatchRequest);
const add = (pageId: string, over: Partial<Record<string, unknown>> = {}, role: Role = "owner") => svc.addBlock(db(), pageId, input(over), "bottom", env.MEDIA, role);
const products = (page: svc.PageView) => page.blocks.filter((b): b is ProductBlock => b.type === "product");
const last = (page: svc.PageView) => products(page).at(-1)!;
const update = (pageId: string, id: string, p: Record<string, unknown>, role: Role = "owner") => svc.updateBlock(db(), pageId, id, patch(p), env.MEDIA, role);
const remove = (pageId: string, id: string, role: Role = "owner") => svc.removeBlock(db(), pageId, id, env.MEDIA, { role, files: env.FILES });
const file = (text: string) => new Response(text).body!;
const upload = (pageId: string, blockId: string, name = "guide.pdf", text = "%PDF-1.7 guide", over: Partial<Parameters<typeof addProductFile>[1]> = {}) =>
  addProductFile(env, { pageId, role: "owner", blockId, name, type: "application/pdf", size: new TextEncoder().encode(text).byteLength, body: file(text), ...over });

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return { code: e.code, message: e.message };
    if (e instanceof Error && e.name === "ZodError") return { code: "zod", message: e.message };
    throw e;
  }
  return { code: "no error", message: "" };
};
const code = async (p: Promise<unknown>) => (await failure(p)).code;
const parses = (over: Record<string, unknown>) => blockInputSchema.safeParse({ type: "product", kind: "download", title: "Guide", ...over }).success;

/** An order for blockId; bump is the product the buyer also took as the order bump. */
async function order(pageId: string | null, blockId: string, status = "paid", bump: string | null = null) {
  const id = newId();
  await env.DB.prepare(
    "INSERT INTO orders (id, page_id, block_id, bump_block_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, ?, ?, ?, 'acct_1', '{}', 'b@example.com', 500, ?, ?, ?, ?)",
  )
    .bind(id, pageId, blockId, bump, status, `cs_${id}`, `tok_${id}`, Date.now())
    .run();
  return id;
}
const seller = (pageId: string, canSell = true) =>
  env.DB.prepare("INSERT OR REPLACE INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, ?, 1, ?)").bind(pageId, `acct_${pageId}`, canSell ? 1 : 0, Date.now()).run();
const row = (id: string) => env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(id).first<{ data_json: string }>();
const keysIn = async (prefix: string) => (await env.FILES.list({ prefix })).objects.map((o) => o.key);
const PNG = (head = "hello!") => new TextEncoder().encode(`${head}\x89PNG`).buffer as ArrayBuffer;

describe("adding a product", () => {
  it("stores a download with its price and a link made from its title; it isn't ready until it has a file", async () => {
    const page = await freshPage();
    const p = last(await add(page.id, { description: "Everything I know about bread." }));
    expect(p).toMatchObject({
      type: "product",
      kind: "download",
      title: "Sourdough guide",
      description: "Everything I know about bread.",
      slug: "sourdough-guide",
      currency: "usd",
      priceCents: 1200,
      price: "$12.00",
      pwyw: null,
      compareAt: null,
      images: [],
      files: [],
      quantity: null,
      sold: 0,
      soldOut: false,
      bumpBlockId: null,
      question: null,
      serviceNote: null,
      ready: false,
    });
  });

  it("makes each product's link unique on the page, and refuses a link another product already uses", async () => {
    const page = await freshPage();
    await add(page.id);
    expect(last(await add(page.id)).slug).toBe("sourdough-guide-2");
    expect(last(await add(page.id, { title: "Café Crème: the zine!" })).slug).toBe("cafe-creme-the-zine");
    expect(last(await add(page.id, { title: "!!!" })).slug).toBe("product");
    expect(last(await add(page.id, { title: "x".repeat(100) })).slug).toHaveLength(60);
    expect(last(await add(page.id, { slug: "Bread-101" })).slug).toBe("bread-101");
    expect(await failure(add(page.id, { slug: "bread-101" }))).toEqual({ code: "invalid_input", message: "Another product on your page already uses that link." });
    // Another page's products don't matter.
    expect(last(await add((await freshPage()).id, { slug: "bread-101" })).slug).toBe("bread-101");
    expect(parses({ slug: "has space" })).toBe(false);
    expect(parses({ slug: "x".repeat(61) })).toBe(false);
    expect(parses({ slug: "-dash-" })).toBe(false);
  });

  it("refuses an edited link another product already uses, and keeps its own", async () => {
    const page = await freshPage();
    await add(page.id, { slug: "bread" });
    const id = last(await add(page.id, { slug: "loaf" })).id;
    expect(await failure(update(page.id, id, { slug: "bread" }))).toEqual({ code: "invalid_input", message: "Another product on your page already uses that link." });
    expect(last(await update(page.id, id, { slug: "loaf", title: "Loaf" })).slug).toBe("loaf");
  });

  it("is refused while selling is off, and for editors or callers that don't say who they are", async () => {
    const page = await freshPage();
    setStoreEnabledForTests(false);
    expect(await failure(add(page.id))).toEqual({ code: "invalid_input", message: "Selling isn't available yet." });
    setStoreEnabledForTests(true);
    expect(await code(add(page.id, {}, "editor"))).toBe("unauthorized");
    // (Passing undefined to add() would pick its default, the owner.)
    expect(await code(svc.addBlock(db(), page.id, input(), "bottom", env.MEDIA))).toBe("unauthorized");
    expect(products(await add(page.id, {}, "admin"))).toHaveLength(1);
  });
});

describe("prices", () => {
  it("takes paid amounts from 50 cents to $9,999.99 in whole cents, or free", async () => {
    expect(parses({ priceCents: 49 })).toBe(false);
    expect(parses({ priceCents: 1_000_000 })).toBe(false);
    expect(parses({ priceCents: 12.5 })).toBe(false);
    expect(parses({ priceCents: 50 })).toBe(true);
    expect(parses({ priceCents: 999_999 })).toBe(true);
    const page = await freshPage();
    const free = last(await add(page.id, { priceCents: null }));
    expect(free).toMatchObject({ priceCents: null, price: "Free" });
    expect(last(await add(page.id, { priceCents: undefined })).price).toBe("Free");
  });

  it("shows a sale price struck through only when it's more than the price", async () => {
    const page = await freshPage();
    expect(last(await add(page.id, { compareAtCents: 2000 }))).toMatchObject({ compareAtCents: 2000, compareAt: "$20.00" });
    expect(await failure(add(page.id, { compareAtCents: 1200 }))).toEqual({ code: "invalid_input", message: "The price before the sale has to be more than the price." });
    // A free product can show what it usually costs.
    expect(last(await add(page.id, { priceCents: null, compareAtCents: 900 })).compareAt).toBe("$9.00");
    expect(parses({ compareAtCents: 10 })).toBe(false);
  });

  it("takes pay what you want with a minimum and up to 3 suggested amounts, never with a fixed or sale price", async () => {
    const page = await freshPage();
    const p = last(await add(page.id, { priceCents: undefined, pwyw: { minCents: 500, suggestedCents: [500, 1000, 2500] } }));
    expect(p).toMatchObject({ priceCents: null, pwyw: { minCents: 500, suggestedCents: [500, 1000, 2500] }, price: "Pay what you want, from $5.00", suggested: ["$5.00", "$10.00", "$25.00"] });
    expect(parses({ pwyw: { minCents: 500, suggestedCents: [500, 600, 700, 800] } })).toBe(false);
    expect(parses({ pwyw: { minCents: 10 } })).toBe(false);
    expect(await failure(add(page.id, { pwyw: { minCents: 500 } }))).toEqual({ code: "invalid_input", message: "Pick a price or pay what you want, not both." });
    expect(await code(add(page.id, { priceCents: undefined, pwyw: { minCents: 500, suggestedCents: [300] } }))).toBe("invalid_input");
    expect(await code(add(page.id, { priceCents: undefined, pwyw: { minCents: 500 }, compareAtCents: 2000 }))).toBe("invalid_input");
  });

  it("switches between a price, pay what you want and free when edited", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    expect(last(await update(page.id, id, { pwyw: { minCents: 300 } }))).toMatchObject({ priceCents: null, pwyw: { minCents: 300, suggestedCents: [] } });
    expect(last(await update(page.id, id, { priceCents: 800 }))).toMatchObject({ priceCents: 800, pwyw: null, price: "$8.00" });
    expect(last(await update(page.id, id, { priceCents: null }))).toMatchObject({ priceCents: null, pwyw: null, price: "Free" });
    expect(await code(update(page.id, id, { priceCents: 800, pwyw: { minCents: 300 } }))).toBe("invalid_input");
  });

  it("checks the whole product again after an edit", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: 1000, compareAtCents: 1500 })).id;
    expect(await failure(update(page.id, id, { priceCents: 1600 }))).toEqual({ code: "invalid_input", message: "The price before the sale has to be more than the price." });
    const mug = last(await add(page.id, { kind: "physical", title: "Mug", shippingCents: 500 })).id;
    expect(await failure(update(page.id, mug, { kind: "download" }))).toEqual({ code: "invalid_input", message: "Only physical products have shipping." });
    expect(last(await update(page.id, mug, { kind: "download", shippingCents: null }))).toMatchObject({ kind: "download", shippingCents: null, shipping: null });
    expect(products(await svc.getPageById(db(), page.id)).find((p) => p.id === id)).toMatchObject({ priceCents: 1000, compareAtCents: 1500 });
  });
});

describe("kinds", () => {
  it("tips take pay what you want only: no fixed price, files, sale price or quantity", async () => {
    const page = await freshPage();
    const tip = { kind: "tip", title: "Buy me a coffee", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [300, 500] } };
    const id = last(await add(page.id, tip)).id;
    expect(await failure(add(page.id, { kind: "tip", priceCents: 500 }))).toEqual({ code: "invalid_input", message: "A tip jar is pay what you want: set the smallest amount." });
    expect(await code(add(page.id, { kind: "tip", priceCents: null }))).toBe("invalid_input");
    expect(await code(add(page.id, { ...tip, quantity: 5 }))).toBe("invalid_input");
    expect(await code(add(page.id, { ...tip, compareAtCents: 900 }))).toBe("invalid_input");
    expect(await failure(upload(page.id, id))).toEqual({ code: "invalid_input", message: "Tips don't have files." });
    // A download with a file can't become a tip.
    const dl = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, dl);
    expect(await code(update(page.id, dl, { kind: "tip", pwyw: { minCents: 300 } }))).toBe("invalid_input");
  });

  it("physical products need a shipping price (0 is free shipping); nothing else has one", async () => {
    const page = await freshPage();
    expect(await failure(add(page.id, { kind: "physical", title: "Mug" }))).toEqual({ code: "invalid_input", message: "Add a shipping price (0 for free shipping)." });
    expect(last(await add(page.id, { kind: "physical", title: "Mug", shippingCents: 0 }))).toMatchObject({ shippingCents: 0, shipping: "Free shipping" });
    expect(last(await add(page.id, { kind: "physical", title: "Tote", shippingCents: 650 }))).toMatchObject({ shipping: "$6.50" });
    expect(await code(add(page.id, { shippingCents: 500 }))).toBe("invalid_input");
    expect(parses({ shippingCents: -1 })).toBe(false);
  });

  it("physical products need a price: nobody ships a free order with no address", async () => {
    const page = await freshPage();
    const PRICE = { code: "invalid_input", message: "Physical products need a price. Stripe collects the shipping address when the buyer pays." };
    expect(await failure(add(page.id, { kind: "physical", title: "Mug", shippingCents: 500, priceCents: null }))).toEqual(PRICE);
    // Pay what you want starts at $0.50, so it counts as a price.
    expect(last(await add(page.id, { kind: "physical", title: "Zine", shippingCents: 0, priceCents: undefined, pwyw: { minCents: 500 } }))).toMatchObject({ kind: "physical", pwyw: { minCents: 500 } });
    const mug = last(await add(page.id, { kind: "physical", title: "Mug", shippingCents: 500 })).id;
    expect(await failure(update(page.id, mug, { priceCents: null }))).toEqual(PRICE);
    // A free download can't become a physical product without a price either.
    const zine = last(await add(page.id, { title: "Zine PDF", priceCents: null })).id;
    expect(await failure(update(page.id, zine, { kind: "physical", shippingCents: 300 }))).toEqual(PRICE);
    expect(last(await update(page.id, zine, { kind: "physical", shippingCents: 300, priceCents: 900 }))).toMatchObject({ kind: "physical", priceCents: 900 });
  });

  it("calls, services and tips have a note for buyers (up to 2000 characters); other kinds don't", async () => {
    const page = await freshPage();
    const call = last(await add(page.id, { kind: "service", title: "1:1 call", serviceNote: "Pick a time: https://cal.com/rae" }));
    expect(call).toMatchObject({ kind: "service", serviceNote: "Pick a time: https://cal.com/rae" });
    expect(await failure(add(page.id, { serviceNote: "Thanks!" }))).toEqual({ code: "invalid_input", message: "Only calls, services and tips have a note for buyers." });
    expect(parses({ kind: "service", serviceNote: "x".repeat(2001) })).toBe(false);
    expect(parses({ kind: "service", serviceNote: "x".repeat(2000) })).toBe(true);
  });

  it("takes an optional question for checkout of up to 200 characters, and a quantity that's a positive whole number", async () => {
    const page = await freshPage();
    expect(last(await add(page.id, { question: "What's your dog's name?", quantity: 25 }))).toMatchObject({ question: "What's your dog's name?", quantity: 25 });
    expect(parses({ question: "x".repeat(201) })).toBe(false);
    expect(parses({ quantity: 0 })).toBe(false);
    expect(parses({ quantity: 1.5 })).toBe(false);
  });
});

describe("order bumps", () => {
  it("offers another product on the same page, never itself, a tip or something that isn't a product", async () => {
    const page = await freshPage();
    const sticker = last(await add(page.id, { title: "Sticker", priceCents: 300 })).id;
    const tip = last(await add(page.id, { kind: "tip", title: "Tip", priceCents: undefined, pwyw: { minCents: 100 } })).id;
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/" })).blocks[0]!.id;
    const elsewhere = last(await add((await freshPage()).id, { title: "Theirs" })).id;
    const guide = last(await add(page.id, { bumpBlockId: sticker }));
    expect(guide.bumpBlockId).toBe(sticker);
    const message = "The order bump has to be another product on your page (not a tip).";
    for (const bad of [tip, link, elsewhere, "nope"]) expect(await failure(add(page.id, { bumpBlockId: bad }))).toEqual({ code: "invalid_input", message });
    expect(await failure(update(page.id, guide.id, { bumpBlockId: guide.id }))).toEqual({ code: "invalid_input", message });
    expect(last(await update(page.id, guide.id, { bumpBlockId: null })).bumpBlockId).toBeNull();
    // A bump whose product is gone isn't offered any more.
    await update(page.id, guide.id, { bumpBlockId: sticker });
    const after = await remove(page.id, sticker);
    expect(products(after).find((p) => p.id === guide.id)!.bumpBlockId).toBeNull();
  });
});

describe("uploads", () => {
  it("checks a file's name like any text buyers see", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    expect(await failure(upload(page.id, id, "unsafe-test.pdf"))).toEqual({ code: "content_blocked", message: TEXT_REFUSED });
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(0);
  });

  it("stores nothing when the body is shorter or longer than its size, and gives the day's upload back", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    for (const size of [5000, 3]) {
      expect(await failure(upload(page.id, id, "guide.pdf", "%PDF short", { size }))).toEqual({ code: "invalid_input", message: "The upload didn't arrive whole. Try again." });
    }
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(0);
    expect(last(await svc.getPageById(db(), page.id)).files).toHaveLength(0);
    const used = await env.DB.prepare("SELECT count FROM usage_counters WHERE key = ? AND day = ?").bind(`product-files:${page.id}`, today()).first<{ count: number }>();
    expect(used?.count ?? 0).toBe(0);
  });
});

describe("ready", () => {
  const base = { kind: "download" as const, priceCents: null, files: [{ size: 100, type: "application/pdf" }], serviceNote: undefined };
  it("needs selling on; a file for downloads; a note for services; and a seller who can sell for anything paid, ZIPs, videos and big files", () => {
    const on = { storeOn: true, canSell: false };
    expect(productReady(base, on)).toBe(true);
    expect(productReady(base, { ...on, storeOn: false })).toBe(false);
    expect(productReady({ ...base, files: [] }, on)).toBe(false);
    expect(productReady({ ...base, kind: "service", files: [] }, on)).toBe(false);
    expect(productReady({ ...base, kind: "service", files: [], serviceNote: "Book here" }, on)).toBe(true);
    expect(productReady({ ...base, kind: "physical", files: [] }, on)).toBe(true);
    expect(productReady({ ...base, priceCents: 500 }, on)).toBe(false);
    expect(productReady({ ...base, priceCents: 500 }, { ...on, canSell: true })).toBe(true);
    expect(productReady({ ...base, kind: "tip", files: [], pwyw: { minCents: 300, suggestedCents: [] } }, on)).toBe(false);
    expect(productReady({ ...base, files: [{ size: 100, type: "application/zip" }] }, on)).toBe(false);
    expect(productReady({ ...base, files: [{ size: 100, type: "video/mp4" }] }, on)).toBe(false);
    expect(productReady({ ...base, files: [{ size: 25_000_001, type: "application/pdf" }] }, on)).toBe(false);
    expect(productReady({ ...base, files: [{ size: 25_000_001, type: "application/pdf" }] }, { ...on, canSell: true })).toBe(true);
  });

  it("follows the page's files and Stripe account in the view", async () => {
    const page = await freshPage();
    const free = last(await add(page.id, { priceCents: null })).id;
    const paid = last(await add(page.id, { title: "Paid guide" })).id;
    await upload(page.id, free);
    let view = await svc.getPageById(db(), page.id);
    expect(products(view).map((p) => p.ready)).toEqual([true, false]);
    await seller(page.id);
    await upload(page.id, paid);
    view = await svc.getPageById(db(), page.id);
    expect(products(view).map((p) => p.ready)).toEqual([true, true]);
  });
});

describe("sold counts", () => {
  it("counts paid orders for the product, and is sold out once they reach its quantity", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { quantity: 2 })).id;
    await order(page.id, id);
    await order(page.id, id, "refunded");
    let p = last(await svc.getPageById(db(), page.id));
    expect(p).toMatchObject({ sold: 1, soldOut: false });
    await order(page.id, id);
    p = last(await svc.getPageById(db(), page.id));
    expect(p).toMatchObject({ sold: 2, soldOut: true });
  });

  it("counts a product bought as another product's order bump", async () => {
    const page = await freshPage();
    const guide = last(await add(page.id)).id;
    const sticker = last(await add(page.id, { title: "Sticker", priceCents: 300, quantity: 1 })).id;
    await order(page.id, guide, "paid", sticker);
    await order(page.id, guide, "refunded", sticker);
    const view = products(await svc.getPageById(db(), page.id));
    expect(view.find((p) => p.id === guide)).toMatchObject({ sold: 1, soldOut: false });
    expect(view.find((p) => p.id === sticker)).toMatchObject({ sold: 1, soldOut: true });
  });
});

describe("safety", () => {
  let listed: string[] = [];
  const withListingCheck = () => {
    listed = [];
    setContentChecker({
      ...BASE_CHECKER,
      listing: async (_p: string, text: string): Promise<Verdict> => {
        listed.push(text);
        return text.includes("rich-quick-test") ? "unsafe" : text.includes("unsure-test") ? "unchecked" : "safe";
      },
    });
  };

  it("checks the title, description, question and note against PG-13 and Stripe's prohibited categories", async () => {
    withListingCheck();
    const page = await freshPage();
    expect(await failure(add(page.id, { title: "Signals: get rich-quick-test" }))).toEqual({ code: "content_blocked", message: LISTING_REFUSED });
    expect(await failure(add(page.id, { description: "unsafe-test" }))).toEqual({ code: "content_blocked", message: TEXT_REFUSED });
    expect(await code(add(page.id, { question: "rich-quick-test?" }))).toBe("content_blocked");
    expect(await code(add(page.id, { kind: "service", serviceNote: "rich-quick-test" }))).toBe("content_blocked");
    expect(products(await svc.getPageById(db(), page.id))).toHaveLength(0);
    // The check reads the whole listing together.
    const id = last(await add(page.id, { description: "Bread, step by step.", question: "Name for the dedication?" })).id;
    expect(listed.at(-1)).toContain("Sourdough guide");
    expect(listed.at(-1)).toContain("Bread, step by step.");
    expect(listed.at(-1)).toContain("Name for the dedication?");
    expect(await failure(update(page.id, id, { description: "Now with rich-quick-test tips" }))).toEqual({ code: "content_blocked", message: LISTING_REFUSED });
    expect(await code(update(page.id, id, { title: "unsafe-test" }, "editor"))).toBe("content_blocked");
    // Changes that don't touch the words aren't checked again.
    const before = listed.length;
    await update(page.id, id, { priceCents: 900, visible: false });
    expect(listed).toHaveLength(before);
  });

  it("lets a listing through when the check can't run, like other text", async () => {
    withListingCheck();
    const page = await freshPage();
    expect(products(await add(page.id, { description: "unsure-test" }))).toHaveLength(1);
    // Checkers without a listing check (all the earlier ones) still work.
    setContentChecker(BASE_CHECKER);
    expect(products(await add(page.id, { description: "Bread." }))).toHaveLength(2);
  });

  it("refuses unsafe links in the note for buyers", async () => {
    const page = await freshPage();
    expect(await code(add(page.id, { kind: "service", serviceNote: "Book at https://evil.malware.test/book" }))).toBe("content_blocked");
    expect(await code(add(page.id, { kind: "service", serviceNote: "Watch at www.site.adult.test" }))).toBe("content_blocked");
    const id = last(await add(page.id, { kind: "service", serviceNote: "Book at https://cal.com/rae" })).id;
    expect(await code(update(page.id, id, { serviceNote: "Now at https://x.malware.test" }))).toBe("content_blocked");
  });

  it("reads the AI's answer, and flags listings it couldn't check", async () => {
    expect(listingVerdict("ALLOWED")).toBe("safe");
    expect(listingVerdict(" prohibited.")).toBe("unsafe");
    expect(listingVerdict("I think it's fine")).toBe("unchecked");
    const answers: unknown[] = [{ response: "PROHIBITED" }, { response: "ALLOWED" }, { response: "maybe" }];
    const checker = workersAiChecker({ DB: env.DB, AI: { run: async () => answers.shift() } } as unknown as typeof env)!;
    expect(await checker.listing!("pageL", "Trading signals")).toBe("unsafe");
    expect(await checker.listing!("pageL", "Bread guide")).toBe("safe");
    expect(await checker.listing!("pageL", "Odd thing")).toBe("unchecked");
    await env.DB.prepare("INSERT OR REPLACE INTO usage_counters (key, day, count) VALUES ('ai:guard:listing', ?, ?)").bind(today(), CAPS.aiListingChecksTotal).run();
    expect(await checker.listing!("pageL", "Another")).toBe("unchecked");
    const flags = await env.DB.prepare("SELECT details FROM reports WHERE handle = 'page:pageL' ORDER BY details").all<{ details: string }>();
    expect(flags.results.map((f) => f.details)).toEqual(["Product listing (daily limit reached): Another", "Product listing (unclear answer): Odd thing"]);
  });
});

describe("who can change what", () => {
  it("editors change only the title, description, images, question and placement", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const edited = last(await update(page.id, id, { title: "Bread", description: "New words", question: "Your name?", visible: false, startsAt: later, spotlight: true }, "editor"));
    expect(edited).toMatchObject({ title: "Bread", description: "New words", question: "Your name?", visible: false, startsAt: later, spotlight: true });
    const other = last(await add(page.id, { title: "Sticker", priceCents: 300 })).id;
    const refused: Record<string, unknown>[] = [
      { priceCents: 100 },
      { pwyw: { minCents: 300 } },
      { compareAtCents: 5000 },
      { quantity: 3 },
      { bumpBlockId: other },
      { shippingCents: 100 },
      { kind: "service" },
      { slug: "new-link" },
      { serviceNote: "hi" },
      { title: "Fine", priceCents: 100 },
    ];
    for (const p of refused) expect(await code(update(page.id, id, p, "editor"))).toBe("unauthorized");
    expect(products(await svc.getPageById(db(), page.id))[0]).toMatchObject({ title: "Bread", priceCents: 1200, slug: "sourdough-guide", bumpBlockId: null });
    // A caller that doesn't say who it is gets an editor's rights.
    expect(await code(svc.updateBlock(db(), page.id, id, patch({ priceCents: 100 }), env.MEDIA))).toBe("unauthorized");
    expect(products(await svc.updateBlock(db(), page.id, id, patch({ title: "Loaf" }), env.MEDIA))[0]!.title).toBe("Loaf");
    // Owners and admins change everything.
    expect(products(await update(page.id, id, { priceCents: 100, slug: "loaf" }, "admin"))[0]).toMatchObject({ priceCents: 100, slug: "loaf" });
  });

  it("only the owner and admins remove products or touch their files", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id);
    const { files } = last(await svc.getPageById(db(), page.id));
    expect(await code(remove(page.id, id, "editor"))).toBe("unauthorized");
    expect(await code(svc.removeBlock(db(), page.id, id, env.MEDIA))).toBe("unauthorized");
    expect(await code(upload(page.id, id, "more.pdf", "%PDF more", { role: "editor" }))).toBe("unauthorized");
    expect(await code(removeProductFile(env, { pageId: page.id, role: "editor", blockId: id, fileId: files[0]!.id }))).toBe("unauthorized");
    expect(last(await svc.getPageById(db(), page.id)).files).toHaveLength(1);
    expect(products(await remove(page.id, id, "admin"))).toHaveLength(0);
  });

  it("only products take prices and selling details", async () => {
    const page = await freshPage();
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/" })).blocks[0]!.id;
    expect(await code(update(page.id, link, { priceCents: 500 }))).toBe("invalid_input");
    expect(await code(update(page.id, link, { description: "Words" }))).toBe("invalid_input");
  });
});

describe("images", () => {
  it("takes up to 4 images through the image upload; editors reorder, describe and remove them", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    for (let i = 0; i < 4; i++) await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG(), `Photo ${i}`);
    expect(await code(svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG()))).toBe("limit_reached");
    const images = last(await svc.getPageById(db(), page.id)).images;
    expect(images).toHaveLength(4);
    expect(images[0]!.url).toContain(`/media/gallery/${page.id}/`);
    const kept = last(await update(page.id, id, { images: [{ id: images[2]!.id, alt: "Crumb" }, { id: images[0]!.id, alt: "" }] }, "editor")).images;
    expect(kept.map((i) => i.id)).toEqual([images[2]!.id, images[0]!.id]);
    expect(kept[0]!.alt).toBe("Crumb");
    expect((await env.MEDIA.list({ prefix: `gallery/${page.id}/` })).objects).toHaveLength(2);
    // Photos go through the same check as every photo.
    expect(await code(svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG("UNSAFE")))).toBe("content_blocked");
  });

  it("can be spotlighted like a link, but not animated", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    expect(last(await update(page.id, id, { spotlight: true })).spotlight).toBe(true);
    expect(await code(update(page.id, id, { animation: "pulse" }))).toBe("invalid_input");
  });
});

describe("removing a product", () => {
  it("keeps a product that has orders (whatever happened to them): hidden from the page and the editor, its files and images kept", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG());
    await upload(page.id, id);
    await order(page.id, id, "refunded");
    const after = await remove(page.id, id);
    expect(products(after)).toHaveLength(0);
    expect(JSON.parse((await row(id))!.data_json)).toMatchObject({ retired: true, title: "Sourdough guide" });
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(1);
    expect((await env.MEDIA.list({ prefix: `gallery/${page.id}/` })).objects).toHaveLength(1);
    // Gone from the editor: it can't be changed, removed again or ordered.
    expect(await code(update(page.id, id, { title: "Back" }))).toBe("not_found");
    expect(await code(remove(page.id, id))).toBe("not_found");
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/" })).blocks[0]!.id;
    expect((await svc.reorderBlocks(db(), page.id, [link])).blocks.map((b) => b.id)).toEqual([link]);
    // Its images and files can't be changed either.
    expect(await code(svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG()))).toBe("not_found");
    expect(await code(upload(page.id, id, "more.pdf"))).toBe("not_found");
    // And a new product can't take its link.
    expect(last(await add(page.id)).slug).toBe("sourdough-guide-2");
  });

  it("deletes a product nobody bought, with its images and files", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", PNG());
    await upload(page.id, id, "a.pdf", "%PDF a");
    await upload(page.id, id, "b.pdf", "%PDF b");
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(2);
    // Someone else's order doesn't keep it.
    await order(page.id, "another-block");
    expect(products(await remove(page.id, id))).toHaveLength(0);
    expect(await row(id)).toBeNull();
    expect((await env.MEDIA.list({ prefix: `gallery/${page.id}/` })).objects).toHaveLength(0);
    expect(await keysIn(`products/${page.id}/${id}/`)).toEqual([]);
  });

  it("keeps a product that sold only as another product's order bump", async () => {
    const page = await freshPage();
    const guide = last(await add(page.id)).id;
    const sticker = last(await add(page.id, { title: "Sticker", priceCents: null })).id;
    await upload(page.id, sticker, "sticker.pdf", "%PDF sticker");
    await order(page.id, guide, "refunded", sticker);
    expect(products(await remove(page.id, sticker)).map((p) => p.id)).toEqual([guide]);
    expect(JSON.parse((await row(sticker))!.data_json)).toMatchObject({ retired: true, slug: "sticker" });
    expect(await keysIn(`products/${page.id}/${sticker}/`)).toHaveLength(1);
    // Its link stays taken.
    expect(last(await add(page.id, { title: "Sticker" })).slug).toBe("sticker-2");
  });

  it("keeps a product when an order holds any version of its files, even with no order naming it", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id, "a.pdf", "%PDF a1");
    const [a1] = await keysIn(`products/${page.id}/${id}/`);
    const file = last(await svc.getPageById(db(), page.id)).files[0]!;
    await upload(page.id, id, "a.pdf", "%PDF a2", { replace: file.id });
    // An older version, bought through another product (its order names only that one).
    const other = await order(page.id, "another-block");
    await env.DB.prepare("INSERT INTO order_files (order_id, file_key, name, size) VALUES (?, ?, 'a.pdf', 7)").bind(other, a1).run();
    expect(products(await remove(page.id, id))).toHaveLength(0);
    expect(JSON.parse((await row(id))!.data_json)).toMatchObject({ retired: true });
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(2);
  });
});

describe("while selling is off", () => {
  it("hides products from the editor's page, and they can't be changed", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/" })).blocks[0]!.id;
    setStoreEnabledForTests(false);
    const view = await svc.getPageById(db(), page.id);
    expect(view.blocks.map((b) => b.id)).toEqual([link]);
    expect(await code(update(page.id, id, { title: "x" }))).toBe("not_found");
    expect(await code(remove(page.id, id))).toBe("not_found");
    expect((await svc.reorderBlocks(db(), page.id, [link])).blocks.map((b) => b.id)).toEqual([link]);
    setStoreEnabledForTests(true);
    expect((await svc.getPageById(db(), page.id)).blocks.map((b) => b.id)).toEqual([link, id]);
  });
});

/** Something a test holds closed: `wait` blocks until `open`, and `reached` resolves once something waits there. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (arrive = r));
  return { open, reached, wait: async () => (arrive(), opened) };
}
/** The listing check holds any listing containing "hold-test" at the gate (as a slow AI answer would); returns what it was asked. */
function holdListings(g: ReturnType<typeof gate>) {
  const asked: string[] = [];
  setContentChecker({ ...BASE_CHECKER, listing: async (_p: string, text: string): Promise<Verdict> => (asked.push(text), text.includes("hold-test") ? (await g.wait(), "safe") : "safe") });
  return asked;
}
/** env with a FILES bucket whose put waits at the gate (a big file still arriving). */
function holdPuts(g: ReturnType<typeof gate>): typeof env {
  const files = new Proxy(env.FILES, {
    get: (t, k) => (k === "put" ? async (...a: Parameters<R2Bucket["put"]>) => (await g.wait(), t.put(...a)) : typeof Reflect.get(t, k) === "function" ? Reflect.get(t, k).bind(t) : Reflect.get(t, k)),
  });
  return { ...env, FILES: files };
}
/** env.DB that runs someone else's change to the block just before each of its next `times` batches. */
function meddling(blockId: string, times: number): D1Database {
  let left = times;
  return new Proxy(env.DB, {
    get: (t, k) =>
      k === "batch"
        ? async (statements: D1PreparedStatement[]) => {
            if (left-- > 0) await t.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.question', ?) WHERE id = ?").bind(`Changed ${left}`, blockId).run();
            return t.batch(statements);
          }
        : typeof Reflect.get(t, k) === "function"
          ? Reflect.get(t, k).bind(t)
          : Reflect.get(t, k),
  });
}
const CHANGED = { code: "conflict", message: "This product just changed. Try again." };

describe("changes that happen at the same time", () => {
  it("doesn't bring back a file removed while an edit was being checked", async () => {
    const g = gate();
    holdListings(g);
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id, "a.pdf", "%PDF a");
    await upload(page.id, id, "b.pdf", "%PDF b");
    const [a, b] = last(await svc.getPageById(db(), page.id)).files;
    const edit = update(page.id, id, { description: "hold-test: new words" });
    await g.reached;
    await removeProductFile(env, { pageId: page.id, role: "owner", blockId: id, fileId: a!.id });
    g.open();
    expect(last(await edit)).toMatchObject({ description: "hold-test: new words", files: [{ id: b!.id }] });
    expect(await keysIn(`products/${page.id}/${id}/`)).toEqual([expect.stringMatching(/-b\.pdf$/)]);
  });

  it("keeps a file uploaded while an edit was being checked, and doesn't ask the AI about the same words twice", async () => {
    const g = gate();
    const asked = holdListings(g);
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    const before = asked.length;
    const edit = update(page.id, id, { description: "hold-test: new words" });
    await g.reached;
    await upload(page.id, id, "a.pdf", "%PDF a");
    g.open();
    expect(last(await edit)).toMatchObject({ description: "hold-test: new words", files: [{ name: "a.pdf" }] });
    expect(asked).toHaveLength(before + 1);
  });

  it("keeps an edit made while a file was arriving, and the file too", async () => {
    const g = gate();
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    const arriving = addProductFile(holdPuts(g), { pageId: page.id, role: "owner", blockId: id, name: "a.pdf", type: "application/pdf", size: 6, body: file("%PDF a") });
    await g.reached;
    await update(page.id, id, { title: "Loaf" });
    g.open();
    expect(last(await arriving)).toMatchObject({ title: "Loaf", files: [{ name: "a.pdf" }] });
  });

  it("lands two uploads that finish together", async () => {
    const [g1, g2] = [gate(), gate()];
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    const send = (g: ReturnType<typeof gate>, name: string) => addProductFile(holdPuts(g), { pageId: page.id, role: "owner", blockId: id, name, type: "application/pdf", size: 6, body: file("%PDF x") });
    const both = [send(g1, "a.pdf"), send(g2, "b.pdf")];
    await Promise.all([g1.reached, g2.reached]);
    g1.open();
    g2.open();
    await Promise.all(both);
    expect(last(await svc.getPageById(db(), page.id)).files.map((f) => f.name).sort()).toEqual(["a.pdf", "b.pdf"]);
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(2);
  });

  it("refuses a file that arrives after the product became a tip, and keeps nothing of it", async () => {
    const g = gate();
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    const arriving = addProductFile(holdPuts(g), { pageId: page.id, role: "owner", blockId: id, name: "a.pdf", type: "application/pdf", size: 6, body: file("%PDF a") });
    await g.reached;
    await update(page.id, id, { kind: "tip", pwyw: { minCents: 300 } });
    g.open();
    expect(await failure(arriving)).toEqual({ code: "invalid_input", message: "Tips don't have files." });
    expect(last(await svc.getPageById(db(), page.id))).toMatchObject({ kind: "tip", files: [] });
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(0);
  });

  it("refuses to make a product a tip once a file landed while it was being checked", async () => {
    const g = gate();
    holdListings(g);
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    const edit = update(page.id, id, { kind: "tip", pwyw: { minCents: 300 }, description: "hold-test tips" });
    await g.reached;
    await upload(page.id, id, "a.pdf", "%PDF a");
    g.open();
    expect(await code(edit)).toBe("invalid_input");
    expect(last(await svc.getPageById(db(), page.id))).toMatchObject({ kind: "download", files: [{ name: "a.pdf" }] });
  });

  it("tries again once when someone else's change lands first, and says so if it happens twice", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id, "a.pdf", "%PDF a");
    const [a] = last(await svc.getPageById(db(), page.id)).files;
    // Once: both changes are kept.
    expect(last(await svc.updateBlock(getDb(meddling(id, 1)), page.id, id, patch({ description: "Mine" }), env.MEDIA, "owner"))).toMatchObject({ description: "Mine", question: "Changed 0" });
    // Twice: nothing of this edit, upload or removal is kept.
    expect(await failure(svc.updateBlock(getDb(meddling(id, 2)), page.id, id, patch({ description: "Again" }), env.MEDIA, "owner"))).toEqual(CHANGED);
    expect(await failure(addProductFile({ ...env, DB: meddling(id, 2) }, { pageId: page.id, role: "owner", blockId: id, name: "b.pdf", type: "application/pdf", size: 6, body: file("%PDF b") }))).toEqual(CHANGED);
    expect(await failure(removeProductFile({ ...env, DB: meddling(id, 2) }, { pageId: page.id, role: "owner", blockId: id, fileId: a!.id }))).toEqual(CHANGED);
    expect(last(await svc.getPageById(db(), page.id))).toMatchObject({ description: "Mine", files: [{ id: a!.id }] });
    expect(await keysIn(`products/${page.id}/${id}/`)).toEqual([expect.stringMatching(/-a\.pdf$/)]);
    // A removal that loses once still removes the file and keeps the other change.
    expect(last(await removeProductFile({ ...env, DB: meddling(id, 1) }, { pageId: page.id, role: "owner", blockId: id, fileId: a!.id }))).toMatchObject({ files: [], question: "Changed 0" });
    expect(await keysIn(`products/${page.id}/${id}/`)).toEqual([]);
  });

  it("doesn't leave a file behind when one lands just as the product is deleted", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id, "a.pdf", "%PDF a");
    // An upload's last step lands just before the delete: a second file in the bucket and in the block.
    const late = `products/${page.id}/${id}/late-b.pdf`;
    await env.FILES.put(late, "%PDF b");
    let once = true;
    const lands = new Proxy(env.DB, {
      get: (t, k) => {
        if (k !== "batch") return typeof Reflect.get(t, k) === "function" ? Reflect.get(t, k).bind(t) : Reflect.get(t, k);
        return async (statements: D1PreparedStatement[]) => {
          if (once) {
            once = false;
            await t.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.files[#]', json(?)) WHERE id = ?").bind(JSON.stringify({ id: "late", key: late, name: "b.pdf", size: 6, type: "application/pdf", previousKeys: [] }), id).run();
          }
          return t.batch(statements);
        };
      },
    });
    expect(products(await svc.removeBlock(getDb(lands), page.id, id, env.MEDIA, { role: "owner", files: env.FILES }))).toHaveLength(0);
    expect(await row(id)).toBeNull();
    expect(await keysIn(`products/${page.id}/${id}/`)).toEqual([]);
  });

  it("keeps a product and its files when a buyer's checkout opens just as it's deleted", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await upload(page.id, id, "a.pdf", "%PDF a");
    // The buyer's order lands after the product was found to have none, just before the delete.
    let once = true;
    const lands = new Proxy(env.DB, {
      get: (t, k) => {
        if (k !== "batch") return typeof Reflect.get(t, k) === "function" ? Reflect.get(t, k).bind(t) : Reflect.get(t, k);
        return async (statements: D1PreparedStatement[]) => {
          if (once) {
            once = false;
            await order(page.id, id, "open");
          }
          return t.batch(statements);
        };
      },
    });
    expect(products(await svc.removeBlock(getDb(lands), page.id, id, env.MEDIA, { role: "owner", files: env.FILES }))).toHaveLength(0);
    expect(JSON.parse((await row(id))!.data_json)).toMatchObject({ retired: true });
    expect(await keysIn(`products/${page.id}/${id}/`)).toHaveLength(1);
  });

  it("keeps a change that lands while a photo is being added", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    expect(last(await svc.addGalleryImage(getDb(meddling(id, 1)), env.MEDIA, page.id, id, "image/png", PNG()))).toMatchObject({ question: "Changed 0", images: [{ alt: "" }] });
    expect(await code(svc.addGalleryImage(getDb(meddling(id, 2)), env.MEDIA, page.id, id, "image/png", PNG()))).toBe("conflict");
    expect((await env.MEDIA.list({ prefix: `gallery/${page.id}/` })).objects).toHaveLength(1);
  });

  it("takes the spotlight off a product without writing back an old copy of it", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { spotlight: true })).id;
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/" })).blocks[0]!.id;
    // The product changes (say, a file is removed) just before the link takes the spotlight.
    const view = await svc.updateBlock(getDb(meddling(id, 1)), page.id, link, patch({ spotlight: true }), env.MEDIA, "owner");
    expect(products(view)[0]).toMatchObject({ spotlight: false, question: "Changed 0" });
    expect(view.blocks.find((b) => b.id === link)!.spotlight).toBe(true);
  });

  it("leaves the spotlight where it was when an edit that takes it loses", async () => {
    const page = await freshPage();
    const link = (await svc.addBlock(db(), page.id, { type: "link", title: "Blog", url: "https://blog.example.com/", spotlight: true })).blocks[0]!.id;
    const id = last(await add(page.id)).id;
    expect(await code(svc.updateBlock(getDb(meddling(id, 2)), page.id, id, patch({ spotlight: true }), env.MEDIA, "owner"))).toBe("conflict");
    const view = await svc.getPageById(db(), page.id);
    expect(view.blocks.find((b) => b.id === link)!.spotlight).toBe(true);
    expect(last(view).spotlight).toBe(false);
  });

  it("doesn't take a link's image off a product (its photos are its images)", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    expect(await code(svc.removeBlockImage(db(), env.MEDIA, page.id, id))).toBe("invalid_input");
  });
});

describe("the AI's view of the page", () => {
  it("lists products without sales, since editors use the same tools", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { quantity: 3 })).id;
    await order(page.id, id);
    const summary = pageSummary(await svc.getPageById(db(), page.id), "https://stomp.to");
    expect(summary).toContain(`[${id}] product (download) "Sourdough guide" $12.00 (not ready to sell yet)`);
    expect(summary).not.toMatch(/sold/i);
  });
});

describe("other page changes", () => {
  it("keeps products when an import replaces the page", async () => {
    const page = await freshPage();
    const id = last(await add(page.id)).id;
    await svc.addBlock(db(), page.id, { type: "link", title: "Old", url: "https://old.example.com/" });
    const { page: after } = await svc.appendContent(db(), page.id, { blocks: [{ type: "link", title: "New", url: "https://new.example.com/" }], socials: [] }, true);
    expect(after.blocks.map((b) => (b.type === "link" ? b.title : b.id))).toEqual([id, "New"]);
  });

  it("doesn't count retired products toward the 100 blocks", async () => {
    const page = await freshPage();
    const id = last(await add(page.id, { priceCents: null })).id;
    await order(page.id, id);
    await remove(page.id, id);
    const statements = Array.from({ length: 99 }, (_, i) =>
      env.DB.prepare("INSERT INTO blocks (id, page_id, type, position, data_json, visible) VALUES (?, ?, 'header', ?, ?, 1)").bind(newId(), page.id, i + 10, JSON.stringify({ text: `H${i}` })),
    );
    await env.DB.batch(statements);
    expect((await svc.addBlock(db(), page.id, { type: "header", text: "One more" })).blocks).toHaveLength(100);
    expect(await code(svc.addBlock(db(), page.id, { type: "header", text: "Too many" }))).toBe("limit_reached");
  });
});
