import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as svc from "../../src/worker/services/pages";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { setContentChecker, type Verdict } from "../../src/worker/services/guard";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe, type StripeRequest } from "../fixtures/stripe";
import { BRAND_NAME_MAX } from "../../src/worker/payments/stripe/branding";
import { call, db, ORIGIN, signIn, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
});
/** The checker test/setup.ts installs. */
const BASE_CHECKER = {
  text: async (_p: string, t: string): Promise<Verdict> => (t.includes("unsafe-test") ? "unsafe" : t.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_p: string, _t: string, body: ArrayBuffer): Promise<Verdict> => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
  setContentChecker(BASE_CHECKER);
  vi.restoreAllMocks();
});

/** For tests where Stripe fails on purpose: keeps the log lines out of the test output, and returns them. */
function quiet(): string[] {
  const lines: string[] = [];
  const keep = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  vi.spyOn(console, "error").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
  return lines;
}

type ProductBlock = Extract<BlockView, { type: "product" }>;
type OrderRow = {
  id: string;
  page_id: string;
  block_id: string;
  bump_block_id: string | null;
  stripe_account_id: string;
  product_json: string;
  buyer_email: string;
  amount_cents: number;
  fee_cents: number;
  status: string;
  billing_state: string | null;
  shipping_state: string | null;
  shipping_json: string | null;
  accepted_policy: string | null;
  accepted_at: number | null;
  checkout_session_id: string;
  payment_intent_id: string | null;
  token: string;
  created_at: number;
};

const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" };
const MIN = 60_000;

/** A page that can sell: signed in, named, with a connected Stripe account that can take payments. */
async function shop({ seller = true } = {}) {
  const cookie = await signIn(`${uniqueHandle("own")}@example.com`);
  const handle = uniqueHandle("bake");
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
  expect((await call("/api/page/profile", { method: "PATCH", cookie, json: { displayName: "Rae Bakes" } })).status).toBe(200);
  const account = `acct_${page.id}`;
  if (seller) {
    await env.DB.prepare("INSERT INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, ?, 1, 1, ?)").bind(page.id, account, Date.now()).run();
  }
  return { cookie, handle, pageId: page.id, account };
}
type Shop = Awaited<ReturnType<typeof shop>>;

const findProduct = (page: PageView, id: string) => page.blocks.find((b): b is ProductBlock => b.type === "product" && b.id === id)!;

/** Adds a product (a $12 download by default) and uploads its files. */
async function addProduct(s: Shop, body: Record<string, unknown> = {}, files: string[] = ["guide.pdf"]): Promise<ProductBlock> {
  const title = (body.title as string | undefined) ?? `Bread guide ${uniqueHandle("")}`;
  const res = await call("/api/page/blocks", { method: "POST", cookie: s.cookie, json: { type: "product", kind: "download", description: "Forty loaves, step by step.", priceCents: 1200, ...body, title } });
  expect(res.status).toBe(200);
  let p = ((await res.json()) as PageView).blocks.find((b): b is ProductBlock => b.type === "product" && b.title === title)!;
  for (const name of files) {
    const bytes = new TextEncoder().encode(`%PDF-1.7 ${name}`);
    const up = await call(`/api/page/blocks/${p.id}/files`, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/pdf", "x-file-name": name, "content-length": String(bytes.byteLength) }, body: bytes });
    expect(up.status).toBe(200);
    p = findProduct((await up.json()) as PageView, p.id);
  }
  return p;
}

const visit = (path: string, country = "US") => call(path, { headers: browser, cf: { country } } as RequestInit);
const productPage = (s: Shop, p: ProductBlock, country = "US") => visit(`/${s.handle}/p/${p.slug}`, country);

/**
 * A request built by hand, as a script (not the sheet) would send it: for values the sheet never offers, boxes left
 * unticked, buyers outside the US, and rate limits. Buyers use `fromSheet`.
 */
function buy(s: Shop, p: ProductBlock, fields: Record<string, string> = { policy: "1" }, opts: { country?: string; ip?: string } = {}) {
  return post(`/${s.handle}/p/${p.slug}/buy`, new URLSearchParams(fields), opts);
}

function post(path: string, body: URLSearchParams, opts: { country?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
  return call(path, { method: "POST", headers, body: body.toString(), cf: { country: opts.country ?? "US" } } as RequestInit);
}

const decode = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
type Field = { name: string; type: string; value: string; checked: boolean };

/** The buy sheet on a page: where it posts, and its fields with the values and choices it starts with. */
function sheetOf(html: string): { action: string; fields: Field[] } {
  const form = /<form class="sheet" method="post" action="([^"]+)">([\s\S]*?)<\/form>/.exec(html);
  if (!form) throw new Error("There's no buy sheet on this page.");
  const fields = [...form[2]!.matchAll(/<input\b([^>]*?)\/?>/g)].map(([, attrs]) => {
    const a = Object.fromEntries([...attrs!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k!, decode(v ?? "")]));
    return { name: a.name ?? "", type: a.type ?? "text", value: a.value ?? "", checked: "checked" in a };
  });
  return { action: decode(form[1]!), fields };
}

/**
 * What a browser sends from the sheet after the buyer's actions: `{ other: "12.34" }` types into a field,
 * `{ amount: "other" }` picks a radio (it must be one of the choices), `{ policy: "1" }` ticks a box ("" unticks).
 * Unticked boxes and unpicked radios aren't sent; every other field is, with what's in it.
 */
function submitted(html: string, actions: Record<string, string> = {}): { action: string; body: URLSearchParams } {
  const { action, fields } = sheetOf(html);
  for (const [name, value] of Object.entries(actions)) {
    const found = fields.filter((f) => f.name === name);
    if (!found.length) throw new Error(`The sheet has no field "${name}".`);
    for (const f of found) {
      if (f.type === "radio") f.checked = f.value === value;
      else if (f.type === "checkbox") f.checked = value === f.value;
      else f.value = value;
    }
    if (found[0]!.type === "radio" && !found.some((f) => f.checked)) throw new Error(`"${value}" isn't one of the sheet's choices for "${name}".`);
  }
  const body = new URLSearchParams();
  for (const f of fields) if (f.name && ((f.type !== "radio" && f.type !== "checkbox") || f.checked)) body.append(f.name, f.value);
  return { action, body };
}

/** A buyer on the product's page: fills in its sheet and sends it. */
async function fromSheet(s: Shop, p: ProductBlock, actions: Record<string, string> = { policy: "1" }, opts: { country?: string } = {}) {
  return send(await text(await productPage(s, p, opts.country)), actions, opts);
}
/** Sends the sheet on a page the buyer has in front of them (a product page, or one that came back after a try). */
function send(html: string, actions: Record<string, string>, opts: { country?: string } = {}) {
  const { action, body } = submitted(html, actions);
  return post(action, body, opts);
}

/** A page's HTML with apostrophes as written (the renderer escapes them as &#39;). */
const text = async (res: Response) => (await res.text()).replace(/&#39;/g, "'");
const sessionsMade = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions");
const lastSession = (): StripeRequest => sessionsMade().at(-1)!;
const sessionIdOf = (res: Response) => new URL(res.headers.get("location")!).pathname.split("/").pop()!;
const order = (sessionId: string) => env.DB.prepare("SELECT * FROM orders WHERE checkout_session_id = ?").bind(sessionId).first<OrderRow>();
const orderByToken = (token: string) => env.DB.prepare("SELECT * FROM orders WHERE token = ?").bind(token).first<OrderRow>();
const filesOf = async (orderId: string) =>
  (await env.DB.prepare("SELECT file_id, file_key, name, size FROM order_files WHERE order_id = ? ORDER BY name").bind(orderId).all<{ file_id: string; file_key: string; name: string; size: number }>()).results;
const discount = (s: Shop, body: Record<string, unknown>) => call("/api/page/store/discounts", { method: "POST", cookie: s.cookie, json: body });

/**
 * Arrives at the thank-you page as the buyer does, from Stripe (?session=) or a free order (?order=): that link
 * leaves a cookie and goes on (303) to the plain /<handle>/thanks, which is what's returned, with the cookie for
 * reloads. A link that doesn't go on (an unknown order, say) is returned as it is.
 */
async function arrive(s: Shop, query: string): Promise<{ res: Response; cookie: string; first: Response }> {
  const first = await visit(`/${s.handle}/thanks?${query}`);
  if (first.status !== 303) return { res: first, cookie: "", first };
  const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0]!;
  return { res: await reload(first.headers.get("location")!, cookie), cookie, first };
}
const reload = (path: string, cookie: string) => call(path, { headers: browser, cookie, cf: { country: "US" } } as RequestInit);
const thanks = async (s: Shop, query: string) => (await arrive(s, query)).res;

/** Buys from the sheet and returns the Checkout Session's id (the order is open until Stripe says it's paid). */
async function checkout(s: Shop, p: ProductBlock, actions: Record<string, string> = { policy: "1" }) {
  const res = await fromSheet(s, p, actions);
  expect(res.status).toBe(303);
  return sessionIdOf(res);
}

describe("the product page", () => {
  it("shows a ready product's images, title, price, description and refund policy, and the buy sheet", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Sourdough guide", priceCents: 1200, compareAtCents: 2000, description: "Forty loaves,\nstep by step." });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
    const withImage = findProduct((await (await call(`/api/page/blocks/${p.id}/gallery?alt=Loaf`, { method: "POST", cookie: s.cookie, headers: { "content-type": "image/png" }, body: png })).json()) as PageView, p.id);
    const res = await productPage(s, p);
    expect(res.status).toBe(200);
    const html = await text(res);
    expect(html).toContain("<h1");
    expect(html).toContain("Sourdough guide");
    expect(html).toContain("$12.00");
    expect(html).toContain("<s>$20.00</s>");
    expect(html).toContain("Forty loaves,\nstep by step.");
    expect(html).toContain(withImage.images[0]!.url);
    expect(html).toContain("Refund policy: All sales final.");
    expect(html).toContain(`action="/${s.handle}/p/${p.slug}/buy"`);
    expect(html).toMatch(/<input type="checkbox" name="policy" value="1" required/);
    expect(html).toContain("I agree to the refund policy: All sales final.");
    // The core alone has no Buyer terms (a site gives them with its links option; cloud/test covers stomp.to's).
    expect(html).not.toContain("Buyer terms");
    expect(html).toContain('name="code"');
    // Server-rendered pages are indented for view-source.
    expect(html).toMatch(/\n\s+<main/);
  });

  it("answers 404 for an unknown slug, a product that isn't ready, a hidden product, and everything while the store is off", async () => {
    const s = await shop();
    const p = await addProduct(s);
    expect((await visit(`/${s.handle}/p/no-such-thing`)).status).toBe(404);
    // A paid download without a file isn't ready to sell.
    const empty = await addProduct(s, { title: "Empty pack" }, []);
    expect(empty.ready).toBe(false);
    expect((await productPage(s, empty)).status).toBe(404);
    expect((await buy(s, empty)).status).toBe(404);
    // Switched off by the owner.
    expect((await call(`/api/page/blocks/${p.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: false } })).status).toBe(200);
    expect((await productPage(s, p)).status).toBe(404);
    expect((await call(`/api/page/blocks/${p.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: true } })).status).toBe(200);
    expect((await productPage(s, p)).status).toBe(200);
    setStoreEnabledForTests(false);
    expect((await productPage(s, p)).status).toBe(404);
    expect((await buy(s, p)).status).toBe(404);
    expect((await thanks(s, "session=cs_test_1")).status).toBe(404);
    expect(sessionsMade()).toHaveLength(0);
  });

  it("goes to the product made first when two products share a slug", async () => {
    const s = await shop();
    const first = await addProduct(s, { title: "First guide" });
    const second = await addProduct(s, { title: "Second guide" });
    await env.DB.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.slug', 'guide') WHERE id IN (?, ?)").bind(first.id, second.id).run();
    // The newer one first on the page doesn't change which one the link opens.
    await call("/api/page/blocks/order", { method: "PUT", cookie: s.cookie, json: { ids: (await svc.getPageById(db(), s.pageId)).blocks.map((b) => b.id).reverse() } });
    for (let i = 0; i < 3; i++) {
      const html = await text(await visit(`/${s.handle}/p/guide`));
      expect(html).toContain("First guide");
      expect(html).not.toContain("Second guide");
    }
  });

  it("keeps a private page's products behind its passcode", async () => {
    const s = await shop();
    const p = await addProduct(s);
    await svc.updateSettings(db(), s.pageId, { passcode: "sunflower" });
    const page = await productPage(s, p);
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(`/${s.handle}`);
    const post = await buy(s, p);
    expect([302, 303]).toContain(post.status);
    expect(post.headers.get("location")).toBe(`/${s.handle}`);
    expect(sessionsMade()).toHaveLength(0);
    // With the passcode, it opens.
    const unlock = await call(`/${s.handle}/unlock-page`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "code=sunflower" });
    const cookie = (unlock.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await call(`/${s.handle}/p/${p.slug}`, { headers: browser, cookie, cf: { country: "US" } } as RequestInit)).status).toBe(200);
  });
});

describe("US only", () => {
  it("outside the US a paid product reads 'Available in the US' instead of the sheet, and buying it is refused", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const html = await text(await productPage(s, p, "DE"));
    expect(html).toContain("Available in the US");
    expect(html).not.toContain(`action="/${s.handle}/p/${p.slug}/buy"`);
    const res = await buy(s, p, { policy: "1" }, { country: "DE" });
    expect(res.status).toBe(403);
    expect(await text(res)).toContain("Available in the US");
    // No country at all (Cloudflare couldn't place the visitor) isn't the US either.
    expect((await call(`/${s.handle}/p/${p.slug}/buy`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "policy=1" })).status).toBe(403);
    expect(sessionsMade()).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("free products work anywhere", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    const html = await text(await productPage(s, p, "FR"));
    expect(html).not.toContain("Available in the US");
    expect(html).toContain('name="email"');
    const res = await fromSheet(s, p, { email: "fan@example.fr" }, { country: "FR" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(new RegExp(`^/${s.handle}/thanks\\?order=[A-Za-z0-9_-]{32,}$`));
  });

  it("asks Stripe for a US billing address on digital products and only US shipping addresses on physical ones", async () => {
    const s = await shop();
    await checkout(s, await addProduct(s));
    expect(lastSession().body).toMatchObject({ billing_address_collection: "required" });
    expect(lastSession().body).not.toHaveProperty("shipping_address_collection");
    await checkout(s, await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []));
    expect(lastSession().body.shipping_address_collection).toEqual({ allowed_countries: ["US"] });
    expect(lastSession().body.shipping_options).toEqual([{ shipping_rate_data: { type: "fixed_amount", display_name: "Shipping", fixed_amount: { amount: "650", currency: "usd" } } }]);
    expect(lastSession().body).not.toHaveProperty("billing_address_collection");
  });
});

describe("buying a paid product", () => {
  it("shows the seller on Stripe's checkout: their name and photo, or the site's icon when they have none", async () => {
    const s = await shop();
    const p = await addProduct(s);
    expect((await buy(s, p)).status).toBe(303);
    // No photo yet: the site's own icon, so a seller's buyers never see the platform account's logo.
    expect(lastSession().body.branding_settings).toEqual({
      display_name: "Rae Bakes",
      icon: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
      logo: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
    });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const up = await call("/api/page/avatar", { method: "POST", cookie: s.cookie, headers: { "content-type": "image/png" }, body: png });
    const avatar = ((await up.json()) as PageView).avatarUrl!;
    expect((await buy(s, p)).status).toBe(303);
    expect(lastSession().body.branding_settings).toEqual({
      display_name: "Rae Bakes",
      icon: { type: "url", url: `${ORIGIN}${avatar}` },
      logo: { type: "url", url: `${ORIGIN}${avatar}` },
    });
  });

  it("shows the site's icon when the seller's photo is a kind Stripe's checkout refuses (WebP, GIF)", async () => {
    // Stripe refuses a logo or icon whose address doesn't end in .png, .jpg, .jpeg, .jfif, .pjpeg, .pjp or .svg, and
    // then makes no checkout at all (live, 26 Nov: "The logo URL path must end with `.png`, …").
    const s = await shop();
    const p = await addProduct(s);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 1, 2, 3]);
    const up = await call("/api/page/avatar", { method: "POST", cookie: s.cookie, headers: { "content-type": "image/webp" }, body: webp });
    expect(up.status).toBe(200);
    expect(((await up.json()) as PageView).avatarUrl).toMatch(/\.webp$/);
    expect((await buy(s, p)).status).toBe(303);
    expect(lastSession().body.branding_settings).toEqual({
      display_name: "Rae Bakes",
      icon: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
      logo: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
    });
  });

  it("sends a reload of the buy address back to the product's page", async () => {
    // After a refused try, the browser's address is …/buy; reloading it (a GET) used to answer a bare 404.
    const s = await shop();
    const p = await addProduct(s);
    const res = await visit(`/${s.handle}/p/${p.slug}/buy`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/${s.handle}/p/${p.slug}`);
  });

  it("keeps a long page name inside Stripe's limit", async () => {
    const s = await shop();
    expect((await call("/api/page/profile", { method: "PATCH", cookie: s.cookie, json: { displayName: "B".repeat(50) } })).status).toBe(200);
    const p = await addProduct(s);
    expect((await buy(s, p)).status).toBe(303);
    const name = lastSession().body.branding_settings.display_name as string;
    expect(name.length).toBeLessThanOrEqual(BRAND_NAME_MAX);
    expect(name.startsWith("BBBB")).toBe(true);
  });

  it("creates the Checkout Session on the seller's account with exact line items, the fee, the URLs and the policy the buyer accepted", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Sourdough guide", priceCents: 1200 });
    const before = Date.now();
    const res = await buy(s, p);
    expect(res.status).toBe(303);
    const req = lastSession();
    expect(res.headers.get("location")).toBe(fake.checkoutSessions.get(sessionIdOf(res))!.url);
    expect(req.account).toBe(s.account);
    expect(req.body).toMatchObject({
      mode: "payment",
      currency: "usd",
      line_items: [{ quantity: "1", price_data: { currency: "usd", unit_amount: "1200", product_data: { name: "Sourdough guide" } } }],
      payment_intent_data: { application_fee_amount: "48" },
      success_url: `${ORIGIN}/${s.handle}/thanks?session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${ORIGIN}/${s.handle}/p/${p.slug}`,
      allow_promotion_codes: "false",
      custom_text: { submit: { message: "Refund policy: All sales final." } },
      metadata: { page_id: s.pageId, block_id: p.id, bump_block_id: "", discount_code: "", fee_cents: "48", accepted_policy: "All sales final." },
    });
    expect(req.body.line_items).toHaveLength(1);
    expect(req.body).not.toHaveProperty("payment_method_types");
    // No buy now, pay later (the spec's non-goal): excluded, never an allow-list.
    expect(Object.values(req.body.excluded_payment_method_types)).toEqual(expect.arrayContaining(["klarna", "affirm", "afterpay_clearpay", "zip", "paypal"]));
    expect(req.body).not.toHaveProperty("automatic_tax");
    expect(req.body).not.toHaveProperty("discounts");
    // Stripe needs at least 30 minutes; a minute of slack covers the trip there.
    const expires = Number(req.body.expires_at) * 1000;
    expect(expires).toBeGreaterThanOrEqual(before + 30 * MIN);
    expect(expires).toBeLessThanOrEqual(Date.now() + 32 * MIN);

    const o = (await order(sessionIdOf(res)))!;
    expect(o).toMatchObject({ status: "open", page_id: s.pageId, block_id: p.id, bump_block_id: null, stripe_account_id: s.account, amount_cents: 1200, fee_cents: 48, accepted_policy: "All sales final." });
    expect(o.accepted_at).toBeGreaterThanOrEqual(before);
    expect(o.token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(JSON.parse(o.product_json)).toMatchObject({ title: "Sourdough guide", kind: "download", priceCents: 1200, bump: null, discount: null, feeCents: 48, policy: "All sales final." });
  });

  it("takes 4% of the product after the discount, with the order bump and the pay-what-you-want amount, never shipping or tax", async () => {
    const s = await shop();
    fake.setTaxStatus(s.account, "active");
    expect((await call("/api/page/store/settings", { method: "PATCH", cookie: s.cookie, json: { chargeTax: true } })).status).toBe(200);
    expect((await discount(s, { code: "loaf25", percent: 25 })).status).toBe(200);
    const bump = await addProduct(s, { title: "Starter recipe", priceCents: 1000 });
    const main = await addProduct(s, { kind: "physical", title: "Banneton basket", priceCents: 2000, shippingCents: 650, bumpBlockId: bump.id }, []);
    await checkout(s, main, { policy: "1", bump: "1", code: "Loaf25" });
    const req = lastSession();
    expect(req.body.line_items).toEqual([
      { quantity: "1", price_data: { currency: "usd", unit_amount: "1500", product_data: { name: "Banneton basket" } } },
      { quantity: "1", price_data: { currency: "usd", unit_amount: "1000", product_data: { name: "Starter recipe" } } },
    ]);
    // (1500 + 1000) × 4% = 100. Shipping ($6.50) and Stripe Tax aren't in it.
    expect(req.body.payment_intent_data).toEqual({ application_fee_amount: "100" });
    expect(req.body.automatic_tax).toEqual({ enabled: "true" });
    expect(req.body.shipping_options[0].shipping_rate_data.fixed_amount.amount).toBe("650");
    expect(req.body.metadata).toMatchObject({ bump_block_id: bump.id, discount_code: "LOAF25", fee_cents: "100" });
    // A digital bump still needs the buyer's billing address (US only).
    expect(req.body.billing_address_collection).toBe("required");

    // Pay what you want: the buyer's own amount, at or above the smallest.
    const tip = await addProduct(s, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [500, 1000] }, serviceNote: "Thank you!" }, []);
    await checkout(s, tip, { policy: "1", amount: "other", other: "12.34" });
    expect(lastSession().body.line_items[0].price_data.unit_amount).toBe("1234");
    expect(lastSession().body.payment_intent_data).toEqual({ application_fee_amount: "49" });
    await checkout(s, tip, { policy: "1", amount: "1000" });
    expect(lastSession().body.line_items[0].price_data.unit_amount).toBe("1000");
    expect(lastSession().body.payment_intent_data).toEqual({ application_fee_amount: "40" });
  });

  it("charges the amount the buyer types when they pick Other, and the suggestion they pick otherwise", async () => {
    const s = await shop();
    const tip = await addProduct(s, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [500, 1000] }, serviceNote: "Thanks!" }, []);
    const charged = () => lastSession().body.line_items[0].price_data.unit_amount;
    // The sheet as it comes: the first suggestion.
    await checkout(s, tip);
    expect(charged()).toBe("500");
    await checkout(s, tip, { policy: "1", amount: "other", other: "12.34" });
    expect(charged()).toBe("1234");
    await checkout(s, tip, { policy: "1", amount: "1000" });
    expect(charged()).toBe("1000");
    // Typing an amount without picking Other (no script: the first suggestion stays picked): the typed amount wins.
    await checkout(s, tip, { policy: "1", other: "12.34" });
    expect(charged()).toBe("1234");
    // A tip's sheet has no discount code box, and its amount field hints at the smallest amount, not "12.00".
    const tipSheet = await text(await productPage(s, tip));
    expect(tipSheet).not.toContain('name="code"');
    expect(tipSheet).toContain('placeholder="3.00"');
    expect(tipSheet).not.toContain('placeholder="12.00"');
    // With script, typing picks Other and picking a suggestion clears the typed amount.
    const sheet = await text(await productPage(s, tip));
    expect(sheet).toMatch(/<script>[\s\S]*\[name=other\][\s\S]*\[name=amount\][\s\S]*<\/script>/);
    // A typed amount with no choice sent at all (a script, say) is the typed amount.
    expect((await buy(s, tip, { policy: "1", other: "7.50" })).status).toBe(303);
    expect(charged()).toBe("750");
    // No suggestions: only the amount field.
    const open = await addProduct(s, { kind: "tip", title: "Open jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [] }, serviceNote: "Thanks!" }, []);
    expect(sheetOf(await text(await productPage(s, open))).fields.map((f) => f.name)).not.toContain("amount");
    await checkout(s, open, { policy: "1", other: "9" });
    expect(charged()).toBe("900");
  });

  it("offers and sells an order bump only while it's switched on and inside its dates", async () => {
    const s = await shop();
    const bump = await addProduct(s, { title: "Starter recipe", priceCents: 1000 });
    const main = await addProduct(s, { title: "Banneton guide", bumpBlockId: bump.id });
    expect(await text(await productPage(s, main))).toContain("Add <b>Starter recipe</b>");
    const offered = async () => (await text(await productPage(s, main))).includes("Starter recipe");
    const sold = async () => {
      expect((await buy(s, main, { policy: "1", bump: "1" })).status).toBe(303);
      return lastSession().body.line_items.length === 2;
    };
    expect(await sold()).toBe(true);
    expect((await call(`/api/page/blocks/${bump.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: false } })).status).toBe(200);
    expect(await offered()).toBe(false);
    expect(await sold()).toBe(false);
    const past = { startsAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), endsAt: new Date(Date.now() - 86_400_000).toISOString() };
    expect((await call(`/api/page/blocks/${bump.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: true, ...past } })).status).toBe(200);
    expect(await offered()).toBe(false);
    expect(await sold()).toBe(false);
    expect(lastSession().body.metadata.bump_block_id).toBe("");
  });

  it("asks the seller's question on the sheet, needs an answer, checks it, and keeps it with the order and the session", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Portrait print", priceCents: 4000, question: "What name goes on the print?" }, []);
    expect(p.ready).toBe(false);
    const ready = await addProduct(s, { title: "Name print", priceCents: 4000, question: "What name goes on the print?" });
    const html = await text(await productPage(s, ready));
    expect(html).toMatch(/What name goes on the print\?<input type="text" name="answer" required="" maxlength="500"/);
    // A browser won't send it empty or too long; a script can.
    const empty = await buy(s, ready, { policy: "1" });
    expect(empty.status).toBe(400);
    expect(await text(empty)).toContain("Answer the question first: What name goes on the print?");
    const long = await buy(s, ready, { policy: "1", answer: "x".repeat(501) });
    expect(long.status).toBe(400);
    expect(await text(long)).toContain("Keep your answer to 500 characters.");
    const blocked = await fromSheet(s, ready, { policy: "1", answer: "bad slogan" });
    expect(blocked.status).toBe(422);
    expect(await text(blocked)).toContain("Community Guidelines");
    expect(sessionsMade()).toHaveLength(0);
    const sid = await checkout(s, ready, { policy: "1", answer: "  Rae Baker  " });
    expect(lastSession().body.metadata.answer).toBe("Rae Baker");
    expect(JSON.parse((await order(sid))!.product_json)).toMatchObject({ question: "What name goes on the print?", answer: "Rae Baker" });
    // The longest answer fits Stripe's 500-character metadata.
    await checkout(s, ready, { policy: "1", answer: "y".repeat(500) });
    expect(lastSession().body.metadata.answer).toHaveLength(500);
  });

  it("checks a buyer's answer against the word list only: no AI check, and nothing written to reports", async () => {
    const asked: string[] = [];
    setContentChecker({
      text: async (_p, t) => (asked.push(t), t.includes("unsafe-test") ? "unsafe" : t.includes("unchecked-test") ? "unchecked" : "safe"),
      image: async () => "safe",
    });
    const s = await shop();
    const p = await addProduct(s, { title: "Name print", priceCents: 4000, question: "What name goes on the print?" });
    const free = await addProduct(s, { title: "Free card", priceCents: null, question: "Who is it for?" });
    asked.length = 0;
    await checkout(s, p, { policy: "1", answer: "unsafe-test Rae" });
    expect((await fromSheet(s, free, { email: "fan@example.com", answer: "unchecked-test Pat" })).status).toBe(303);
    expect(asked).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE details LIKE '%unchecked-test Pat%' OR details LIKE '%unsafe-test Rae%'").first()).toEqual({ n: 0 });
    // The email is checked before the answer.
    const neither = await buy(s, free, {});
    expect(neither.status).toBe(400);
    expect(await text(neither)).toContain("Enter a valid email address.");
  });

  it("refuses the choices the fee depends on when they're wrong, before Stripe's page opens", async () => {
    const s = await shop();
    const tip = await addProduct(s, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [500] }, serviceNote: "Thanks!" }, []);
    const p = await addProduct(s, { title: "Guide" });
    const refused = async (res: Response, status: number, message: string) => {
      expect(res.status).toBe(status);
      const html = await text(res);
      expect(html).toContain(message);
      // The sheet comes back with the message, ready to try again.
      expect(html).toContain('name="policy"');
    };
    // A browser won't send the sheet with the box unticked (it's required), but a script can.
    await refused(await buy(s, p, {}), 400, "Tick the box to agree to the refund policy.");
    await refused(await fromSheet(s, tip, { policy: "1", amount: "other", other: "2.99" }), 400, "The smallest amount is $3.00.");
    await refused(await fromSheet(s, tip, { policy: "1", amount: "other", other: "lots" }), 400, "Enter an amount in dollars, like 5 or 12.50.");
    // An amount the sheet never offered.
    await refused(await buy(s, tip, { policy: "1", amount: "250" }), 400, "The smallest amount is $3.00.");
    await refused(await fromSheet(s, p, { policy: "1", code: "NOPE1" }), 400, "That code doesn't work. Check it and try again.");
    // Codes never apply to tips: refused, whether or not the code exists.
    await refused(await buy(s, tip, { policy: "1", code: "NOPE1" }), 400, "Codes don't work on tips.");
    expect((await discount(s, { code: "TIPFREE", percent: 100 })).status).toBe(200);
    await refused(await buy(s, tip, { policy: "1", code: "TIPFREE" }), 400, "Codes don't work on tips.");
    // A bump the product doesn't offer is ignored, never added.
    expect((await buy(s, p, { policy: "1", bump: "1" })).status).toBe(303);
    expect(lastSession().body.line_items).toHaveLength(1);
    expect(sessionsMade()).toHaveLength(1);
  });

  it("refuses a code that's expired or used up, and one that brings the price under $0.50; codes match in any case", async () => {
    const s = await shop();
    const p = await addProduct(s, { priceCents: 1000 });
    expect((await discount(s, { code: "OLDBREAD", percent: 10 })).status).toBe(200);
    expect((await discount(s, { code: "ONCE", cents: 200, maxUses: 1 })).status).toBe(200);
    expect((await discount(s, { code: "BIGOFF", cents: 980 })).status).toBe(200);
    await env.DB.prepare("UPDATE discount_codes SET ends_at = ? WHERE page_id = ? AND code = 'OLDBREAD'").bind(Date.now() - 1000, s.pageId).run();
    const expired = await fromSheet(s, p, { policy: "1", code: "oldbread" });
    expect(expired.status).toBe(400);
    expect(await text(expired)).toContain("That code doesn't work anymore.");
    await checkout(s, p, { policy: "1", code: "once" });
    expect(lastSession().body.line_items[0].price_data.unit_amount).toBe("800");
    // Uses count when an order is paid, not when checkout starts.
    expect(await env.DB.prepare("SELECT uses FROM discount_codes WHERE page_id = ? AND code = 'ONCE'").bind(s.pageId).first()).toEqual({ uses: 0 });
    await env.DB.prepare("UPDATE discount_codes SET uses = 1 WHERE page_id = ? AND code = 'ONCE'").bind(s.pageId).run();
    const used = await fromSheet(s, p, { policy: "1", code: "ONCE" });
    expect(used.status).toBe(400);
    expect(await text(used)).toContain("That code doesn't work anymore.");
    const tooLow = await fromSheet(s, p, { policy: "1", code: "bigoff" });
    expect(tooLow.status).toBe(400);
    expect(await text(tooLow)).toContain("A discount can't bring the price under $0.50.");
    expect(sessionsMade()).toHaveLength(1);
  });

  it("takes no fee while the page's Pro plan is active or trialing", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const pro = (status: string, periodEnd: number) =>
      env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_1', 'sub_1', ?, ?)").bind(s.pageId, status, periodEnd).run();
    await pro("active", Date.now() + 86_400_000);
    const sid = await checkout(s, p);
    // Stripe takes no application fee of 0: leaving it out is a fee of nothing.
    expect(lastSession().body).not.toHaveProperty("payment_intent_data");
    expect(lastSession().body.metadata.fee_cents).toBe("0");
    expect((await order(sid))!.fee_cents).toBe(0);
    await pro("trialing", Date.now() + 86_400_000);
    await checkout(s, p);
    expect(lastSession().body).not.toHaveProperty("payment_intent_data");
    // Ended more than 3 days ago (a late renewal webhook gets 3 days), or not paid for: the fee is back.
    for (const [status, end] of [["active", Date.now() - 3 * 86_400_000 - 1000], ["past_due", Date.now() + 86_400_000], ["canceled", Date.now() + 86_400_000]] as const) {
      await pro(status, end);
      await checkout(s, p);
      expect(lastSession().body.payment_intent_data).toEqual({ application_fee_amount: "48" });
    }
  });

  it("refuses a sold-out product; an open checkout holds the last one for 30 minutes", async () => {
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });
    const sid = await checkout(s, p);
    const page = await text(await productPage(s, p));
    expect(page).toContain("Sold out");
    expect(page).not.toContain(`action="/${s.handle}/p/${p.slug}/buy"`);
    // A buyer who opened the page before it sold out sends the sheet anyway.
    const res = await buy(s, p);
    expect(res.status).toBe(422);
    expect(await text(res)).toContain("Sold out");
    expect(sessionsMade()).toHaveLength(1);
    // The buyer walked away: after 30 minutes the hold ends.
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE checkout_session_id = ?").bind(Date.now() - 32 * MIN, sid).run();
    expect(await text(await productPage(s, p))).not.toContain("Sold out");
    const again = await checkout(s, p);
    // Paid sells it out for good.
    fake.paySession(again);
    expect((await thanks(s, `session=${again}`)).status).toBe(200);
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE checkout_session_id = ?").bind(Date.now() - 60 * MIN, again).run();
    expect((await buy(s, p)).status).toBe(422);
    // The editor counts paid orders and live holds, never stale ones.
    expect(findProduct(await svc.getPageById(db(), s.pageId), p.id)).toMatchObject({ sold: 1, soldOut: true });
  });

  it("doesn't sell the last one twice when two buyers check out at the same moment", async () => {
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });
    // Another buyer's payment lands while this buyer's Checkout Session is being made.
    setStripeFetch(async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/v1/checkout/sessions") {
        await env.DB.prepare(
          "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, ?, ?, ?, '{}', 'first@example.com', 1200, 'paid', ?, ?, ?)",
        ).bind(`ord_first_${p.id}`, s.pageId, p.id, s.account, `cs_first_${p.id}`, `tok_first_${p.id}`, Date.now()).run();
      }
      return fake.fetch(input, init);
    });
    const res = await buy(s, p);
    expect(res.status).toBe(422);
    expect(await text(res)).toContain("Sold out");
    // The session that lost is closed at Stripe, and holds nothing here.
    const made = sessionsMade();
    expect(made).toHaveLength(1);
    expect(fake.requests.at(-1)).toMatchObject({ method: "POST", path: expect.stringMatching(/^\/v1\/checkout\/sessions\/[^/]+\/expire$/), account: s.account });
    expect([...fake.checkoutSessions.values()].every((x) => x.status === "expired")).toBe(true);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first()).toEqual({ n: 1 });
  });

  it("sends a double tap on Buy to one Checkout Session: the second tap goes where the first did, even for the last one", async () => {
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });
    const html = await text(await productPage(s, p));
    expect(sheetOf(html).fields.find((f) => f.name === "nonce")!.value).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    // One tap, then the same sheet sent again (a second tap, or the browser sending it again).
    const first = await send(html, { policy: "1" });
    const again = await send(html, { policy: "1" });
    expect([first.status, again.status]).toEqual([303, 303]);
    expect(again.headers.get("location")).toBe(first.headers.get("location"));
    expect(sessionsMade()).toHaveLength(1);
    expect(sessionsMade()[0]!.idempotencyKey).toMatch(/^stomp-checkout-[0-9a-f]{64}$/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first()).toEqual({ n: 1 });
    expect([...fake.checkoutSessions.values()].map((x) => x.status)).toEqual(["open"]);
  });

  it("sends two taps at the same moment to one Checkout Session, with one order", async () => {
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });
    const html = await text(await productPage(s, p));
    const [a, b] = await Promise.all([send(html, { policy: "1" }), send(html, { policy: "1" })]);
    expect([a.status, b.status]).toEqual([303, 303]);
    expect(b.headers.get("location")).toBe(a.headers.get("location"));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first()).toEqual({ n: 1 });
    expect([...fake.checkoutSessions.values()].map((x) => x.status)).toEqual(["open"]);
  });

  it("makes a new Checkout Session when the buyer changes their choices on the same sheet (back from Stripe)", async () => {
    const s = await shop();
    const p = await addProduct(s, { priceCents: null, pwyw: { minCents: 300, suggestedCents: [] } });
    const html = await text(await productPage(s, p));
    const five = await send(html, { policy: "1", other: "5" });
    const eight = await send(html, { policy: "1", other: "8" });
    expect(eight.headers.get("location")).not.toBe(five.headers.get("location"));
    expect((await order(sessionIdOf(five)))!.amount_cents).toBe(500);
    expect((await order(sessionIdOf(eight)))!.amount_cents).toBe(800);
  });

  it("opens no order for a product the seller deleted while its Checkout Session was being made", async () => {
    const s = await shop();
    const p = await addProduct(s);
    setStripeFetch(async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/v1/checkout/sessions") await env.DB.prepare("DELETE FROM blocks WHERE id = ?").bind(p.id).run();
      return fake.fetch(input, init);
    });
    const res = await buy(s, p);
    expect(res.status).toBe(404);
    expect(await text(res)).toContain("This product isn't for sale any more.");
    expect([...fake.checkoutSessions.values()].every((x) => x.status === "expired")).toBe(true);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first()).toEqual({ n: 0 });
  });

  it("shows a plain message when Stripe doesn't answer, never Stripe's own words, and keeps no order", async () => {
    const s = await shop();
    const p = await addProduct(s);
    quiet();
    setStripeFetch(async () => Response.json({ error: { type: "api_error", message: "Internal stripe kaboom acct_secret" } }, { status: 500, headers: { "stripe-should-retry": "false" } }));
    const res = await buy(s, p);
    expect(res.status).toBe(503);
    const html = await text(res);
    expect(html).toContain("Checkout isn't available right now. Try again in a minute.");
    expect(html).not.toContain("kaboom");
    expect(html).toContain(`action="/${s.handle}/p/${p.slug}/buy"`);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(p.id).first()).toEqual({ n: 0 });
  });

  it("only takes the form from stomp.to's own page, and slows down a visitor who keeps trying", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const foreign = await call(`/${s.handle}/p/${p.slug}/buy`, { method: "POST", headers: { origin: "https://evil.test", "content-type": "application/x-www-form-urlencoded" }, body: "policy=1", cf: { country: "US" } } as RequestInit);
    expect(foreign.status).toBe(403);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await buy(s, p, {}, { ip: "203.0.113.77" })).status);
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses[5]).toBe(429);
    expect(sessionsMade()).toHaveLength(0);
  });
});

describe("free products", () => {
  it("skip Stripe and deliver at once; the opt-in subscribes with its own confirmation", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null }, ["zine.pdf", "cover.pdf"]);
    const page = await text(await productPage(s, p));
    expect(page).toContain("Free");
    expect(page).toContain("Send me updates from Rae Bakes");
    const res = await fromSheet(s, p, { email: "Fan@Example.com", updates: "1" });
    expect(res.status).toBe(303);
    const token = new URL(res.headers.get("location")!, ORIGIN).searchParams.get("order")!;
    const o = (await orderByToken(token))!;
    expect(o).toMatchObject({ status: "paid", amount_cents: 0, fee_cents: 0, buyer_email: "fan@example.com", page_id: s.pageId, block_id: p.id });
    const files = await filesOf(o.id);
    expect(files.map((f) => f.name)).toEqual(["cover.pdf", "zine.pdf"]);
    expect(files.map((f) => f.file_id).sort()).toEqual(p.files.map((f) => f.id).sort());
    expect(files.every((f) => f.file_key.startsWith(`products/${s.pageId}/${p.id}/`))).toBe(true);
    expect(fake.requests).toHaveLength(0);
    // The opt-in starts the usual double opt-in: pending until the buyer confirms.
    expect(await env.DB.prepare("SELECT status FROM subscribers WHERE page_id = ? AND email = 'fan@example.com'").bind(s.pageId).first()).toEqual({ status: "pending" });

    const done = await thanks(s, `order=${token}`);
    expect(done.status).toBe(200);
    const html = await text(done);
    expect(html).toContain("zine.pdf");
    expect(html).toContain(`href="/d/${token}/${p.files.find((f) => f.name === "zine.pdf")!.id}"`);
    expect(done.headers.get("cache-control")).toContain("private");
    expect(html).toContain('content="noindex');
  });

  it("without the opt-in, the buyer isn't subscribed; an email is required", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    // The email field is required in the browser; a script can still send it empty.
    const missing = await buy(s, p, { email: "" });
    expect(missing.status).toBe(400);
    expect(await text(missing)).toContain("Enter a valid email address.");
    expect((await fromSheet(s, p, { email: "quiet@example.com" })).status).toBe(303);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE page_id = ?").bind(s.pageId).first()).toEqual({ n: 0 });
  });

  it("a discount that brings a paid product to $0 asks for an email, then delivers without Stripe", async () => {
    const s = await shop();
    const p = await addProduct(s, { priceCents: 1500 });
    expect((await discount(s, { code: "FRIEND", percent: 100 })).status).toBe(200);
    const ask = await fromSheet(s, p, { policy: "1", code: "friend" });
    expect(ask.status).toBe(200);
    const html = await text(ask);
    expect(html).toContain('name="email"');
    expect(html).toContain('value="FRIEND"');
    // The sheet that came back carries the choices; the buyer adds where to send it.
    const res = await send(html, { email: "pal@example.com" });
    expect(res.status).toBe(303);
    const token = new URL(res.headers.get("location")!, ORIGIN).searchParams.get("order")!;
    expect(await orderByToken(token)).toMatchObject({ status: "paid", amount_cents: 0, fee_cents: 0, accepted_policy: "All sales final." });
    expect(fake.requests).toHaveLength(0);
    // A free order is paid at once, so the code's use counts now.
    expect(await env.DB.prepare("SELECT uses FROM discount_codes WHERE page_id = ? AND code = 'FRIEND'").bind(s.pageId).first()).toEqual({ uses: 1 });
  });

  it("a discount can't bring something that ships to $0: the sheet says so, nothing is ordered", async () => {
    const s = await shop();
    expect((await discount(s, { code: "FRIEND", percent: 100 })).status).toBe(200);
    const mug = await addProduct(s, { kind: "physical", title: "Mug", priceCents: 1800, shippingCents: 500 }, []);
    const res = await fromSheet(s, mug, { policy: "1", code: "friend" });
    expect(res.status).toBe(400);
    const html = await text(res);
    expect(html).toContain("A discount can't bring something that ships down to $0: your address is collected when you pay.");
    expect(html).not.toContain("Your code makes this free");
    // Sent with an email anyway (a script, or the email step of a sheet from before): still refused.
    expect((await buy(s, mug, { policy: "1", code: "FRIEND", email: "pal@example.com" })).status).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(mug.id).first()).toEqual({ n: 0 });
    expect(fake.requests).toHaveLength(0);

    // A physical order bump has its own price, so a code on the main product never takes the order to $0: it goes to
    // Stripe, which collects the US address.
    const guide = await addProduct(s, { title: "Glaze guide", priceCents: 900, bumpBlockId: mug.id });
    const sid = await checkout(s, guide, { policy: "1", code: "friend", bump: "1" });
    expect(lastSession().body).toMatchObject({ shipping_address_collection: { allowed_countries: ["US"] } });
    expect(await order(sid)).toMatchObject({ amount_cents: 1800, bump_block_id: mug.id });
  });

  it("refuses a physical order bump that would make the order $0 (a $0 price written straight into the data)", async () => {
    const s = await shop();
    expect((await discount(s, { code: "FRIEND", percent: 100 })).status).toBe(200);
    const mug = await addProduct(s, { kind: "physical", title: "Mug", priceCents: 1800, shippingCents: 500 }, []);
    await env.DB.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.priceCents', 0) WHERE id = ?").bind(mug.id).run();
    const guide = await addProduct(s, { title: "Glaze guide", priceCents: 900, bumpBlockId: mug.id });
    const res = await buy(s, guide, { policy: "1", code: "FRIEND", bump: "1", email: "pal@example.com" });
    expect(res.status).toBe(400);
    expect(await text(res)).toContain("A discount can't bring something that ships down to $0: your address is collected when you pay.");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE block_id = ?").bind(guide.id).first()).toEqual({ n: 0 });
  });

  it("ask the seller's question too", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null, question: "Which city are you in?" });
    expect((await buy(s, p, { email: "fan@example.com" })).status).toBe(400);
    const res = await fromSheet(s, p, { email: "fan@example.com", answer: "Portland" });
    expect(res.status).toBe(303);
    const token = new URL(res.headers.get("location")!, ORIGIN).searchParams.get("order")!;
    expect(JSON.parse((await orderByToken(token))!.product_json)).toMatchObject({ question: "Which city are you in?", answer: "Portland" });
    // A code that makes a paid product free carries the answer to the email step.
    const s2 = await shop();
    expect((await discount(s2, { code: "GIFT", percent: 100 })).status).toBe(200);
    const paid = await addProduct(s2, { priceCents: 900, question: "Which city are you in?" });
    const ask = await text(await fromSheet(s2, paid, { policy: "1", code: "gift", answer: "Austin" }));
    const done = await send(ask, { email: "pal@example.com" });
    expect(done.status).toBe(303);
    const gift = (await orderByToken(new URL(done.headers.get("location")!, ORIGIN).searchParams.get("order")!))!;
    expect(JSON.parse(gift.product_json)).toMatchObject({ answer: "Austin" });
  });

  it("respect a quantity limit", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null, quantity: 1 });
    const opened = await text(await productPage(s, p));
    expect((await fromSheet(s, p, { email: "one@example.com" })).status).toBe(303);
    // A second buyer had the page open before the first one got it.
    const res = await send(opened, { email: "two@example.com" });
    expect(res.status).toBe(422);
    expect(await text(res)).toContain("Sold out");
  });
});

describe("the thank-you page", () => {
  it("shows 'Finishing up…' while the payment lands, then the downloads, and never an error", async () => {
    const s = await shop();
    expect((await discount(s, { code: "SAVE2", cents: 200 })).status).toBe(200);
    const p = await addProduct(s, { priceCents: 1200 }, ["loaves.pdf"]);
    const sid = await checkout(s, p, { policy: "1", code: "SAVE2" });
    const { res: waiting, cookie } = await arrive(s, `session=${sid}`);
    expect(waiting.status).toBe(200);
    const html = await text(waiting);
    expect(html).toContain("Finishing up…");
    // It looks again from the plain address (the cookie says which order).
    expect(html).toMatch(new RegExp(`<meta http-equiv="refresh" content="3;url=/${s.handle}/thanks\\?n=1"`));
    expect(waiting.headers.get("cache-control")).toContain("private");
    expect(html).toContain('content="noindex');
    // About a minute later it stops asking.
    const later = await text(await reload(`/${s.handle}/thanks?n=20`, cookie));
    expect(later).toContain("Your receipt is on its way by email.");
    expect(later).not.toContain('http-equiv="refresh"');
    // Stripe answering errors still isn't an error for the buyer, arriving or reloading.
    quiet();
    setStripeFetch(async () => new Response("down", { status: 503, headers: { "stripe-should-retry": "false" } }));
    const flaky = await reload(`/${s.handle}/thanks?n=2`, cookie);
    expect(flaky.status).toBe(200);
    expect(await text(flaky)).toContain("Finishing up…");
    expect(await text((await arrive(s, `session=${sid}`)).res)).toContain("Finishing up…");
    setStripeFetch(fake.fetch);

    fake.paySession(sid, { email: "Buyer@Example.com", country: "US", state: "OR" });
    // The next reload (from the plain address) finds it paid.
    const done = await reload(`/${s.handle}/thanks?n=3`, cookie);
    expect(done.status).toBe(200);
    const page = await text(done);
    const o = (await order(sid))!;
    expect(page).toContain("loaves.pdf");
    expect(page).toContain(`href="/d/${o.token}/${p.files[0]!.id}"`);
    expect(page).not.toContain("Finishing up…");
    expect(o).toMatchObject({ status: "paid", buyer_email: "buyer@example.com", amount_cents: 1000, fee_cents: 40, billing_state: "OR", payment_intent_id: fake.checkoutSessions.get(sid)!.payment_intent });
    expect((await filesOf(o.id)).map((f) => f.name)).toEqual(["loaves.pdf"]);
    expect(await env.DB.prepare("SELECT uses FROM discount_codes WHERE page_id = ? AND code = 'SAVE2'").bind(s.pageId).first()).toEqual({ uses: 1 });

    // Refreshing changes nothing: one order, one file, one use, one sale in Oregon.
    const day = new Date().toISOString().slice(0, 10);
    const oregon = await env.DB.prepare("SELECT count, cents FROM state_totals WHERE state = 'OR' AND day = ?").bind(day).first<{ count: number; cents: number }>();
    await thanks(s, `session=${sid}`);
    await reload(`/${s.handle}/thanks`, cookie);
    expect(await env.DB.prepare("SELECT count, cents FROM state_totals WHERE state = 'OR' AND day = ?").bind(day).first()).toEqual(oregon);
    expect(await filesOf(o.id)).toHaveLength(1);
    expect(await env.DB.prepare("SELECT uses FROM discount_codes WHERE page_id = ? AND code = 'SAVE2'").bind(s.pageId).first()).toEqual({ uses: 1 });
  });

  it("answers 404 for a session or order it doesn't know, and finds a known one under the page's current handle", async () => {
    const s = await shop();
    const other = await shop();
    const sid = await checkout(other, await addProduct(other));
    expect((await thanks(s, "session=cs_test_nope")).status).toBe(404);
    expect((await thanks(s, "order=nope")).status).toBe(404);
    // The plain address with no order to show still thanks the buyer (their receipt comes by email).
    expect(await text(await thanks(s, ""))).toContain("Thanks. Your receipt is on its way by email.");
    expect((await visit(`/nosuchhandle1/thanks?session=cs_test_nope`)).status).toBe(404);
    // Another page's order under this handle goes to its own page.
    const wrong = await arrive(s, `session=${sid}`);
    expect(wrong.first.headers.get("location")).toBe(`/${other.handle}/thanks`);
    expect(await text(wrong.res)).toContain("Finishing up…");
    // The page's handle changed while the buyer was paying (stomp.to support can do that): the order is still found.
    const renamed = uniqueHandle("renamed");
    await env.DB.prepare("UPDATE pages SET handle = ? WHERE id = ?").bind(renamed, other.pageId).run();
    const moved = await arrive(other, `session=${sid}`);
    expect(moved.first.headers.get("location")).toBe(`/${renamed}/thanks`);
    expect(await text(moved.res)).toContain("Finishing up…");
    // An order that isn't there, named in the link, is still not found.
    expect((await visit(`/${renamed}/thanks?order=stale-token`)).status).toBe(404);
  });

  it("keeps the order's secret out of the address the page's trackers see", async () => {
    const s = await shop();
    await svc.updateSettings(db(), s.pageId, { metaPixelId: "1234567890123456", gaMeasurementId: "G-AB12CD34" });
    const p = await addProduct(s, { priceCents: 1200 });
    const sid = await checkout(s, p);
    fake.paySession(sid);
    const { first, res, cookie } = await arrive(s, `session=${sid}`);
    // Stripe's link only leaves a cookie and goes on to the plain address, where the trackers run.
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe(`/${s.handle}/thanks`);
    expect(await first.text()).not.toContain("googletagmanager");
    const set = first.headers.get("set-cookie")!;
    for (const part of [/HttpOnly/i, /Secure/i, /SameSite=Lax/i, new RegExp(`Path=/${s.handle}/thanks(;|$)`), /Max-Age=3600/i]) expect(set).toMatch(part);
    for (const r of [first, res]) expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const page = await text(res);
    // Meta's automatic events would report the download buttons' links: they're off before the pixel starts.
    expect(page).toMatch(/window\.fbq\("set", "autoConfig", false, ids\.pixel\);\s*window\.fbq\("init", ids\.pixel\);/);
    // The purchase is reported under an id that opens nothing, the same on every reload.
    const o = (await order(sid))!;
    const idsIn = (html: string) => [...html.matchAll(/"(?:transaction_id|eventID)":"([^"]+)"/g)].map((m) => m[1]!);
    const ids = async (r: Response) => idsIn(await text(r));
    const reported = idsIn(page);
    expect(reported).toHaveLength(2);
    expect(new Set(reported).size).toBe(1);
    for (const secret of [o.id, o.token, sid]) expect(reported[0]).not.toContain(secret);
    expect(await ids(await reload(`/${s.handle}/thanks`, cookie))).toEqual(reported);
    // A free order arrives the same way.
    const freeShop = await shop({ seller: false });
    const free = await addProduct(freeShop, { title: "Free zine", priceCents: null });
    const claimed = await fromSheet(freeShop, free, { email: "fan@example.com" });
    const token = new URL(claimed.headers.get("location")!, ORIGIN).searchParams.get("order")!;
    const arrived = await arrive(freeShop, `order=${token}`);
    expect(arrived.first.status).toBe(303);
    expect(arrived.first.headers.get("location")).toBe(`/${freeShop.handle}/thanks`);
    expect(await text(arrived.res)).toContain(`href="/d/${token}/`);
  });

  it("thanks a buyer whose browser refuses cookies, never 'Order not found'", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sid = await checkout(s, p);
    fake.paySession(sid);
    const { first } = await arrive(s, `session=${sid}`);
    // The browser drops the cookie and follows the redirect without it.
    const res = await visit(first.headers.get("location")!);
    expect(res.status).toBe(200);
    const html = await text(res);
    expect(html).toContain("Thanks. Your receipt is on its way by email.");
    expect(html).toContain('content="noindex');
    expect(html).not.toContain("guide.pdf");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    // A cookie for an order that's gone counts as none.
    expect(await text(await reload(`/${s.handle}/thanks`, "stomp_order=gone"))).toContain("Thanks. Your receipt is on its way by email.");
  });

  it("opens a free order only by its token, never as a checkout session", async () => {
    const s = await shop({ seller: false });
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    const res = await fromSheet(s, p, { email: "fan@example.com" });
    const o = (await orderByToken(new URL(res.headers.get("location")!, ORIGIN).searchParams.get("order")!))!;
    expect(o.checkout_session_id).toBe(`free_${o.id}`);
    expect((await visit(`/${s.handle}/thanks?session=${o.checkout_session_id}`)).status).toBe(404);
  });

  it("writes no session ids or tokens to the log when Stripe fails", async () => {
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });
    const sid = await checkout(s, p);
    const o = (await order(sid))!;
    const lines = quiet();
    // Stripe's own error names the session.
    setStripeFetch(async () => Response.json({ error: { type: "invalid_request_error", message: `No such checkout.session: '${sid}'` } }, { status: 404, headers: { "stripe-should-retry": "false" } }));
    const { res, cookie } = await arrive(s, `session=${sid}`);
    expect(await text(res)).toContain("Finishing up…");
    await reload(`/${s.handle}/thanks`, cookie);
    // A lost race whose session can't be closed at Stripe.
    const q = await addProduct(s, { quantity: 1, title: "Last loaf" });
    setStripeFetch(async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.endsWith("/expire")) return Response.json({ error: { type: "api_error", message: `Can't expire ${path.split("/")[4]}` } }, { status: 500, headers: { "stripe-should-retry": "false" } });
      if (req.method === "POST" && path === "/v1/checkout/sessions") {
        await env.DB.prepare(
          "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, ?, ?, ?, '{}', 'first@example.com', 1200, 'paid', ?, ?, ?)",
        ).bind(`ord_lost_${q.id}`, s.pageId, q.id, s.account, `cs_lost_${q.id}`, `tok_lost_${q.id}`, Date.now()).run();
      }
      return fake.fetch(input, init);
    });
    expect((await fromSheet(s, q)).status).toBe(422);
    const lost = [...fake.checkoutSessions.keys()].at(-1)!;
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) for (const secret of [sid, o.token, lost]) expect(line).not.toContain(secret);
  });

  it("refunds a digital sale whose billing country isn't the US, with stomp.to's fee, and delivers nothing", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sid = await checkout(s, p);
    fake.paySession(sid, { country: "CA", state: "ON" });
    const res = await thanks(s, `session=${sid}`);
    expect(res.status).toBe(200);
    const html = await text(res);
    expect(html).toContain("couldn't be completed outside the US");
    expect(html).toContain("refunded");
    expect(html).not.toContain("guide.pdf");
    const o = (await order(sid))!;
    expect(o.status).toBe("refunded");
    expect(await filesOf(o.id)).toEqual([]);
    const refunds = fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds");
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ account: s.account, body: { payment_intent: o.payment_intent_id, refund_application_fee: "true" } });
    // Asking again doesn't refund twice.
    await thanks(s, `session=${sid}`);
    expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds")).toHaveLength(1);
  });

  it("says sales tax comes on top, on the product's page, only when the seller charges it", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Guide" });
    expect(await text(await productPage(s, p))).not.toContain("sales tax");
    await env.DB.prepare("INSERT INTO store_settings (page_id, refund_policy, refund_text, charge_tax, updated_at) VALUES (?, 'final', '', 1, ?) ON CONFLICT (page_id) DO UPDATE SET charge_tax = 1").bind(s.pageId, Date.now()).run();
    expect(await text(await productPage(s, p))).toContain("Plus sales tax where it applies.");
  });

  it("keeps the shipping address of a physical order, and says the seller ships it", async () => {
    const s = await shop();
    const p = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
    const sid = await checkout(s, p);
    fake.paySession(sid, { country: "US", state: "WA", shipping: { name: "Pat Baker", line1: "1 Main St", city: "Seattle", state: "WA", postal_code: "98101", country: "US" } });
    const html = await text(await thanks(s, `session=${sid}`));
    expect(html).toContain("The seller will ship it to you.");
    const o = (await order(sid))!;
    expect(o).toMatchObject({ status: "paid", shipping_state: "WA", amount_cents: 3650, fee_cents: 120 });
    expect(JSON.parse(o.shipping_json!)).toMatchObject({ name: "Pat Baker", address: { line1: "1 Main St", city: "Seattle", state: "WA", postal_code: "98101", country: "US" } });
    // Sales per state count where it ships.
    const day = new Date().toISOString().slice(0, 10);
    expect((await env.DB.prepare("SELECT count FROM state_totals WHERE state = 'WA' AND day = ?").bind(day).first<{ count: number }>())!.count).toBeGreaterThanOrEqual(1);
  });

  it("shows the seller's note after a call, service or tip", async () => {
    const s = await shop();
    const p = await addProduct(s, { kind: "service", title: "Bread call", priceCents: 5000, serviceNote: "Book your time at https://cal.com/rae" }, []);
    const sid = await checkout(s, p);
    fake.paySession(sid);
    const html = await text(await thanks(s, `session=${sid}`));
    expect(html).toMatch(/Book your time at <a href="https:\/\/cal\.com\/rae"[^>]*>https:\/\/cal\.com\/rae<\/a>/);
  });

  it("starts Meta Pixel without its automatic events on the store's pages, and leaves the profile's pixel as it was", async () => {
    const s = await shop();
    const p = await addProduct(s);
    await svc.updateSettings(db(), s.pageId, { metaPixelId: "1234567890123456", gaMeasurementId: "G-AB12CD34" });
    const product = await text(await productPage(s, p));
    // The product page asks first too, with the same banner and script as the profile.
    expect(product).toMatch(/<div id="consent" class="consent-bar"[^>]*hidden/);
    expect(product).toContain('data-consent="ask"');
    expect(product).toMatch(/window\.fbq\("set", "autoConfig", false, ids\.pixel\);\s*window\.fbq\("init", ids\.pixel\);/);
    const profile = await text(await visit(`/${s.handle}`));
    expect(profile).toContain('window.fbq("init", ids.pixel);');
    expect(profile).not.toContain("autoConfig");
  });

  it("sends Meta Pixel's Purchase and GA4's purchase with the value in USD, only once the visitor accepts cookies", async () => {
    const s = await shop();
    const p = await addProduct(s, { priceCents: 1200 });
    const sid = await checkout(s, p);
    fake.paySession(sid);
    const plain = await text(await thanks(s, `session=${sid}`));
    expect(plain).not.toContain("fbevents");
    expect(plain).not.toContain('id="consent"');
    await svc.updateSettings(db(), s.pageId, { metaPixelId: "1234567890123456", gaMeasurementId: "G-AB12CD34" });
    const html = await text(await thanks(s, `session=${sid}`));
    // The same banner and page script as the profile: nothing loads before Accept.
    expect(html).toMatch(/<div id="consent" class="consent-bar"[^>]*hidden/);
    expect(html).toContain(`"stomp-consent:" + ${JSON.stringify(s.pageId)}`);
    expect(html).not.toMatch(/<script[^>]+src="https:\/\/(www\.googletagmanager|connect\.facebook)/);
    expect(html).toMatch(/fbq\("track", "Purchase", \{"value":12,"currency":"USD"/);
    expect(html).toMatch(/gtag\("event", "purchase", \{"transaction_id":"[^"]+","value":12,"currency":"USD"/);
    // Not while it's still finishing up.
    const sid2 = await checkout(s, p);
    expect(await text(await thanks(s, `session=${sid2}`))).not.toContain('"Purchase"');
  });
});

describe("the product card on the page", () => {
  it("shows a ready product's image, title, price and a button to its page; not-ready, retired and switched-off products don't show", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Sourdough guide", priceCents: 1200, compareAtCents: 2000 });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    const withImage = findProduct((await (await call(`/api/page/blocks/${p.id}/gallery`, { method: "POST", cookie: s.cookie, headers: { "content-type": "image/png" }, body: png })).json()) as PageView, p.id);
    const tip = await addProduct(s, { kind: "tip", title: "Tip jar", priceCents: undefined, pwyw: { minCents: 300, suggestedCents: [] }, serviceNote: "Thanks!" }, []);
    const free = await addProduct(s, { title: "Free zine", priceCents: null });
    const notReady = await addProduct(s, { title: "Unfinished pack" }, []);
    const retired = await addProduct(s, { title: "Old pack" });
    await env.DB.prepare(
      "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, ?, ?, ?, '{}', 'b@example.com', 500, 'paid', ?, ?, ?)",
    ).bind(`ord_${retired.id}`, s.pageId, retired.id, s.account, `cs_${retired.id}`, `tok_${retired.id}`, Date.now()).run();
    expect((await call(`/api/page/blocks/${retired.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);

    const html = await text(await visit(`/${s.handle}`));
    expect(html).toContain(`href="/${s.handle}/p/${p.slug}"`);
    expect(html).toContain("Sourdough guide");
    expect(html).toContain(withImage.images[0]!.url);
    expect(html).toMatch(/\$12\.00\s*<s>\$20\.00<\/s>/);
    expect(html).toContain(`href="/${s.handle}/p/${tip.slug}"`);
    expect(html).toContain("Pay what you want");
    expect(html).toContain("From $3.00");
    expect(html).toContain(`href="/${s.handle}/p/${free.slug}"`);
    expect(html).toContain("Free");
    expect(html).not.toContain("Unfinished pack");
    expect(html).not.toContain(`/p/${notReady.slug}"`);
    expect(html).not.toContain("Old pack");
    // Clicks on the card count like any other block.
    expect(html).toContain(`data-b="${p.id}"`);
    // Outside the US, paid products say where they're sold; free ones don't.
    const abroad = await text(await visit(`/${s.handle}`, "GB"));
    expect(abroad).toContain("Available in the US");
    expect(abroad).toContain(`href="/${s.handle}/p/${free.slug}"`);

    setStoreEnabledForTests(false);
    const off = await text(await visit(`/${s.handle}`));
    expect(off).not.toContain("Sourdough guide");
    expect(off).not.toContain(`/p/${p.slug}`);
  });
});
