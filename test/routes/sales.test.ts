import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, callWith, checkout, connectEvent, mailEnv, orderById, paidOrder, pdf, shop, type Shop } from "../fixtures/store";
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

const DAY = 86_400_000;
type Sent = { to: string; subject: string; text: string; html: string };
const to = (sent: unknown[], email: string) => (sent as Sent[]).filter((m) => m.to === email);
const buyer = () => `${uniqueHandle("fan")}@example.com`;

type OrderView = {
  id: string;
  createdAt: number;
  productTitle: string;
  bumpTitle: string | null;
  buyerEmail: string;
  amountCents: number;
  feeCents: number;
  refundedCents: number;
  status: string;
  physical: boolean;
  shippingAddress: { name: string; address: Record<string, string | null> } | null;
  shippedAt: number | null;
  deliveredAt: number | null;
  question: string | null;
  answer: string | null;
};
type Listing = { orders: OrderView[]; next: string | null; totals: { days: number; count: number; grossCents: number; feeCents: number; netCents: number } };

const list = async (cookie: string, query = "") => {
  const res = await call(`/api/page/store/orders${query}`, { cookie });
  expect(res.status).toBe(200);
  return { text: await res.clone().text(), body: (await res.json()) as Listing };
};
const send = (e: Env, cookie: string, path: string, json: unknown = {}) =>
  callWith(e, `/api/page/store/orders/${path}`, { method: "POST", cookie, headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(json) });
const message = async (res: Response) => ((await res.json()) as { message: string }).message;

/** Invites someone and accepts as them, as people.test.ts does. */
async function helper(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const res = await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } });
  const token = new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
  const cookie = await signIn(email);
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
  expect(accept.status).toBe(302);
  return `${cookie}; ${(accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0]}`;
}

/** A shop with one paid download order. */
async function sold(s?: Shop) {
  const shopOf = s ?? (await shop());
  const p = await addProduct(shopOf, { title: "Bread guide" }, [pdf("guide.pdf")]);
  const email = buyer();
  const { order, chargeId } = await paidOrder(fake, shopOf, p, { buyer: { email } });
  return { s: shopOf, p, email, order, chargeId };
}

describe("the order list", () => {
  it("lists a page's sales newest first, with the buyer, the money and the answer, and never the download secret", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide", question: "Who's it for?" }, [pdf("guide.pdf")]);
    const first = buyer();
    const second = buyer();
    const a = await paidOrder(fake, s, p, { buyer: { email: first }, fields: { policy: "1", answer: "My sister" } });
    const b = await paidOrder(fake, s, p, { buyer: { email: second }, fields: { policy: "1", answer: "Me" } });
    await env.DB.prepare("UPDATE orders SET created_at = created_at - 1000 WHERE id = ?").bind(a.order.id).run();
    // Not sales: a checkout nobody paid, and a payment that failed.
    await checkout(s, p, { policy: "1", answer: "Never paid" });
    const failed = await checkout(s, p, { policy: "1", answer: "Bounced" });
    await env.DB.prepare("UPDATE orders SET status = 'failed' WHERE checkout_session_id = ?").bind(failed).run();
    // Another page's sale isn't here.
    await sold();

    const { text, body } = await list(s.cookie);
    expect(body.orders.map((o) => o.buyerEmail)).toEqual([second, first]);
    expect(body.orders[1]).toEqual({
      id: a.order.id,
      createdAt: a.order.created_at - 1000,
      productTitle: "Bread guide",
      bumpTitle: null,
      buyerEmail: first,
      amountCents: 1200,
      feeCents: 48,
      refundedCents: 0,
      status: "paid",
      physical: false,
      shippingAddress: null,
      shippedAt: null,
      deliveredAt: expect.any(Number),
      question: "Who's it for?",
      answer: "My sister",
    });
    expect(text).not.toContain(a.order.token);
    expect(text).not.toContain(b.order.token);
    expect(text).not.toContain("Never paid");
    expect(text).not.toContain("Bounced");
    expect(body.totals).toEqual({ days: 30, count: 2, grossCents: 2400, feeCents: 96, netCents: 2304 });
  });

  it("pages through with a cursor, and counts only the last 30 days of paid sales in the totals", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" }, [pdf("guide.pdf")]);
    const orders = [];
    for (let i = 0; i < 3; i++) orders.push((await paidOrder(fake, s, p, { buyer: { email: buyer() } })).order);
    // One sold 31 days ago, one refunded since.
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(Date.now() - 31 * DAY, orders[0]!.id).run();
    await env.DB.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").bind(orders[1]!.id).run();
    const one = await list(s.cookie, "?limit=2");
    expect(one.body.orders.map((o) => o.id)).toEqual([orders[2]!.id, orders[1]!.id]);
    expect(one.body.next).toEqual(expect.any(String));
    const two = await list(s.cookie, `?limit=2&cursor=${encodeURIComponent(one.body.next!)}`);
    expect(two.body.orders.map((o) => o.id)).toEqual([orders[0]!.id]);
    expect(two.body.next).toBeNull();
    expect(one.body.totals).toEqual({ days: 30, count: 1, grossCents: 1200, feeCents: 48, netCents: 1152 });
    expect((await call("/api/page/store/orders?limit=500", { cookie: s.cookie })).status).toBe(400);
  });

  it("takes a partial refund off the totals (and the fee's refunded share), and says so on the order", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" }, [pdf("guide.pdf")]);
    const { order } = await paidOrder(fake, s, p, { buyer: { email: buyer() } });
    await paidOrder(fake, s, p, { buyer: { email: buyer() } });
    // $6 of the first $12 is back: half the $0.48 fee goes back with it.
    await env.DB.prepare("UPDATE orders SET product_json = json_set(product_json, '$.refundedCents', 600) WHERE id = ?").bind(order.id).run();
    const { body } = await list(s.cookie);
    expect(body.orders.find((o) => o.id === order.id)).toMatchObject({ status: "paid", refundedCents: 600 });
    expect(body.orders.filter((o) => o.id !== order.id)[0]).toMatchObject({ refundedCents: 0 });
    expect(body.totals).toEqual({ days: 30, count: 2, grossCents: 1800, feeCents: 72, netCents: 1728 });
  });

  it("gives a physical order's shipping address", async () => {
    const s = await shop();
    const p = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
    await paidOrder(fake, s, p, { buyer: { email: buyer(), shipping: { name: "Pat Buyer", city: "Portland", state: "OR" } } });
    const [o] = (await list(s.cookie)).body.orders;
    expect(o).toMatchObject({ physical: true, amountCents: 3650, shippingAddress: { name: "Pat Buyer", address: { city: "Portland", state: "OR", country: "US" } } });
  });
});

describe("who can see sales", () => {
  it("refuses editors on every sales route; admins can; and every route is gone while the store is off", async () => {
    const { s, order } = await sold();
    const editor = await helper(s.cookie, "editor");
    const admin = await helper(s.cookie, "admin");
    const { env: e } = mailEnv();
    const routes = [
      (c: string) => call("/api/page/store/orders", { cookie: c }),
      (c: string) => send(e, c, `${order.id}/resend`),
      (c: string) => send(e, c, `${order.id}/shipped`),
      (c: string) => call(`/api/page/store/orders/${order.id}/evidence`, { cookie: c }),
    ];
    for (const route of routes) {
      const res = await route(editor);
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain("@example.com");
    }
    expect((await routes[0]!(admin)).status).toBe(200);
    expect((await routes[3]!(admin)).status).toBe(200);
    setStoreEnabledForTests(false);
    for (const route of routes) expect((await route(s.cookie)).status).toBe(404);
  });
});

describe("resending the delivery email", () => {
  it("sends it to the buyer again, five times an order a day", async () => {
    const { s, email, order } = await sold();
    const { env: e, sent } = mailEnv();
    for (let i = 0; i < 5; i++) {
      const res = await send(e, s.cookie, `${order.id}/resend`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ sent: true });
    }
    const mine = to(sent, email);
    expect(mine).toHaveLength(5);
    expect(mine[0]!.subject).toBe("Your purchase from Rae Bakes");
    expect(mine[0]!.text).toContain(`${ORIGIN}/d/${order.token}/`);
    const sixth = await send(e, s.cookie, `${order.id}/resend`);
    expect(sixth.status).toBe(429);
    expect(to(sent, email)).toHaveLength(5);
  });

  it("only for paid orders of this page", async () => {
    const { s, email, order, chargeId } = await sold();
    const { env: e, sent } = mailEnv();
    const other = await sold();
    expect((await send(e, s.cookie, `${other.order.id}/resend`)).status).toBe(404);
    expect((await send(e, s.cookie, "nope/resend")).status).toBe(404);
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(chargeId), s.account)).status).toBe(200);
    const refused = await send(e, s.cookie, `${order.id}/resend`);
    expect(refused.status).toBe(400);
    expect(await message(refused)).toBe("Only paid orders can be sent again.");
    expect(to(sent, email)).toHaveLength(0);
  });
});

describe("marking an order shipped", () => {
  async function basket() {
    const s = await shop();
    const p = await addProduct(s, { kind: "physical", title: "Banneton", priceCents: 3000, shippingCents: 650 }, []);
    const email = buyer();
    const { order, chargeId } = await paidOrder(fake, s, p, { buyer: { email } });
    return { s, email, order, chargeId };
  }

  it("marks it once and emails the buyer, with the seller's note", async () => {
    const { s, email, order } = await basket();
    const { env: e, sent } = mailEnv();
    const before = Date.now();
    const res = await send(e, s.cookie, `${order.id}/shipped`, { note: "Tracking: https://track.example.com/123" });
    expect(res.status).toBe(200);
    const { order: view } = (await res.json()) as { order: OrderView };
    expect(view.shippedAt).toBeGreaterThanOrEqual(before);
    const mine = to(sent, email);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe("Your order from Rae Bakes has shipped");
    expect(mine[0]!.text).toContain("Banneton");
    expect(mine[0]!.text).toContain("Tracking: https://track.example.com/123");
    expect(mine[0]!.text).toContain(`${ORIGIN}/purchases`);
    // Again: nothing changes and nobody's emailed.
    const again = await send(e, s.cookie, `${order.id}/shipped`, { note: "Shipped twice?" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { order: OrderView }).order.shippedAt).toBe(view.shippedAt);
    expect(to(sent, email)).toHaveLength(1);
  });

  it("works without a note, at once for two taps, with one email", async () => {
    const { s, email, order } = await basket();
    const { env: e, sent } = mailEnv();
    const [a, b] = await Promise.all([send(e, s.cookie, `${order.id}/shipped`), send(e, s.cookie, `${order.id}/shipped`)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(to(sent, email)).toHaveLength(1);
  });

  it("checks the note (200 characters, the content check, its links) before anything changes", async () => {
    const { s, email, order } = await basket();
    const { env: e, sent } = mailEnv();
    expect((await send(e, s.cookie, `${order.id}/shipped`, { note: "x".repeat(201) })).status).toBe(400);
    expect((await send(e, s.cookie, `${order.id}/shipped`, { note: "unsafe-test parcel" })).status).toBe(422);
    expect((await send(e, s.cookie, `${order.id}/shipped`, { note: "Track it at https://parcel.malware.test/1" })).status).toBe(422);
    expect((await send(e, s.cookie, `${order.id}/shipped`, { note: "Track it at www.parcel.malware.test/1" })).status).toBe(422);
    expect((await orderById(order.id))!.shipped_at).toBeNull();
    expect(to(sent, email)).toHaveLength(0);
  });

  it("is only for physical orders that are paid", async () => {
    const { s, order } = await sold();
    const { env: e } = mailEnv();
    const digital = await send(e, s.cookie, `${order.id}/shipped`);
    expect(digital.status).toBe(400);
    expect(await message(digital)).toBe("Only physical products are shipped.");
    const b = await basket();
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(b.chargeId), b.s.account)).status).toBe(200);
    const refunded = await send(e, b.s.cookie, `${b.order.id}/shipped`);
    expect(refunded.status).toBe(400);
    expect(await message(refunded)).toBe("Only paid orders can be marked shipped.");
    expect((await orderById(b.order.id))!.shipped_at).toBeNull();
  });
});

describe("dispute evidence", () => {
  it("downloads the order, the product, the policy the buyer accepted, the addresses and every download, without the secrets", async () => {
    const { s, p, email, order } = await sold();
    const fileId = p.files[0]!.id;
    for (const [ip, ua] of [
      ["203.0.113.7", "Mozilla/5.0 (iPhone)"],
      ["198.51.100.4", "Mozilla/5.0 (Mac)"],
    ] as const) {
      const res = await call(`/d/${order.token}/${fileId}`, { headers: { "cf-connecting-ip": ip, "user-agent": ua } });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    const res = await call(`/api/page/store/orders/${order.id}/evidence`, { cookie: s.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="stomp-order-${order.id}-evidence.json"`);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    expect(text).not.toContain(order.token);
    // The Checkout Session's id opens the order's thank-you page (and its downloads), and files' keys name where they
    // sit in storage: neither goes into a file that's pasted into Stripe.
    expect(text).not.toContain(order.checkout_session_id);
    expect(text).not.toContain("products/");
    const ev = JSON.parse(text);
    expect(ev.order).toMatchObject({ id: order.id, status: "paid", amountCents: 1200, feeCents: 48, currency: "usd", stripeAccountId: s.account });
    expect(ev.order.token).toBeUndefined();
    expect(ev.order.checkoutSessionId).toBeUndefined();
    expect(ev.product).toMatchObject({ title: "Bread guide", kind: "download", priceCents: 1200, files: [{ name: "guide.pdf", size: p.files[0]!.size }] });
    expect(ev.product.files[0].key).toBeUndefined();
    expect(ev.policy).toEqual({ text: "All sales final.", acceptedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(ev.buyerEmail).toBe(email);
    expect(ev.billingState).toBe("OR");
    expect(ev.shippingState).toBeNull();
    expect(ev.shippingAddress).toBeNull();
    expect(ev.deliveredAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(ev.shippedAt).toBeNull();
    expect(ev.downloads).toEqual([
      { at: expect.stringMatching(/^\d{4}-/), file: "guide.pdf", ip: "203.0.113.7", userAgent: "Mozilla/5.0 (iPhone)" },
      { at: expect.stringMatching(/^\d{4}-/), file: "guide.pdf", ip: "198.51.100.4", userAgent: "Mozilla/5.0 (Mac)" },
    ]);
    expect((await call(`/api/page/store/orders/${(await sold()).order.id}/evidence`, { cookie: s.cookie })).status).toBe(404);
  });
});
