/**
 * The domain plan on Stripe Billing: a yearly price that covers a custom domain on one page that has neither Pro nor
 * Agency (services/domains.ts decides who may connect one). It's sold while the deployment sets its price
 * (STRIPE_DOMAIN_PRICE_ID, a yearly price), DOMAIN_YEARLY_USD and Pro's portal configuration. Owners and admins buy it on
 * Stripe-hosted Checkout and manage or cancel it in Stripe's Customer Portal. domain_plans, read only here and by a
 * handover (services/members.ts), keeps Stripe's ids and statuses as they are; the plan is on by Pro's rule
 * (subscriptions.ts), and kept in step by Pro's rules too (index.ts, syncPlan). Its checkout and subscription carry
 * metadata { page_id, kind: "domain" }, which is how /stripe/platform tells it from Pro.
 *
 * Before migration 0018 there's no domain_plans table: no page has a domain plan, and buying one answers "almost ready".
 */
import { eq, inArray } from "drizzle-orm";
import Stripe from "stripe";
import { type Db, getDb } from "../../db/client";
import { domainPlans, pages, users } from "../../db/schema";
import { ServiceError } from "../../errors";
import { siteBranding } from "../../payments/stripe/branding";
import { idOf, NO_PAY_LATER, stripeFor } from "../../payments/stripe/client";
import { storeRead } from "../../services/store";
import { type BillingEnv, DOMAIN_PLAN_ALMOST_READY, type DomainOffer, NO_PRO, type PlatformBilling, type ProStatus } from "../types";
import { askStripe, CHECKOUT_KEY_MS, ENDED, type Holder, planOn, refuseSecond, retire, STRIPE_DOWN } from "./subscriptions";

const DOMAIN_UNAVAILABLE = "Domain plans aren't available yet.";
const DOMAIN_ALREADY_ON = "This page already has a domain plan.";
const NO_DOMAIN_PLAN_YET = "This page doesn't have a domain plan yet.";
const CHECKOUT_STARTED = "Someone on this page just started buying a domain plan. Try again in a few minutes.";

/** Where Stripe's checkout and portal send people back to: Settings → Custom domain. */
const DOMAIN_SETTINGS = "/edit/settings/domain";

/** D1 takes at most 100 bound parameters a query: lists of ids are read this many at a time. */
const CHUNK = 90;
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

type DomainPlan = typeof domainPlans.$inferSelect;

const planOf = (db: Db, pageId: string) => db.select().from(domainPlans).where(eq(domainPlans.pageId, pageId)).get();

/** The domain plan's offer as read from config, by its settings' text: each distinct setting is read (and logged) once. */
const offers = new Map<string, DomainOffer | null>();
const MONEY = /^\d{1,7}(\.\d{1,2})?$/;

/**
 * The domain plan as the deployment sells it, or null. STRIPE_DOMAIN_PRICE_ID, STRIPE_PORTAL_CONFIGURATION_ID and
 * DOMAIN_YEARLY_USD (dollars above 0, cents allowed) must all be set. With none of them set it's quietly null; a price
 * that's wrong, or missing while the price id is set, is said once in the log.
 */
export function domainOffer(env: BillingEnv): DomainOffer | null {
  const text = (v: string | undefined) => (typeof v === "string" ? v.trim() : "");
  const price = text(env.STRIPE_DOMAIN_PRICE_ID);
  const yearly = text(env.DOMAIN_YEARLY_USD);
  const portal = text(env.STRIPE_PORTAL_CONFIGURATION_ID);
  const key = [price, yearly, portal].join("\n");
  if (offers.has(key)) return offers.get(key)!;
  let offer: DomainOffer | null = null;
  if (price || yearly) {
    const problems: string[] = [];
    if (!yearly && price) problems.push("DOMAIN_YEARLY_USD isn't set");
    if (yearly && (!MONEY.test(yearly) || Number(yearly) <= 0)) problems.push("DOMAIN_YEARLY_USD must be dollars above 0, like 15 or 12.50");
    if (price && !portal) problems.push("STRIPE_PORTAL_CONFIGURATION_ID isn't set");
    if (problems.length) console.error(`Domain plans aren't sold: ${problems.join("; ")}.`);
    else if (price) offer = { yearlyUsd: Number(yearly) };
  }
  offers.set(key, offer);
  return offer;
}

/** Whether the page has a domain plan on now. Before migration 0018: none has. */
async function domainActive(db: Db, pageId: string, now = Date.now()): Promise<boolean> {
  const plan = await storeRead(() => db.select({ status: domainPlans.status, currentPeriodEnd: domainPlans.currentPeriodEnd }).from(domainPlans).where(eq(domainPlans.pageId, pageId)).get(), undefined);
  return planOn(plan, now);
}

/** The page's domain plan, for its owners and admins. Before migration 0018: none. */
async function domainStatus(db: Db, pageId: string, now = Date.now()): Promise<ProStatus> {
  const plan = await storeRead(() => planOf(db, pageId), undefined);
  if (!plan) return NO_PRO;
  return { active: planOn(plan, now), status: plan.status, currentPeriodEnd: plan.currentPeriodEnd, cancelAtPeriodEnd: plan.cancelAtPeriodEnd };
}

/** Which of these pages have a domain plan on now, read in chunks. Before migration 0018: none. */
async function domainPlansAmong(db: Db, pageIds: string[], now = Date.now()): Promise<Set<string>> {
  const on = new Set<string>();
  for (const ids of chunks([...new Set(pageIds)])) {
    const rows = await storeRead(
      () => db.select({ pageId: domainPlans.pageId, status: domainPlans.status, currentPeriodEnd: domainPlans.currentPeriodEnd }).from(domainPlans).where(inArray(domainPlans.pageId, ids)),
      [],
    );
    for (const r of rows) if (planOn(r, now)) on.add(r.pageId);
  }
  return on;
}

/** Whether migration 0018 has made domain_plans. */
export async function domainPlanReady(db: Db): Promise<boolean> {
  try {
    await db.select({ pageId: domainPlans.pageId }).from(domainPlans).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

/** Whether a domain plan holds this subscription (an event that doesn't say whose it is). False before 0018. */
export async function domainHolds(db: Db, subscriptionId: string): Promise<boolean> {
  return !!(await storeRead(() => db.select({ pageId: domainPlans.pageId }).from(domainPlans).where(eq(domainPlans.subscriptionId, subscriptionId)).get(), undefined));
}

/**
 * Stripe's checkout for a page's domain plan, on the site's own account. The page's Stripe customer if it has had a
 * domain plan before, otherwise the email of whoever is buying. Refused while the plan is on, wherever the deployment
 * doesn't sell it, and before migration 0018. Whether the page may have one at all (a page with Pro or Agency needn't) is
 * the caller's to check (services/domains.ts).
 */
async function domainCheckout(env: BillingEnv, a: { pageId: string; userId: string; origin: string }, now = Date.now()): Promise<{ url: string }> {
  const price = env.STRIPE_DOMAIN_PRICE_ID?.trim();
  if (!price || !domainOffer(env)) throw new ServiceError("not_ready", DOMAIN_UNAVAILABLE);
  const db = getDb(env.DB);
  if (!(await domainPlanReady(db))) throw new ServiceError("not_ready", DOMAIN_PLAN_ALMOST_READY);
  const plan = await planOf(db, a.pageId);
  if (planOn(plan, now)) throw new ServiceError("invalid_input", DOMAIN_ALREADY_ON);
  let buyer: { customer: string } | { customer_email: string };
  if (plan) buyer = { customer: plan.customerId };
  else {
    const user = await db.select({ email: users.email }).from(users).where(eq(users.id, a.userId)).get();
    if (!user) throw new ServiceError("unauthorized");
    buyer = { customer_email: user.email };
  }
  const back = `${a.origin}${DOMAIN_SETTINGS}`;
  const metadata = { page_id: a.pageId, kind: "domain" };
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    // Never payment_method_types: Stripe shows the payment methods turned on in its Dashboard (pay-later ones left out).
    excluded_payment_method_types: NO_PAY_LATER,
    branding_settings: siteBranding(a.origin),
    line_items: [{ price, quantity: 1 }],
    client_reference_id: a.pageId,
    metadata,
    // The subscription says which page it's for and that it's a domain plan, so every later event can find the plan.
    subscription_data: { metadata },
    ...buyer,
    success_url: `${back}?plan=done`,
    cancel_url: `${back}?plan=cancel`,
  };
  const idempotencyKey = `stomp-domain-${a.pageId}-${Math.floor(now / CHECKOUT_KEY_MS)}`;
  const session = await askStripe("making a domain plan checkout", async () => {
    try {
      return await stripeFor(env).checkout.sessions.create(params, { idempotencyKey });
    } catch (e) {
      if (e instanceof Stripe.errors.StripeIdempotencyError) throw new ServiceError("conflict", CHECKOUT_STARTED);
      throw e;
    }
  });
  if (!session.url) throw new ServiceError("not_ready", STRIPE_DOWN);
  return { url: session.url };
}

/** Stripe's Customer Portal for the page's domain plan (Pro's configuration), back to Settings → Custom domain after. */
async function domainPortal(env: BillingEnv, a: { pageId: string; origin: string }): Promise<{ url: string }> {
  const configuration = env.STRIPE_PORTAL_CONFIGURATION_ID;
  if (!configuration) throw new ServiceError("not_ready", DOMAIN_UNAVAILABLE);
  const plan = await storeRead(() => planOf(getDb(env.DB), a.pageId), undefined);
  if (!plan) throw new ServiceError("invalid_input", NO_DOMAIN_PLAN_YET);
  const portal = await askStripe("opening the domain plan's billing portal", () =>
    stripeFor(env).billingPortal.sessions.create({ customer: plan.customerId, configuration, return_url: `${a.origin}${DOMAIN_SETTINGS}` }),
  );
  return { url: portal.url };
}

/** A page's domain plan, as refuseSecond and retire tag and log it. */
const domainHolder = (pageId: string): Holder => ({ plan: "Domain plan", key: "page_id", id: pageId });

/** The plan a subscription makes for the page, as Stripe has it. Its period lives on its item (seconds). */
function domainPlanFrom(pageId: string, sub: Stripe.Subscription): DomainPlan {
  const end = sub.items.data[0]?.current_period_end;
  const currentPeriodEnd = end ? end * 1000 : null;
  return {
    pageId,
    customerId: idOf(sub.customer)!,
    subscriptionId: sub.id,
    status: sub.status,
    currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancel_at_period_end || (sub.cancel_at !== null && currentPeriodEnd !== null && sub.cancel_at * 1000 <= currentPeriodEnd),
  };
}

const row = (p: DomainPlan) => [p.customerId, p.subscriptionId, p.status, p.currentPeriodEnd, p.cancelAtPeriodEnd ? 1 : 0];

/** Writes `next` only if the page's domain plan is still as it was read (`before`; none: only if there still isn't one). */
async function swap(d1: D1Database, before: DomainPlan | undefined, next: DomainPlan): Promise<boolean> {
  const res = before
    ? await d1
        .prepare(
          "UPDATE domain_plans SET customer_id = ?, subscription_id = ?, status = ?, current_period_end = ?, cancel_at_period_end = ? " +
            "WHERE page_id = ? AND customer_id = ? AND subscription_id IS ? AND status = ? AND current_period_end IS ? AND cancel_at_period_end = ?",
        )
        .bind(...row(next), next.pageId, ...row(before))
        .run()
    : await d1
        .prepare("INSERT INTO domain_plans (page_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (page_id) DO NOTHING")
        .bind(next.pageId, ...row(next))
        .run();
  return res.meta.changes === 1;
}

/** How the page's domain plan stands at Stripe now. A plan without a subscription (given by hand) stands as stored. */
async function planAtStripe(stripe: Stripe, plan: DomainPlan, now: number): Promise<{ on: boolean; ended: boolean }> {
  if (!plan.subscriptionId) return { on: planOn(plan, now), ended: !planOn(plan, now) };
  if (ENDED.has(plan.status)) return { on: false, ended: true };
  const theirs = await stripe.subscriptions.retrieve(plan.subscriptionId);
  return { on: planOn(domainPlanFrom(plan.pageId, theirs), now), ended: ENDED.has(theirs.status) };
}

/** The page a domain plan's subscription is for: its metadata, else the checkout's reference, else the plan that holds it. */
async function pageFor(db: Db, sub: Stripe.Subscription, sessionRef: string | null): Promise<string | null> {
  const pageId =
    sub.metadata?.page_id ||
    sessionRef ||
    (await db.select({ pageId: domainPlans.pageId }).from(domainPlans).where(eq(domainPlans.subscriptionId, sub.id)).get())?.pageId;
  if (!pageId) return null;
  return (await db.select({ id: pages.id }).from(pages).where(eq(pages.id, pageId)).get()) ? pageId : null;
}

/**
 * Brings the page's domain plan in step with a subscription as Stripe has it now, by Pro's rules (index.ts, syncPlan):
 * read the plan, then the subscription, and write only if the plan hasn't changed since; an ended subscription never
 * makes a plan or replaces one; an incomplete one waits; a second live one while the plan is on is refused and
 * refunded; one that takes over from a past-due plan cancels the old subscription first.
 */
export async function syncDomainPlan(env: BillingEnv, subscriptionId: string, sessionRef: string | null, now = Date.now()): Promise<void> {
  const db = getDb(env.DB);
  const stripe = stripeFor(env);
  const pageId = await pageFor(db, await stripe.subscriptions.retrieve(subscriptionId), sessionRef);
  if (!pageId) {
    console.warn("Domain plan: a subscription for no page on this site was skipped.");
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await planOf(db, pageId);
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    if (!current && ENDED.has(sub.status)) return;
    if (current && current.subscriptionId !== sub.id) {
      if (ENDED.has(sub.status)) return;
      const theirs = await planAtStripe(stripe, current, now);
      if (sub.status === "incomplete" && !theirs.ended) return;
      if (theirs.on) return refuseSecond(stripe, sub, domainHolder(pageId));
      if (!theirs.ended && current.subscriptionId) await retire(stripe, current.subscriptionId, domainHolder(pageId));
    }
    if (await swap(env.DB, current, domainPlanFrom(pageId, sub))) return;
  }
  throw new ServiceError("not_ready", "The plan kept changing. Send the event again.");
}

/** The domain plan's part of platform billing (billing/types.ts). */
export function domainBilling(env: BillingEnv): Pick<PlatformBilling, "domainOffer" | "hasDomainPlan" | "domainPlansAmong" | "domainStatus" | "startDomainCheckout" | "openDomainPortal"> {
  return {
    domainOffer: () => domainOffer(env),
    hasDomainPlan: (pageId, now) => domainActive(getDb(env.DB), pageId, now),
    domainPlansAmong: (pageIds, now) => domainPlansAmong(getDb(env.DB), pageIds, now),
    domainStatus: (pageId, now) => domainStatus(getDb(env.DB), pageId, now),
    startDomainCheckout: (a, now) => domainCheckout(env, a, now),
    openDomainPortal: (a) => domainPortal(env, a),
  };
}
