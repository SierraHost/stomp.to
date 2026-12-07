import { agencyMonthlyUsd, type AgencyOffer, type AgencyStatus, platformBilling } from "../billing";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { sellingTerms } from "./fees";
import { contactEmail } from "./mail";
import { clientPagesOf } from "./members";
import { agencyCap, agencyPoolKey, agencyPoolLimit, limitsFor } from "./plans";
import { listStaff, staffAccountsOf, staffLimit } from "./staff";
import { usageToday } from "./usage";

/** GET /api/account/plan: an account's own plan, for Settings → Plan. Prices from config, never from code. */
export type AccountPlanView = {
  offer: AgencyOffer | null;
  agency: AgencyStatus;
  /** Client pages: the ones the account owns or helps run. cap: how many it may have, while Agency is on. */
  clients: { count: number; cap: number | null };
  /** What Agency costs a month for that many client pages, where it's sold. */
  priceUsd: number | null;
  /** When Stripe bills next, while Agency is on and not ending. */
  nextBillAt: number | null;
  /** Today's use of the account's shared pools, while Agency is on. */
  pools: { api: { used: number; limit: number }; hooks: { used: number; limit: number } } | null;
  staff: { used: number; limit: number };
  feePercent: number;
  proMonthlyUsd: number | null;
  contact: string | null;
};

export async function accountPlan(env: Env, userId: string): Promise<AccountPlanView> {
  const db = getDb(env.DB);
  const billing = platformBilling(env);
  const offer = billing.agencyOffer();
  const [agency, clients, cap, staff, limit] = await Promise.all([billing.agencyStatus(userId), clientPagesOf(db, userId), agencyCap(env, userId), listStaff(db, userId), staffLimit(env, userId)]);
  const count = clients.length;
  const terms = sellingTerms(env);
  let pools: AccountPlanView["pools"] = null;
  if (agency.active) {
    const [api, hooks] = await Promise.all([usageToday(db, agencyPoolKey("apiCallsPerDay", userId)), usageToday(db, agencyPoolKey("webhookDeliveriesPerDay", userId))]);
    pools = {
      api: { used: api, limit: agencyPoolLimit(env, "apiCallsPerDay", agency.billedClients) },
      hooks: { used: hooks, limit: agencyPoolLimit(env, "webhookDeliveriesPerDay", agency.billedClients) },
    };
  }
  return {
    offer,
    agency,
    clients: { count, cap },
    priceUsd: offer ? agencyMonthlyUsd(offer, count) : null,
    nextBillAt: agency.active && !agency.cancelAtPeriodEnd ? agency.currentPeriodEnd : null,
    pools,
    staff: { used: staff.staff.length + staff.invites.length, limit },
    feePercent: terms.feePercent,
    proMonthlyUsd: terms.pro?.monthlyUsd ?? null,
    contact: contactEmail(env),
  };
}

/** /api/me's `account`: what the editor needs to show Plan, Staff and the new-page form. */
export type AccountSummary = {
  agencyOffered: boolean;
  agency: boolean;
  staffLimit: number;
  /** Staff and pending staff invites the account has now. */
  staffCount: number;
  /** The accounts this person is staff for. */
  staffFor: { accountId: string; email: string }[];
  /** How many pages the account may own: the free plan's, or Agency's client cap. */
  pagesOwnedLimit: number | null;
};

export async function accountSummary(env: Env, userId: string): Promise<AccountSummary> {
  const db = getDb(env.DB);
  const billing = platformBilling(env);
  const [agency, limit, staff, staffFor, cap] = await Promise.all([billing.isAgency(userId), staffLimit(env, userId), listStaff(db, userId), staffAccountsOf(db, userId), agencyCap(env, userId)]);
  return {
    agencyOffered: !!billing.agencyOffer(),
    agency,
    staffLimit: limit,
    staffCount: staff.staff.length + staff.invites.length,
    staffFor: staffFor.map((a) => ({ accountId: a.accountId, email: a.email })),
    pagesOwnedLimit: cap ?? limitsFor(env, "free").pagesOwned,
  };
}
