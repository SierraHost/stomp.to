/**
 * Seller payments on Stripe Connect: the one adapter behind payments/types.ts today. Every Stripe call the store makes
 * for sellers is here (Pro's are in billing/stripe/). Sellers have Accounts v1 with controller properties, every sale
 * is a direct charge on the seller's account (Stripe-Account header), and stomp.to's fee is the session's application
 * fee, on stomp.to's own account.
 *
 * The ids returned here (acct_, cs_, pi_, ch_, fee_) are what the database keeps in its stripe_* columns and in
 * orders' checkout_session_id, payment_intent_id and charge_id: to the rest of the app they're the provider's ids.
 *
 * Why v1 accounts: Accounts v2 isn't enabled on stomp.to's platform yet (Stripe enables it gradually for existing
 * platforms); v1 accounts can be read through the v2 API later if it is. Request shapes, checked against
 * docs.stripe.com on 25 November 2026:
 *   POST /v1/accounts       https://docs.stripe.com/api/accounts/create
 *     { country: "US", email, business_profile: { name }, default_currency: "usd", metadata: { page_id },
 *       controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" },
 *                     requirement_collection: "stripe" },
 *       capabilities: { card_payments: { requested: true }, transfers: { requested: true } } }
 *     (Stripe refuses card_payments without transfers.) "application" fees and losses would need the Express dashboard
 *     instead; with Stripe collecting both it has to be full. The answer to a full-Dashboard account can carry a `keys`
 *     object, the connected account's own API keys: it is never logged, stored or passed on; only fields read below are used.
 *   GET  /v1/accounts/:id   https://docs.stripe.com/api/accounts/retrieve
 *     charges_enabled, details_submitted, capabilities.card_payments ("active" can sell), requirements.currently_due,
 *     requirements.past_due and requirements.disabled_reason.
 *   POST /v1/account_links  https://docs.stripe.com/api/account_links/create
 *     { account, type: "account_onboarding", refresh_url, return_url }. The link's `url` is single-use and expires
 *     in minutes: refresh_url must make a new link (after checking who's signed in). account_update links aren't
 *     available for accounts with the full Dashboard.
 *
 * Changes to a seller's account come as `account.updated`; the store doesn't act on it, it reads the status when
 * someone looks (services/sellers.ts).
 */
import Stripe from "stripe";
import { sha256Hex } from "../../auth/crypto";
import { CHECKOUT_ID, type CheckoutRequest, type CheckoutState, type DisputeOutcome, type SellerAccount, type SellerPayments } from "../types";
import { sellerBranding } from "./branding";
import { NO_PAY_LATER, idOf, stripeCall, stripeFor, type WebhookEnv, verifyWebhook } from "./client";
import { isSessionId } from "./ids";
import { paymentEvent } from "./events";

/** Sellers with the full Dashboard manage payouts, refunds and disputes there. */
const STRIPE_DASHBOARD = "https://dashboard.stripe.com";

/** Stripe's limits: custom text is up to 1200 characters, a metadata value up to 500. */
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/**
 * What the store needs from an account: card payments active and charges on with nothing disabling the account, and
 * nothing the seller still owes Stripe now (Stripe's own details_submitted flag, and no requirement due or past due).
 */
export function statusOf(account: Stripe.Account): { canSell: boolean; detailsSubmitted: boolean } {
  const requirements = account.requirements;
  const due = (requirements?.currently_due?.length ?? 0) > 0 || (requirements?.past_due?.length ?? 0) > 0;
  return {
    canSell: account.charges_enabled === true && account.capabilities?.card_payments === "active" && !requirements?.disabled_reason,
    detailsSubmitted: account.details_submitted === true && !due,
  };
}

const sellerAccount = (account: Stripe.Account): SellerAccount => ({ id: account.id, ...statusOf(account) });

/** A dispute that isn't decided yet (an inquiry, a chargeback, or an appeal of one), so the order's downloads pause. */
const OPEN_DISPUTE = new Set(["warning_needs_response", "warning_under_review", "needs_response", "under_review", "appeal_needs_response", "appeal_under_review"]);

const outcomeOf = (status: Stripe.Dispute.Status): DisputeOutcome => (status === "lost" ? "lost" : OPEN_DISPUTE.has(status) ? "open" : "closed");

/** A Checkout Session for one order (see CheckoutRequest). The field order is kept, as the idempotency key hashes it. */
function sessionParams(r: CheckoutRequest): Stripe.Checkout.SessionCreateParams {
  const line = (name: string, cents: number) => ({ quantity: 1, price_data: { currency: r.currency, unit_amount: cents, product_data: { name } } });
  return {
    mode: "payment",
    currency: r.currency,
    line_items: r.items.map((i) => line(i.name, i.amountCents)),
    // Stripe takes no application fee of 0: with Pro the fee is left out.
    ...(r.feeCents > 0 && { payment_intent_data: { application_fee_amount: r.feeCents } }),
    ...(r.collectBilling && { billing_address_collection: "required" as const }),
    ...(r.shipping && {
      shipping_address_collection: { allowed_countries: r.shipping.countries as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[] },
      shipping_options: [{ shipping_rate_data: { type: "fixed_amount" as const, display_name: "Shipping", fixed_amount: { amount: r.shipping.cents, currency: r.currency } } }],
    }),
    ...(r.tax && { automatic_tax: { enabled: true } }),
    excluded_payment_method_types: NO_PAY_LATER,
    // The seller on the top of the page, never the platform account's logo.
    branding_settings: sellerBranding(r.brand),
    // stomp.to's own discount codes are taken off the amounts: Stripe's promotion codes stay out of it.
    allow_promotion_codes: false,
    success_url: r.successUrl.replace(CHECKOUT_ID, "{CHECKOUT_SESSION_ID}"),
    cancel_url: r.cancelUrl,
    custom_text: { submit: { message: clip(r.notice, 1200) } },
    metadata: Object.fromEntries(Object.entries(r.metadata).map(([k, v]) => [k, clip(v, 500)])),
    expires_at: Math.floor(r.expiresAt / 1000),
  };
}

function checkoutState(s: Stripe.Checkout.Session): CheckoutState {
  const shipping = s.collected_information?.shipping_details ?? null;
  return {
    id: s.id,
    url: s.url,
    open: s.status === "open",
    paid: s.payment_status === "paid",
    email: s.customer_details?.email ?? null,
    totalCents: s.amount_total,
    paymentId: idOf(s.payment_intent),
    billing: s.customer_details?.address ?? null,
    // Kept as Stripe gives it: orders store it as JSON.
    shipping: shipping && { name: shipping.name, address: shipping.address },
  };
}

/** What seller payments on Stripe read: the key, and the Connect webhook's signing secret. */
export type StripePaymentsEnv = WebhookEnv<"connect">;

/** Seller payments on Stripe. Each call makes its client then, so a missing key fails the call, not this. */
export function stripePayments(env: StripePaymentsEnv): SellerPayments {
  const platform = () => stripeFor(env);
  const seller = (accountId: string) => stripeFor(env, accountId);
  return {
    name: "Stripe",
    dashboardUrl: STRIPE_DASHBOARD,
    isCheckoutId: isSessionId,

    createAccount: (a, idempotencyKey) =>
      stripeCall(async () =>
        sellerAccount(
          await platform().accounts.create(
            {
              country: a.country,
              email: a.email,
              business_profile: { name: a.name },
              default_currency: a.currency,
              // Stripe collecting fees and covering losses, with Stripe running onboarding, goes with the full Dashboard.
              controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" }, requirement_collection: "stripe" },
              // Stripe refuses card payments without transfers.
              capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
              metadata: { page_id: a.pageId },
            },
            { idempotencyKey },
          ),
        ),
      ),

    readAccount: (accountId) => stripeCall(async () => sellerAccount(await platform().accounts.retrieve(accountId))),

    onboardingUrl: (accountId, urls) =>
      stripeCall(async () => (await platform().accountLinks.create({ account: accountId, type: "account_onboarding", return_url: urls.returnUrl, refresh_url: urls.refreshUrl })).url),

    /**
     * Stripe Tax's settings on the connected account: GET /v1/tax/settings with Stripe-Account, checked against
     * docs.stripe.com on 25 November 2026 (https://docs.stripe.com/api/tax/settings/object,
     * https://docs.stripe.com/tax/settings-api with the Connect platform variant): `{ object: "tax.settings", defaults,
     * head_office, livemode, status: "active" | "pending", status_details }`. "An account is ready to use Stripe Tax if
     * … `status` is active"; pending means "a required setting is missing … so tax calculations fail". The restricted
     * key needs read access to Tax Settings (on connected accounts) for this.
     */
    taxReady: (accountId) => stripeCall(async () => (await seller(accountId).tax.settings.retrieve()).status === "active"),

    createCheckout: (accountId, request, dedupe) =>
      stripeCall(async () => {
        const params = sessionParams(request);
        // The key is the caller's dedupe and the exact request (expires_at is to the second), so the same submission
        // sent twice at once gets one session from Stripe, and a key never meets different parameters.
        const idempotencyKey = `stomp-checkout-${await sha256Hex(`${dedupe} ${JSON.stringify(params)}`)}`;
        const session = await seller(accountId).checkout.sessions.create(params, { idempotencyKey });
        return { id: session.id, url: session.url };
      }),

    readCheckout: (accountId, checkoutId) => stripeCall(async () => checkoutState(await seller(accountId).checkout.sessions.retrieve(checkoutId))),

    expireCheckout: (accountId, checkoutId) =>
      stripeCall(async () => {
        await seller(accountId).checkout.sessions.expire(checkoutId);
      }),

    checkoutsForPayment: (accountId, paymentId) =>
      stripeCall(async () => (await seller(accountId).checkout.sessions.list({ payment_intent: paymentId, limit: 1 })).data.map((s) => s.id)),

    refundPayment: (accountId, paymentId, opts) =>
      stripeCall(async () => {
        try {
          // stomp.to's fee goes back with it only when there is one: with Pro there's none, and Stripe refuses the flag then.
          await seller(accountId).refunds.create(
            { payment_intent: paymentId, ...(opts.withFee && { refund_application_fee: true }), metadata: opts.metadata },
            { idempotencyKey: opts.idempotencyKey },
          );
        } catch (e) {
          // A charge the seller already refunded by hand is as good as refunded here.
          if (!(e instanceof Stripe.errors.StripeError && e.code === "charge_already_refunded")) throw e;
        }
      }),

    readCharge: (accountId, chargeId) =>
      stripeCall(async () => {
        const charge = await seller(accountId).charges.retrieve(chargeId);
        return { paymentId: idOf(charge.payment_intent), amountCents: charge.amount, refundedCents: charge.amount_refunded, feeId: idOf(charge.application_fee) };
      }),

    listDisputes: (accountId, chargeId) => stripeCall(async () => (await seller(accountId).disputes.list({ charge: chargeId, limit: 100 })).data.map((d) => outcomeOf(d.status))),

    // The application fee lives on stomp.to's own account. The idempotency key names how much was back when it read,
    // so two calls that read the same amount can't both refund on top of it: Stripe refuses the second (409 or
    // idempotency_error, which retryable() counts), and it's tried again under a new key.
    returnFee: (feeId, targetCents) =>
      stripeCall(async () => {
        const fee = await platform().applicationFees.retrieve(feeId);
        const delta = Math.min(targetCents, fee.amount) - fee.amount_refunded;
        if (delta > 0) await platform().applicationFees.createRefund(feeId, { amount: delta }, { idempotencyKey: `fee-refund-${feeId}-from-${fee.amount_refunded}` });
      }),

    // Thin events (if an event destination ever sends them) are only acknowledged.
    parseWebhook: async (request) => {
      const verified = await verifyWebhook(env, "connect", request);
      return verified.payload === "snapshot" ? paymentEvent(verified.event) : null;
    },
  };
}
