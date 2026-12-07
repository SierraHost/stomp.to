import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setStripeFetch, stripeFor } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, postWebhook, PRO_PRICE, stripeEvent, type FakeStripe } from "../fixtures/stripe";
import { addProduct, callWith, checkout, shop, type ProductBlock, type Shop } from "../fixtures/store";
import { call, ORIGIN, signIn, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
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

/** Invites someone and accepts as them, as people.test.ts does; returns their cookie and email. */
async function helper(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const res = await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } });
  const token = new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
  const cookie = await signIn(email);
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
  expect(accept.status).toBe(302);
  return { email, cookie: `${cookie}; ${(accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}` };
}

const buyPro = (cookie: string) => call("/api/page/store/pro/checkout", { method: "POST", cookie });
const openPortal = (cookie: string) => call("/api/page/store/pro/portal", { method: "POST", cookie });
const messageOf = async (res: Response) => ((await res.json()) as { message: string }).message;

/** Subscription Checkout Sessions asked of Stripe. */
const proSessions = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions" && r.body.mode === "subscription");
const subscriptionReads = () => fake.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v1/subscriptions/"));
const cancels = () => fake.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/v1/subscriptions/"));
const refundsAsked = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds");

type Plan = { page_id: string; customer_id: string; subscription_id: string | null; status: string; current_period_end: number | null; cancel_at_period_end: number };
const planOf = (pageId: string) => env.DB.prepare("SELECT * FROM pro_plans WHERE page_id = ?").bind(pageId).first<Plan>();

/** What GET /api/page/store says of Pro. */
async function proStatus(cookie: string) {
  const res = await call("/api/page/store", { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { pro: unknown }).pro;
}

/** A Pro event from stomp.to's own account, signed for /stripe/platform. */
const platformEvent = (type: string, object: Record<string, unknown>) => postWebhook("platform", stripeEvent(type, object));
const subNow = (id: string) => structuredClone(fake.subscriptions.get(id)!);
const periodEndMs = (subId: string) => fake.subscriptions.get(subId)!.items.data[0].current_period_end * 1000;

/** The checkout session behind the URL Pro's checkout answered with. */
const sessionAt = (url: string) => new URL(url).pathname.split("/").pop()!;

/** The owner buys Pro on Stripe's page and Stripe sends its completion event. */
async function withPro(s: Shop) {
  const res = await buyPro(s.cookie);
  expect(res.status).toBe(200);
  const done = fake.completeSubscription(sessionAt(((await res.json()) as { url: string }).url));
  expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
  return done;
}

/** stomp.to's fee on a $12 sale from the page right now, as its Checkout Session asks for it (0: none). */
async function feeNow(s: Shop, p: ProductBlock): Promise<number> {
  await checkout(s, p);
  const session = fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions" && r.account === s.account).at(-1)!;
  return Number(session.body.payment_intent_data?.application_fee_amount ?? 0);
}

const NO_PRO = { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false };

describe("buying Pro", () => {
  it("doesn't exist while the store is off", async () => {
    const s = await shop();
    setStoreEnabledForTests(false);
    expect((await buyPro(s.cookie)).status).toBe(404);
    expect((await openPortal(s.cookie)).status).toBe(404);
    expect(fake.requests).toHaveLength(0);
  });

  it("gives the owner Stripe's checkout for a $15 subscription on stomp.to's own account; a double tap gets the same one", async () => {
    const s = await shop();
    const before = Math.floor(Date.now() / 600_000);
    const res = await buyPro(s.cookie);
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const [sent] = proSessions();
    expect(sent).toMatchObject({ account: null, key: "rk_test_stomp" });
    expect(sent!.body).toEqual({
      mode: "subscription",
      branding_settings: { display_name: "stomp.to", icon: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` }, logo: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` } },
      line_items: [{ price: PRO_PRICE.id, quantity: "1" }],
      excluded_payment_method_types: expect.objectContaining({ 0: "klarna" }),
      client_reference_id: s.pageId,
      metadata: { page_id: s.pageId },
      subscription_data: { metadata: { page_id: s.pageId } },
      customer_email: s.email,
      success_url: `${ORIGIN}/edit/settings/selling?pro=done`,
      cancel_url: `${ORIGIN}/edit/settings/selling?pro=cancel`,
    });
    const bucket = Number(sent!.idempotencyKey!.match(new RegExp(`^stomp-pro-${s.pageId}-(\\d+)$`))![1]);
    expect(bucket).toBeGreaterThanOrEqual(before);
    expect(bucket).toBeLessThanOrEqual(Math.floor(Date.now() / 600_000));

    // Tapped again: Stripe answers the same key with the same session.
    const again = await buyPro(s.cookie);
    expect(((await again.json()) as { url: string }).url).toBe(url);
    expect(fake.checkoutSessions.size).toBe(1);
    // Nothing is on until Stripe says it's paid.
    expect(await planOf(s.pageId)).toBeNull();
    expect(await proStatus(s.cookie)).toEqual(NO_PRO);
    const people = (await (await call("/api/page/people", { cookie: s.cookie })).json()) as { activity: { action: string }[] };
    expect(people.activity.map((a) => a.action)).toContain("started buying Pro");
  });

  it("admins can buy and manage it (Stripe gets the admin's email); editors can't touch it", async () => {
    const s = await shop();
    const admin = await helper(s.cookie, "admin");
    const editor = await helper(s.cookie, "editor");
    for (const res of [await buyPro(editor.cookie), await openPortal(editor.cookie), await call("/api/page/store", { cookie: editor.cookie })]) {
      expect(res.status).toBe(401);
    }
    expect(fake.requests).toHaveLength(0);
    const res = await buyPro(admin.cookie);
    expect(res.status).toBe(200);
    expect(proSessions()[0]!.body).toMatchObject({ customer_email: admin.email, client_reference_id: s.pageId });
    const done = fake.completeSubscription(sessionAt(((await res.json()) as { url: string }).url));
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await proStatus(admin.cookie)).toMatchObject({ active: true });
    expect((await openPortal(admin.cookie)).status).toBe(200);
    expect((await openPortal(editor.cookie)).status).toBe(401);
  });

  it("shows stomp.to, not the account's name, on Pro's checkout, and opens the portal with Pro's own configuration", async () => {
    const s = await shop();
    expect((await buyPro(s.cookie)).status).toBe(200);
    expect(proSessions()[0]!.body.branding_settings).toEqual({
      display_name: "stomp.to",
      icon: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
      logo: { type: "url", url: `${ORIGIN}/apple-touch-icon.png` },
    });
    await withPro(s);
    expect((await openPortal(s.cookie)).status).toBe(200);
    const portal = fake.requests.filter((r) => r.path === "/v1/billing_portal/sessions").at(-1)!;
    expect(portal.body.configuration).toBe("bpc_test_pro");
  });

  it("says Manage isn't available when Pro's portal configuration isn't set, and never opens the account's default one", async () => {
    const s = await shop();
    await withPro(s);
    const before = fake.requests.length;
    const res = await callWith({ ...env, STRIPE_PORTAL_CONFIGURATION_ID: undefined }, "/api/page/store/pro/portal", { method: "POST", cookie: s.cookie, headers: { origin: ORIGIN } });
    expect(res.status).toBe(503);
    expect(await messageOf(res)).toBe("Pro isn't available yet.");
    expect(fake.requests).toHaveLength(before);
  });

  it("says Pro isn't available until its Stripe price is set", async () => {
    const s = await shop();
    const res = await callWith({ ...env, STRIPE_PRO_PRICE_ID: undefined }, "/api/page/store/pro/checkout", { method: "POST", cookie: s.cookie, headers: { origin: ORIGIN } });
    expect(res.status).toBe(503);
    expect(await messageOf(res)).toBe("Pro isn't available yet.");
    expect(fake.requests).toHaveLength(0);
  });

  it("comes back to Settings → Custom domain when bought there, and never to an address it's given", async () => {
    const s = await shop();
    const bought = await call("/api/page/store/pro/checkout", { method: "POST", cookie: s.cookie, json: { back: "domain" } });
    expect(bought.status).toBe(200);
    expect(proSessions()[0]!.body).toMatchObject({ success_url: `${ORIGIN}/edit/settings/domain?pro=done`, cancel_url: `${ORIGIN}/edit/settings/domain?pro=cancel` });
    expect(proSessions()[0]!.idempotencyKey).toMatch(new RegExp(`^stomp-pro-${s.pageId}-domain-\\d+$`));
    // A double tap there gets the same checkout; Settings → Selling gets its own, coming back to Selling.
    const again = await call("/api/page/store/pro/checkout", { method: "POST", cookie: s.cookie, json: { back: "domain" } });
    expect(((await again.json()) as { url: string }).url).toBe(((await bought.json()) as { url: string }).url);
    const selling = await call("/api/page/store/pro/checkout", { method: "POST", cookie: s.cookie, json: { back: "selling" } });
    expect(selling.status).toBe(200);
    expect(proSessions().at(-1)!.body).toMatchObject({ success_url: `${ORIGIN}/edit/settings/selling?pro=done`, cancel_url: `${ORIGIN}/edit/settings/selling?pro=cancel` });
    expect(fake.checkoutSessions.size).toBe(2);

    const before = fake.requests.length;
    for (const back of ["https://evil.example.com", "//evil.example.com", "/edit/settings/domain", "plan", ""]) {
      const refused = await call("/api/page/store/pro/checkout", { method: "POST", cookie: s.cookie, json: { back } });
      expect(refused.status, back).toBe(400);
    }
    expect(fake.requests).toHaveLength(before);
  });

  it("refuses while Pro is on; once it has ended, buying again uses the page's Stripe customer", async () => {
    const s = await shop();
    const first = await withPro(s);
    const refused = await buyPro(s.cookie);
    expect(refused.status).toBe(400);
    expect(await messageOf(refused)).toBe("Pro is already on for this page.");
    expect(proSessions()).toHaveLength(1);

    fake.endSubscription(first.subscription.id);
    expect((await platformEvent("customer.subscription.deleted", subNow(first.subscription.id))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: false, status: "canceled" });
    // A new 10 minutes, as it would be by now.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    expect((await buyPro(s.cookie)).status).toBe(200);
    const sent = proSessions().at(-1)!.body;
    expect(sent.customer).toBe(first.customer.id);
    expect(sent).not.toHaveProperty("customer_email");
  });

  it("tells a second person starting checkout in the same 10 minutes to wait", async () => {
    const s = await shop();
    const admin = await helper(s.cookie, "admin");
    expect((await buyPro(s.cookie)).status).toBe(200);
    quiet();
    const res = await buyPro(admin.cookie);
    expect(res.status).toBe(409);
    expect(await messageOf(res)).toBe("Someone on this page just started buying Pro. Try again in a few minutes.");
  });

  it("gives a plain sentence when Stripe doesn't answer, and logs no Stripe ids", async () => {
    const s = await shop();
    setStripeFetch(offlineStripeFetch);
    const lines = quiet();
    const res = await buyPro(s.cookie);
    expect(res.status).toBe(503);
    expect(await messageOf(res)).toBe("Stripe isn't answering right now. Try again in a minute.");
    expect(lines.join("\n")).toMatch(/Pro checkout/);
  });
});

describe("Pro's billing portal", () => {
  it("refuses a page without Pro; with Pro, opens Stripe's portal for the page's customer and comes back to selling settings", async () => {
    const s = await shop();
    const refused = await openPortal(s.cookie);
    expect(refused.status).toBe(400);
    expect(await messageOf(refused)).toBe("This page doesn't have Pro yet.");
    expect(fake.portalSessions).toHaveLength(0);

    const { customer } = await withPro(s);
    const res = await openPortal(s.cookie);
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toBe(fake.portalSessions[0]!.url);
    const sent = fake.requests.find((r) => r.path === "/v1/billing_portal/sessions")!;
    expect(sent).toMatchObject({ method: "POST", account: null, body: { customer: customer.id, return_url: `${ORIGIN}/edit/settings/selling` } });
  });
});

describe("Stripe's events for Pro", () => {
  it("a paid checkout turns Pro on: the page's sales carry no fee, and the status says so", async () => {
    const s = await shop();
    const p = await addProduct(s);
    expect(await proStatus(s.cookie)).toEqual(NO_PRO);
    expect(await feeNow(s, p)).toBe(48);

    const { subscription, customer } = await withPro(s);
    expect(await planOf(s.pageId)).toEqual({
      page_id: s.pageId,
      customer_id: customer.id,
      subscription_id: subscription.id,
      status: "active",
      current_period_end: periodEndMs(subscription.id),
      cancel_at_period_end: 0,
    });
    expect(await proStatus(s.cookie)).toEqual({ active: true, status: "active", currentPeriodEnd: periodEndMs(subscription.id), cancelAtPeriodEnd: false });
    expect(await feeNow(s, p)).toBe(0);
  });

  it("goes by the subscription as Stripe has it now, whatever the event says and whatever order events come in", async () => {
    const s = await shop();
    const res = await buyPro(s.cookie);
    const done = fake.completeSubscription(sessionAt(((await res.json()) as { url: string }).url));
    // The first invoice's event comes before the checkout's, and a stale event says the subscription is incomplete.
    expect((await platformEvent("invoice.paid", structuredClone(done.invoice))).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: done.subscription.id, status: "active" });
    expect((await platformEvent("customer.subscription.created", { ...subNow(done.subscription.id), status: "incomplete" })).status).toBe(200);
    expect((await platformEvent("customer.subscription.updated", { ...subNow(done.subscription.id), status: "canceled" })).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ status: "active" });
    // The checkout's own event, late and twice.
    for (let i = 0; i < 2; i++) expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: true, status: "active" });
    expect(subscriptionReads().length).toBeGreaterThanOrEqual(5);
    expect(cancels()).toHaveLength(0);
    expect(refundsAsked()).toHaveLength(0);
  });

  it("finds the page from the session's client_reference_id when the subscription doesn't say, and from the plan after that", async () => {
    const s = await shop();
    const res = await buyPro(s.cookie);
    const sessionId = sessionAt(((await res.json()) as { url: string }).url);
    delete fake.checkoutSessions.get(sessionId)!.subscription_data;
    const done = fake.completeSubscription(sessionId);
    expect(done.subscription.metadata).toEqual({});
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: done.subscription.id, status: "active" });
    // Later events carry only the subscription: the plan that has it says which page.
    fake.renewSubscription(done.subscription.id, "failed");
    expect((await platformEvent("customer.subscription.updated", subNow(done.subscription.id))).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ status: "past_due" });
  });

  it("a failed renewal ends Pro and brings the 4% back; paying again turns it back on; unpaid ends it again", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const { subscription } = await withPro(s);
    const failed = fake.renewSubscription(subscription.id, "failed");
    expect((await platformEvent("invoice.payment_failed", structuredClone(failed.invoice))).status).toBe(200);
    // Stripe moved the period on, but past due isn't paid for.
    expect(await proStatus(s.cookie)).toEqual({ active: false, status: "past_due", currentPeriodEnd: periodEndMs(subscription.id), cancelAtPeriodEnd: false });
    expect(await feeNow(s, p)).toBe(48);

    const paid = fake.renewSubscription(subscription.id, "paid");
    expect((await platformEvent("invoice.paid", structuredClone(paid.invoice))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: true, status: "active", currentPeriodEnd: periodEndMs(subscription.id) });
    expect(await feeNow(s, p)).toBe(0);

    fake.renewSubscription(subscription.id, "unpaid");
    expect((await platformEvent("customer.subscription.updated", subNow(subscription.id))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: false, status: "unpaid" });
    expect(await feeNow(s, p)).toBe(48);
  });

  it("cancelled in the portal, Pro stays on until the period ends; then Stripe ends it and the fee is back", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const { subscription } = await withPro(s);
    await stripeFor(env).subscriptions.update(subscription.id, { cancel_at_period_end: true });
    expect((await platformEvent("customer.subscription.updated", subNow(subscription.id))).status).toBe(200);
    expect(await proStatus(s.cookie)).toEqual({ active: true, status: "active", currentPeriodEnd: periodEndMs(subscription.id), cancelAtPeriodEnd: true });
    expect(await feeNow(s, p)).toBe(0);

    fake.endSubscription(subscription.id);
    expect((await platformEvent("customer.subscription.deleted", subNow(subscription.id))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: false, status: "canceled" });
    expect(await feeNow(s, p)).toBe(48);
  });

  it("ignores events from sellers' accounts: those are the Connect endpoint's", async () => {
    const s = await shop();
    const res = await buyPro(s.cookie);
    const done = fake.completeSubscription(sessionAt(((await res.json()) as { url: string }).url));
    const sent = fake.requests.length;
    for (const [type, object] of [["checkout.session.completed", done.session], ["customer.subscription.updated", done.subscription], ["invoice.paid", done.invoice]] as const) {
      expect((await postWebhook("platform", stripeEvent(type, structuredClone(object), { account: s.account }))).status).toBe(200);
    }
    expect(fake.requests.length).toBe(sent);
    expect(await planOf(s.pageId)).toBeNull();
  });

  it("ignores payment-mode sessions, invoices without a subscription, and subscriptions for no page", async () => {
    const s = await shop();
    expect((await platformEvent("checkout.session.completed", { id: "cs_test_payment", object: "checkout.session", mode: "payment", subscription: null })).status).toBe(200);
    expect((await platformEvent("invoice.paid", { id: "in_test_alone", object: "invoice", parent: null })).status).toBe(200);
    expect(fake.requests).toHaveLength(0);
    // A subscription whose page doesn't exist (or never had one): nothing to record.
    const session = await stripeFor(env).checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], subscription_data: { metadata: { page_id: "page_gone" } }, success_url: `${ORIGIN}/` });
    const gone = fake.completeSubscription(session.id);
    const lines = quiet();
    expect((await platformEvent("customer.subscription.updated", subNow(gone.subscription.id))).status).toBe(200);
    const bare = await stripeFor(env).checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], success_url: `${ORIGIN}/` });
    const unknown = fake.completeSubscription(bare.id);
    expect((await platformEvent("customer.subscription.updated", subNow(unknown.subscription.id))).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pro_plans WHERE subscription_id IN (?, ?)").bind(gone.subscription.id, unknown.subscription.id).first<{ n: number }>()).toEqual({ n: 0 });
    // Only the one that says it's Pro's is looked at (and logged); the one that says nothing is ignored.
    expect(lines).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/sub_test|cus_test/);
    expect(await planOf(s.pageId)).toBeNull();
  });

  it("ignores the shared account's other products: no Stripe call, nothing written, even when a checkout names a real page", async () => {
    const s = await shop();
    const lines = quiet();
    const plansBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM pro_plans").first<{ n: number }>();
    const foreign = { id: "sub_other_product", object: "subscription", status: "active", customer: "cus_other_product", metadata: {}, items: { data: [] } };
    const sent: [string, Record<string, unknown>][] = [
      ["customer.subscription.created", foreign],
      ["customer.subscription.updated", foreign],
      ["customer.subscription.deleted", foreign],
      ["invoice.paid", { id: "in_other_product", object: "invoice", parent: { type: "subscription_details", quote_details: null, subscription_details: { subscription: foreign.id, metadata: {} } } }],
      ["invoice.payment_failed", { id: "in_other_product", object: "invoice", parent: { type: "subscription_details", quote_details: null, subscription_details: { subscription: foreign.id, metadata: null } } }],
      // Another product's checkout whose client_reference_id happens to be a real page id: it isn't Pro's without metadata.page_id.
      ["checkout.session.completed", { id: "cs_other_product", object: "checkout.session", mode: "subscription", subscription: foreign.id, client_reference_id: s.pageId, metadata: {} }],
      ["checkout.session.completed", { id: "cs_other_product", object: "checkout.session", mode: "subscription", subscription: foreign.id, client_reference_id: s.pageId, metadata: null }],
    ];
    for (const [type, object] of sent) expect((await platformEvent(type, object)).status, type).toBe(200);
    expect(fake.requests).toHaveLength(0);
    expect(lines).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pro_plans").first<{ n: number }>()).toEqual(plansBefore);
    expect(await planOf(s.pageId)).toBeNull();
  });

  it("a second subscription for a page that has Pro on is cancelled at once and refunded in full; the first one stays", async () => {
    const s = await shop();
    const first = await withPro(s);
    // Two checkouts were open at once (made in different 10 minutes): the second one is paid too.
    const other = await stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: PRO_PRICE.id, quantity: 1 }],
      client_reference_id: s.pageId,
      metadata: { page_id: s.pageId }, subscription_data: { metadata: { page_id: s.pageId } },
      customer_email: s.email,
      success_url: `${ORIGIN}/`,
    });
    const second = fake.completeSubscription(other.id);
    const lines = quiet();
    expect((await platformEvent("checkout.session.completed", structuredClone(second.session))).status).toBe(200);

    expect(cancels().map((r) => [r.path, r.account, r.body.prorate])).toEqual([[`/v1/subscriptions/${second.subscription.id}`, null, "false"]]);
    expect(fake.subscriptions.get(second.subscription.id)!.status).toBe("canceled");
    const [refund, ...more] = refundsAsked();
    expect(more).toEqual([]);
    expect(refund).toMatchObject({ account: null, body: { payment_intent: second.charge.payment_intent, reason: "duplicate" } });
    expect(refund!.body).not.toHaveProperty("amount");
    expect(refund!.idempotencyKey).toMatch(/^stomp-pro-second-/);
    expect(fake.charges.get(second.charge.id)).toMatchObject({ amount_refunded: 1500, refunded: true });
    // The first plan stays, and so does Pro.
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });
    expect(fake.subscriptions.get(first.subscription.id)!.status).toBe("active");
    expect(lines.join("\n")).toMatch(/a second Pro subscription was cancelled and refunded\./);
    expect(lines.join("\n")).not.toMatch(/sub_test|cus_test|pi_test/);

    // Its later events (replayed, deleted, the first invoice's) change nothing and refund nothing more.
    for (const [type, object] of [["checkout.session.completed", second.session], ["customer.subscription.deleted", subNow(second.subscription.id)], ["invoice.paid", second.invoice]] as const) {
      expect((await platformEvent(type, structuredClone(object))).status).toBe(200);
    }
    expect(cancels()).toHaveLength(1);
    expect(refundsAsked()).toHaveLength(1);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });
  });

  it("still cancels a second subscription when its refund is refused for good (refunded already)", async () => {
    const s = await shop();
    const first = await withPro(s);
    const other = await stripeFor(env).checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], metadata: { page_id: s.pageId }, subscription_data: { metadata: { page_id: s.pageId } }, success_url: `${ORIGIN}/` });
    const second = fake.completeSubscription(other.id);
    // Someone refunded it by hand in the Dashboard first.
    fake.refundCharge(second.charge.id);
    const lines = quiet();
    expect((await platformEvent("customer.subscription.created", subNow(second.subscription.id))).status).toBe(200);
    expect(fake.subscriptions.get(second.subscription.id)!.status).toBe("canceled");
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id });
    expect(lines.join("\n")).toMatch(/refunding a second Pro subscription for page \S+ was refused/);
    expect(lines.join("\n")).toMatch(/a second Pro subscription was cancelled; its refund was refused\./);
    expect(lines.join("\n")).not.toMatch(/cancelled and refunded/);
    expect(lines.join("\n")).not.toMatch(/ch_test|pi_test|sub_test/);
  });

  /** A checkout for a second Pro subscription on the page, made in another 10 minutes. */
  const secondCheckout = (s: Shop) =>
    stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: PRO_PRICE.id, quantity: 1 }],
      client_reference_id: s.pageId,
      metadata: { page_id: s.pageId }, subscription_data: { metadata: { page_id: s.pageId } },
      customer_email: s.email,
      success_url: `${ORIGIN}/`,
    });

  it("leaves a second subscription alone while its first payment is pending; once it's paid, refunds and cancels it", async () => {
    const s = await shop();
    const first = await withPro(s);
    // 3D Secure isn't done yet: Stripe has the subscription incomplete.
    const second = fake.startSubscription((await secondCheckout(s)).id, "pending");
    for (const [type, object] of [["customer.subscription.created", subNow(second.subscription.id)], ["checkout.session.completed", second.session], ["invoice.payment_failed", second.invoice]] as const) {
      expect((await platformEvent(type, structuredClone(object))).status).toBe(200);
    }
    expect(cancels()).toHaveLength(0);
    expect(refundsAsked()).toHaveLength(0);
    expect(fake.subscriptions.get(second.subscription.id)!.status).toBe("incomplete");
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });

    // The payment lands: its paid events refund it in full and cancel it.
    const paid = fake.payLatestInvoice(second.subscription.id);
    const lines = quiet();
    expect((await platformEvent("invoice.paid", structuredClone(paid.invoice))).status).toBe(200);
    expect(refundsAsked().map((r) => [r.account, r.body.payment_intent])).toEqual([[null, paid.charge.payment_intent]]);
    expect(fake.charges.get(paid.charge.id)).toMatchObject({ amount_refunded: 1500, refunded: true });
    expect(cancels().map((r) => r.path)).toEqual([`/v1/subscriptions/${second.subscription.id}`]);
    expect(lines.join("\n")).toMatch(/cancelled and refunded/);
    // The rest of its events change nothing.
    for (const [type, object] of [["customer.subscription.updated", subNow(second.subscription.id)], ["checkout.session.completed", second.session]] as const) {
      expect((await platformEvent(type, structuredClone(object))).status).toBe(200);
    }
    expect(refundsAsked()).toHaveLength(1);
    expect(cancels()).toHaveLength(1);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });
  });

  it("leaves a second subscription that never pays to Stripe, which expires it", async () => {
    const s = await shop();
    const first = await withPro(s);
    const second = fake.startSubscription((await secondCheckout(s)).id, "pending");
    expect((await platformEvent("customer.subscription.created", subNow(second.subscription.id))).status).toBe(200);
    fake.expireSubscription(second.subscription.id);
    expect((await platformEvent("customer.subscription.updated", subNow(second.subscription.id))).status).toBe(200);
    expect(cancels()).toHaveLength(0);
    expect(refundsAsked()).toHaveLength(0);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });
  });

  it("waits for a second subscription's bank debit to settle (Stripe calls it active already) before refunding and cancelling it", async () => {
    const s = await shop();
    await withPro(s);
    const second = fake.startSubscription((await secondCheckout(s)).id, "processing");
    expect((await platformEvent("customer.subscription.created", subNow(second.subscription.id))).status).toBe(200);
    expect((await platformEvent("checkout.session.completed", structuredClone(second.session))).status).toBe(200);
    expect(cancels()).toHaveLength(0);
    expect(fake.subscriptions.get(second.subscription.id)!.status).toBe("active");
    const paid = fake.payLatestInvoice(second.subscription.id);
    quiet();
    expect((await platformEvent("invoice.paid", structuredClone(paid.invoice))).status).toBe(200);
    expect(fake.charges.get(paid.charge.id)).toMatchObject({ refunded: true });
    expect(fake.subscriptions.get(second.subscription.id)!.status).toBe("canceled");
  });

  it.each([
    ["the look that finds the page", 1],
    ["the look after the plan is read", 2],
  ])("a slow, stale answer from Stripe never overwrites a newer state another event wrote (%s comes late)", async (_, late) => {
    const s = await shop();
    const { subscription } = await withPro(s);
    // One of this event's looks at the subscription is answered as Stripe has it now (active), and held back until
    // another event has been handled.
    let reads = 0;
    let answered = false;
    let released = false;
    const tick = () => new Promise((wait) => setTimeout(wait, 5));
    setStripeFetch(async (input, init) => {
      if (new URL(new Request(input, init).url).pathname === `/v1/subscriptions/${subscription.id}` && ++reads === late) {
        const answer = await fake.fetch(input, init);
        answered = true;
        for (let i = 0; !released && i < 2000; i++) await tick();
        return answer;
      }
      return fake.fetch(input, init);
    });
    const slow = platformEvent("customer.subscription.updated", subNow(subscription.id));
    try {
      for (let i = 0; !answered && i < 2000; i++) await tick();
      expect(answered).toBe(true);
      // Meanwhile the renewal fails, and its event is handled first.
      const failed = fake.renewSubscription(subscription.id, "failed");
      expect((await platformEvent("invoice.payment_failed", structuredClone(failed.invoice))).status).toBe(200);
    } finally {
      released = true;
    }
    expect((await slow).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: subscription.id, status: "past_due", current_period_end: periodEndMs(subscription.id) });
    expect(await proStatus(s.cookie)).toMatchObject({ active: false, status: "past_due" });
  });

  it("buying again after a failed renewal: the new plan is on, and the past-due one is cancelled at once (nothing to refund)", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const old = await withPro(s);
    const failed = fake.renewSubscription(old.subscription.id, "failed");
    expect((await platformEvent("invoice.payment_failed", structuredClone(failed.invoice))).status).toBe(200);
    expect(await proStatus(s.cookie)).toMatchObject({ active: false, status: "past_due" });

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    const fresh = await withPro(s);
    vi.restoreAllMocks();
    expect(fresh.customer.id).toBe(old.customer.id);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: fresh.subscription.id, status: "active" });
    expect(await feeNow(s, p)).toBe(0);
    expect(cancels().map((r) => [r.path, r.account, r.body.prorate])).toEqual([[`/v1/subscriptions/${old.subscription.id}`, null, "false"]]);
    expect(fake.subscriptions.get(old.subscription.id)!.status).toBe("canceled");
    expect(refundsAsked()).toHaveLength(0);

    // The old subscription's later events change nothing.
    for (const [type, object] of [["customer.subscription.deleted", subNow(old.subscription.id)], ["invoice.payment_failed", failed.invoice], ["invoice.paid", old.invoice]] as const) {
      expect((await platformEvent(type, structuredClone(object))).status).toBe(200);
    }
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: fresh.subscription.id, status: "active" });
    expect(cancels()).toHaveLength(1);
    expect(refundsAsked()).toHaveLength(0);
  });

  it.each([
    ["a page that never had Pro", false],
    ["a page whose last plan has ended", true],
  ])("two checkouts completing at the same moment leave exactly one subscription, and refund the other (%s)", async (_, hadPro) => {
    const s = await shop();
    if (hadPro) {
      const old = await withPro(s);
      fake.endSubscription(old.subscription.id);
      expect((await platformEvent("customer.subscription.deleted", subNow(old.subscription.id))).status).toBe(200);
    }
    const make = () =>
      stripeFor(env).checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], client_reference_id: s.pageId, metadata: { page_id: s.pageId }, subscription_data: { metadata: { page_id: s.pageId } }, success_url: `${ORIGIN}/` });
    const a = fake.completeSubscription((await make()).id);
    const b = fake.completeSubscription((await make()).id);
    quiet();
    // Stripe answers both events' first looks at their subscriptions together (the looks that find the page, then the
    // looks made after the plan is read), so both read the page's plan before either writes it.
    let arrived = 0;
    setStripeFetch(async (input, init) => {
      if (arrived < 4 && new URL(new Request(input, init).url).pathname.startsWith("/v1/subscriptions/")) {
        const together = ++arrived <= 2 ? 2 : 4;
        // At most 10 seconds, so a failing test can't leave a request waiting for good.
        for (let i = 0; arrived < together && i < 2000; i++) await new Promise((wait) => setTimeout(wait, 5));
      }
      return fake.fetch(input, init);
    });
    const answers = await Promise.all([a, b].map((x) => platformEvent("checkout.session.completed", structuredClone(x.session))));
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const kept = (await planOf(s.pageId))!.subscription_id;
    const dropped = kept === a.subscription.id ? b : a;
    expect([a.subscription.id, b.subscription.id]).toContain(kept);
    expect(fake.subscriptions.get(kept!)!.status).toBe("active");
    expect(fake.subscriptions.get(dropped.subscription.id)!.status).toBe("canceled");
    expect(fake.charges.get(dropped.charge.id)).toMatchObject({ refunded: true });
    expect(refundsAsked()).toHaveLength(1);
  });

  it("an old subscription's late events never replace the page's new one, and never refund it", async () => {
    const s = await shop();
    const old = await withPro(s);
    fake.endSubscription(old.subscription.id);
    expect((await platformEvent("customer.subscription.deleted", subNow(old.subscription.id))).status).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    const fresh = await withPro(s);
    expect(fresh.customer.id).toBe(old.customer.id);
    vi.restoreAllMocks();
    for (const [type, object] of [["invoice.paid", old.invoice], ["customer.subscription.updated", subNow(old.subscription.id)], ["checkout.session.completed", old.session]] as const) {
      expect((await platformEvent(type, structuredClone(object))).status).toBe(200);
    }
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: fresh.subscription.id, status: "active" });
    expect(cancels()).toHaveLength(0);
    expect(refundsAsked()).toHaveLength(0);
  });

  it("a plan that has already ended at Stripe (its event not here yet) gives way to the new subscription, with no refund", async () => {
    const s = await shop();
    const old = await withPro(s);
    // Stripe ended it, but its deleted event hasn't come.
    fake.endSubscription(old.subscription.id);
    const session = await stripeFor(env).checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], customer: old.customer.id, metadata: { page_id: s.pageId }, subscription_data: { metadata: { page_id: s.pageId } }, success_url: `${ORIGIN}/` });
    const fresh = fake.completeSubscription(session.id);
    expect((await platformEvent("checkout.session.completed", structuredClone(fresh.session))).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ subscription_id: fresh.subscription.id, status: "active" });
    expect(cancels()).toHaveLength(0);
    expect(refundsAsked()).toHaveLength(0);
  });

  it("answers 503 when Stripe doesn't answer, so Stripe sends the event again; 200 when Stripe refuses for good", async () => {
    const s = await shop();
    const res = await buyPro(s.cookie);
    const done = fake.completeSubscription(sessionAt(((await res.json()) as { url: string }).url));
    const lines = quiet();
    setStripeFetch(offlineStripeFetch);
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(503);
    expect(await planOf(s.pageId)).toBeNull();
    setStripeFetch(fake.fetch);
    expect((await platformEvent("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await planOf(s.pageId)).toMatchObject({ status: "active" });
    // A subscription Stripe doesn't have: nothing more can come of it.
    expect((await platformEvent("customer.subscription.updated", { id: "sub_test_nobody", object: "subscription", metadata: { page_id: s.pageId } })).status).toBe(200);
    expect(lines.join("\n")).toMatch(/skipped: Stripe refused it/);
    expect(lines.join("\n")).not.toMatch(/sub_test|cus_test/);
  });
});
