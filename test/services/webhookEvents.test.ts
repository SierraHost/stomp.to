import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebhookEvent } from "../../src/shared/webhooks";
import { setPublicOrigin } from "../../src/worker/origin";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { addConnection, sendNewSubscriber, setConnectionFetcher } from "../../src/worker/services/connections";
import { addContact, receiveSwap } from "../../src/worker/services/contacts";
import { createPage, getPageById, updateBlock, addBlock } from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { confirmSubscription, removeSubscription, sendMessage, subscribe } from "../../src/worker/services/visitors";
import { addEndpoint, setWebhookFetcher } from "../../src/worker/services/webhooks";
import { addProduct, callWith, checkout, connectEvent, mailEnv, orderOf, shop, type Shop } from "../fixtures/store";
import { fakeStripe, type FakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { noWebhookNetwork, receiver } from "../fixtures/webhooks";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

beforeEach(() => setPublicOrigin(env, ORIGIN));
afterEach(() => {
  setWebhookFetcher(noWebhookNetwork);
  setConnectionFetcher(async () => new Response("no network in tests", { status: 503 }));
});

const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

/** An endpoint on the page for `events`; returns the page's owner id. */
async function hook(pageId: string, events: WebhookEvent[], userId?: string) {
  const owner = userId ?? (await makeUser());
  await addEndpoint(env, { pageId, userId: owner, role: "owner" }, { url: `https://hooks.example.com/${pageId}`, events });
}
async function page() {
  const p = await createPage(db(), await makeUser(), uniqueHandle("evt"));
  return { ...p, allowSubscribe: true, allowMessages: true };
}
/** The confirm link's token from the subscription email. */
const tokenIn = (text: string) => new URL(text.match(/https:\/\/stomp\.test\/s\/confirm\?t=\S+/)![0]).searchParams.get("t")!;

describe("subscriber events", () => {
  it("sends subscriber.confirmed, and the Webhook connection still gets today's payload", async () => {
    const p = await page();
    const hooks: { body: string; headers: Headers }[] = [];
    setConnectionFetcher(async (_url, init) => {
      hooks.push({ body: String(init?.body), headers: new Headers(init?.headers) });
      return new Response("ok");
    });
    const { signingSecret } = await addConnection(env, p.id, { kind: "webhook", values: { url: "https://sheet.example.com/hook" } });
    await hook(p.id, ["subscriber.confirmed"]);
    const r = receiver();
    const { mailer, sent } = fakeMailer();
    await subscribe(liveEnv(mailer), p, "fan@example.com", "web", ORIGIN);
    const confirmed = await confirmSubscription(db(), tokenIn(sent[0]!.text!));
    await sendNewSubscriber(env, confirmed.id, ORIGIN);

    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json).toMatchObject({ event: "subscriber.confirmed", page: { id: p.id, handle: p.handle } });
    expect(r.calls[0]!.json.data).toEqual({ subscriber: { id: confirmed.id, email: "fan@example.com", phone: null, confirmedAt: ISO } });

    const delivered = hooks.find((h) => h.body.includes('"subscriber.confirmed"'))!;
    expect(Object.keys(JSON.parse(delivered.body)).sort()).toEqual(["confirmedAt", "email", "event", "page", "phone"]);
    expect(JSON.parse(delivered.body)).toMatchObject({ event: "subscriber.confirmed", email: "fan@example.com" });
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(delivered.body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(delivered.headers.get("x-stomp-signature")).toBe(`sha256=${mac}`);
    expect(delivered.headers.has("x-stomp-timestamp")).toBe(false);
  });

  it("sends subscriber.unsubscribed for confirmed subscribers only", async () => {
    const p = await page();
    await hook(p.id, ["subscriber.unsubscribed"]);
    const r = receiver();
    const { mailer, sent } = fakeMailer();
    await subscribe(liveEnv(mailer), p, "pending@example.com", "web", ORIGIN);
    await removeSubscription(env, tokenIn(sent[0]!.text!));
    expect(r.calls).toHaveLength(0);

    await subscribe(liveEnv(mailer), p, "fan@example.com", "web", ORIGIN);
    const token = tokenIn(sent[1]!.text!);
    const confirmed = await confirmSubscription(db(), token);
    await removeSubscription(env, token);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json).toMatchObject({ event: "subscriber.unsubscribed", data: { subscriber: { id: confirmed.id, email: "fan@example.com", unsubscribedAt: ISO } } });
  });
});

describe("message and contact events", () => {
  it("sends message.received", async () => {
    const p = await page();
    await hook(p.id, ["message.received"]);
    const r = receiver();
    await sendMessage(liveEnv(fakeMailer().mailer), p, { fromName: "Sam", fromEmail: "Sam@Example.com", message: "Are commissions open?" }, "web", ORIGIN);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json.data.message).toEqual({ id: expect.any(String), fromName: "Sam", fromEmail: "sam@example.com", body: "Are commissions open?", via: "web", createdAt: ISO });
  });

  it("sends contact.swapped for swaps and contact.added for the rest", async () => {
    let p = await createPage(db(), await makeUser(), uniqueHandle("swap"));
    p = await addBlock(db(), p.id, { type: "contact", name: "Ana Ruiz", email: "ana@acme.example" });
    p = await updateBlock(db(), p.id, p.blocks.find((b) => b.type === "contact")!.id, { swap: true });
    await hook(p.id, ["contact.swapped", "contact.added"]);
    const r = receiver();
    await receiveSwap(env, await getPageById(db(), p.id), { name: "Jordan Lee", email: "jordan@example.com", phone: "503 555 0123" }, ORIGIN);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.json).toMatchObject({ event: "contact.swapped", data: { contact: { name: "Jordan Lee", email: "jordan@example.com", phone: "+15035550123", source: "swap", createdAt: ISO } } });

    // The same person again within the day updates their swap, and sends nothing.
    await receiveSwap(env, await getPageById(db(), p.id), { name: "Jordan Lee", email: "jordan@example.com", company: "Northwind" }, ORIGIN);
    expect(r.calls).toHaveLength(1);

    await addContact(env, p.id, { name: "Pat Kim", email: "pat@example.com" }, "manual");
    await addContact(env, p.id, { name: "Lee Park", phone: "+15035550188" }, "mcp");
    expect(r.calls.slice(1).map((c) => [c.json.event, c.json.data.contact.source])).toEqual([
      ["contact.added", "manual"],
      ["contact.added", "mcp"],
    ]);
  });
});

describe("sale events", () => {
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

  const sales = (r: ReturnType<typeof receiver>, s: Shop) => r.calls.filter((c) => c.json.page.id === s.pageId);

  it("sends order.paid once however many times we hear of the sale, then each refund", async () => {
    const s = await shop();
    await hook(s.pageId, ["order.paid", "order.refunded"]);
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    const { charge } = fake.paySession(sessionId, { email: "buyer@example.com", state: "OR" });
    const r = receiver();
    const { env: e } = mailEnv();
    const session = () => structuredClone(fake.checkoutSessions.get(sessionId)!);
    expect((await connectEvent(e, "checkout.session.completed", session(), s.account)).status).toBe(200);
    expect((await callWith(e, `/${s.handle}/thanks?session=${sessionId}`, { cf: { country: "US" } } as RequestInit)).status).toBe(303);
    expect((await connectEvent(e, "checkout.session.completed", session(), s.account)).status).toBe(200);
    const order = (await orderOf(sessionId))!;
    expect(sales(r, s).map((c) => c.json.event)).toEqual(["order.paid"]);
    expect(sales(r, s)[0]!.json.data.order).toMatchObject({ id: order.id, status: "paid", amountCents: 1200, feeCents: 48, refundedCents: 0, currency: "usd", buyerEmail: "buyer@example.com", physical: false, createdAt: ISO });
    expect(sales(r, s)[0]!.json.data.order).not.toHaveProperty("token");

    const chargeNow = () => structuredClone(fake.charges.get(charge.id)!);
    fake.refundCharge(charge.id, 500);
    expect((await connectEvent(e, "charge.refunded", chargeNow(), s.account)).status).toBe(200);
    // The same event again: nothing more was refunded.
    expect((await connectEvent(e, "charge.refunded", chargeNow(), s.account)).status).toBe(200);
    fake.refundCharge(charge.id);
    expect((await connectEvent(e, "charge.refunded", chargeNow(), s.account)).status).toBe(200);
    expect(sales(r, s).map((c) => [c.json.event, c.json.data.order.status, c.json.data.order.refundedCents])).toEqual([
      ["order.paid", "paid", 0],
      ["order.refunded", "paid", 500],
      ["order.refunded", "refunded", 1200],
    ]);
  });

  it("sends nothing for a sale outside the US, refunded on the spot", async () => {
    const s = await shop();
    await hook(s.pageId, ["order.paid", "order.refunded"]);
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    const { charge } = fake.paySession(sessionId, { email: "buyer@example.com", country: "CA", state: "ON" });
    const r = receiver();
    const { env: e } = mailEnv();
    expect((await connectEvent(e, "checkout.session.completed", structuredClone(fake.checkoutSessions.get(sessionId)!), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect((await connectEvent(e, "charge.refunded", structuredClone(fake.charges.get(charge.id)!), s.account)).status).toBe(200);
    expect(sales(r, s)).toHaveLength(0);
  });

  it("sends order.free_claimed for a claim, not for a repeat", async () => {
    const s = await shop({ seller: false });
    await hook(s.pageId, ["order.free_claimed"]);
    const p = await addProduct(s, { title: "Free zine", priceCents: null });
    const r = receiver();
    const claim = () =>
      callWith(env, `/${s.handle}/p/${p.slug}/buy`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "fan@example.com" }).toString(),
        cf: { country: "US" },
      } as RequestInit);
    expect((await claim()).status).toBe(303);
    expect(sales(r, s)).toHaveLength(1);
    expect(sales(r, s)[0]!.json).toMatchObject({ event: "order.free_claimed", data: { order: { status: "paid", amountCents: 0, buyerEmail: "fan@example.com", productTitle: "Free zine" } } });
    expect((await claim()).status).toBe(303);
    expect(sales(r, s)).toHaveLength(1);
  });
});
