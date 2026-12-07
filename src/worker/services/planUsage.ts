import { getDb } from "../db/client";
import type { Env } from "../env";
import { countedConnections } from "./connections";
import { countContactsSince } from "./contacts";
import { helpersCounted, listPeople } from "./members";
import { callBucket, pageDeliveryKey, pageLimits, type Plan, raisedBy } from "./plans";
import { usageToday } from "./usage";
import { endpointCount } from "./webhooks";

export type UsageKey = "helpers" | "connections" | "contacts" | "apiCallsPerDay" | "webhookEndpoints" | "webhookDeliveriesPerDay";
export type UsageRow = { key: UsageKey; label: string; used: number; limit: number; raisedBy: string };
/** GET /api/page/usage. */
export type PageUsage = { plan: Plan; rows: UsageRow[] };

const LABELS: Record<UsageKey, string> = {
  helpers: "People besides the owner",
  connections: "Places subscribers go",
  contacts: "Contacts kept",
  apiCallsPerDay: "API and AI-app calls today",
  webhookEndpoints: "Webhook endpoints",
  webhookDeliveriesPerDay: "Webhook deliveries today",
};

/**
 * What a page uses of its plan's limits, for Settings → Usage: its people (counted as invites are), connections and
 * contacts, today's API and AI-app calls as `userId`'s keys and apps would be charged for them on this page (the page's
 * own count with Pro, else the person's), its webhook endpoints and today's webhook deliveries. Kept apart from plans.ts,
 * which the services counted here import.
 */
export async function pageUsage(env: Env, pageId: string, userId: string): Promise<PageUsage> {
  const db = getDb(env.DB);
  const [{ plan, limits }, { people, invites, handover }, connections, contacts, bucket, endpoints, deliveries] = await Promise.all([
    pageLimits(env, pageId),
    listPeople(db, pageId),
    countedConnections(env, pageId),
    countContactsSince(db, pageId, 0),
    callBucket(env, { userId, pageId }),
    endpointCount(env, pageId),
    usageToday(db, pageDeliveryKey(pageId)),
  ]);
  const used: Record<UsageKey, number> = {
    // People whose account has Agency don't count (members.ts).
    helpers: await helpersCounted(env, people, [...invites, ...(handover ? [handover] : [])]),
    connections,
    contacts,
    apiCallsPerDay: await usageToday(db, bucket.key),
    webhookEndpoints: endpoints,
    webhookDeliveriesPerDay: deliveries,
  };
  const keys: UsageKey[] = ["helpers", "connections", "contacts", "apiCallsPerDay", "webhookEndpoints", "webhookDeliveriesPerDay"];
  // On a free page, API and AI-app calls count per person across their pages, so each viewer sees their own; an
  // agency's people see their agency's pool. Its number is the count's own.
  const label = (key: UsageKey) =>
    key !== "apiCallsPerDay" ? LABELS[key] : bucket.scope === "account" ? "Your API and AI-app calls today, on all your pages" : bucket.scope === "agency" ? "Your agency's API and AI-app calls today, shared" : LABELS[key];
  const limit = (key: UsageKey) => (key === "apiCallsPerDay" ? bucket.limit : limits[key]);
  return { plan, rows: keys.map((key) => ({ key, label: label(key), used: used[key], limit: limit(key), raisedBy: bucket.scope === "agency" && key === "apiCallsPerDay" ? "" : raisedBy(env, plan, key) })) };
}
