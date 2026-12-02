import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { recordPaidSession } from "../../src/worker/services/checkout";
import { sendDelivery } from "../../src/worker/services/orderMail";
import { deliverMissed } from "../../src/worker/services/orders";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, checkout, connectEvent, mailEnv, orderById, orderOf, paidOrder, shop } from "../fixtures/store";
import { ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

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

const MINUTE = 60_000;
type Sent = { to: string; subject: string; text: string };
const to = (sent: unknown[], email: string) => (sent as Sent[]).filter((m) => m.to === email);
const buyer = () => `${uniqueHandle("buyer")}@example.com`;

/** A Checkout Session Stripe calls paid, recorded without anyone sending its email (as when a 503 cut the webhook short). */
async function recordedQuietly(email: string) {
  const s = await shop();
  const p = await addProduct(s);
  const sessionId = await checkout(s, p);
  fake.paySession(sessionId, { email });
  const recorded = await recordPaidSession(env, sessionId);
  expect(recorded).toMatchObject({ transitioned: true, order: { status: "paid" } });
  return { s, p, order: (await orderOf(sessionId))! };
}

describe("the delivered marker", () => {
  it("is set once the delivery email has gone, and not before", async () => {
    const email = buyer();
    const { env: e, sent } = mailEnv();
    const before = Date.now();
    const s = await shop();
    const { order } = await paidOrder(fake, s, await addProduct(s), { buyer: { email }, env: e });
    expect(to(sent, email)).toHaveLength(1);
    expect(order.delivered_at).toBeGreaterThanOrEqual(before);
    expect(order.delivered_at).toBeLessThanOrEqual(Date.now());
  });

  it("stays empty when the email couldn't go, so the sweep sends it later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const email = buyer();
    const failing = liveEnv({ send: async () => Promise.reject(Object.assign(new Error("mail down"), { code: "E_INTERNAL_SERVER_ERROR" })) } as unknown as SendEmail);
    const s = await shop();
    const { order } = await paidOrder(fake, s, await addProduct(s), { buyer: { email }, env: failing });
    expect(order.delivered_at).toBeNull();
    const { env: e, sent } = mailEnv();
    // Tried again no sooner than an hour after the failed try.
    await deliverMissed(e, ORIGIN, Date.now() + 11 * MINUTE);
    expect(to(sent, email)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, Date.now() + 61 * MINUTE);
    expect(to(sent, email)).toHaveLength(1);
    expect((await orderById(order.id))!.delivered_at).not.toBeNull();
  });

  it("is sent once when two senders try at the same moment", async () => {
    const email = buyer();
    const { order } = await recordedQuietly(email);
    const { env: e, sent } = mailEnv();
    const results = await Promise.all([sendDelivery(e, order.id, ORIGIN), sendDelivery(e, order.id, ORIGIN), sendDelivery(e, order.id, ORIGIN)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(to(sent, email)).toHaveLength(1);
    // Sent, so no sender (and no sweep) sends it again.
    expect(await sendDelivery(e, order.id, ORIGIN)).toBe(false);
    await deliverMissed(e, ORIGIN, Date.now() + 61 * MINUTE);
    expect(to(sent, email)).toHaveLength(1);
  });
});

describe("the hourly delivery sweep", () => {
  it("sends the email a sale missed (recorded, then cut short), once, after 10 minutes", async () => {
    const email = buyer();
    const { order } = await recordedQuietly(email);
    const { env: e, sent } = mailEnv();
    await deliverMissed(e, ORIGIN, Date.now());
    expect(to(sent, email)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, Date.now() + 11 * MINUTE);
    const mine = to(sent, email);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe("Your purchase from Rae Bakes");
    expect(mine[0]!.text).toContain(`${ORIGIN}/d/${order.token}/`);
    await deliverMissed(e, ORIGIN, Date.now() + 71 * MINUTE);
    expect(to(sent, email)).toHaveLength(1);
  });

  it("sends the email of a sale first recorded by a dispute that was later won", async () => {
    const email = buyer();
    const s = await shop();
    const p = await addProduct(s);
    const sessionId = await checkout(s, p);
    const { charge } = fake.paySession(sessionId, { email });
    const { env: e, sent } = mailEnv();
    const dispute = fake.openDispute(charge.id);
    expect((await connectEvent(e, "charge.dispute.created", dispute, s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("disputed");
    expect((await connectEvent(e, "charge.dispute.closed", fake.closeDispute(dispute.id, "won"), s.account)).status).toBe(200);
    expect((await orderOf(sessionId))!.status).toBe("paid");
    expect(to(sent, email)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, Date.now() + 11 * MINUTE);
    expect(to(sent, email)).toHaveLength(1);
    expect((await orderOf(sessionId))!.delivered_at).not.toBeNull();
  });

  it("leaves alone a send still under way, orders that aren't paid, and free orders already sent", async () => {
    const inFlight = buyer();
    const { order } = await recordedQuietly(inFlight);
    const now = Date.now() + 11 * MINUTE;
    // Another sender started 5 minutes ago and hasn't finished: the sweep takes over once that try is an hour old.
    await env.DB.prepare("UPDATE orders SET delivery_tried_at = ? WHERE id = ?").bind(now - 5 * MINUTE, order.id).run();
    const refundedEmail = buyer();
    const refunded = await recordedQuietly(refundedEmail);
    await env.DB.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").bind(refunded.order.id).run();
    const { env: e, sent } = mailEnv();
    await deliverMissed(e, ORIGIN, now);
    expect(to(sent, inFlight)).toHaveLength(0);
    expect(to(sent, refundedEmail)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, now + 6 * MINUTE);
    expect(to(sent, inFlight)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, now + 56 * MINUTE);
    expect(to(sent, inFlight)).toHaveLength(1);
    expect(to(sent, refundedEmail)).toHaveLength(0);
  });

  it("backs off an email that keeps failing: a quarter of the order's age between tries, at least an hour, never giving up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = liveEnv({ send: async () => Promise.reject(Object.assign(new Error("suppressed"), { code: "E_RECIPIENT_SUPPRESSED" })) } as unknown as SendEmail);
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const t0 = Date.now();
    // A day-old order and a month-old one (a dispute won late, say), each tried at t0 and failed.
    const dayOld = buyer();
    const monthOld = buyer();
    const a = (await recordedQuietly(dayOld)).order;
    const b = (await recordedQuietly(monthOld)).order;
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(t0 - DAY, a.id).run();
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(t0 - 30 * DAY, b.id).run();
    await expect(sendDelivery(failing, a.id, ORIGIN, t0)).rejects.toThrow("suppressed");
    await expect(sendDelivery(failing, b.id, ORIGIN, t0)).rejects.toThrow("suppressed");

    const { env: e, sent } = mailEnv();
    // The day-old one waits until a quarter of its age has passed since the try: 8 hours (a day and 8 hours, over 4).
    for (const later of [HOUR, 2 * HOUR, 7 * HOUR, 8 * HOUR - MINUTE]) {
      await deliverMissed(e, ORIGIN, t0 + later);
      expect(to(sent, dayOld), `${later / HOUR} hours after the try`).toHaveLength(0);
    }
    // The claim itself waits too, whoever asks.
    expect(await sendDelivery(e, a.id, ORIGIN, t0 + 2 * HOUR)).toBe(false);
    expect(to(sent, dayOld)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, t0 + 8 * HOUR);
    expect(to(sent, dayOld)).toHaveLength(1);
    // The month-old one waits 10 days (40 days, over 4), and is still tried then.
    await deliverMissed(e, ORIGIN, t0 + 10 * DAY - HOUR);
    expect(to(sent, monthOld)).toHaveLength(0);
    await deliverMissed(e, ORIGIN, t0 + 10 * DAY);
    expect(to(sent, monthOld)).toHaveLength(1);
  });

  it("sends at most 100 a run, the longest waiting first", async () => {
    const tag = uniqueHandle("cap");
    const snapshot = JSON.stringify({ title: "Zine", kind: "download", slug: "zine", priceCents: 0, paidCents: 0, bump: null, discount: null, shippingCents: 0, feeCents: 0, policy: "", serviceNote: null, question: null, answer: null, files: [] });
    const statements = Array.from({ length: 101 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO orders (id, page_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, NULL, '', ?, ?, 0, 'paid', ?, ?, ?)",
      ).bind(`${tag}${i}`, snapshot, `${tag}-${i}@example.com`, `free_${tag}${i}`, `${tag}tok${i}`, i === 100 ? 1 : 0),
    );
    // Orders that wait longer but aren't the sweep's: refunded, and one with no address. They take no place in the 100.
    const other = (id: string, email: string, status: string) =>
      env.DB.prepare(
        "INSERT INTO orders (id, page_id, stripe_account_id, product_json, buyer_email, amount_cents, status, checkout_session_id, token, created_at) VALUES (?, NULL, '', ?, ?, 0, ?, ?, ?, 0)",
      ).bind(id, snapshot, email, status, `free_${id}`, `${id}tok`);
    statements.push(other(`${tag}-refunded`, `${tag}-refunded@example.com`, "refunded"), other(`${tag}-noemail`, "", "paid"));
    await env.DB.batch(statements);
    const { env: e, sent } = mailEnv();
    const mine = () => (sent as Sent[]).filter((m) => m.to.startsWith(`${tag}-`));
    await deliverMissed(e, ORIGIN, Date.now());
    expect(mine()).toHaveLength(100);
    expect(mine().map((m) => m.to)).not.toContain(`${tag}-100@example.com`);
    await deliverMissed(e, ORIGIN, Date.now());
    expect(mine()).toHaveLength(101);
    expect(mine()[100]!.to).toBe(`${tag}-100@example.com`);
  });

  it("runs every hour with the other hourly jobs, once SITE_URL says where the site is", async () => {
    const email = buyer();
    const { order } = await recordedQuietly(email);
    await env.DB.prepare("UPDATE orders SET created_at = ? WHERE id = ?").bind(Date.now() - 11 * MINUTE, order.id).run();
    const { sent, mailer } = fakeMailer();
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    // Without it, the emails that link back to the site wait.
    await worker.scheduled!(createScheduledController({ cron: "7 * * * *" }), liveEnv(mailer));
    expect(to(sent, email)).toHaveLength(0);
    expect(logged).toHaveBeenCalledWith("Missed delivery emails sent", "skipped: SITE_URL isn't set");
    await worker.scheduled!(createScheduledController({ cron: "7 * * * *" }), liveEnv(mailer, { SITE_URL: "https://links.example.com/" }));
    const mine = to(sent, email);
    expect(mine).toHaveLength(1);
    // Links in the sweep's emails go to the site's own address.
    expect(mine[0]!.text).toContain(`https://links.example.com/d/${order.token}/`);
  });
});
