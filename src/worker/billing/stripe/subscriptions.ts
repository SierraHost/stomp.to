/**
 * What Pro (index.ts) and Agency (agency.ts) share on Stripe Billing: when a plan is on, how a Stripe call made for
 * someone in the editor fails, and what happens to a subscription that's replaced, or that comes second while the
 * plan is on. Pro's words and Stripe's tags stay as they were; Agency's say Agency.
 */
import Stripe from "stripe";
import { ServiceError } from "../../errors";
import { idOf, retryable, stripeErrorText } from "../../payments/stripe/client";
import { PRO_ENDED_STATUSES, PRO_GRACE_MS } from "../types";

export const STRIPE_DOWN = "Stripe isn't answering right now. Try again in a minute.";

/** A double tap within these 10 minutes gets the same Checkout Session (Stripe answers the same idempotency key). */
export const CHECKOUT_KEY_MS = 10 * 60_000;

/** Subscriptions that are over: they never replace another plan, and are never refunded as a second one. */
export const ENDED = new Set(PRO_ENDED_STATUSES);

/**
 * The one rule for a plan: on while its subscription is active or trialing and the paid period hasn't ended, or ended
 * less than PRO_GRACE_MS ago (a renewal Stripe made whose webhook hasn't landed yet; Stripe's retries and redelivery
 * fit in that time). A failed renewal moves the period on as past_due or unpaid, so the plan stops at once then.
 */
export function planOn(plan: { status: string; currentPeriodEnd: number | null } | null | undefined, now = Date.now()): boolean {
  return !!plan && (plan.status === "active" || plan.status === "trialing") && plan.currentPeriodEnd !== null && plan.currentPeriodEnd + PRO_GRACE_MS > now;
}

/** Runs a Stripe call for someone in the editor: what Stripe says goes to the log (ids cut), they get a plain sentence. */
export async function askStripe<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof Stripe.errors.StripeError)) throw e;
    console.error(`Stripe: ${what} failed: ${stripeErrorText(e)}`);
    throw new ServiceError("not_ready", STRIPE_DOWN);
  }
}

/**
 * Whose plan a subscription is for, as refuseSecond and retire log and tag it: Pro's page (`page_id`), or Agency's
 * account (`account_id`). Ids here are the site's own, never Stripe's.
 */
export type Holder = { plan: "Pro" | "Agency" | "Domain plan"; key: "page_id" | "account_id"; id: string };

const named = (h: Holder) => `${h.key === "page_id" ? "page" : "account"} ${h.id}`;

/**
 * The plan's old subscription, once a new one takes its place: cancelled at once, without proration. It isn't
 * refunded: it isn't on (past due, say), so its open invoice was never paid, and cancelling stops Stripe collecting
 * it. Cancelling one Stripe has already ended (another event got there first) is refused, and that's fine.
 */
export async function retire(stripe: Stripe, subscriptionId: string, holder: Holder): Promise<void> {
  try {
    await stripe.subscriptions.cancel(subscriptionId, { prorate: false, invoice_now: false });
  } catch (e) {
    if (!(e instanceof Stripe.errors.StripeError) || retryable(e)) throw e;
    console.warn(`${holder.plan}: cancelling ${named(holder)}'s old ${holder.plan} subscription was refused: ${stripeErrorText(e)}`);
  }
}

/**
 * A second subscription for a plan that's already on: its latest invoice's payment goes back in full, then the
 * subscription is cancelled at once (no proration). The first plan stays. A refund Stripe refuses for good (refunded
 * already, say) is logged, and the subscription is cancelled all the same.
 *
 * Stripe can call a subscription active while its invoice is still open (a bank debit settling). Cancelling it then
 * could let the money land with nothing left to refund it, so it waits: the invoice.paid event comes back here.
 */
export async function refuseSecond(stripe: Stripe, sub: Stripe.Subscription, holder: Holder): Promise<void> {
  const invoiceId = idOf(sub.latest_invoice);
  const invoice = invoiceId ? await stripe.invoices.retrieve(invoiceId) : null;
  if ((sub.status === "active" || sub.status === "trialing") && invoice?.status === "open") return;
  const tag = holder.plan.toLowerCase().replace(/\s+/g, "_");
  let outcome: "refunded" | "unpaid" | "refused" = "unpaid";
  if (invoice?.status === "paid") {
    try {
      for (const payment of (await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid" })).data) {
        const intent = idOf(payment.payment.payment_intent);
        const charge = idOf(payment.payment.charge);
        if (!intent && !charge) continue;
        await stripe.refunds.create(
          { ...(intent ? { payment_intent: intent } : { charge: charge! }), reason: "duplicate", metadata: { [holder.key]: holder.id, why: `second_${tag}_subscription` } },
          { idempotencyKey: `stomp-${tag}-second-${payment.id}` },
        );
        outcome = "refunded";
      }
    } catch (e) {
      if (!(e instanceof Stripe.errors.StripeError) || retryable(e)) throw e;
      console.warn(`${holder.plan}: refunding a second ${holder.plan} subscription for ${named(holder)} was refused: ${stripeErrorText(e)}`);
      outcome = "refused";
    }
  }
  await stripe.subscriptions.cancel(sub.id, { prorate: false, invoice_now: false });
  const what = { refunded: "cancelled and refunded.", unpaid: "cancelled (nothing had been paid).", refused: "cancelled; its refund was refused." }[outcome];
  console.warn(`${holder.plan}: ${named(holder)} had ${holder.plan} on already, so a second ${holder.plan} subscription was ${what}`);
}
