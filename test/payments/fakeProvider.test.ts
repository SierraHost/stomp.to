/**
 * The store's business flow runs on any provider behind payments/types.ts: here a fake one that has nothing to do with
 * Stripe, registered for tests and named by PAYMENT_PROVIDER. Sales are paid, refunded and disputed, checkouts fail
 * and expire, a refund can come before its checkout's own event, and Stripe is never called. In production the
 * provider is pinned to Stripe (payments/index.ts).
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { ServiceError } from "../../src/worker/errors";
import {
  type CheckoutRequest,
  type CheckoutState,
  type DisputeOutcome,
  type PaymentEvent,
  PaymentError,
  paymentsFor,
  registerTestPaymentProvider,
  type SellerPayments,
} from "../../src/worker/payments";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { providerCheckout } from "../../src/worker/services/checkout";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { offlineStripeFetch } from "../fixtures/stripe";
import { addProduct, callWith, mailEnv, orderOf, type ProductBlock, type Shop, shop } from "../fixtures/store";
import { ORIGIN } from "../helpers";

const SECRET = "fakepay-secret";
const PAY_PAGE = "https://fakepay.test/pay/";

type FakeCheckout = { account: string; request: CheckoutRequest; status: "open" | "paid" | "expired"; paymentId: string | null };
type FakeCharge = { account: string; paymentId: string; amountCents: number; refundedCents: number; feeId: string | null; disputes: DisputeOutcome[] };

/** A payment provider kept in memory: checkouts, the charges that pay them (and their disputes), and stomp.to's fees. */
function fakepay() {
  // Ids are unique across tests, as a real provider's are (orders keep them in a unique column).
  const run = crypto.randomUUID().slice(0, 8);
  let n = 0;
  const next = (kind: string) => `${kind}_${run}_${++n}`;
  const checkouts = new Map<string, FakeCheckout>();
  const charges = new Map<string, FakeCharge>();
  const fees = new Map<string, { amount: number; returned: number }>();
  const dedupes = new Map<string, string>();
  const own = <T extends { account: string }>(map: Map<string, T>, account: string, id: string): T => {
    const found = map.get(id);
    if (!found || found.account !== account) throw new PaymentError(`no such object ${id}`, { retryable: false });
    return found;
  };
  const total = (r: CheckoutRequest) => r.items.reduce((sum, i) => sum + i.amountCents, 0) + (r.shipping?.cents ?? 0);

  const provider: SellerPayments = {
    name: "Fakepay",
    dashboardUrl: "https://fakepay.test/dashboard",
    isCheckoutId: (id) => id.startsWith("fp_co_"),
    async createAccount(a) {
      return { id: next(`fp_acct_${a.pageId}`), canSell: false, detailsSubmitted: false };
    },
    async readAccount(id) {
      return { id, canSell: true, detailsSubmitted: true };
    },
    async onboardingUrl(id) {
      return `https://fakepay.test/onboard/${id}`;
    },
    async taxReady() {
      return true;
    },
    async createCheckout(account, request, dedupe) {
      const key = `${account} ${dedupe} ${JSON.stringify(request)}`;
      const id = dedupes.get(key) ?? next("fp_co");
      if (!dedupes.has(key)) {
        dedupes.set(key, id);
        checkouts.set(id, { account, request, status: "open", paymentId: null });
      }
      return { id, url: `${PAY_PAGE}${id}` };
    },
    async readCheckout(account, id): Promise<CheckoutState> {
      const c = own(checkouts, account, id);
      const paid = c.status === "paid";
      return {
        id,
        url: c.status === "open" ? `${PAY_PAGE}${id}` : null,
        open: c.status === "open",
        paid,
        email: paid ? "Buyer@Example.com" : null,
        totalCents: paid ? total(c.request) : null,
        paymentId: c.paymentId,
        billing: paid ? { city: "Portland", country: "US", line1: null, line2: null, postal_code: "97201", state: "OR" } : null,
        shipping: null,
      };
    },
    async expireCheckout(account, id) {
      own(checkouts, account, id).status = "expired";
    },
    async checkoutsForPayment(account, paymentId) {
      return [...checkouts].filter(([, c]) => c.account === account && c.paymentId === paymentId).map(([id]) => id);
    },
    async refundPayment(account, paymentId) {
      const charge = [...charges.values()].find((c) => c.account === account && c.paymentId === paymentId);
      if (charge) charge.refundedCents = charge.amountCents;
    },
    async readCharge(account, chargeId) {
      const { paymentId, amountCents, refundedCents, feeId } = own(charges, account, chargeId);
      return { paymentId, amountCents, refundedCents, feeId };
    },
    async listDisputes(account, chargeId) {
      return [...own(charges, account, chargeId).disputes];
    },
    async returnFee(feeId, targetCents) {
      const fee = fees.get(feeId)!;
      const delta = Math.min(targetCents, fee.amount) - fee.returned;
      if (delta > 0) fee.returned += delta;
    },
    async parseWebhook(request) {
      if (request.headers.get("x-fakepay-secret") !== SECRET) throw new ServiceError("invalid_input", "That request isn't signed by Fakepay.");
      return (await request.json()) as PaymentEvent;
    },
  };

  return {
    provider,
    checkouts,
    charges,
    /** The buyer pays: a charge, with stomp.to's fee on it when the checkout had one. Returns the charge's id. */
    pay(checkoutId: string) {
      const c = checkouts.get(checkoutId)!;
      c.status = "paid";
      c.paymentId = next("fp_pay");
      const feeId = c.request.feeCents > 0 ? next("fp_fee") : null;
      if (feeId) fees.set(feeId, { amount: c.request.feeCents, returned: 0 });
      const chargeId = next("fp_ch");
      charges.set(chargeId, { account: c.account, paymentId: c.paymentId, amountCents: total(c.request), refundedCents: 0, feeId, disputes: [] });
      return chargeId;
    },
    /** How much of a charge's fee has gone back to the seller. */
    feeReturned(chargeId: string) {
      return fees.get(charges.get(chargeId)!.feeId!)!.returned;
    },
  };
}

let fake: ReturnType<typeof fakepay>;
let stripeCalls: number;
beforeEach(() => {
  fake = fakepay();
  registerTestPaymentProvider("fakepay", () => fake.provider);
  setStoreEnabledForTests(true);
  // Stripe would answer nothing here; the count shows it was never asked.
  stripeCalls = 0;
  setStripeFetch(async () => {
    stripeCalls++;
    return new Response("{}", { status: 500 });
  });
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(null);
  expect(stripeCalls).toBe(0);
});

/** A test env on Fakepay, with email on (sent holds what went). */
const onFakepay = () => mailEnv({ PAYMENT_PROVIDER: "fakepay" });

/** The buyer posts the product's sheet from the US. */
const buy = (e: Env, s: Shop, p: ProductBlock) =>
  callWith(e, `/${s.handle}/p/${p.slug}/buy`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
    body: new URLSearchParams({ policy: "1" }).toString(),
    cf: { country: "US" },
  } as RequestInit);

/** Buys and returns the checkout's id, from where the buyer was sent (Fakepay's page). */
async function checkout(e: Env, s: Shop, p: ProductBlock): Promise<string> {
  const res = await buy(e, s, p);
  expect(res.status).toBe(303);
  const location = res.headers.get("location")!;
  expect(location.startsWith(PAY_PAGE)).toBe(true);
  return location.slice(PAY_PAGE.length);
}

/** An event from the shop's account at Fakepay, posted where the store takes sellers' webhooks. */
function webhook(e: Env, s: Shop, body: Record<string, unknown>, secret = SECRET) {
  const event = { id: `evt_${crypto.randomUUID()}`, name: String(body.type), account: s.account, ...body };
  return callWith(e, "/stripe/connect", { method: "POST", headers: { "content-type": "application/json", "x-fakepay-secret": secret }, body: JSON.stringify(event) });
}

/** A paid sale, recorded by the checkout's own event. Returns its checkout and charge ids. */
async function paidSale(e: Env, s: Shop, p: ProductBlock) {
  const checkoutId = await checkout(e, s, p);
  const chargeId = fake.pay(checkoutId);
  expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(200);
  expect((await orderOf(checkoutId))!.status).toBe("paid");
  return { checkoutId, chargeId };
}

describe("the provider is pinned to Stripe", () => {
  it("unset or stripe is Stripe; anything else is refused, and a test provider can't take Stripe's name", () => {
    expect(paymentsFor(env).name).toBe("Stripe");
    expect(paymentsFor({ ...env, PAYMENT_PROVIDER: "stripe" }).name).toBe("Stripe");
    expect(() => paymentsFor({ ...env, PAYMENT_PROVIDER: "paypal" })).toThrow(/only "stripe" works/);
    expect(() => registerTestPaymentProvider("stripe", () => fake.provider)).toThrow();
    expect(paymentsFor(env).name).toBe("Stripe");
    expect(paymentsFor({ ...env, PAYMENT_PROVIDER: "fakepay" }).name).toBe("Fakepay");
  });

  it("only the provider's own checkout ids are looked up as checkouts", async () => {
    expect(providerCheckout(env, "cs_test_1")).toBe(true);
    for (const id of ["free_abc", "junk", "fp_co_1"]) expect(providerCheckout(env, id)).toBe(false);
    const { env: e } = onFakepay();
    expect(providerCheckout(e, "fp_co_1")).toBe(true);
    for (const id of ["cs_test_1", "free_abc", "junk"]) expect(providerCheckout(e, id)).toBe(false);
    // A junk ?session= on the thank-you page is no order.
    const s = await shop();
    expect((await callWith(e, `/${s.handle}/thanks?session=junk`)).status).toBe(404);
  });
});

describe("a payment provider that isn't Stripe", () => {
  it("takes a sale from checkout to paid and refunded, with the fee and the delivery email", async () => {
    const { env: e, sent } = onFakepay();
    const s = await shop();
    const p = await addProduct(s);

    // The buyer posts the sheet: an open order, and the buyer goes to Fakepay's page.
    const checkoutId = await checkout(e, s, p);
    const made = fake.checkouts.get(checkoutId)!;
    expect(made.account).toBe(s.account);
    expect(made.request).toMatchObject({
      currency: "usd",
      items: [{ name: p.title, amountCents: 1200 }],
      feeCents: 48,
      collectBilling: true,
      shipping: null,
      successUrl: `${ORIGIN}/${s.handle}/thanks?session={CHECKOUT_ID}`,
      metadata: { page_id: s.pageId, block_id: p.id, fee_cents: "48" },
    });
    expect((await orderOf(checkoutId))!).toMatchObject({ status: "open", stripe_account_id: s.account, fee_cents: 48 });

    // A forged event changes nothing.
    expect((await webhook(e, s, { type: "checkout.completed", checkoutId }, "wrong")).status).toBe(400);

    // Fakepay says it's paid: the order is paid, with the buyer's details, and the delivery email goes once.
    const chargeId = fake.pay(checkoutId);
    expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(200);
    expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(200);
    const paid = (await orderOf(checkoutId))!;
    expect(paid).toMatchObject({ status: "paid", buyer_email: "buyer@example.com", amount_cents: 1200, fee_cents: 48 });
    expect(paid.payment_intent_id).toBe(made.paymentId);
    expect(sent).toHaveLength(1);

    // Half of it refunded at Fakepay: the order stays paid, half of stomp.to's fee goes back.
    fake.charges.get(chargeId)!.refundedCents = 600;
    expect((await webhook(e, s, { type: "charge.changed", chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(checkoutId))!).toMatchObject({ status: "paid", charge_id: chargeId });
    expect(fake.feeReturned(chargeId)).toBe(24);

    // All of it: the order is refunded, and so is all of the fee.
    fake.charges.get(chargeId)!.refundedCents = 1200;
    expect((await webhook(e, s, { type: "charge.changed", chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(checkoutId))!.status).toBe("refunded");
    expect(fake.feeReturned(chargeId)).toBe(48);
  });

  it("a dispute pauses the order; lost, it returns the whole fee; closed otherwise, the order is paid again", async () => {
    const { env: e } = onFakepay();
    const s = await shop();
    const p = await addProduct(s);

    // Opened, then lost: disputed, then lost with all of stomp.to's fee back.
    const lost = await paidSale(e, s, p);
    fake.charges.get(lost.chargeId)!.disputes = ["open"];
    expect((await webhook(e, s, { type: "charge.changed", chargeId: lost.chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(lost.checkoutId))!.status).toBe("disputed");
    expect(fake.feeReturned(lost.chargeId)).toBe(0);
    fake.charges.get(lost.chargeId)!.disputes = ["lost"];
    expect((await webhook(e, s, { type: "charge.changed", chargeId: lost.chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(lost.checkoutId))!.status).toBe("lost");
    expect(fake.feeReturned(lost.chargeId)).toBe(48);

    // Opened, then closed (won, or an inquiry that ended): paid again, the fee untouched.
    const won = await paidSale(e, s, p);
    fake.charges.get(won.chargeId)!.disputes = ["open"];
    expect((await webhook(e, s, { type: "charge.changed", chargeId: won.chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(won.checkoutId))!.status).toBe("disputed");
    fake.charges.get(won.chargeId)!.disputes = ["closed"];
    expect((await webhook(e, s, { type: "charge.changed", chargeId: won.chargeId, paymentId: null })).status).toBe(200);
    expect((await orderOf(won.checkoutId))!.status).toBe("paid");
    expect(fake.feeReturned(won.chargeId)).toBe(0);
  });

  it("a checkout that fails or expires gives the product back to sell", async () => {
    const { env: e } = onFakepay();
    const s = await shop();
    const p = await addProduct(s, { quantity: 1 });

    // The one left is held by an open checkout.
    const first = await checkout(e, s, p);
    expect((await buy(e, s, p)).status).toBe(422);

    // Its delayed payment fails: the order is failed, and the product is for sale again.
    expect((await webhook(e, s, { type: "checkout.failed", checkoutId: first })).status).toBe(200);
    expect((await orderOf(first))!.status).toBe("failed");
    const second = await checkout(e, s, p);
    expect((await buy(e, s, p)).status).toBe(422);

    // The next one runs out before anyone pays: its open order goes, and the product is for sale again.
    expect((await webhook(e, s, { type: "checkout.expired", checkoutId: second })).status).toBe(200);
    expect(await orderOf(second)).toBeNull();
    await checkout(e, s, p);
  });

  it("a refund before its checkout's own event records the sale first, and the late event changes nothing", async () => {
    const { env: e, sent } = onFakepay();
    const s = await shop();
    const p = await addProduct(s);
    const checkoutId = await checkout(e, s, p);
    const chargeId = fake.pay(checkoutId);
    fake.charges.get(chargeId)!.refundedCents = 300;

    // The refund's event comes first: the payment's checkout is found at Fakepay and recorded, then the refund applied.
    expect((await webhook(e, s, { type: "charge.changed", chargeId, paymentId: null })).status).toBe(200);
    const order = (await orderOf(checkoutId))!;
    expect(order).toMatchObject({ status: "paid", buyer_email: "buyer@example.com", charge_id: chargeId });
    expect(JSON.parse(order.product_json)).toMatchObject({ refundedCents: 300 });
    expect(fake.feeReturned(chargeId)).toBe(12);
    expect(sent).toHaveLength(1);

    // The checkout's own event, late: nothing more happens.
    expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(200);
    expect((await orderOf(checkoutId))!.status).toBe("paid");
    expect(sent).toHaveLength(1);
  });

  it("answers 503 when the provider can't be reached, and 200 for a refusal it can never get past", async () => {
    const { env: e } = onFakepay();
    const s = await shop();
    const p = await addProduct(s);
    const checkoutId = await checkout(e, s, p);
    const quiet = { error: console.error, warn: console.warn };
    console.error = console.warn = () => {};
    try {
      fake.provider.readCheckout = async () => {
        throw new PaymentError("Fakepay is down", { retryable: true });
      };
      expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(503);
      fake.provider.readCheckout = async () => {
        throw new PaymentError("Fakepay says no", { retryable: false });
      };
      expect((await webhook(e, s, { type: "checkout.completed", checkoutId })).status).toBe(200);
    } finally {
      Object.assign(console, quiet);
    }
    expect((await orderOf(checkoutId))!.status).toBe("open");
  });
});
