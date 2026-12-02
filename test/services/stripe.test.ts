import { env } from "cloudflare:test";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setStripeFetch, stripeFor, verifyWebhook } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests, storeEnabled, storeOn } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, PRO_PRICE, signPayload, stripeEvent, thinEvent, webhookSecret, type FakeStripe } from "../fixtures/stripe";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(null);
});

describe("the store switch", () => {
  it("is on only when STORE_ENABLED is exactly 1", () => {
    expect(storeEnabled({ STORE_ENABLED: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes", " 1"]) expect(storeEnabled({ STORE_ENABLED: value })).toBe(false);
  });

  it("follows STORE_ENABLED until a test turns it on or off, and null gives it back", () => {
    // Whatever production has (wrangler.jsonc's value is what tests get), a test can turn it either way.
    expect(storeEnabled(env)).toBe(env.STORE_ENABLED === "1");
    setStoreEnabledForTests(false);
    expect(storeEnabled(env)).toBe(false);
    expect(storeEnabled({ STORE_ENABLED: "1" })).toBe(false);
    expect(storeOn()).toBe(false);
    setStoreEnabledForTests(true);
    expect(storeEnabled(env)).toBe(true);
    expect(storeEnabled({ STORE_ENABLED: "0" })).toBe(true);
    expect(storeOn()).toBe(true);
    setStoreEnabledForTests(null);
    expect(storeEnabled({ STORE_ENABLED: "1" })).toBe(true);
    expect(storeEnabled({ STORE_ENABLED: "0" })).toBe(false);
  });
});

describe("stripeFor", () => {
  it("calls stomp.to's own account with the restricted key and no Stripe-Account", async () => {
    const account = await stripeFor(env).accounts.create({
      country: "US",
      controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" }, requirement_collection: "stripe" },
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    });
    expect(account.id).toMatch(/^acct_/);
    const [req] = fake.requests;
    expect(req).toMatchObject({ method: "POST", path: "/v1/accounts", key: env.STRIPE_SECRET_KEY, account: null });
    expect(req!.key).toMatch(/^rk_/);
    // v1 bodies are form-encoded.
    expect(req!.body).toMatchObject({ controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" }, requirement_collection: "stripe" } });
  });

  it("acts on a seller's account with Stripe-Account, for direct charges", async () => {
    const session = await stripeFor(env, "acct_seller_1").checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1500, product_data: { name: "Preset pack" } } }],
      payment_intent_data: { application_fee_amount: 60 },
      success_url: "https://stomp.test/thanks",
    });
    expect(session.url).toContain(session.id);
    const req = fake.requests.at(-1)!;
    expect(req).toMatchObject({ method: "POST", path: "/v1/checkout/sessions", key: env.STRIPE_SECRET_KEY, account: "acct_seller_1" });
    expect(req.body).toMatchObject({ mode: "payment", payment_intent_data: { application_fee_amount: "60" } });
    expect(req.body.line_items[0].price_data).toMatchObject({ currency: "usd", unit_amount: "1500", product_data: { name: "Preset pack" } });
    expect(req.body).not.toHaveProperty("payment_method_types");
    // On Stripe, a session made on one account can't be read from another.
    await expect(stripeFor(env, "acct_other").checkout.sessions.retrieve(session.id)).rejects.toThrow(/No such checkout.session/);
    await expect(stripeFor(env, "acct_seller_1").checkout.sessions.retrieve(session.id)).resolves.toMatchObject({ id: session.id });
  });

  it("uses the SDK's own API version on every call", async () => {
    await stripeFor(env).accountLinks.create({
      account: (await stripeFor(env).accounts.create({ country: "US" })).id,
      type: "account_onboarding",
      refresh_url: "https://stomp.test/r",
      return_url: "https://stomp.test/done",
    });
    await stripeFor(env, "acct_x").checkout.sessions.list({ payment_intent: "pi_1" });
    expect(fake.requests.map((r) => r.version)).toEqual([Stripe.API_VERSION, Stripe.API_VERSION, Stripe.API_VERSION]);
  });

  it("the fake answers a repeated Idempotency-Key from the first request, and refuses it with other parameters", async () => {
    const params = { country: "US", email: "rae@example.com" };
    const first = await stripeFor(env).accounts.create(params, { idempotencyKey: "acct-key-1" });
    const again = await stripeFor(env).accounts.create(params, { idempotencyKey: "acct-key-1" });
    expect(again.id).toBe(first.id);
    expect(fake.accounts.size).toBe(1);
    await expect(stripeFor(env).accounts.create({ ...params, email: "someone@example.com" }, { idempotencyKey: "acct-key-1" })).rejects.toThrow(/same parameters/);
    // Without a shared key (the SDK makes a new one per call), it's a second account.
    await stripeFor(env).accounts.create(params);
    expect(fake.accounts.size).toBe(2);
  });

  it("the fake's paid session has the flat shipping in its total and the buyer's addresses, and a refund can return the application fee", async () => {
    const seller = stripeFor(env, "acct_seller_2");
    const session = await seller.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1500, product_data: { name: "Banneton" } } }],
      payment_intent_data: { application_fee_amount: 60 },
      shipping_address_collection: { allowed_countries: ["US"] },
      shipping_options: [{ shipping_rate_data: { type: "fixed_amount", display_name: "Shipping", fixed_amount: { amount: 500, currency: "usd" } } }],
      success_url: "https://stomp.test/thanks",
    });
    expect(session.amount_total).toBe(2000);
    const shipping = { name: "Pat Baker", line1: "1 Main St", city: "Los Angeles", state: "CA", postal_code: "90001", country: "US" };
    const { charge, fee } = fake.paySession(session.id, { email: "pat@example.com", country: "US", state: "CA", shipping });
    const paid = await seller.checkout.sessions.retrieve(session.id);
    expect(paid).toMatchObject({ payment_status: "paid", amount_total: 2000, customer_details: { email: "pat@example.com", address: { country: "US", state: "CA" } } });
    expect(paid.collected_information?.shipping_details).toEqual({ name: "Pat Baker", address: { line1: "1 Main St", line2: null, city: "Los Angeles", state: "CA", postal_code: "90001", country: "US" } });
    // A session without shipping has none.
    const digital = await seller.checkout.sessions.create({ mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 900, product_data: { name: "Guide" } } }], success_url: "https://stomp.test/thanks" });
    fake.paySession(digital.id);
    expect((await seller.checkout.sessions.retrieve(digital.id)).collected_information).toBeNull();

    await seller.refunds.create({ payment_intent: charge.payment_intent as string, refund_application_fee: true });
    expect(fake.charges.get(charge.id)).toMatchObject({ amount_refunded: 2000, refunded: true });
    expect(fake.applicationFees.get(fee!.id)).toMatchObject({ amount_refunded: 60, refunded: true });
    // Without refund_application_fee, stomp.to keeps its fee.
    const other = await seller.checkout.sessions.create({ mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1000, product_data: { name: "Guide" } } }], payment_intent_data: { application_fee_amount: 40 }, success_url: "https://stomp.test/thanks" });
    const second = fake.paySession(other.id);
    await seller.refunds.create({ payment_intent: second.charge.payment_intent as string });
    expect(fake.applicationFees.get(second.fee!.id)).toMatchObject({ amount_refunded: 0, refunded: false });
  });

  it("the fake finds sessions by payment intent, reads charges and disputes on the seller's account, and fees on stomp.to's", async () => {
    const seller = stripeFor(env, "acct_seller_3");
    const session = await seller.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1200, product_data: { name: "Guide" } } }],
      payment_intent_data: { application_fee_amount: 48 },
      success_url: "https://stomp.test/thanks",
    });
    const { charge, fee } = fake.paySession(session.id);
    // The checkout session a payment came from, on the seller's account only.
    expect((await seller.checkout.sessions.list({ payment_intent: charge.payment_intent as string })).data.map((s) => s.id)).toEqual([session.id]);
    expect((await stripeFor(env, "acct_other").checkout.sessions.list({ payment_intent: charge.payment_intent as string })).data).toEqual([]);
    expect(await seller.charges.retrieve(charge.id)).toMatchObject({ amount: 1200, application_fee: fee!.id });
    await expect(stripeFor(env).charges.retrieve(charge.id)).rejects.toThrow(/No such charge/);

    // stomp.to's fee lives on its own account, and goes back in the amounts asked for.
    await expect(seller.applicationFees.retrieve(fee!.id)).rejects.toThrow(/No such application fee/);
    expect(await stripeFor(env).applicationFees.retrieve(fee!.id)).toMatchObject({ amount: 48, amount_refunded: 0 });
    await stripeFor(env).applicationFees.createRefund(fee!.id, { amount: 20 });
    expect(await stripeFor(env).applicationFees.retrieve(fee!.id)).toMatchObject({ amount_refunded: 20, refunded: false });
    await stripeFor(env).applicationFees.createRefund(fee!.id);
    expect(await stripeFor(env).applicationFees.retrieve(fee!.id)).toMatchObject({ amount_refunded: 48, refunded: true });

    // A refund from the seller's Dashboard leaves the fee alone.
    const other = await seller.checkout.sessions.create({ mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1000, product_data: { name: "Guide" } } }], payment_intent_data: { application_fee_amount: 40 }, success_url: "https://stomp.test/thanks" });
    const second = fake.paySession(other.id);
    expect(fake.refundCharge(second.charge.id, 400)).toMatchObject({ amount_refunded: 400, refunded: false });
    expect(fake.refundCharge(second.charge.id)).toMatchObject({ amount_refunded: 1000, refunded: true });
    expect(fake.applicationFees.get(second.fee!.id)).toMatchObject({ amount_refunded: 0 });

    // Disputes are on the seller's account, and Stripe answers with how they stand now.
    const dispute = fake.openDispute(charge.id);
    expect(dispute).toMatchObject({ object: "dispute", charge: charge.id, payment_intent: charge.payment_intent, amount: 1200, status: "needs_response" });
    await expect(stripeFor(env).disputes.retrieve(dispute.id)).rejects.toThrow(/No such dispute/);
    expect(fake.closeDispute(dispute.id, "won")).toMatchObject({ status: "won" });
    expect(await seller.disputes.retrieve(dispute.id)).toMatchObject({ status: "won" });
    // A charge's disputes, listed on the seller's account.
    const again = fake.openDispute(charge.id);
    expect((await seller.disputes.list({ charge: charge.id })).data.map((d) => [d.id, d.status])).toEqual([
      [dispute.id, "won"],
      [again.id, "needs_response"],
    ]);
    expect((await seller.disputes.list({ charge: second.charge.id })).data).toEqual([]);
    expect((await stripeFor(env, "acct_other").disputes.list({ charge: charge.id })).data).toEqual([]);
  });

  it("the fake refuses a fee refund larger than what's left, and a key whose first request is still running", async () => {
    const seller = stripeFor(env, "acct_seller_4");
    const session = await seller.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 1200, product_data: { name: "Guide" } } }],
      payment_intent_data: { application_fee_amount: 48 },
      success_url: "https://stomp.test/thanks",
    });
    const { fee } = fake.paySession(session.id);
    const platform = stripeFor(env);
    await platform.applicationFees.createRefund(fee!.id, { amount: 40 });
    await expect(platform.applicationFees.createRefund(fee!.id, { amount: 9 })).rejects.toThrow(/greater than the unrefunded amount/);
    // Nothing comes back the other way.
    await expect(platform.applicationFees.createRefund(fee!.id, { amount: -5 })).rejects.toThrow(/positive integer/);
    expect(fake.applicationFees.get(fee!.id)).toMatchObject({ amount_refunded: 40 });

    // Two requests with one key at the same moment: the second is refused (409) while the first runs, and the SDK
    // tries it again a moment later, when it gets the first one's answer. One refund.
    const sent = fake.requests.length;
    const [a, b] = await Promise.all([
      platform.applicationFees.createRefund(fee!.id, { amount: 3 }, { idempotencyKey: "same-key" }),
      platform.applicationFees.createRefund(fee!.id, { amount: 3 }, { idempotencyKey: "same-key" }),
    ]);
    expect(b.id).toBe(a.id);
    expect(fake.requests.length - sent).toBe(3);
    // Once it's done, the same request gets the first answer; other parameters are refused.
    await expect(platform.applicationFees.createRefund(fee!.id, { amount: 3 }, { idempotencyKey: "same-key" })).resolves.toMatchObject({ id: a.id, amount: 3 });
    await expect(platform.applicationFees.createRefund(fee!.id, { amount: 2 }, { idempotencyKey: "same-key" })).rejects.toMatchObject({ type: "StripeIdempotencyError" });
    expect(fake.applicationFees.get(fee!.id)).toMatchObject({ amount_refunded: 43 });
  });

  it("the fake sells subscriptions on stomp.to's own account: checkout, renewals, the portal's changes, cancelling, invoices and refunds", async () => {
    const platform = stripeFor(env);
    const session = await platform.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: PRO_PRICE.id, quantity: 1 }],
      client_reference_id: "page_1",
      customer_email: "rae@example.com",
      subscription_data: { metadata: { page_id: "page_1" } },
      success_url: "https://stomp.test/edit/settings/selling?pro=done",
    });
    expect(session).toMatchObject({ mode: "subscription", status: "open", amount_total: 1500, subscription: null, customer: null, client_reference_id: "page_1" });
    // Subscriptions aren't sold on sellers' accounts.
    const onSeller = await stripeFor(env, "acct_seller_5").checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], success_url: "https://stomp.test/" });
    expect(() => fake.completeSubscription(onSeller.id)).toThrow(/own account/);

    const { subscription, customer, invoice, charge } = fake.completeSubscription(session.id);
    expect(await platform.checkout.sessions.retrieve(session.id)).toMatchObject({ status: "complete", payment_status: "paid", customer: customer.id, subscription: subscription.id });
    expect(customer).toMatchObject({ email: "rae@example.com" });
    const sub = await platform.subscriptions.retrieve(subscription.id);
    expect(sub).toMatchObject({ status: "active", customer: customer.id, cancel_at_period_end: false, metadata: { page_id: "page_1" }, latest_invoice: invoice.id });
    const item = sub.items.data[0]!;
    expect(item.price.id).toBe(PRO_PRICE.id);
    expect(item.current_period_end - item.current_period_start).toBe(30 * 86_400);
    // On a seller's account there's no such subscription.
    await expect(stripeFor(env, "acct_seller_5").subscriptions.retrieve(subscription.id)).rejects.toThrow(/No such subscription/);

    // The first invoice: paid, for this subscription, with one payment whose charge is on stomp.to's account.
    expect(await platform.invoices.retrieve(invoice.id)).toMatchObject({ status: "paid", amount_paid: 1500, parent: { subscription_details: { subscription: subscription.id } } });
    const [payment, ...more] = (await platform.invoicePayments.list({ invoice: invoice.id, status: "paid" })).data;
    expect(more).toEqual([]);
    expect(payment!.payment).toEqual({ type: "payment_intent", payment_intent: charge.payment_intent });

    // A renewal that fails moves the period on, past due, with an open invoice; one that pays makes it active again.
    const failed = fake.renewSubscription(subscription.id, "failed");
    expect(failed.charge).toBeNull();
    const pastDue = await platform.subscriptions.retrieve(subscription.id);
    expect(pastDue).toMatchObject({ status: "past_due", latest_invoice: failed.invoice.id });
    expect(pastDue.items.data[0]!.current_period_end).toBe(item.current_period_end + 30 * 86_400);
    expect((await platform.invoicePayments.list({ invoice: failed.invoice.id, status: "paid" })).data).toEqual([]);
    expect(fake.renewSubscription(subscription.id, "unpaid").subscription.status).toBe("unpaid");
    const paid = fake.renewSubscription(subscription.id, "paid");
    expect((await platform.subscriptions.retrieve(subscription.id)).status).toBe("active");
    expect(paid.invoice).toMatchObject({ status: "paid" });

    // The portal's cancel at period end, then Stripe ending it there.
    expect(await platform.subscriptions.update(subscription.id, { cancel_at_period_end: true })).toMatchObject({ cancel_at_period_end: true, status: "active" });
    expect(fake.endSubscription(subscription.id)).toMatchObject({ status: "canceled" });
    await expect(platform.subscriptions.update(subscription.id, { cancel_at_period_end: false })).rejects.toThrow(/canceled subscription/);

    // A second checkout for a customer Stripe has, cancelled at once (no proration) and its payment refunded in full.
    const again = await platform.checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], customer: customer.id, success_url: "https://stomp.test/" });
    const second = fake.completeSubscription(again.id);
    expect(second.customer.id).toBe(customer.id);
    expect(await platform.subscriptions.cancel(second.subscription.id, { prorate: false })).toMatchObject({ status: "canceled" });
    expect(fake.requests.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/subscriptions/${second.subscription.id}`, account: null, body: { prorate: "false" } });
    await expect(platform.subscriptions.cancel(second.subscription.id)).rejects.toThrow(/already been canceled/);
    const refund = await platform.refunds.create({ payment_intent: second.charge.payment_intent as string, reason: "duplicate" });
    expect(refund).toMatchObject({ amount: 1500, charge: second.charge.id, reason: "duplicate" });
    expect(fake.charges.get(second.charge.id)).toMatchObject({ amount_refunded: 1500, refunded: true });
    await expect(platform.refunds.create({ payment_intent: second.charge.payment_intent as string })).rejects.toThrow(/already been refunded/);

    // The Customer Portal, for a customer stomp.to's account has.
    const portal = await platform.billingPortal.sessions.create({ customer: customer.id, return_url: "https://stomp.test/edit/settings/selling" });
    expect(portal).toMatchObject({ customer: customer.id, return_url: "https://stomp.test/edit/settings/selling", url: expect.stringMatching(/^https:\/\/billing\.stripe\.test\//) });
    expect(fake.portalSessions).toHaveLength(1);
    await expect(platform.billingPortal.sessions.create({ customer: "cus_nobody" })).rejects.toThrow(/No such customer/);
    await expect(stripeFor(env, "acct_seller_5").billingPortal.sessions.create({ customer: customer.id })).rejects.toThrow(/No such customer/);
  });

  it("the fake can leave a subscription's first payment pending or settling, pay it later, or let Stripe expire it", async () => {
    const platform = stripeFor(env);
    const make = () => platform.checkout.sessions.create({ mode: "subscription", line_items: [{ price: PRO_PRICE.id, quantity: 1 }], customer_email: "rae@example.com", success_url: "https://stomp.test/" });

    // 3D Secure not done yet: incomplete, the invoice and its payment open, nothing charged.
    const pending = fake.startSubscription((await make()).id, "pending");
    expect(await platform.checkout.sessions.retrieve(pending.session.id)).toMatchObject({ status: "complete", payment_status: "unpaid", subscription: pending.subscription.id });
    expect(await platform.subscriptions.retrieve(pending.subscription.id)).toMatchObject({ status: "incomplete", latest_invoice: pending.invoice.id });
    expect(await platform.invoices.retrieve(pending.invoice.id)).toMatchObject({ status: "open", amount_paid: 0 });
    expect((await platform.invoicePayments.list({ invoice: pending.invoice.id, status: "paid" })).data).toEqual([]);
    const charges = fake.charges.size;
    // Paid later: active, the invoice paid, one charge whose payment intent is the invoice payment's.
    const paid = fake.payLatestInvoice(pending.subscription.id);
    expect(fake.charges.size).toBe(charges + 1);
    expect(await platform.subscriptions.retrieve(pending.subscription.id)).toMatchObject({ status: "active" });
    expect(await platform.invoices.retrieve(pending.invoice.id)).toMatchObject({ status: "paid", amount_paid: 1500 });
    const [payment] = (await platform.invoicePayments.list({ invoice: pending.invoice.id, status: "paid" })).data;
    expect(payment!.payment.payment_intent).toBe(paid.charge.payment_intent);
    expect(() => fake.payLatestInvoice(pending.subscription.id)).toThrow(/No open latest invoice/);

    // A bank debit still settling: Stripe calls it active, but its invoice is open until the money lands.
    const settling = fake.startSubscription((await make()).id, "processing");
    expect(await platform.subscriptions.retrieve(settling.subscription.id)).toMatchObject({ status: "active" });
    expect(await platform.invoices.retrieve(settling.invoice.id)).toMatchObject({ status: "open" });
    expect(() => fake.expireSubscription(settling.subscription.id)).toThrow(/No incomplete subscription/);

    // Never paid: Stripe expires it and voids its invoice.
    const abandoned = fake.startSubscription((await make()).id, "pending");
    expect(fake.expireSubscription(abandoned.subscription.id)).toMatchObject({ status: "incomplete_expired" });
    expect(await platform.invoices.retrieve(abandoned.invoice.id)).toMatchObject({ status: "void" });
  });

  it("refuses a secret key: only a restricted key (rk_) may run the store", () => {
    expect(() => stripeFor({ ...env, STRIPE_SECRET_KEY: "sk_test_123" })).toThrow(/restricted key/);
  });

  it("refuses a live key in DEV_MODE", () => {
    expect(env.DEV_MODE).toBe("1");
    expect(() => stripeFor({ ...env, STRIPE_SECRET_KEY: "rk_live_123" })).toThrow(/test-mode key/);
  });

  it("says the store isn't set up when there's no key", () => {
    expect(() => stripeFor({ ...env, STRIPE_SECRET_KEY: undefined })).toThrow(/isn't set up/);
  });
});

describe("verifyWebhook", () => {
  async function signed(payload: unknown, secret: string, timestamp?: number): Promise<Request> {
    const body = JSON.stringify(payload);
    return new Request("https://stomp.test/stripe/connect", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": await signPayload(body, secret, timestamp) },
      body,
    });
  }

  it("accepts an event signed with the endpoint's secret", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_test_1", object: "checkout.session" }, { account: "acct_seller_1" });
    const verified = await verifyWebhook(env, "connect", await signed(event, webhookSecret("connect")));
    expect(verified).toMatchObject({ payload: "snapshot", event: { id: event.id, type: "checkout.session.completed", account: "acct_seller_1" } });
  });

  it("accepts a thin event (event destinations) signed with the endpoint's secret", async () => {
    const event = thinEvent("v2.core.account[requirements].updated", { id: "acct_seller_1", type: "v2.core.account", url: "/v2/core/accounts/acct_seller_1" });
    const verified = await verifyWebhook(env, "connect", await signed(event, webhookSecret("connect")));
    expect(verified).toMatchObject({ payload: "thin", event: { id: event.id, type: "v2.core.account[requirements].updated" } });
  });

  it("refuses a forged signature with a 400", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_test_1" });
    await expect(verifyWebhook(env, "connect", await signed(event, "whsec_forged"))).rejects.toMatchObject({ status: 400 });
  });

  it("refuses a body changed after signing", async () => {
    const body = JSON.stringify(stripeEvent("charge.refunded", { id: "ch_1", amount_refunded: 100 }));
    const header = await signPayload(body, webhookSecret("connect"));
    const tampered = new Request("https://stomp.test/stripe/connect", { method: "POST", headers: { "stripe-signature": header }, body: body.replace("100", "1") });
    await expect(verifyWebhook(env, "connect", tampered)).rejects.toMatchObject({ status: 400 });
  });

  it("refuses an event signed for the other endpoint", async () => {
    const event = stripeEvent("customer.subscription.deleted", { id: "sub_1" });
    await expect(verifyWebhook(env, "platform", await signed(event, webhookSecret("connect")))).rejects.toMatchObject({ status: 400 });
    await expect(verifyWebhook(env, "platform", await signed(event, webhookSecret("platform")))).resolves.toMatchObject({ payload: "snapshot" });
  });

  it("refuses a missing signature, a replayed old one, and a body that isn't JSON", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_test_1" });
    const unsigned = new Request("https://stomp.test/stripe/connect", { method: "POST", body: JSON.stringify(event) });
    await expect(verifyWebhook(env, "connect", unsigned)).rejects.toMatchObject({ status: 400 });
    const old = Math.floor(Date.now() / 1000) - 60 * 60;
    await expect(verifyWebhook(env, "connect", await signed(event, webhookSecret("connect"), old))).rejects.toMatchObject({ status: 400 });
    const notJson = new Request("https://stomp.test/stripe/connect", { method: "POST", headers: { "stripe-signature": await signPayload("nope", webhookSecret("connect")) }, body: "nope" });
    await expect(verifyWebhook(env, "connect", notJson)).rejects.toMatchObject({ status: 400 });
  });

  it("can't verify anything without the endpoint's secret", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_test_1" });
    const req = await signed(event, webhookSecret("connect"));
    await expect(verifyWebhook({ ...env, STRIPE_CONNECT_WEBHOOK_SECRET: undefined }, "connect", req)).rejects.toMatchObject({ status: 503 });
  });
});
