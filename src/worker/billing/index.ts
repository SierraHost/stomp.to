/**
 * Platform billing's one door. Nothing outside src/worker/billing/ imports anything else in it
 * (test/payments/boundaries.test.ts checks), so the implementation can move out of this repository: then this file
 * keeps the types and picks whatever implementation is there.
 *
 * One thing core still does with billing's data itself: a page's handover (services/members.ts) reads its pro_plans
 * and domain_plans rows to refuse a handover while either is billing, and deletes an ended one in the same D1 batch
 * that changes the owner.
 * That delete has to land atomically with the new owner (the plan holds the old owner's customer, whose invoices and
 * card the portal would show), so it stays a statement in that batch rather than a call through PlatformBilling. Both
 * go by PRO_ENDED_STATUSES (types.ts), the statuses the implementation also treats as over.
 */
import { stripeBilling } from "./stripe";
import type { BillingEnv, PlatformBilling } from "./types";

export * from "./types";

/** Pro's billing: Stripe Billing on the site's own account. */
export function platformBilling(env: BillingEnv): PlatformBilling {
  return stripeBilling(env);
}
