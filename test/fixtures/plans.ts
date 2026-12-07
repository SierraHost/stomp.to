/**
 * Plans as billing leaves them, written straight to the database: an account's Agency (account_plans), a page's Pro
 * (pro_plans), each on by default for a month ahead, and a page's domain plan (domain_plans), a year ahead. Tests that go
 * through Stripe use test/fixtures/stripe.ts instead.
 */
import { env } from "cloudflare:test";

const MONTH = 30 * 86_400_000;

/** An Agency plan for the account: active a month ahead and billed for 1 client page unless said otherwise. */
export async function giveAgency(
  userId: string,
  o: { status?: string; periodEnd?: number; billedClients?: number; maxClients?: number; subscriptionId?: string | null; customerId?: string } = {},
): Promise<void> {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO account_plans (user_id, plan, customer_id, subscription_id, status, current_period_end, cancel_at_period_end, billed_clients, max_clients) VALUES (?, 'agency', ?, ?, ?, ?, 0, ?, ?)",
  )
    .bind(userId, o.customerId ?? `cus_agency_${userId}`, o.subscriptionId === undefined ? `sub_agency_${userId}` : o.subscriptionId, o.status ?? "active", o.periodEnd ?? Date.now() + MONTH, o.billedClients ?? 1, o.maxClients ?? null)
    .run();
}

/** A Pro plan for the page: active a month ahead. */
export async function givePro(pageId: string, o: { status?: string; periodEnd?: number } = {}): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, ?, ?, ?, ?)")
    .bind(pageId, `cus_pro_${pageId}`, `sub_pro_${pageId}`, o.status ?? "active", o.periodEnd ?? Date.now() + MONTH)
    .run();
}

/** A domain plan for the page: active a year ahead unless said otherwise. */
export async function giveDomainPlan(pageId: string, o: { status?: string; periodEnd?: number; subscriptionId?: string | null } = {}): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO domain_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, ?, ?, ?, ?)")
    .bind(pageId, `cus_domain_${pageId}`, o.subscriptionId === undefined ? `sub_domain_${pageId}` : o.subscriptionId, o.status ?? "active", o.periodEnd ?? Date.now() + 365 * 86_400_000)
    .run();
}
