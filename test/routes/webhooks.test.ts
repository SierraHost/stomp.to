import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buy } from "../../src/worker/services/checkout";
import { getPageById, type BlockView } from "../../src/worker/services/pages";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, buyFrom, callWith, checkout, connectEvent, fileIdsOf, mailEnv, orderOf, pdf, shop, type Shop } from "../fixtures/store";
import { call, db, ORIGIN } from "../helpers";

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

type Sent = { from: { name: string; email: string }; to: string; subject: string; text: string; html: string };
const mails = (sent: unknown[]) => sent as Sent[];

/** The session (as Stripe has it now) to send in an event. */
const sessionNow = (id: string) => structuredClone(fake.checkoutSessions.get(id)!);
const chargeNow = (id: string) => structuredClone(fake.charges.get(id)!);
const feeOf = (chargeId: string) => fake.applicationFees.get(fake.charges.get(chargeId)!.application_fee!)!;
const feeRefunds = () => fake.requests.filter((r) => r.method === "POST" && /^\/v1\/application_fees\/[^/]+\/refunds$/.test(r.path));
const download = (token: string, fileId: string) => call(`/d/${token}/${fileId}`);

/** A paid checkout ($12 download, two files) that Stripe has taken payment for; its completion event not sent yet. */
async function paidCheckout(s?: Shop, buyer: Parameters<FakeStripe["paySession"]>[1] = { email: "Buyer@Example.com", state: "TX" }) {
  s ??= await shop();
  const p = await addProduct(s, {}, [pdf("guide.pdf"), pdf("extras.pdf")]);
  const sessionId = await checkout(s, p);
  const { charge, fee } = fake.paySession(sessionId, buyer);
  return { s, p, sessionId, charge, fee };
}

describe("checkout.session.completed", () => {
  it("records the order once and sends one delivery email, however often and however fast Stripe sends it", async () => {
    const { s, p, sessionId } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    const res = await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    const order = (await orderOf(sessionId))!;
    expect(order).toMatchObject({ status: "paid", buyer_email: "buyer@example.com", amount_cents: 1200, fee_cents: 48 });
    expect(mails(sent)).toHaveLength(1);

    // Replayed, and twice at once.
    const replays = await Promise.all([1, 2, 3].map(() => connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)));
    expect(replays.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(mails(sent)).toHaveLength(1);
    expect(await fileIdsOf(order.id)).toHaveLength(2);

    const [mail] = mails(sent);
    expect(mail).toMatchObject({ to: "buyer@example.com", subject: "Your purchase from Rae Bakes", from: { name: "stomp.to" } });
    expect(mail!.text).toContain(p.title);
    for (const f of p.files) {
      expect(mail!.text).toContain(`${f.name}: ${ORIGIN}/d/${order.token}/${f.id}`);
      expect(mail!.html).toContain(`href="${ORIGIN}/d/${order.token}/${f.id}"`);
    }
    expect(mail!.text).toContain(`${ORIGIN}/purchases`);
    expect(mail!.text).toMatch(/all your purchases in one place/i);
    expect(mail!.html).toContain(`href="${ORIGIN}/purchases"`);
  });

  it("waits for an async payment: completed but unpaid stays open; async_payment_succeeded records it and emails once", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "checkout.session.completed", { ...sessionNow(sessionId), status: "complete" }, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("open");
    expect(sent).toHaveLength(0);
    fake.paySession(sessionId);
    expect((await connectEvent(e, "checkout.session.async_payment_succeeded", sessionNow(sessionId), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    // The completion event can come late, after the payment's.
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("async_payment_failed closes an open order as failed, and never touches a paid one", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const open = await checkout(s, p);
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "checkout.session.async_payment_failed", sessionNow(open), s.account)).status).toBe(200);
    expect((await orderOf(open))!.status).toBe("failed");
    // The buyer's thank-you page says so.
    const arrived = await call(`/${s.handle}/thanks?session=${open}`, { cf: { country: "US" } } as RequestInit);
    expect(arrived.status).toBe(303);
    const cookie = (arrived.headers.get("set-cookie") ?? "").split(";")[0]!;
    const thanks = (await (await call(arrived.headers.get("location")!, { cookie, cf: { country: "US" } } as RequestInit)).text()).replace(/&#39;/g, "'");
    expect(thanks).toContain("Your payment didn't go through");
    // The completion event after it changes nothing.
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(open), s.account)).status).toBe(200);
    expect((await orderOf(open))!.status).toBe("failed");

    const { sessionId: paid } = await paidCheckout(s);
    await connectEvent(e, "checkout.session.completed", sessionNow(paid), s.account);
    await connectEvent(e, "checkout.session.async_payment_failed", sessionNow(paid), s.account);
    expect((await orderOf(paid))!.status).toBe("paid");
    expect(sent).toHaveLength(1);
  });

  it("expired deletes the open order, so a product nobody paid for can be deleted outright; a paid order stays", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    const { env: e } = mailEnv();
    expect((await connectEvent(e, "checkout.session.expired", { ...sessionNow(sessionId), status: "expired" }, s.account)).status).toBe(200);
    expect(await orderOf(sessionId)).toBeNull();
    expect((await call(`/api/page/blocks/${p.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);
    expect(await env.DB.prepare("SELECT id FROM blocks WHERE id = ?").bind(p.id).first()).toBeNull();

    const { sessionId: paid } = await paidCheckout(s);
    await connectEvent(e, "checkout.session.completed", sessionNow(paid), s.account);
    expect((await connectEvent(e, "checkout.session.expired", sessionNow(paid), s.account)).status).toBe(200);
    expect((await orderOf(paid))!.status).toBe("paid");
  });

  it("does nothing for a session stomp.to didn't make, and asks Stripe nothing", async () => {
    const s = await shop();
    const { env: e, sent } = mailEnv();
    const asked = fake.requests.length;
    const res = await connectEvent(e, "checkout.session.completed", { id: "cs_test_not_ours", object: "checkout.session", payment_status: "paid" }, s.account);
    expect(res.status).toBe(200);
    expect(await orderOf("cs_test_not_ours")).toBeNull();
    expect(fake.requests).toHaveLength(asked);
    expect(sent).toHaveLength(0);
  });

  it("ignores an event from another Stripe account than the order's (and still answers 200)", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    const asked = fake.requests.length;
    for (const type of ["checkout.session.completed", "checkout.session.expired", "checkout.session.async_payment_failed"]) {
      expect((await connectEvent(e, type, sessionNow(sessionId), "acct_someone_else")).status).toBe(200);
    }
    expect((await orderOf(sessionId))!.status).toBe("open");
    expect(fake.requests).toHaveLength(asked);
    // Once it's paid, another account's refund or dispute doesn't touch it either.
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    fake.refundCharge(charge.id);
    expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), "acct_someone_else")).status).toBe(200);
    expect((await connectEvent(e, "charge.dispute.created", fake.openDispute(charge.id), "acct_someone_else")).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(feeRefunds()).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it("answers 503 when Stripe can't be reached, so Stripe sends the event again, and logs no secrets", async () => {
    const { s, sessionId } = await paidCheckout();
    const order = (await orderOf(sessionId))!;
    const lines = quiet();
    setStripeFetch(offlineStripeFetch);
    const { env: e, sent } = mailEnv();
    const res = await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    expect(res.status).toBe(503);
    expect((await orderOf(sessionId))!.status).toBe("open");
    expect(sent).toHaveLength(0);
    expect(lines.join("\n")).not.toContain(sessionId);
    expect(lines.join("\n")).not.toContain(order.token);
    // Stripe tries again later, and it lands.
    setStripeFetch(fake.fetch);
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(sent).toHaveLength(1);
  });

  it("acknowledges events it has nothing to do with, and changes nothing", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    const asked = fake.requests.length;
    for (const type of ["payment_intent.succeeded", "charge.captured", "charge.succeeded", "account.updated"]) {
      expect((await connectEvent(e, type, chargeNow(charge.id), s.account)).status).toBe(200);
    }
    expect((await orderOf(sessionId))!.status).toBe("open");
    expect(fake.requests).toHaveLength(asked);
    expect(sent).toHaveLength(0);
  });
});

describe("the thank-you page and the webhook", () => {
  it("whichever records the sale first sends the delivery email, and only once", async () => {
    // The buyer is back before Stripe's webhook.
    const { s, sessionId } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    const arrived = await callWith(e, `/${s.handle}/thanks?session=${sessionId}`, { cf: { country: "US" } } as RequestInit);
    expect(arrived.status).toBe(303);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(sent).toHaveLength(1);
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    expect(sent).toHaveLength(1);

    // The webhook first: the thank-you page then sends nothing.
    const second = await paidCheckout(s);
    await connectEvent(e, "checkout.session.completed", sessionNow(second.sessionId), s.account);
    expect(sent).toHaveLength(2);
    expect((await callWith(e, `/${s.handle}/thanks?session=${second.sessionId}`, { cf: { country: "US" } } as RequestInit)).status).toBe(303);
    expect(sent).toHaveLength(2);
  });
});

describe("charge.refunded", () => {
  it("a full refund stops the order's links and returns stomp.to's 4%; a replay returns nothing more", async () => {
    const { s, p, sessionId, charge, fee } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    expect((await download(order.token, p.files[0]!.id)).status).toBe(200);
    // The seller refunds in their Stripe Dashboard.
    fake.refundCharge(charge.id);
    expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), s.account)).status).toBe(200);
    expect(await orderOf(sessionId)).toMatchObject({ status: "refunded", charge_id: charge.id });
    expect(fake.applicationFees.get(fee!.id)).toMatchObject({ amount: 48, amount_refunded: 48 });
    // The fee is refunded on stomp.to's own account, once, under a key naming how much was back when it read (none).
    expect(feeRefunds()).toHaveLength(1);
    expect(feeRefunds()[0]).toMatchObject({ account: null, idempotencyKey: `fee-refund-${fee!.id}-from-0`, body: { amount: "48" } });
    const res = await download(order.token, p.files[0]!.id);
    expect(res.status).toBe(410);
    expect((await res.text()).replace(/&#39;/g, "'")).toContain("This purchase was refunded, so its downloads have stopped.");

    expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), s.account)).status).toBe(200);
    expect(feeRefunds()).toHaveLength(1);
    expect(feeOf(charge.id).amount_refunded).toBe(48);
  });

  it("a partial refund keeps the downloads working and returns the fee in proportion, whatever order the events come in", async () => {
    const { s, p, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    const half = fake.refundCharge(charge.id, 600);
    expect((await connectEvent(e, "charge.refunded", half, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    // What was refunded is kept on the order, for Sales.
    expect(JSON.parse((await orderOf(sessionId))!.product_json)).toMatchObject({ refundedCents: 600 });
    expect(feeOf(charge.id).amount_refunded).toBe(24);
    expect((await download(order.token, p.files[0]!.id)).status).toBe(200);

    // Two more refunds ($4, then the last $2): their events come in the wrong order.
    const more = fake.refundCharge(charge.id, 400);
    const rest = fake.refundCharge(charge.id);
    // The last refund's event arrives before the one in the middle.
    expect((await connectEvent(e, "charge.refunded", rest, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect((await connectEvent(e, "charge.refunded", more, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect(feeRefunds().map((r) => r.body.amount)).toEqual(["24", "24"]);
  });

  it("a refund that arrives before the completion event still ends refunded, and nobody gets a delivery email", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    fake.refundCharge(charge.id);
    expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), s.account)).status).toBe(200);
    // stomp.to found the order through the payment's checkout session, on the seller's account.
    expect(fake.requests.some((r) => r.method === "GET" && r.path === "/v1/checkout/sessions" && r.account === s.account && r.query.get("payment_intent") === charge.payment_intent)).toBe(true);
    expect(await orderOf(sessionId)).toMatchObject({ status: "refunded", buyer_email: "buyer@example.com", payment_intent_id: charge.payment_intent });
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect(sent).toHaveLength(0);
  });

  it("a partial refund that arrives first records the sale and delivers it, once", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id, 300), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(feeOf(charge.id).amount_refunded).toBe(12);
    expect(sent).toHaveLength(1);
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    expect(sent).toHaveLength(1);
  });

  it("returns no fee on a Pro page, where there's none", async () => {
    const s = await shop();
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, status, current_period_end) VALUES (?, 'cus_test', 'active', ?)").bind(s.pageId, Date.now() + 86_400_000).run();
    const { sessionId, charge, fee } = await paidCheckout(s);
    expect(fee).toBeNull();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect(fake.requests.filter((r) => r.path.startsWith("/v1/application_fees"))).toHaveLength(0);
  });

  it("a digital sale paid from outside the US is refunded with the fee and not delivered; its refund's event returns nothing more", async () => {
    const { s, sessionId, charge } = await paidCheckout(undefined, { email: "abroad@example.com", country: "MX" });
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    const order = (await orderOf(sessionId))!;
    expect(order.status).toBe("refunded");
    expect(JSON.parse(order.product_json)).toMatchObject({ refundedOutsideUs: true });
    expect(fake.charges.get(charge.id)).toMatchObject({ amount_refunded: 1200 });
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect(await fileIdsOf(order.id)).toEqual([]);
    expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), s.account)).status).toBe(200);
    expect(feeRefunds()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe("a sale from outside the US", () => {
  const outsideRefunds = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds");

  it("on a Pro page (no fee) is refunded without asking for the fee back", async () => {
    const s = await shop();
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, status, current_period_end) VALUES (?, 'cus_test', 'active', ?)").bind(s.pageId, Date.now() + 86_400_000).run();
    const { sessionId, charge } = await paidCheckout(s, { email: "abroad@example.com", country: "BR" });
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    const order = (await orderOf(sessionId))!;
    expect(order.status).toBe("refunded");
    expect(JSON.parse(order.product_json)).toMatchObject({ refundedOutsideUs: true });
    expect(fake.charges.get(charge.id)).toMatchObject({ amount_refunded: 1200 });
    expect(outsideRefunds()).toHaveLength(1);
    expect(outsideRefunds()[0]!.body).not.toHaveProperty("refund_application_fee");
    expect(sent).toHaveLength(0);
  });

  it("the seller already refunded is recorded as refunded, not left open", async () => {
    const { s, sessionId, charge } = await paidCheckout(undefined, { email: "abroad@example.com", country: "BR" });
    fake.refundCharge(charge.id);
    const { env: e } = mailEnv();
    expect((await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account)).status).toBe(200);
    const order = (await orderOf(sessionId))!;
    expect(order.status).toBe("refunded");
    expect(JSON.parse(order.product_json)).toMatchObject({ refundedOutsideUs: true });
  });
});

describe("a refund that fails", () => {
  it("brings an order marked refunded back to paid, with its downloads, from either of Stripe's events", async () => {
    for (const type of ["refund.failed", "charge.refund.updated"]) {
      const { s, p, sessionId, charge } = await paidCheckout();
      const { env: e } = mailEnv();
      await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
      const order = (await orderOf(sessionId))!;
      fake.refundCharge(charge.id);
      expect((await connectEvent(e, "charge.refunded", chargeNow(charge.id), s.account)).status).toBe(200);
      expect(await orderOf(sessionId)).toMatchObject({ status: "refunded" });
      expect((await download(order.token, p.files[0]!.id)).status).toBe(410);
      // The refund fails at the buyer's bank: the money is the seller's again, and so is the sale.
      const refund = [...fake.refunds.values()].find((r) => r.object === "refund" && r.charge === charge.id)!;
      expect((await connectEvent(e, type, fake.failRefund(refund.id), s.account)).status).toBe(200);
      expect(await orderOf(sessionId)).toMatchObject({ status: "paid" });
      expect((await download(order.token, p.files[0]!.id)).status).toBe(200);
    }
  });
});

describe("disputes", () => {
  it("a dispute pauses the order's links at once; a won dispute brings them back", async () => {
    const { s, p, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    const dispute = fake.openDispute(charge.id);
    expect((await connectEvent(e, "charge.dispute.created", dispute, s.account)).status).toBe(200);
    expect(await orderOf(sessionId)).toMatchObject({ status: "disputed", charge_id: charge.id });
    const paused = await download(order.token, p.files[0]!.id);
    expect(paused.status).toBe(410);
    expect(await paused.text()).toContain("This purchase is under review, so its downloads are paused.");
    // Funds withdrawn needs nothing.
    expect((await connectEvent(e, "charge.dispute.funds_withdrawn", dispute, s.account)).status).toBe(200);
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "won"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect((await download(order.token, p.files[0]!.id)).status).toBe(200);
    expect(feeRefunds()).toHaveLength(0);
  });

  it("a lost dispute ends the order and returns all of stomp.to's 4%, also what a partial refund left", async () => {
    const { s, p, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id, 300), s.account);
    expect(feeOf(charge.id).amount_refunded).toBe(12);
    const dispute = fake.openDispute(charge.id);
    await connectEvent(e, "charge.dispute.created", dispute, s.account);
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "lost"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("lost");
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    const stopped = await download(order.token, p.files[0]!.id);
    expect(stopped.status).toBe(410);
    expect((await stopped.text()).replace(/&#39;/g, "'")).toContain("This purchase was refunded, so its downloads have stopped.");
    // The thank-you page says what happened.
    const arrived = await call(`/${s.handle}/thanks?session=${sessionId}`, { cf: { country: "US" } } as RequestInit);
    const cookie = (arrived.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(await (await call(arrived.headers.get("location")!, { cookie, cf: { country: "US" } } as RequestInit)).text()).toContain("Its payment was disputed and went back to the card it came from.");
    // Replayed: nothing more goes back.
    await connectEvent(e, "charge.dispute.closed", structuredClone(fake.disputes.get(dispute.id)!), s.account);
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect(feeRefunds()).toHaveLength(2);
  });

  it("a dispute that arrives before the completion event still pauses the order", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "charge.dispute.created", fake.openDispute(charge.id), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    expect(sent).toHaveLength(0);
  });

  it("a dispute's created event that comes after it closed doesn't pause a won order", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const opened = fake.openDispute(charge.id);
    const won = fake.closeDispute(opened.id, "won");
    await connectEvent(e, "charge.dispute.closed", won, s.account);
    expect((await connectEvent(e, "charge.dispute.created", opened, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
  });

  it("an inquiry that closes without a chargeback brings the links back too", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const opened = fake.openDispute(charge.id, "warning_needs_response");
    await connectEvent(e, "charge.dispute.created", opened, s.account);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    await connectEvent(e, "charge.dispute.closed", fake.closeDispute(opened.id, "warning_closed"), s.account);
    expect((await orderOf(sessionId))!.status).toBe("paid");
  });
});

describe("an order's status follows Stripe's charge and disputes", () => {
  it("a full refund while an inquiry is open ends it refunded, and the inquiry closing later doesn't bring the links back", async () => {
    const { s, p, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    const inquiry = fake.openDispute(charge.id, "warning_needs_response");
    await connectEvent(e, "charge.dispute.created", inquiry, s.account);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    // The seller refunds it all while the bank asks.
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    // Months later the inquiry closes.
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(inquiry.id, "warning_closed"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("refunded");
    const res = await download(order.token, p.files[0]!.id);
    expect(res.status).toBe(410);
    expect((await res.text()).replace(/&#39;/g, "'")).toContain("This purchase was refunded, so its downloads have stopped.");
  });

  it("with two disputes on one charge, the order stays paused until both are settled", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const first = fake.openDispute(charge.id);
    const second = fake.openDispute(charge.id);
    await connectEvent(e, "charge.dispute.created", first, s.account);
    await connectEvent(e, "charge.dispute.created", second, s.account);
    // The later one is decided first; the earlier one is still open.
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(second.id, "won"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    await connectEvent(e, "charge.dispute.closed", fake.closeDispute(first.id, "won"), s.account);
    expect((await orderOf(sessionId))!.status).toBe("paid");
  });

  it("a lost dispute won later (on appeal) brings the links back, and the fee already returned stays returned", async () => {
    const { s, p, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    // A quarter was refunded first: 12¢ of the fee back.
    await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id, 300), s.account);
    expect(feeOf(charge.id).amount_refunded).toBe(12);
    const dispute = fake.openDispute(charge.id);
    await connectEvent(e, "charge.dispute.created", dispute, s.account);
    await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "lost"), s.account);
    expect((await orderOf(sessionId))!.status).toBe("lost");
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    // Won after all: only the quarter's 12¢ would be owed now, but nothing is clawed back and nothing more goes out.
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "won"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect((await download(order.token, p.files[0]!.id)).status).toBe(200);
    expect(feeOf(charge.id).amount_refunded).toBe(48);
    expect(feeRefunds()).toHaveLength(2);
  });

  it("leaves an order Stripe doesn't call paid yet for the checkout to record", async () => {
    const { s, sessionId, charge } = await paidCheckout();
    // Stripe hasn't marked the session paid yet (its payment is still settling) when a refund's event comes.
    fake.checkoutSessions.get(sessionId)!.payment_status = "unpaid";
    const { env: e, sent } = mailEnv();
    expect((await connectEvent(e, "charge.refunded", fake.refundCharge(charge.id), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("open");
    expect(feeRefunds()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("two refunds' events handled at the same moment return exactly the fee owed", async () => {
    const lines = quiet();
    const { s, sessionId, charge } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    // Gates on the fake: the first event has read the fee before the second refund happens, and both events read the
    // fee (nothing returned yet) before either returns any of it.
    let feeReads = 0;
    let firstRead!: () => void;
    let bothRead!: () => void;
    const readOnce = new Promise<void>((r) => (firstRead = r));
    const readTwice = new Promise<void>((r) => (bothRead = r));
    setStripeFetch(async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET" && /^\/v1\/application_fees\/[^/]+$/.test(new URL(req.url).pathname) && feeReads < 2) {
        const res = await fake.fetch(input, init);
        if (++feeReads === 1) firstRead();
        else bothRead();
        await readTwice;
        return res;
      }
      return fake.fetch(input, init);
    });
    // A quarter back (12¢ of the fee owed), then three quarters in all (36¢ owed).
    const quarter = fake.refundCharge(charge.id, 300);
    const first = connectEvent(e, "charge.refunded", quarter, s.account);
    await readOnce;
    const threeQuarters = fake.refundCharge(charge.id, 600);
    const second = connectEvent(e, "charge.refunded", threeQuarters, s.account);
    const answers = await Promise.all([first, second]);
    // Both read the fee with nothing back, so Stripe refuses the second refund under the same key: that event gets a
    // 503, and Stripe sends it again; then it reads afresh and lands.
    expect(answers.map((r) => r.status).sort()).toEqual([200, 503]);
    const events = [quarter, threeQuarters];
    for (const [i, res] of answers.entries()) {
      if (res.status === 200) continue;
      expect(res.status).toBe(503);
      expect((await connectEvent(e, "charge.refunded", events[i]!, s.account)).status).toBe(200);
    }
    expect(feeOf(charge.id).amount_refunded).toBe(36);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(lines.join("\n")).not.toContain(sessionId);
  });
});

describe("a product's stock", () => {
  it("stays sold while a sale is disputed or lost; a refund puts the unit back on sale", async () => {
    const s = await shop();
    const { env: e } = mailEnv();
    const sellOne = async (title: string) => {
      const p = await addProduct(s, { title, quantity: 1 });
      const sessionId = await checkout(s, p);
      const { charge } = fake.paySession(sessionId);
      await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
      expect((await orderOf(sessionId))!.status).toBe("paid");
      expect((await buyFrom(s, p)).status).toBe(422);
      return { p, sessionId, charge };
    };
    const disputed = await sellOne("Last loaf pan");
    const dispute = fake.openDispute(disputed.charge.id);
    await connectEvent(e, "charge.dispute.created", dispute, s.account);
    expect((await orderOf(disputed.sessionId))!.status).toBe("disputed");
    expect((await buyFrom(s, disputed.p)).status).toBe(422);
    expect(await (await call(`/${s.handle}/p/${disputed.p.slug}`, { cf: { country: "US" } } as RequestInit)).text()).toContain("Sold out");
    await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "lost"), s.account);
    expect((await orderOf(disputed.sessionId))!.status).toBe("lost");
    expect((await buyFrom(s, disputed.p)).status).toBe(422);

    const refunded = await sellOne("Last lame");
    await connectEvent(e, "charge.refunded", fake.refundCharge(refunded.charge.id), s.account);
    expect((await orderOf(refunded.sessionId))!.status).toBe("refunded");
    expect((await buyFrom(s, refunded.p)).status).toBe(303);
  });
});

describe("a product's stock at checkout", () => {
  it("a page loaded before the sale was disputed still can't sell the unit again", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Only pan", quantity: 1 });
    // A buyer opened the page while the pan was still for sale.
    const before = await getPageById(db(), s.pageId);
    const stale = before.blocks.find((b): b is Extract<BlockView, { type: "product" }> => b.type === "product" && b.id === p.id)!;
    expect(stale.soldOut).toBe(false);
    const { env: e } = mailEnv();
    const sessionId = await checkout(s, p);
    const { charge } = fake.paySession(sessionId);
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    await connectEvent(e, "charge.dispute.created", fake.openDispute(charge.id), s.account);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    await expect(buy(env, { page: before, product: stale, fields: { policy: "1" }, country: "US", origin: ORIGIN })).rejects.toThrow("Sold out.");
  });
});

describe("account.application.deauthorized", () => {
  it("forgets the seller's Stripe account, so products stop being for sale; past orders keep working", async () => {
    const { s, p, sessionId } = await paidCheckout();
    const { env: e } = mailEnv();
    await connectEvent(e, "checkout.session.completed", sessionNow(sessionId), s.account);
    const order = (await orderOf(sessionId))!;
    expect((await connectEvent(e, "account.application.deauthorized", { id: "ca_test_stomp", object: "application", name: "stomp.to" }, s.account)).status).toBe(200);
    expect(await env.DB.prepare("SELECT page_id FROM stripe_accounts WHERE page_id = ?").bind(s.pageId).first()).toBeNull();
    expect((await call(`/${s.handle}/p/${p.slug}`, { cf: { country: "US" } } as RequestInit)).status).toBe(404);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect((await download(order.token, p.files[0]!.id)).status).toBe(200);
  });
});
