/**
 * Pro on Stripe Billing: platform billing's implementation (billing/types.ts), on the site's own Stripe account. It
 * does one thing: the page's sales carry no fee (checkout.ts asks isPro, which goes by proOn). It's offered while the
 * deployment sets its price (STRIPE_PRO_PRICE_ID and PRO_MONTHLY_USD) and its portal (STRIPE_PORTAL_CONFIGURATION_ID).
 * Owners and admins buy it on Stripe-hosted Checkout (a subscription) and manage or cancel it in Stripe's Customer
 * Portal; the routes check who's asking (editors get 401). Its Stripe client is the payments adapter's
 * (payments/stripe/client.ts): one key, one test fake.
 *
 * Stripe's events from the site's own account (POST /stripe/platform) keep pro_plans in step. Each one reads the
 * subscription as Stripe has it now, never what the event says, so events that come late, twice or out of order end
 * the same way:
 * - Pro is on while the subscription is active or trialing and its period hasn't ended.
 * - A renewal that fails moves the period on as past_due or unpaid: Pro stops, and the fee is back from then on.
 * - Cancelled in the portal, Pro stays on until the period ends; then Stripe ends the subscription (canceled).
 * - A second live subscription for a page that already has Pro on (two checkouts at once) is cancelled at once and
 *   its payment refunded in full: a page is never charged twice. An ended subscription never takes the place
 *   of another one.
 *
 * The plan is written with a compare-and-swap against the row as it was read, so two events at once can't undo each
 * other. Events from sellers' accounts (event.account set) belong to /stripe/connect and are ignored here. pro_plans
 * keeps Stripe's ids (customer, subscription) and Stripe's subscription statuses as they are.
 */
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { type Db, getDb } from "../../db/client";
import { pages, proPlans, users } from "../../db/schema";
import { ServiceError } from "../../errors";
import { webhookWork } from "../../payments";
import { siteBranding } from "../../payments/stripe/branding";
import { idOf, NO_PAY_LATER, stripeCall, stripeFor, verifyWebhook } from "../../payments/stripe/client";
import { storeRead, storeReady } from "../../services/store";
import { AGENCY_ALMOST_READY, type BillingEnv, DOMAIN_PLAN_ALMOST_READY, NO_PRO, type PlatformBilling, type ProOffer, type ProReturnScreen, type ProStatus } from "../types";
import { agencyBilling, agencyHolds, agencyReady, syncAccountPlan } from "./agency";
import { domainBilling, domainHolds, domainPlanReady, syncDomainPlan } from "./domain";
import { askStripe, CHECKOUT_KEY_MS, ENDED, type Holder, planOn, refuseSecond, retire, STRIPE_DOWN } from "./subscriptions";

const PRO_UNAVAILABLE = "Pro isn't available yet.";
const PRO_ALREADY_ON = "Pro is already on for this page.";
const NO_PRO_YET = "This page doesn't have Pro yet.";
const CHECKOUT_STARTED = "Someone on this page just started buying Pro. Try again in a few minutes.";

/** Where Stripe's checkout and portal send people back to: the editor's selling settings. */
const SELLING_SETTINGS = "/edit/settings/selling";

/** Each screen a Pro checkout may come back to (types.ts), as its address in the editor. */
const PRO_RETURNS: Record<ProReturnScreen, string> = { selling: SELLING_SETTINGS, domain: "/edit/settings/domain" };

type Plan = typeof proPlans.$inferSelect;

const planOf = (db: Db, pageId: string) => db.select().from(proPlans).where(eq(proPlans.pageId, pageId)).get();

/** Pro's own name for the plan rule (subscriptions.ts), which Agency shares: syncPlan keeps the plan in step. */
export const proOn: (plan: Pick<Plan, "status" | "currentPeriodEnd"> | null | undefined, now?: number) => boolean = planOn;

/** A page's Pro, as refuseSecond and retire tag and log it. */
const proHolder = (pageId: string): Holder => ({ plan: "Pro", key: "page_id", id: pageId });

/** Whether the page has Pro on now (no fee on its sales). Before migration 0008: no Pro. */
async function proActive(db: Db, pageId: string, now = Date.now()): Promise<boolean> {
  const plan = await storeRead(() => db.select({ status: proPlans.status, currentPeriodEnd: proPlans.currentPeriodEnd }).from(proPlans).where(eq(proPlans.pageId, pageId)).get(), undefined);
  return proOn(plan, now);
}

/** The page's Pro, for its owners and admins. Before migration 0008: no Pro. */
async function proStatus(db: Db, pageId: string, now = Date.now()): Promise<ProStatus> {
  const plan = await storeRead(() => planOf(db, pageId), undefined);
  if (!plan) return NO_PRO;
  return { active: proOn(plan, now), status: plan.status, currentPeriodEnd: plan.currentPeriodEnd, cancelAtPeriodEnd: plan.cancelAtPeriodEnd };
}

/** Pro as the deployment sells it: its Stripe price, its portal and what it costs a month all set, or none. */
function proOffer(env: BillingEnv): ProOffer | null {
  const monthlyUsd = Number(env.PRO_MONTHLY_USD?.trim() || NaN);
  if (!env.STRIPE_PRO_PRICE_ID || !env.STRIPE_PORTAL_CONFIGURATION_ID || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) return null;
  return { monthlyUsd };
}

/**
 * Stripe's checkout for Pro, on the site's own account. The page's Stripe customer if it has had Pro before (so its
 * invoices stay in one place), otherwise the email of whoever is buying. It comes back to the screen it was started
 * from (selling settings unless said). Refused while Pro is on, and wherever the deployment doesn't sell it.
 */
async function proCheckout(env: BillingEnv, a: { pageId: string; userId: string; origin: string; back?: ProReturnScreen }, now = Date.now()): Promise<{ url: string }> {
  const price = env.STRIPE_PRO_PRICE_ID;
  if (!price || !proOffer(env)) throw new ServiceError("not_ready", PRO_UNAVAILABLE);
  const db = getDb(env.DB);
  const plan = await planOf(db, a.pageId);
  if (proOn(plan, now)) throw new ServiceError("invalid_input", PRO_ALREADY_ON);
  let buyer: { customer: string } | { customer_email: string };
  if (plan) buyer = { customer: plan.customerId };
  else {
    const user = await db.select({ email: users.email }).from(users).where(eq(users.id, a.userId)).get();
    if (!user) throw new ServiceError("unauthorized");
    buyer = { customer_email: user.email };
  }
  const screen = a.back ?? "selling";
  const back = `${a.origin}${PRO_RETURNS[screen]}`;
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    // Never payment_method_types: Stripe shows the payment methods turned on in its Dashboard (pay-later ones left out).
    excluded_payment_method_types: NO_PAY_LATER,
    // The site at the top of the page, not the Stripe account's own name and logo (it may bill other products too).
    branding_settings: siteBranding(a.origin),
    line_items: [{ price, quantity: 1 }],
    client_reference_id: a.pageId,
    metadata: { page_id: a.pageId },
    // The subscription says which page it's for, so every later event can find the plan.
    subscription_data: { metadata: { page_id: a.pageId } },
    ...buyer,
    success_url: `${back}?pro=done`,
    cancel_url: `${back}?pro=cancel`,
  };
  // A double tap gets the same session. Each screen has its own key: Stripe refuses a key sent again with another
  // return address, and the buyer who left one screen's checkout may start again from the other.
  const idempotencyKey = `stomp-pro-${a.pageId}-${screen === "selling" ? "" : `${screen}-`}${Math.floor(now / CHECKOUT_KEY_MS)}`;
  const session = await askStripe("making a Pro checkout", async () => {
    try {
      return await stripeFor(env).checkout.sessions.create(params, { idempotencyKey });
    } catch (e) {
      // Someone else on the page used this 10 minutes' key with their own email: Stripe won't make a second session.
      if (e instanceof Stripe.errors.StripeIdempotencyError) throw new ServiceError("conflict", CHECKOUT_STARTED);
      throw e;
    }
  });
  if (!session.url) throw new ServiceError("not_ready", STRIPE_DOWN);
  return { url: session.url };
}

/** Stripe's Customer Portal for the page's Pro (card, invoices, cancelling), back to selling settings after. */
async function proPortal(env: BillingEnv, a: { pageId: string; origin: string }): Promise<{ url: string }> {
  // Always Pro's own configuration: the account's default one may be shared with other products and show their plans.
  const configuration = env.STRIPE_PORTAL_CONFIGURATION_ID;
  if (!configuration) throw new ServiceError("not_ready", PRO_UNAVAILABLE);
  const plan = await planOf(getDb(env.DB), a.pageId);
  if (!plan) throw new ServiceError("invalid_input", NO_PRO_YET);
  const portal = await askStripe("opening Pro's billing portal", () =>
    stripeFor(env).billingPortal.sessions.create({ customer: plan.customerId, configuration, return_url: `${a.origin}${SELLING_SETTINGS}` }),
  );
  return { url: portal.url };
}

/**
 * Whose plan a subscription is, as an event's own metadata says: a domain plan's (page_id with kind "domain"), Pro's
 * (page_id alone: Pro's checkouts never set a kind), Agency's (account_id), or neither.
 */
type Kind = "pro" | "agency" | "domain" | null;
const kindOf = (metadata: Stripe.Metadata | null | undefined): Kind =>
  metadata?.page_id ? (metadata.kind === "domain" ? "domain" : "pro") : metadata?.account_id ? "agency" : null;

/**
 * The subscription an event is about, what its checkout named (client_reference_id: a page for Pro, an account for
 * Agency), and whose the event itself says it is (`kind`: its own metadata.page_id for Pro, metadata.account_id for
 * Agency, which their checkouts and subscriptions always carry).
 *
 * The site's own Stripe account may also bill other products, so /stripe/platform may receive their checkouts,
 * subscriptions and invoices too. Pro's and Agency's are told apart from the payload alone, before any Stripe call:
 * - a checkout is ours only with mode "subscription" and metadata.page_id or metadata.account_id (client_reference_id
 *   alone is anyone's to set, and is never trusted); a domain plan's also says kind "domain";
 * - a subscription event is ours with the same metadata, an invoice with it on its subscription_details (the
 *   subscription's metadata, as of the invoice);
 * - without it (kind null), only a subscription that already has a pro_plans, account_plans or domain_plans row is.
 * Everything else is ignored.
 */
function subscriptionIn(event: Stripe.Event): { subscriptionId: string; sessionRef: string | null; kind: Kind } | null {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const subscriptionId = session.mode === "subscription" ? idOf(session.subscription) : null;
      const kind = kindOf(session.metadata);
      // A checkout without the metadata isn't ours, and has no plan row to be found by either.
      return subscriptionId && kind ? { subscriptionId, sessionRef: session.client_reference_id, kind } : null;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { subscriptionId: event.data.object.id, sessionRef: null, kind: kindOf(event.data.object.metadata) };
    case "invoice.paid":
    case "invoice.payment_failed": {
      const details = event.data.object.parent?.subscription_details;
      const subscriptionId = idOf(details?.subscription);
      return subscriptionId ? { subscriptionId, sessionRef: null, kind: kindOf(details?.metadata) } : null;
    }
    default:
      return null;
  }
}

/**
 * Handles a verified event from the site's own account. Throws ServiceError("not_ready") when Stripe couldn't be
 * reached or the plan's tables don't exist yet (migration 0008 for Pro, 0016 for Agency; the route answers 503 and
 * Stripe sends the event again). Events that are neither Pro's nor Agency's (see subscriptionIn) are ignored: no
 * Stripe call, nothing written, nothing logged.
 */
async function handlePlatformEvent(env: BillingEnv, event: Stripe.Event): Promise<void> {
  if (event.account) return;
  const target = subscriptionIn(event);
  if (!target) return;
  const db = getDb(env.DB);
  let kind = target.kind;
  if (kind === "pro" && !(await storeReady(db))) throw new ServiceError("not_ready", "The store isn't ready yet. Send the event again.");
  if (kind === "agency" && !(await agencyReady(db))) throw new ServiceError("not_ready", AGENCY_ALMOST_READY);
  if (kind === "domain" && !(await domainPlanReady(db))) throw new ServiceError("not_ready", DOMAIN_PLAN_ALMOST_READY);
  if (kind === null) {
    // An event that doesn't say: the plan that holds its subscription does. Before a plan's migration, it has none.
    const pro = await storeRead(() => db.select({ pageId: proPlans.pageId }).from(proPlans).where(eq(proPlans.subscriptionId, target.subscriptionId)).get(), undefined);
    if (pro) kind = "pro";
    else if (await agencyHolds(db, target.subscriptionId)) kind = "agency";
    else if (await domainHolds(db, target.subscriptionId)) kind = "domain";
    else return;
  }
  const sync = kind === "pro" ? syncPlan : kind === "agency" ? syncAccountPlan : syncDomainPlan;
  // Stripe's errors come out as PaymentErrors, which webhookWork sorts into "send it again" and "never will".
  await webhookWork("Stripe", { id: event.id, name: event.type }, () => stripeCall(() => sync(env, target.subscriptionId, target.sessionRef)));
}

/** The plan a subscription makes, as Stripe has it. Its period lives on its item in this API version (seconds). */
function planFrom(pageId: string, sub: Stripe.Subscription): Plan {
  const end = sub.items.data[0]?.current_period_end;
  const currentPeriodEnd = end ? end * 1000 : null;
  return {
    pageId,
    customerId: idOf(sub.customer)!,
    subscriptionId: sub.id,
    status: sub.status,
    currentPeriodEnd,
    // Ends when this period does (cancel_at set to the period's end means the same).
    cancelAtPeriodEnd: sub.cancel_at_period_end || (sub.cancel_at !== null && currentPeriodEnd !== null && sub.cancel_at * 1000 <= currentPeriodEnd),
  };
}

const row = (p: Plan) => [p.customerId, p.subscriptionId, p.status, p.currentPeriodEnd, p.cancelAtPeriodEnd ? 1 : 0];

/** Writes `next` only if the plan is still as it was read (`before`; none: only if there still isn't one). */
async function swap(d1: D1Database, before: Plan | undefined, next: Plan): Promise<boolean> {
  const res = before
    ? await d1
        .prepare(
          "UPDATE pro_plans SET customer_id = ?, subscription_id = ?, status = ?, current_period_end = ?, cancel_at_period_end = ? " +
            "WHERE page_id = ? AND customer_id = ? AND subscription_id IS ? AND status = ? AND current_period_end IS ? AND cancel_at_period_end = ?",
        )
        .bind(...row(next), next.pageId, ...row(before))
        .run()
    : await d1
        .prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (page_id) DO NOTHING")
        .bind(next.pageId, ...row(next))
        .run();
  return res.meta.changes === 1;
}

/**
 * How the page's current plan stands at Stripe now, not as stored: whether it has Pro on, and whether its subscription
 * is over. A plan without a subscription was given by hand: it stands as stored, with nothing at Stripe to cancel.
 */
async function planAtStripe(stripe: Stripe, plan: Plan, now: number): Promise<{ on: boolean; ended: boolean }> {
  if (!plan.subscriptionId) return { on: proOn(plan, now), ended: !proOn(plan, now) };
  // Cancelled is for good, so there's nothing to ask.
  if (ENDED.has(plan.status)) return { on: false, ended: true };
  const theirs = await stripe.subscriptions.retrieve(plan.subscriptionId);
  return { on: proOn(planFrom(plan.pageId, theirs), now), ended: ENDED.has(theirs.status) };
}

/**
 * The page a subscription is for: its metadata, else the checkout's client_reference_id, else the plan that already
 * holds it. Null when that page doesn't exist (or there's none).
 */
async function pageFor(db: Db, sub: Stripe.Subscription, sessionPage: string | null): Promise<string | null> {
  const pageId =
    sub.metadata?.page_id ||
    sessionPage ||
    (await db.select({ pageId: proPlans.pageId }).from(proPlans).where(eq(proPlans.subscriptionId, sub.id)).get())?.pageId;
  if (!pageId) return null;
  return (await db.select({ id: pages.id }).from(pages).where(eq(pages.id, pageId)).get()) ? pageId : null;
}

/**
 * Brings the page's plan in step with a subscription as Stripe has it now.
 *
 * Each try reads the plan first and the subscription after, then writes only if the plan hasn't changed since: a state
 * read from Stripe before the plan could be older than one another event has written meanwhile, and would undo it.
 * A lost write reads both again.
 *
 * When the plan holds a different subscription:
 * - this one has ended: nothing (an old subscription's late events never replace the page's plan);
 * - this one's first payment hasn't landed (incomplete) and the plan's subscription hasn't ended: nothing yet. Its
 *   paid events come back here, and if it never pays, Stripe expires it;
 * - the plan's subscription has Pro on: this one is a second one (refuseSecond);
 * - otherwise this one takes the plan's place, and the plan's old subscription, if it hasn't ended (past due, say), is
 *   cancelled at once, before the write, so an event sent again after a failure still finds it to cancel.
 */
async function syncPlan(env: BillingEnv, subscriptionId: string, sessionPage: string | null, now = Date.now()): Promise<void> {
  const db = getDb(env.DB);
  const stripe = stripeFor(env);
  const pageId = await pageFor(db, await stripe.subscriptions.retrieve(subscriptionId), sessionPage);
  if (!pageId) {
    console.warn("Pro: a subscription for no page on this site was skipped.");
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await planOf(db, pageId);
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    // An ended subscription never makes a plan: a page without one may have changed hands since (members.ts drops
    // the ended plan then), and a late event would bring back the old owner's Stripe customer.
    if (!current && ENDED.has(sub.status)) return;
    if (current && current.subscriptionId !== sub.id) {
      if (ENDED.has(sub.status)) return;
      const theirs = await planAtStripe(stripe, current, now);
      if (sub.status === "incomplete" && !theirs.ended) return;
      if (theirs.on) return refuseSecond(stripe, sub, proHolder(pageId));
      if (!theirs.ended && current.subscriptionId) await retire(stripe, current.subscriptionId, proHolder(pageId));
    }
    if (await swap(env.DB, current, planFrom(pageId, sub))) return;
    // Another event changed the plan meanwhile: read both again.
  }
  throw new ServiceError("not_ready", "The plan kept changing. Send the event again.");
}

/** Platform billing on Stripe (billing/types.ts). */
export function stripeBilling(env: BillingEnv): PlatformBilling {
  return {
    offer: () => proOffer(env),
    isPro: (pageId, now) => proActive(getDb(env.DB), pageId, now),
    status: (pageId, now) => proStatus(getDb(env.DB), pageId, now),
    startCheckout: (a, now) => proCheckout(env, a, now),
    openPortal: (a) => proPortal(env, a),
    // Thin events (if an event destination ever sends them) are only acknowledged.
    handleWebhook: async (request) => {
      const verified = await verifyWebhook(env, "platform", request);
      if (verified.payload === "snapshot") await handlePlatformEvent(env, verified.event);
    },
    ...agencyBilling(env),
    ...domainBilling(env),
  };
}
