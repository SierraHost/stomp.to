/**
 * Platform billing: what the rest of the app needs from the site's own Pro plan (a monthly price for one page, and that
 * page's sales carry no fee), where the deployment sells one. Core code asks through PlatformBilling only
 * (billing/index.ts); how Pro is sold and kept in step is the implementation's business (billing/stripe/ today).
 */
import type { Env } from "../env";

/** What platform billing may read from env: the database (its plans), Pro's price, and Stripe's keys for Pro. */
export type BillingEnv = Pick<
  Env,
  "DB" | "STRIPE_SECRET_KEY" | "DEV_MODE" | "STRIPE_PRO_PRICE_ID" | "STRIPE_PORTAL_CONFIGURATION_ID" | "STRIPE_PLATFORM_WEBHOOK_SECRET" | "PRO_MONTHLY_USD"
>;

/** Pro as the deployment sells it: what it costs a month, in US dollars. */
export type ProOffer = { monthlyUsd: number };

/** What owners and admins see of Pro (GET /api/page/store). Times in milliseconds. */
export type ProStatus = { active: boolean; status: string | null; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean };

export const NO_PRO: ProStatus = { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false };

/**
 * The plan statuses (pro_plans.status, the subscription's status as the billing provider words it: Stripe's) that mean
 * the subscription is over: nothing more is billed, and it never takes a plan's place again. Core reads them too:
 * services/members.ts lets an ended plan through a handover and drops it with the takeover.
 */
export const PRO_ENDED_STATUSES: readonly string[] = ["canceled", "incomplete_expired"];

/**
 * How long Pro stays on past its paid period while its plan still says it's paid: news of a renewal may be late.
 * A site's pricing page and terms may quote it.
 */
export const PRO_GRACE_MS = 3 * 86_400_000;

export interface PlatformBilling {
  /** Pro as this deployment sells it, or null when it's set up to sell none (services/fees.ts offers it only with a fee). */
  offer(): ProOffer | null;
  /** Whether the page has Pro on now (no fee on its sales). False before the store's tables exist. */
  isPro(pageId: string, now?: number): Promise<boolean>;
  /** The page's Pro, for its owners and admins. */
  status(pageId: string, now?: number): Promise<ProStatus>;
  /** A hosted checkout to buy Pro for the page (the caller checked it's an owner or admin). Refused while Pro is on. */
  startCheckout(a: { pageId: string; userId: string; origin: string }, now?: number): Promise<{ url: string }>;
  /** The billing portal for the page's Pro (card, invoices, cancelling), coming back to selling settings. */
  openPortal(a: { pageId: string; origin: string }): Promise<{ url: string }>;
  /**
   * A webhook from the billing provider: verified, then the page's plan brought in step. Throws ServiceError
   * ("invalid_input") for a request it didn't sign, ("not_ready") when sending it again can help.
   */
  handleWebhook(request: Request): Promise<void>;
}
