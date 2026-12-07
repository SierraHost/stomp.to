/**
 * Agency on Stripe Billing: one account's plan, for the client pages it runs (services/plans.ts says what that
 * raises). It's sold while the deployment sets its price (STRIPE_AGENCY_PRICE_ID, a graduated monthly price), Pro's
 * portal configuration and the four AGENCY_ numbers. The account buys it on Stripe-hosted Checkout, billed for its
 * client pages (the subscription's quantity), and manages or cancels it in Stripe's Customer Portal. account_plans,
 * read only here, keeps Stripe's ids and statuses as they are; Agency is on by Pro's rule (subscriptions.ts).
 *
 * Before migration 0016 there's no account_plans table: no one has Agency, and buying it answers "almost ready".
 */
import { asc, eq, inArray } from "drizzle-orm";
import Stripe from "stripe";
import { type Db, getDb } from "../../db/client";
import { accountPlans, proPlans, users } from "../../db/schema";
import { ServiceError } from "../../errors";
import { siteBranding } from "../../payments/stripe/branding";
import { idOf, NO_PAY_LATER, stripeFor } from "../../payments/stripe/client";
import { storeRead } from "../../services/store";
import { AGENCY_ALMOST_READY, type AgencyOffer, type AgencyStatus, type BillingEnv, NO_AGENCY, type PlatformBilling } from "../types";
import { askStripe, CHECKOUT_KEY_MS, ENDED, type Holder, planOn, refuseSecond, retire, STRIPE_DOWN } from "./subscriptions";

const AGENCY_UNAVAILABLE = "Agency isn't available yet.";
const AGENCY_ALREADY_ON = "Agency is already on for this account.";
const NO_AGENCY_YET = "This account doesn't have Agency yet.";
const CHECKOUT_STARTED = "You just started buying Agency. Try again in a few minutes.";

/** Where Stripe's checkout and portal send people back to: the account's plan in the editor's settings. */
const PLAN_SETTINGS = "/edit/settings/plan";

/** D1 takes at most 100 bound parameters a query: lists of ids are read this many at a time. */
const CHUNK = 90;
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

type AccountPlan = typeof accountPlans.$inferSelect;

const planOf = (db: Db, userId: string) => db.select().from(accountPlans).where(eq(accountPlans.userId, userId)).get();

/** Agency's offer as read from config, by its settings' text: each distinct setting is read (and logged) once. */
const offers = new Map<string, AgencyOffer | null>();

const MONEY = /^\d{1,7}(\.\d{1,2})?$/;
const WHOLE = /^\d{1,7}$/;

/**
 * Agency as the deployment sells it, or null. All of STRIPE_AGENCY_PRICE_ID, STRIPE_PORTAL_CONFIGURATION_ID and the
 * four AGENCY_ numbers must be set and make sense: a price above $0 (cents allowed), at least 1 client page included,
 * an extra client's price from $0 up, and a cap no lower than what's included. With nothing set it's quietly null;
 * a number that's set but wrong (or missing while the price id is set) is said once in the log.
 */
export function agencyOffer(env: BillingEnv): AgencyOffer | null {
  const given = [env.STRIPE_AGENCY_PRICE_ID, env.STRIPE_PORTAL_CONFIGURATION_ID, env.AGENCY_MONTHLY_USD, env.AGENCY_INCLUDED_CLIENTS, env.AGENCY_EXTRA_CLIENT_USD, env.AGENCY_MAX_CLIENTS];
  const key = given.map((v) => (typeof v === "string" ? v.trim() : "")).join("\n");
  if (!offers.has(key)) offers.set(key, readOffer(env));
  return offers.get(key)!;
}

function readOffer(env: BillingEnv): AgencyOffer | null {
  const text = (v: string | undefined) => (typeof v === "string" ? v.trim() : "");
  const price = text(env.STRIPE_AGENCY_PRICE_ID);
  const raw = {
    AGENCY_MONTHLY_USD: text(env.AGENCY_MONTHLY_USD),
    AGENCY_INCLUDED_CLIENTS: text(env.AGENCY_INCLUDED_CLIENTS),
    AGENCY_EXTRA_CLIENT_USD: text(env.AGENCY_EXTRA_CLIENT_USD),
    AGENCY_MAX_CLIENTS: text(env.AGENCY_MAX_CLIENTS),
  };
  // Nothing set: the deployment sells no Agency, and that's fine.
  if (!price && !Object.values(raw).some(Boolean)) return null;
  const problems: string[] = [];
  const read = (name: keyof typeof raw, pattern: RegExp, ok: (n: number) => boolean, rule: string): number | null => {
    const v = raw[name];
    if (!v) {
      if (price) problems.push(`${name} isn't set`);
      return null;
    }
    const n = Number(v);
    if (!pattern.test(v) || !ok(n)) {
      problems.push(`${name} must be ${rule}`);
      return null;
    }
    return n;
  };
  const monthlyUsd = read("AGENCY_MONTHLY_USD", MONEY, (n) => n > 0, "dollars above 0, like 20 or 9.50");
  const includedClients = read("AGENCY_INCLUDED_CLIENTS", WHOLE, (n) => n >= 1, "a whole number from 1 up");
  const extraClientUsd = read("AGENCY_EXTRA_CLIENT_USD", MONEY, (n) => n >= 0, "dollars from 0 up, like 2 or 0.75");
  const maxClients = read("AGENCY_MAX_CLIENTS", WHOLE, (n) => n >= (includedClients ?? 1), "a whole number no lower than AGENCY_INCLUDED_CLIENTS");
  if (price && !text(env.STRIPE_PORTAL_CONFIGURATION_ID)) problems.push("STRIPE_PORTAL_CONFIGURATION_ID isn't set");
  if (problems.length) console.error(`Agency isn't sold: ${problems.join("; ")}.`);
  if (!price || !text(env.STRIPE_PORTAL_CONFIGURATION_ID) || monthlyUsd === null || includedClients === null || extraClientUsd === null || maxClients === null) return null;
  return { monthlyUsd, includedClients, extraClientUsd, maxClients };
}

/** Whether the account has Agency on now. Before migration 0016: no one has. */
async function agencyActive(db: Db, userId: string, now = Date.now()): Promise<boolean> {
  const plan = await storeRead(() => db.select({ status: accountPlans.status, currentPeriodEnd: accountPlans.currentPeriodEnd }).from(accountPlans).where(eq(accountPlans.userId, userId)).get(), undefined);
  return planOn(plan, now);
}

const statusOf = (plan: AccountPlan, now: number): AgencyStatus => ({
  active: planOn(plan, now),
  status: plan.status,
  currentPeriodEnd: plan.currentPeriodEnd,
  cancelAtPeriodEnd: plan.cancelAtPeriodEnd,
  billedClients: plan.billedClients,
  maxClients: plan.maxClients,
});

/** The account's Agency, for the account itself. Before migration 0016: none. */
async function agencyStatus(db: Db, userId: string, now = Date.now()): Promise<AgencyStatus> {
  const plan = await storeRead(() => planOf(db, userId), undefined);
  return plan ? statusOf(plan, now) : NO_AGENCY;
}

/** Which of these accounts have Agency on now, read in chunks. Before migration 0016: none. */
async function agenciesAmong(db: Db, userIds: string[], now = Date.now()): Promise<Set<string>> {
  const on = new Set<string>();
  for (const ids of chunks([...new Set(userIds)])) {
    const rows = await storeRead(
      () => db.select({ userId: accountPlans.userId, status: accountPlans.status, currentPeriodEnd: accountPlans.currentPeriodEnd }).from(accountPlans).where(inArray(accountPlans.userId, ids)),
      [],
    );
    for (const r of rows) if (planOn(r, now)) on.add(r.userId);
  }
  return on;
}

/** Which of these pages have Pro on now, read in chunks. Before migration 0008: none. */
async function proPagesAmong(db: Db, pageIds: string[], now = Date.now()): Promise<Set<string>> {
  const on = new Set<string>();
  for (const ids of chunks([...new Set(pageIds)])) {
    const rows = await storeRead(() => db.select({ pageId: proPlans.pageId, status: proPlans.status, currentPeriodEnd: proPlans.currentPeriodEnd }).from(proPlans).where(inArray(proPlans.pageId, ids)), []);
    for (const r of rows) if (planOn(r, now)) on.add(r.pageId);
  }
  return on;
}

/** The account's plan row, or "missing" before migration 0016. */
async function planOrMissing(db: Db, userId: string): Promise<AccountPlan | undefined | "missing"> {
  try {
    return await planOf(db, userId);
  } catch (e) {
    if (missingTable(e)) return "missing";
    throw e;
  }
}

/**
 * Stripe's checkout for Agency on the site's own account, billed for `clients` client pages (at least 1). The account's
 * Stripe customer if it has had Agency before (its invoices stay in one place), otherwise its email. Refused while
 * Agency is on, wherever the deployment doesn't sell it, and before migration 0016.
 */
async function agencyCheckout(env: BillingEnv, a: { userId: string; origin: string; clients: number }, now = Date.now()): Promise<{ url: string }> {
  const price = env.STRIPE_AGENCY_PRICE_ID;
  if (!price || !agencyOffer(env)) throw new ServiceError("not_ready", AGENCY_UNAVAILABLE);
  const db = getDb(env.DB);
  const plan = await planOrMissing(db, a.userId);
  if (plan === "missing") throw new ServiceError("not_ready", AGENCY_ALMOST_READY);
  if (planOn(plan, now)) throw new ServiceError("invalid_input", AGENCY_ALREADY_ON);
  let buyer: { customer: string } | { customer_email: string };
  if (plan) buyer = { customer: plan.customerId };
  else {
    const user = await db.select({ email: users.email }).from(users).where(eq(users.id, a.userId)).get();
    if (!user) throw new ServiceError("unauthorized");
    buyer = { customer_email: user.email };
  }
  const back = `${a.origin}${PLAN_SETTINGS}`;
  const quantity = Math.max(1, Math.floor(a.clients));
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    // Never payment_method_types: Stripe shows the payment methods turned on in its Dashboard (pay-later ones left out).
    excluded_payment_method_types: NO_PAY_LATER,
    branding_settings: siteBranding(a.origin),
    line_items: [{ price, quantity }],
    client_reference_id: a.userId,
    metadata: { account_id: a.userId },
    // The subscription says which account it's for, so every later event can find the plan.
    subscription_data: { metadata: { account_id: a.userId } },
    ...buyer,
    success_url: `${back}?agency=done`,
    cancel_url: `${back}?agency=cancel`,
  };
  const idempotencyKey = `stomp-agency-${a.userId}-${Math.floor(now / CHECKOUT_KEY_MS)}`;
  const session = await askStripe("making an Agency checkout", async () => {
    try {
      return await stripeFor(env).checkout.sessions.create(params, { idempotencyKey });
    } catch (e) {
      // This 10 minutes' key was used with other details (another client count, say): Stripe won't make a second one.
      if (e instanceof Stripe.errors.StripeIdempotencyError) throw new ServiceError("conflict", CHECKOUT_STARTED);
      throw e;
    }
  });
  if (!session.url) throw new ServiceError("not_ready", STRIPE_DOWN);
  return { url: session.url };
}

/** Stripe's Customer Portal for the account's Agency (Pro's configuration), back to Settings → Plan after. */
async function agencyPortal(env: BillingEnv, a: { userId: string; origin: string }): Promise<{ url: string }> {
  const configuration = env.STRIPE_PORTAL_CONFIGURATION_ID;
  if (!configuration) throw new ServiceError("not_ready", AGENCY_UNAVAILABLE);
  const plan = await storeRead(() => planOf(getDb(env.DB), a.userId), undefined);
  if (!plan) throw new ServiceError("invalid_input", NO_AGENCY_YET);
  const portal = await askStripe("opening Agency's billing portal", () =>
    stripeFor(env).billingPortal.sessions.create({ customer: plan.customerId, configuration, return_url: `${a.origin}${PLAN_SETTINGS}` }),
  );
  return { url: portal.url };
}

/** Whether migration 0016 has made account_plans. */
export async function agencyReady(db: Db): Promise<boolean> {
  try {
    await db.select({ userId: accountPlans.userId }).from(accountPlans).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

/** Whether an account plan holds this subscription (an event that doesn't say whose it is). False before 0016. */
export async function agencyHolds(db: Db, subscriptionId: string): Promise<boolean> {
  return !!(await storeRead(() => db.select({ userId: accountPlans.userId }).from(accountPlans).where(eq(accountPlans.subscriptionId, subscriptionId)).get(), undefined));
}

/** An account's Agency, as refuseSecond and retire tag and log it. */
const agencyHolder = (userId: string): Holder => ({ plan: "Agency", key: "account_id", id: userId });

/** The subscription's item on Agency's price, else its first: where its quantity (client pages) and period live. */
const agencyItem = (sub: Stripe.Subscription, price: string | undefined) => sub.items.data.find((i) => i.price.id === price) ?? sub.items.data[0];

/**
 * The plan a subscription makes for the account, as Stripe has it: its period (seconds, on its item in this API
 * version), and its quantity as the client pages billed. The cap raised by hand stays as it was.
 */
function accountPlanFrom(env: BillingEnv, userId: string, sub: Stripe.Subscription, current: AccountPlan | undefined): AccountPlan {
  const item = agencyItem(sub, env.STRIPE_AGENCY_PRICE_ID);
  const end = item?.current_period_end;
  const currentPeriodEnd = end ? end * 1000 : null;
  return {
    userId,
    plan: "agency",
    customerId: idOf(sub.customer)!,
    subscriptionId: sub.id,
    status: sub.status,
    currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancel_at_period_end || (sub.cancel_at !== null && currentPeriodEnd !== null && sub.cancel_at * 1000 <= currentPeriodEnd),
    billedClients: Math.max(1, item?.quantity ?? 1),
    maxClients: current?.maxClients ?? null,
  };
}

const row = (p: AccountPlan) => [p.customerId, p.subscriptionId, p.status, p.currentPeriodEnd, p.cancelAtPeriodEnd ? 1 : 0, p.billedClients];

/** Writes `next` only if the account's plan is still as it was read (`before`; none: only if there still isn't one). */
async function swap(d1: D1Database, before: AccountPlan | undefined, next: AccountPlan): Promise<boolean> {
  const res = before
    ? await d1
        .prepare(
          "UPDATE account_plans SET customer_id = ?, subscription_id = ?, status = ?, current_period_end = ?, cancel_at_period_end = ?, billed_clients = ? " +
            "WHERE user_id = ? AND customer_id = ? AND subscription_id IS ? AND status = ? AND current_period_end IS ? AND cancel_at_period_end = ? AND billed_clients = ?",
        )
        .bind(...row(next), next.userId, ...row(before))
        .run()
    : await d1
        .prepare(
          "INSERT INTO account_plans (user_id, plan, customer_id, subscription_id, status, current_period_end, cancel_at_period_end, billed_clients, max_clients) " +
            "VALUES (?, 'agency', ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (user_id) DO NOTHING",
        )
        .bind(next.userId, ...row(next))
        .run();
  return res.meta.changes === 1;
}

/** How the account's current plan stands at Stripe now. A plan without a subscription (given by hand) stands as stored. */
async function planAtStripe(env: BillingEnv, stripe: Stripe, plan: AccountPlan, now: number): Promise<{ on: boolean; ended: boolean }> {
  if (!plan.subscriptionId) return { on: planOn(plan, now), ended: !planOn(plan, now) };
  if (ENDED.has(plan.status)) return { on: false, ended: true };
  const theirs = await stripe.subscriptions.retrieve(plan.subscriptionId);
  return { on: planOn(accountPlanFrom(env, plan.userId, theirs, plan), now), ended: ENDED.has(theirs.status) };
}

/** The account a subscription is for: its metadata, else the checkout's client_reference_id, else the plan that holds it. */
async function accountFor(db: Db, sub: Stripe.Subscription, sessionRef: string | null): Promise<string | null> {
  const userId =
    sub.metadata?.account_id ||
    sessionRef ||
    (await db.select({ userId: accountPlans.userId }).from(accountPlans).where(eq(accountPlans.subscriptionId, sub.id)).get())?.userId;
  if (!userId) return null;
  return (await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) ? userId : null;
}

/**
 * Brings the account's plan in step with a subscription as Stripe has it now, by Pro's rules (index.ts, syncPlan):
 * read the plan, then the subscription, and write only if the plan hasn't changed since; an ended subscription never
 * makes a plan or replaces one; an incomplete one waits; a second live one while Agency is on is refused and refunded;
 * one that takes over from a past-due plan cancels the old subscription first. The bill's client count is the
 * subscription's quantity.
 */
export async function syncAccountPlan(env: BillingEnv, subscriptionId: string, sessionRef: string | null, now = Date.now()): Promise<void> {
  const db = getDb(env.DB);
  const stripe = stripeFor(env);
  const userId = await accountFor(db, await stripe.subscriptions.retrieve(subscriptionId), sessionRef);
  if (!userId) {
    console.warn("Agency: a subscription for no account on this site was skipped.");
    return;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await planOf(db, userId);
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    if (!current && ENDED.has(sub.status)) return;
    if (current && current.subscriptionId !== sub.id) {
      if (ENDED.has(sub.status)) return;
      const theirs = await planAtStripe(env, stripe, current, now);
      if (sub.status === "incomplete" && !theirs.ended) return;
      if (theirs.on) return refuseSecond(stripe, sub, agencyHolder(userId));
      if (!theirs.ended && current.subscriptionId) await retire(stripe, current.subscriptionId, agencyHolder(userId));
    }
    if (await swap(env.DB, current, accountPlanFrom(env, userId, sub, current))) return;
  }
  throw new ServiceError("not_ready", "The plan kept changing. Send the event again.");
}

/** The bill's client count, set at Stripe (billing/types.ts, setAgencyClients). */
async function setAgencyClients(env: BillingEnv, userId: string, count: number, now = Date.now()): Promise<"updated" | "unchanged" | "skipped"> {
  const db = getDb(env.DB);
  const plan = await storeRead(() => planOf(db, userId), undefined);
  if (!plan?.subscriptionId || !planOn(plan, now)) return "skipped";
  const quantity = Math.max(1, Math.floor(count));
  if (plan.billedClients === quantity) return "unchanged";
  const stripe = stripeFor(env);
  const subscriptionId = plan.subscriptionId;
  const sub = await askStripe("reading an Agency subscription", () => stripe.subscriptions.retrieve(subscriptionId));
  const item = sub.items.data.find((i) => i.price.id === env.STRIPE_AGENCY_PRICE_ID);
  if (!item) {
    console.warn(`Agency: account ${userId}'s subscription doesn't bill Agency's price, so its client count was left as it is.`);
    return "skipped";
  }
  // No idempotency key: the subscription was just read, and only a different quantity is sent, so a second run asks
  // nothing; a key per day and number would replay an earlier answer when the count goes 5, 3, then 5 again.
  if (item.quantity !== quantity) {
    await askStripe("setting an Agency client count", () => stripe.subscriptionItems.update(item.id, { quantity, proration_behavior: "create_prorations" }));
  }
  await db.update(accountPlans).set({ billedClients: quantity }).where(eq(accountPlans.userId, userId));
  return "updated";
}

/** Accounts billed for Agency now, by account id. Before migration 0016: none. */
async function liveAgencies(db: Db): Promise<{ userId: string; billedClients: number }[]> {
  const rows = await storeRead(
    () =>
      db
        .select({ userId: accountPlans.userId, billedClients: accountPlans.billedClients, subscriptionId: accountPlans.subscriptionId, status: accountPlans.status })
        .from(accountPlans)
        .where(inArray(accountPlans.status, ["active", "trialing"]))
        .orderBy(asc(accountPlans.userId)),
    [],
  );
  return rows.filter((r) => r.subscriptionId).map((r) => ({ userId: r.userId, billedClients: r.billedClients }));
}

/** Agency's part of platform billing (billing/types.ts). */
export function agencyBilling(env: BillingEnv): Pick<
  PlatformBilling,
  "agencyOffer" | "isAgency" | "agencyStatus" | "agenciesAmong" | "proPagesAmong" | "startAgencyCheckout" | "openAgencyPortal" | "setAgencyClients" | "liveAgencies"
> {
  return {
    agencyOffer: () => agencyOffer(env),
    isAgency: (userId, now) => agencyActive(getDb(env.DB), userId, now),
    agencyStatus: (userId, now) => agencyStatus(getDb(env.DB), userId, now),
    agenciesAmong: (userIds, now) => agenciesAmong(getDb(env.DB), userIds, now),
    proPagesAmong: (pageIds, now) => proPagesAmong(getDb(env.DB), pageIds, now),
    startAgencyCheckout: (a, now) => agencyCheckout(env, a, now),
    openAgencyPortal: (a) => agencyPortal(env, a),
    setAgencyClients: (userId, count, now) => setAgencyClients(env, userId, count, now),
    liveAgencies: () => liveAgencies(getDb(env.DB)),
  };
}
