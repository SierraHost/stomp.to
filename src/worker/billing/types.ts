/**
 * Platform billing: what the rest of the app needs from the site's own plans (Pro, a monthly price for one page whose
 * sales carry no fee; Agency, for an account and its client pages; the domain plan, a yearly price for one page's custom
 * domain), where the deployment sells them. Core code asks through PlatformBilling only
 * (billing/index.ts); how Pro is sold and kept in step is the implementation's business (billing/stripe/ today).
 */
import type { Env } from "../env";

/** What platform billing may read from env: the database (its plans), Pro's and Agency's prices, and Stripe's keys. */
export type BillingEnv = Pick<
  Env,
  | "DB"
  | "STRIPE_SECRET_KEY"
  | "DEV_MODE"
  | "STRIPE_PRO_PRICE_ID"
  | "STRIPE_PORTAL_CONFIGURATION_ID"
  | "STRIPE_PLATFORM_WEBHOOK_SECRET"
  | "PRO_MONTHLY_USD"
  | "STRIPE_AGENCY_PRICE_ID"
  | "AGENCY_MONTHLY_USD"
  | "AGENCY_INCLUDED_CLIENTS"
  | "AGENCY_EXTRA_CLIENT_USD"
  | "AGENCY_MAX_CLIENTS"
  | "STRIPE_DOMAIN_PRICE_ID"
  | "DOMAIN_YEARLY_USD"
>;

/** Pro as the deployment sells it: what it costs a month, in US dollars. */
export type ProOffer = { monthlyUsd: number };

/** What owners and admins see of Pro (GET /api/page/store). Times in milliseconds. */
export type ProStatus = { active: boolean; status: string | null; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean };

export const NO_PRO: ProStatus = { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false };

/**
 * The editor's settings screens a Pro checkout may send the buyer back to: Settings → Selling, or Settings → Custom
 * domain, which sells Pro too. Only a name from this list, never an address, so no checkout can send anyone elsewhere.
 */
export const PRO_RETURN_SCREENS = ["selling", "domain"] as const;
export type ProReturnScreen = (typeof PRO_RETURN_SCREENS)[number];

/**
 * Agency as the deployment sells it, for one account and the client pages it runs: monthlyUsd a month with up to
 * includedClients client pages, extraClientUsd a month for each one after, up to maxClients without asking. Dollars
 * may have cents.
 */
export type AgencyOffer = { monthlyUsd: number; includedClients: number; extraClientUsd: number; maxClients: number };

/**
 * An account's Agency, for the account itself. billedClients: client pages on the bill now (the subscription's
 * quantity). maxClients: this account's own cap when it was raised by hand, else null (the offer's).
 */
export type AgencyStatus = {
  active: boolean;
  status: string | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  billedClients: number;
  maxClients: number | null;
};

export const NO_AGENCY: AgencyStatus = { active: false, status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, billedClients: 0, maxClients: null };

/**
 * The domain plan as the deployment sells it: what it costs a year, in US dollars (cents allowed), for a custom domain
 * on one page that has neither Pro nor Agency.
 */
export type DomainOffer = { yearlyUsd: number };

/** What buying a domain plan answers before migration 0018 has made its table. */
export const DOMAIN_PLAN_ALMOST_READY = "Domain plans are almost ready. Try again in a little while.";

/** What a write to Agency's tables answers before migration 0016 has made them. */
export const AGENCY_ALMOST_READY = "Agency is almost ready. Try again in a little while.";

/**
 * What Agency costs a month with `clients` client pages (at least 1): the monthly price for up to the included number,
 * plus the price of each one after. Worked out in cents, so "0.75" a client adds up exactly.
 */
export function agencyMonthlyUsd(offer: AgencyOffer, clients: number): number {
  const extra = Math.max(0, Math.max(1, clients) - offer.includedClients);
  return (Math.round(offer.monthlyUsd * 100) + extra * Math.round(offer.extraClientUsd * 100)) / 100;
}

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
  /**
   * A hosted checkout to buy Pro for the page (the caller checked it's an owner or admin), coming back to `back`
   * (Settings → Selling unless said). Refused while Pro is on.
   */
  startCheckout(a: { pageId: string; userId: string; origin: string; back?: ProReturnScreen }, now?: number): Promise<{ url: string }>;
  /** The billing portal for the page's Pro (card, invoices, cancelling), coming back to selling settings. */
  openPortal(a: { pageId: string; origin: string }): Promise<{ url: string }>;
  /**
   * A webhook from the billing provider: verified, then the page's plan brought in step. Throws ServiceError
   * ("invalid_input") for a request it didn't sign, ("not_ready") when sending it again can help.
   */
  handleWebhook(request: Request): Promise<void>;

  /** Agency as this deployment sells it, or null when it sells none. */
  agencyOffer(): AgencyOffer | null;
  /** Whether the account has Agency on now (Pro's rule: paid period, 3 days' grace). False before migration 0016. */
  isAgency(userId: string, now?: number): Promise<boolean>;
  /** The account's Agency, for the account itself. NO_AGENCY without one, or before migration 0016. */
  agencyStatus(userId: string, now?: number): Promise<AgencyStatus>;
  /** Which of these accounts have Agency on now. Any number of ids (read in chunks). */
  agenciesAmong(userIds: string[], now?: number): Promise<Set<string>>;
  /** Which of these pages have Pro on now. Any number of ids (read in chunks). */
  proPagesAmong(pageIds: string[], now?: number): Promise<Set<string>>;
  /**
   * A hosted checkout to buy Agency for the account, billed for `clients` client pages (at least 1). Refused while
   * Agency is on, where it isn't sold (not_ready), and before migration 0016 (not_ready).
   */
  startAgencyCheckout(a: { userId: string; origin: string; clients: number }, now?: number): Promise<{ url: string }>;
  /** The billing portal for the account's Agency (card, invoices, cancelling), coming back to Settings → Plan. */
  openAgencyPortal(a: { userId: string; origin: string }): Promise<{ url: string }>;
  /**
   * Bills the account for `count` client pages (at least 1) from now on, prorated by the provider, and remembers it.
   * "unchanged" when the bill already says so (nothing asked of the provider); "skipped" when there's no live plan
   * with a subscription, or its subscription doesn't bill Agency's price (a deal made by hand). Throws
   * ServiceError("not_ready") when the provider doesn't answer.
   */
  setAgencyClients(userId: string, count: number, now?: number): Promise<"updated" | "unchanged" | "skipped">;
  /** Accounts whose Agency is billed now (a subscription, active or trialing), by account id, with their billed count. */
  liveAgencies(): Promise<{ userId: string; billedClients: number }[]>;

  /** The domain plan as this deployment sells it, or null when it sells none. */
  domainOffer(): DomainOffer | null;
  /** Whether the page has a domain plan on now (Pro's rule: paid period, 3 days' grace). False before migration 0018. */
  hasDomainPlan(pageId: string, now?: number): Promise<boolean>;
  /** Which of these pages have a domain plan on now. Any number of ids (read in chunks). */
  domainPlansAmong(pageIds: string[], now?: number): Promise<Set<string>>;
  /** The page's domain plan, for its owners and admins (Pro's shape). NO_PRO without one, or before migration 0018. */
  domainStatus(pageId: string, now?: number): Promise<ProStatus>;
  /**
   * A hosted checkout to buy a domain plan for the page (the caller checked it's an owner or admin, and that the page
   * isn't covered otherwise). Refused while the plan is on, where it isn't sold, and before migration 0018 (not_ready).
   */
  startDomainCheckout(a: { pageId: string; userId: string; origin: string }, now?: number): Promise<{ url: string }>;
  /** The billing portal for the page's domain plan (card, invoices, cancelling), coming back to Settings → Custom domain. */
  openDomainPortal(a: { pageId: string; origin: string }): Promise<{ url: string }>;
}
