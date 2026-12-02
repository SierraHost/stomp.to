import { stripeAccounts } from "../db/schema";
import type { Db } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";

/** A test's override of the switch: on, off, or null to follow STORE_ENABLED as production does. */
let storeForTests: boolean | null = null;
let storeOnFromEnv = false;

/**
 * Tests turn the store on (true) or off (false) whatever STORE_ENABLED says; null gives the switch back to
 * STORE_ENABLED. Production and dev only ever use STORE_ENABLED.
 */
export function setStoreEnabledForTests(on: boolean | null) {
  storeForTests = on;
}

/** Whether selling routes, editor screens and AI tools exist. Only "1" turns the store on. */
export function storeEnabled(env: Pick<Env, "STORE_ENABLED">): boolean {
  return storeForTests ?? env.STORE_ENABLED === "1";
}

/** Called on every request and cron run (like setMediaBase), so code without env, such as page views, can read the switch. */
export function setStoreSwitch(env: Pick<Env, "STORE_ENABLED">) {
  storeOnFromEnv = env.STORE_ENABLED === "1";
}

/** The store switch for code without env: products show in the editor, and can be ready to sell, only while it's on. */
export const storeOn = () => storeForTests ?? storeOnFromEnv;

/**
 * How long an open checkout holds its product's quantity: as long as its checkout at the payment provider lives
 * (Stripe wants a Checkout Session's expires_at at least 30 minutes after it gets the request), so checkouts get 31 (a
 * minute for the trip there) and the hold lasts as long. After that an open order counts for nothing (sold counts,
 * quantity), but it still keeps its product from being deleted outright (services/products.ts keptFor).
 */
export const CHECKOUT_HOLD_MS = 31 * 60_000;

/**
 * Orders whose unit is sold: paid, and a sale under dispute or lost to one (the buyer may still have the product).
 * Only a refund, a failed payment or a checkout that ran out puts a unit back on sale.
 */
export const SOLD_STATUSES = ["paid", "disputed", "lost"] as const;

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

/** The store works once migration 0008 has run. Before that it answers "almost ready" and pages carry on as before. */
export async function storeReady(db: Db): Promise<boolean> {
  try {
    await db.select({ pageId: stripeAccounts.pageId }).from(stripeAccounts).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

export const STORE_ALMOST_READY = "Selling is almost ready. Try again in a little while.";

/** Sales and store settings need migration 0008: before it, they answer "almost ready" (503). */
export async function requireStoreReady(db: Db) {
  if (!(await storeReady(db))) throw new ServiceError("not_ready", STORE_ALMOST_READY);
}

/** Reads the store's tables; before migration 0008 it answers `empty` (nothing sold, no Stripe account, no orders). */
export async function storeRead<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}
