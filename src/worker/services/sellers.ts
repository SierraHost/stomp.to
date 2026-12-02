/**
 * A page's own seller account at the payment provider (Stripe Connect today: payments/stripe/ has its account
 * settings). The owner connects it from Settings → Selling: stomp.to makes one account per page (US, in dollars) and
 * sends the owner to the provider's own onboarding pages, which return to the editor. Owners and admins see the
 * status; only the owner connects or disconnects (the routes check).
 *
 * The status (can sell, details submitted) is read from the provider when someone looks at it, at most once a minute
 * per page; starting onboarding marks it stale, so the first look after the seller comes back always asks. The
 * provider's own news of account changes isn't listened for: a change made while nobody has the editor open shows up
 * the next time the status is read.
 */
import { and, eq } from "drizzle-orm";
import { type Db, getDb } from "../db/client";
import { pages, stripeAccounts, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { logged, PaymentError, paymentsFor, type PaymentsEnv, type SellerPayments } from "../payments";
import { countUsage, usageToday } from "./usage";

export type SellerStatus = { connected: boolean; canSell: boolean; detailsSubmitted: boolean; dashboardUrl?: string };

export const NOT_CONNECTED: SellerStatus = { connected: false, canSell: false, detailsSubmitted: false };

const REFRESH_MS = 60_000;

/** Where the provider's onboarding sends the seller back to; refresh_url is used when the link has expired. */
const SELLING_SETTINGS = "/edit/settings/selling";

type SellerEnv = Pick<Env, "DB"> & PaymentsEnv;

const disconnectsKey = (pageId: string) => `stripe-disconnects:${pageId}`;

/**
 * The provider's idempotency key for making a page's account. Two taps on Connect at once send the same key, so the
 * provider makes one account and answers both with it. The key counts the page's disconnects today, so connecting
 * again after a disconnect always makes a new account, and it changes every minute, so an attempt that failed (the
 * provider keeps its answer for the key) can be tried again. Left over: taps either side of a minute's end make two
 * accounts (the second is logged as unused).
 */
export async function accountCreateKey(db: Db, pageId: string, now = Date.now()): Promise<string> {
  return `stomp-account-${pageId}-${Math.floor(now / 60_000)}-${await usageToday(db, disconnectsKey(pageId))}`;
}

/** Runs a call to the provider; anything it says goes to the log, and the seller gets a plain sentence instead. */
async function askProvider<T>(payments: SellerPayments, what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    console.error(`${payments.name}: ${what} failed: ${logged(e)}`);
    throw new ServiceError("not_ready", "Stripe isn't answering right now. Try again in a minute.");
  }
}

/** The status as the editor shows it; the provider's dashboard is asked for only once the seller can use it. */
const view = (row: { canSell: boolean; detailsSubmitted: boolean }, dashboardUrl: () => string): SellerStatus => ({
  connected: true,
  canSell: row.canSell,
  detailsSubmitted: row.detailsSubmitted,
  // Sellers get into their dashboard with the login they make during onboarding.
  ...(row.detailsSubmitted ? { dashboardUrl: dashboardUrl() } : {}),
});

const accountRow = (db: Db, pageId: string) => db.select().from(stripeAccounts).where(eq(stripeAccounts.pageId, pageId)).get();

/** The page's seller status, asking the provider if the stored one is more than a minute old. If that fails, the stored one. */
export async function sellerStatus(env: SellerEnv, pageId: string): Promise<SellerStatus> {
  const db = getDb(env.DB);
  const row = await accountRow(db, pageId);
  if (!row) return NOT_CONNECTED;
  const dashboard = () => paymentsFor(env).dashboardUrl;
  if (Date.now() - row.updatedAt < REFRESH_MS) return view(row, dashboard);
  const payments = paymentsFor(env);
  let fresh: { canSell: boolean; detailsSubmitted: boolean };
  try {
    const { canSell, detailsSubmitted } = await askProvider(payments, "reading an account", () => payments.readAccount(row.accountId));
    fresh = { canSell, detailsSubmitted };
  } catch (e) {
    // The provider errored (already logged) or has no key yet: show what was last known.
    if (e instanceof ServiceError) return view(row, dashboard);
    throw e;
  }
  // Only the account that was read: the owner may have disconnected or reconnected meanwhile.
  await db
    .update(stripeAccounts)
    .set({ ...fresh, updatedAt: Date.now() })
    .where(and(eq(stripeAccounts.pageId, pageId), eq(stripeAccounts.accountId, row.accountId)));
  return view(fresh, () => payments.dashboardUrl);
}

/**
 * A link to the provider's onboarding for the page's account, making the account first if the page has none. The
 * caller must be the page's owner. Coming back later (or after the link expires) reuses the account with a new link.
 */
export async function onboardingLink(env: SellerEnv, pageId: string, ownerId: string, origin: string): Promise<{ url: string }> {
  const db = getDb(env.DB);
  const payments = paymentsFor(env);
  let row = await accountRow(db, pageId);
  if (!row) {
    const page = await db.select({ handle: pages.handle, displayName: pages.displayName }).from(pages).where(eq(pages.id, pageId)).get();
    const owner = await db.select({ email: users.email }).from(users).where(eq(users.id, ownerId)).get();
    if (!page || !owner) throw new ServiceError("no_page");
    const idempotencyKey = await accountCreateKey(db, pageId);
    const account = await askProvider(payments, "creating an account", () =>
      payments.createAccount({ email: owner.email, name: page.displayName || page.handle, pageId, country: "US", currency: "usd" }, idempotencyKey),
    );
    // updatedAt 0: the first look after onboarding asks the provider.
    await db
      .insert(stripeAccounts)
      .values({ pageId, accountId: account.id, canSell: account.canSell, detailsSubmitted: account.detailsSubmitted, updatedAt: 0 })
      .onConflictDoNothing();
    row = (await accountRow(db, pageId))!;
    if (row.accountId !== account.id) console.warn(`${payments.name}: two accounts made at once for page ${pageId}; ${account.id} isn't used.`);
  } else {
    await db.update(stripeAccounts).set({ updatedAt: 0 }).where(eq(stripeAccounts.pageId, pageId));
  }
  const accountId = row.accountId;
  const url = await askProvider(payments, "making an onboarding link", () =>
    payments.onboardingUrl(accountId, { returnUrl: `${origin}${SELLING_SETTINGS}?stripe=return`, refreshUrl: `${origin}${SELLING_SETTINGS}?stripe=refresh` }),
  );
  return { url };
}

/**
 * Unlinks the page from its seller account. The account stays at the provider (the seller keeps it, with its payouts
 * and history), and past orders keep their own copy of the account id for refunds and disputes.
 */
export async function disconnectSeller(db: Db, pageId: string): Promise<SellerStatus> {
  // Counted with the delete, so the next Connect asks the provider for a new account rather than the one just unlinked.
  await db.batch([db.delete(stripeAccounts).where(eq(stripeAccounts.pageId, pageId)), countUsage(db, disconnectsKey(pageId))]);
  return NOT_CONNECTED;
}
