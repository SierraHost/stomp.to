import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformBilling } from "../../src/worker/billing";
import { setStripeFetch, stripeFor } from "../../src/worker/payments/stripe/client";
import { giveAgency } from "../fixtures/plans";
import { AGENCY_PRICE, fakeStripe, type FakeStripe, offlineStripeFetch, postWebhook, PRO_PRICE, stripeEvent } from "../fixtures/stripe";
import { makeUser, ORIGIN, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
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

type Row = { user_id: string; customer_id: string; subscription_id: string | null; status: string; current_period_end: number | null; cancel_at_period_end: number; billed_clients: number; max_clients: number | null };
const planOf = (userId: string) => env.DB.prepare("SELECT * FROM account_plans WHERE user_id = ?").bind(userId).first<Row>();
const event = (type: string, object: Record<string, unknown>) => postWebhook("platform", stripeEvent(type, object));
const subNow = (id: string) => structuredClone(fake.subscriptions.get(id)!);
const periodEndMs = (id: string) => fake.subscriptions.get(id)!.items.data[0].current_period_end * 1000;
const sessionAt = (url: string) => new URL(url).pathname.split("/").pop()!;
const cancels = () => fake.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/v1/subscriptions/"));
const refundsAsked = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds");
const quantityChanges = () => fake.requests.filter((r) => r.method === "POST" && r.path.startsWith("/v1/subscription_items/"));

/** The account buys Agency for `clients` client pages: Stripe's checkout is paid. */
async function buyAgency(userId: string, clients: number) {
  const { url } = await platformBilling(env).startAgencyCheckout({ userId, origin: ORIGIN, clients });
  return fake.completeSubscription(sessionAt(url));
}

/** An account with Agency on through Stripe, billed for `clients`. */
async function withAgency(clients = 12) {
  const userId = await makeUser(`${uniqueHandle("agency")}@example.com`);
  const done = await buyAgency(userId, clients);
  expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
  return { userId, ...done };
}

describe("Stripe's events for Agency", () => {
  it("a paid checkout turns Agency on for the account, billed for its client pages; Pro's plans are untouched", async () => {
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM pro_plans").first<{ n: number }>())!.n;
    const { userId, subscription, customer } = await withAgency(12);
    expect(await planOf(userId)).toEqual({
      user_id: userId,
      plan: "agency",
      customer_id: customer.id,
      subscription_id: subscription.id,
      status: "active",
      current_period_end: periodEndMs(subscription.id),
      cancel_at_period_end: 0,
      billed_clients: 12,
      max_clients: null,
    });
    expect(await platformBilling(env).isAgency(userId)).toBe(true);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM pro_plans").first<{ n: number }>())!.n).toBe(before);
  });

  it("a Pro checkout never writes an account plan", async () => {
    const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM account_plans").first<{ n: number }>())!.n;
    const userId = await makeUser();
    const session = await stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: PRO_PRICE.id, quantity: 1 }],
      metadata: { page_id: "no-such-page" },
      subscription_data: { metadata: { page_id: "no-such-page" } },
      customer_email: "pro@example.com",
      client_reference_id: userId,
      success_url: `${ORIGIN}/`,
    });
    const done = fake.completeSubscription(session.id);
    quiet();
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM account_plans").first<{ n: number }>())!.n).toBe(before);
  });

  it("ends the same whichever event comes first", async () => {
    const userId = await makeUser();
    const done = await buyAgency(userId, 3);
    expect((await event("customer.subscription.updated", subNow(done.subscription.id))).status).toBe(200);
    const first = await planOf(userId);
    expect(first).toMatchObject({ subscription_id: done.subscription.id, status: "active", billed_clients: 3 });
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await planOf(userId)).toEqual(first);
  });

  it("a failed renewal turns Agency off; paying turns it back on; cancelled in the portal, it runs to the period's end", async () => {
    const { userId, subscription } = await withAgency(4);
    const failed = fake.renewSubscription(subscription.id, "failed");
    expect((await event("invoice.payment_failed", structuredClone(failed.invoice))).status).toBe(200);
    expect(await platformBilling(env).isAgency(userId)).toBe(false);
    const paid = fake.renewSubscription(subscription.id, "paid");
    expect((await event("invoice.paid", structuredClone(paid.invoice))).status).toBe(200);
    expect(await platformBilling(env).isAgency(userId)).toBe(true);

    await stripeFor(env).subscriptions.update(subscription.id, { cancel_at_period_end: true });
    expect((await event("customer.subscription.updated", subNow(subscription.id))).status).toBe(200);
    expect(await platformBilling(env).agencyStatus(userId)).toMatchObject({ active: true, cancelAtPeriodEnd: true });
    fake.endSubscription(subscription.id);
    expect((await event("customer.subscription.deleted", subNow(subscription.id))).status).toBe(200);
    expect(await platformBilling(env).agencyStatus(userId)).toMatchObject({ active: false, status: "canceled" });
  });

  it("a second Agency subscription for an account that has it on is cancelled at once and refunded in full; the first stays", async () => {
    const first = await withAgency(2);
    const second = await stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: AGENCY_PRICE.id, quantity: 2 }],
      client_reference_id: first.userId,
      metadata: { account_id: first.userId },
      subscription_data: { metadata: { account_id: first.userId } },
      customer_email: "again@example.com",
      success_url: `${ORIGIN}/`,
    });
    const done = fake.completeSubscription(second.id);
    const lines = quiet();
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(cancels().map((r) => r.path)).toEqual([`/v1/subscriptions/${done.subscription.id}`]);
    const [refund, ...more] = refundsAsked();
    expect(more).toEqual([]);
    expect(refund!.body).toMatchObject({ payment_intent: done.charge.payment_intent, reason: "duplicate", metadata: { account_id: first.userId, why: "second_agency_subscription" } });
    expect(refund!.idempotencyKey).toMatch(/^stomp-agency-second-/);
    expect(await planOf(first.userId)).toMatchObject({ subscription_id: first.subscription.id, status: "active" });
    expect(lines.join("\n")).toMatch(/a second Agency subscription was cancelled and refunded\./);
    expect(lines.join("\n")).not.toMatch(/sub_test|cus_test|pi_test/);
  });

  it("an event that doesn't say whose it is follows the account plan that holds its subscription; one for nobody is ignored", async () => {
    const { userId, subscription } = await withAgency(5);
    const plain = { ...subNow(subscription.id), metadata: {} };
    fake.renewSubscription(subscription.id, "failed");
    expect((await event("customer.subscription.updated", { ...plain, status: "past_due" })).status).toBe(200);
    expect(await planOf(userId)).toMatchObject({ status: "past_due" });

    const asked = fake.requests.length;
    expect((await event("customer.subscription.updated", { id: "sub_test_nobody", object: "subscription", metadata: {} })).status).toBe(200);
    expect(fake.requests.length).toBe(asked);
  });

  it("answers 503 while Stripe doesn't answer, and logs no Stripe ids", async () => {
    const userId = await makeUser();
    const done = await buyAgency(userId, 1);
    const lines = quiet();
    setStripeFetch(offlineStripeFetch);
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(503);
    expect(await planOf(userId)).toBeNull();
    setStripeFetch(fake.fetch);
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    expect(await planOf(userId)).toMatchObject({ status: "active" });
    expect(lines.join("\n")).not.toMatch(/sub_test|cus_test/);
  });
});

describe("the bill's client count", () => {
  it("sets the Agency item's quantity at Stripe, prorated; the same number asks nothing", async () => {
    const { userId, subscription } = await withAgency(12);
    const item = subscription.items.data[0].id as string;
    expect(await platformBilling(env).setAgencyClients(userId, 15)).toBe("updated");
    const [sent, ...more] = quantityChanges();
    expect(more).toEqual([]);
    expect(sent).toMatchObject({ path: `/v1/subscription_items/${item}`, account: null, body: { quantity: "15", proration_behavior: "create_prorations" } });
    // No key of ours: one per day and number would replay an earlier change (see the next test).
    expect(sent!.idempotencyKey ?? "").not.toMatch(/^stomp-agency/);
    expect(fake.subscriptions.get(subscription.id)!.items.data[0].quantity).toBe(15);
    expect(await planOf(userId)).toMatchObject({ billed_clients: 15 });

    expect(await platformBilling(env).setAgencyClients(userId, 15)).toBe("unchanged");
    expect(quantityChanges()).toHaveLength(1);
    expect(await platformBilling(env).setAgencyClients(userId, 0)).toBe("updated");
    expect(quantityChanges().at(-1)!.body.quantity).toBe("1");
  });

  it("follows the count down and back up on the same day: 5, then 3, then 5 again", async () => {
    const { userId, subscription } = await withAgency(4);
    const quantityAtStripe = () => fake.subscriptions.get(subscription.id)!.items.data[0].quantity;
    for (const count of [5, 3, 5]) {
      expect(await platformBilling(env).setAgencyClients(userId, count)).toBe("updated");
      expect(quantityAtStripe()).toBe(count);
      expect(await planOf(userId)).toMatchObject({ billed_clients: count });
    }
    expect(quantityChanges().map((r) => r.body.quantity)).toEqual(["5", "3", "5"]);
  });

  it("skips a plan that isn't on, and one whose subscription has no item on Agency's price", async () => {
    const lines = quiet();
    const ended = await makeUser();
    await giveAgency(ended, { status: "canceled" });
    expect(await platformBilling(env).setAgencyClients(ended, 7)).toBe("skipped");

    // A deal made by hand: the subscription bills another price.
    const deal = await makeUser();
    const session = await stripeFor(env).checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: "price_test_deal", quantity: 1 }],
      metadata: { account_id: deal },
      subscription_data: { metadata: { account_id: deal } },
      customer_email: "deal@example.com",
      success_url: `${ORIGIN}/`,
    });
    const done = fake.completeSubscription(session.id);
    expect((await event("checkout.session.completed", structuredClone(done.session))).status).toBe(200);
    const warned = lines.length;
    expect(await platformBilling(env).setAgencyClients(deal, 7)).toBe("skipped");
    expect(lines.length).toBe(warned + 1);
    expect(quantityChanges()).toHaveLength(0);
  });

  it("lists the live plans with a subscription, by account", async () => {
    const live = await withAgency(3);
    const ended = await makeUser();
    await giveAgency(ended, { status: "canceled" });
    const byHand = await makeUser();
    await giveAgency(byHand, { subscriptionId: null });
    const list = await platformBilling(env).liveAgencies();
    expect(list).toContainEqual({ userId: live.userId, billedClients: 3 });
    expect(list.map((a) => a.userId)).not.toContain(ended);
    expect(list.map((a) => a.userId)).not.toContain(byHand);
    expect(list.map((a) => a.userId)).toEqual([...list.map((a) => a.userId)].sort());
  });
});
