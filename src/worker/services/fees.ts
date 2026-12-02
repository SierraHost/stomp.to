import { platformBilling } from "../billing";
import type { Env } from "../env";

/**
 * What selling costs on this deployment, from its config: the site's fee on each sale (PLATFORM_FEE_PERCENT, none
 * unless it's set) and Pro, which takes the fee away for a monthly price, only where the deployment sells it (billing's
 * offer). checkout.ts charges this; the editor (GET /api/page/store), llms.txt and the getting-started emails say it.
 */
export type SellingTerms = {
  /** Percent of what the buyer pays for (the product after discounts, plus an order bump); 0 for no fee. */
  feePercent: number;
  /** Pro, when the deployment sells it: no fee on a page's sales for this much a month. Never without a fee. */
  pro: { monthlyUsd: number } | null;
};

/** The fee in percent: PLATFORM_FEE_PERCENT ("4", "2.5"), or 0 when it's unset, 0, or not a percent below 100. */
export function platformFeePercent(env: Pick<Env, "PLATFORM_FEE_PERCENT">): number {
  const raw = env.PLATFORM_FEE_PERCENT?.trim();
  if (!raw) return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n < 100) return n;
  console.error(`PLATFORM_FEE_PERCENT "${raw}" isn't a percent from 0 to 99; selling has no fee until it is.`);
  return 0;
}

export function sellingTerms(env: Env): SellingTerms {
  const feePercent = platformFeePercent(env);
  return { feePercent, pro: feePercent > 0 ? platformBilling(env).offer() : null };
}

/** The fee as a clause: "stomp.to keeps 4% of a sale, or nothing with Pro at $15 a month" (`sale`: "a sale", "each sale"). */
export function feeClause(t: SellingTerms, sale = "a sale"): string {
  if (t.feePercent <= 0) return `stomp.to keeps nothing from ${sale}`;
  return `stomp.to keeps ${t.feePercent}% of ${sale}${t.pro ? `, or nothing with Pro at $${t.pro.monthlyUsd} a month` : ""}`;
}
