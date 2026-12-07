import { asc, eq, inArray } from "drizzle-orm";
import { platformBilling } from "../billing";
import { getDb } from "../db/client";
import { agencyStaff, pageMembers, pages } from "../db/schema";
import type { Env } from "../env";
import { sellingTerms } from "./fees";
import { contactEmail } from "./mail";
import { storeEnabled } from "./store";
import { minuteWindow, takeUsageCount, usageToday } from "./usage";

/**
 * Plans as limits: every feature works on every plan, and a paid plan only raises how much of it a page gets. The
 * numbers come from PLAN_LIMITS (env.ts), so each deployment sets its own; with nothing set they're the built-in
 * defaults below, which are what the software allowed before plans had limits, the same on free and Pro.
 *
 * Pro is one page's plan. Agency is one account's: its client pages (the pages it owns or helps run) get Agency's
 * per-page limits, and its staff and its people share its daily pools (apiCallsPerDay and webhookDeliveriesPerDay are
 * given per billed client page for Agency).
 */
export type Plan = "free" | "pro" | "agency";
export const PLANS: readonly Plan[] = ["free", "pro", "agency"];

export type Limits = {
  /** Pages one account can own (per account). For an Agency account, its client cap counts these and pagesManaged. */
  pagesOwned: number;
  /** Pages one account can help run (admin or editor) without owning them (per account). */
  pagesManaged: number;
  /** People who help run a page besides its owner, pending invites included (per page). */
  helpers: number;
  /** Newsletter and CRM connections (per page). */
  connections: number;
  /** Contacts a page keeps (per page). */
  contacts: number;
  /** API and AI-app (owner MCP) calls a day, shared: a Pro page's own, or a person's across every page that isn't Pro. */
  apiCallsPerDay: number;
  /** REST API calls a minute, per API key or OAuth app (AI apps over MCP aren't counted by the minute). */
  apiCallsPerMinute: number;
  /** Webhook endpoints (per page). */
  webhookEndpoints: number;
  /** Webhook deliveries a day, retries and tests included (per page). Past it, deliveries wait for midnight UTC. */
  webhookDeliveriesPerDay: number;
  /** Agency staff: people with the account's role on every client page (per account). */
  staff: number;
};
const LIMIT_KEYS = [
  "pagesOwned",
  "pagesManaged",
  "helpers",
  "connections",
  "contacts",
  "apiCallsPerDay",
  "apiCallsPerMinute",
  "webhookEndpoints",
  "webhookDeliveriesPerDay",
  "staff",
] as const satisfies readonly (keyof Limits)[];

const BUILT_IN: Limits = Object.freeze({
  pagesOwned: 25,
  // No limit in practice, as before plans: a person can help run any number of pages.
  pagesManaged: 1000,
  helpers: 9,
  connections: 5,
  contacts: 10_000,
  apiCallsPerDay: 2_000,
  apiCallsPerMinute: 60,
  webhookEndpoints: 5,
  webhookDeliveriesPerDay: 500,
  staff: 0,
});

/**
 * Agency with nothing set: the spec's numbers. A copy that sets nothing sells no Agency (no price), so they change
 * nothing there. apiCallsPerDay and webhookDeliveriesPerDay are per billed client page, shared by the account.
 */
const AGENCY_BUILT_IN: Limits = Object.freeze({
  pagesOwned: 25,
  pagesManaged: 1000,
  helpers: 25,
  connections: 25,
  contacts: 100_000,
  apiCallsPerDay: 25_000,
  apiCallsPerMinute: 1_200,
  webhookEndpoints: 50,
  webhookDeliveriesPerDay: 10_000,
  staff: 10,
});

/**
 * Every plan's limits with PLAN_LIMITS unset: the same on free and Pro, so a copy that sets nothing changes nothing,
 * and Agency's own.
 */
export const DEFAULT_LIMITS: Readonly<Record<Plan, Limits>> = Object.freeze({ free: BUILT_IN, pro: BUILT_IN, agency: AGENCY_BUILT_IN });

/** PLAN_LIMITS as read, by its text: each distinct value is read (and any problem logged) once per isolate. */
const read = new Map<string, Readonly<Record<Plan, Limits>>>();

/** A plan's limits: PLAN_LIMITS's numbers for it, and the built-in default for any it leaves out or gets wrong. */
export function limitsFor(env: Pick<Env, "PLAN_LIMITS">, plan: Plan): Limits {
  // Wrangler also takes a var as a JSON object, unquoted: read that the same as its text.
  const value: unknown = env.PLAN_LIMITS;
  const raw = (typeof value === "string" ? value : value && typeof value === "object" ? JSON.stringify(value) : "").trim();
  if (!raw) return DEFAULT_LIMITS[plan];
  let all = read.get(raw);
  if (!all) read.set(raw, (all = parseLimits(raw)));
  return all[plan];
}

/**
 * PLAN_LIMITS's text into every plan's limits, never throwing: a request can't fail over a typo in config. What's
 * wrong is skipped (the default stays) and said in one console.error.
 */
function parseLimits(raw: string): Readonly<Record<Plan, Limits>> {
  const problems: string[] = [];
  let given: Record<string, unknown> = {};
  try {
    const json: unknown = JSON.parse(raw);
    if (isObject(json)) given = json;
    else problems.push("it isn't a JSON object");
  } catch {
    problems.push("it isn't JSON");
  }
  const out = { ...DEFAULT_LIMITS };
  for (const [plan, numbers] of Object.entries(given)) {
    if (!PLANS.includes(plan as Plan)) {
      problems.push(`there's no plan "${plan}"`);
      continue;
    }
    if (!isObject(numbers)) {
      problems.push(`${plan} isn't an object of limits`);
      continue;
    }
    const limits: Limits = { ...DEFAULT_LIMITS[plan as Plan] };
    for (const [key, value] of Object.entries(numbers)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(key)) problems.push(`${plan}.${key} isn't a limit`);
      else if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) problems.push(`${plan}.${key} must be a whole number from 0 up`);
      else limits[key as keyof Limits] = value;
    }
    out[plan as Plan] = Object.freeze(limits);
  }
  if (problems.length) console.error(`PLAN_LIMITS: ${problems.join("; ")}. The built-in limits stand in for those.`);
  return Object.freeze(out);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** D1 takes at most 100 bound parameters a query: lists of ids are read this many at a time. */
const CHUNK = 90;
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
async function orEmpty<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}

/** Plans from least to most: a page's plan is the most of the plans it has. */
const RANK: Record<Plan, number> = { free: 0, pro: 1, agency: 2 };
/** The most of these plans: the plan a page is on. */
export const highestPlan = (plans: Plan[]): Plan => plans.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "free");
const highest = highestPlan;

/**
 * Every plan each page has, any number of pages at once (read in chunks): always "free"; "pro" while its own Pro is
 * on; "agency" while an Agency account owns it or helps run it as an admin or editor (an Agency client page). A staff
 * member on a page in their own name doesn't make it a client page: only the Agency account itself does.
 */
export async function plansOfPages(env: Env, pageIds: string[], now = Date.now()): Promise<Map<string, Plan[]>> {
  const ids = [...new Set(pageIds)];
  const db = getDb(env.DB);
  const people = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const part of chunks(ids)) {
    const [owners, members] = await Promise.all([
      db.select({ pageId: pages.id, userId: pages.userId }).from(pages).where(inArray(pages.id, part)),
      orEmpty(() => db.select({ pageId: pageMembers.pageId, userId: pageMembers.userId }).from(pageMembers).where(inArray(pageMembers.pageId, part)), []),
    ]);
    for (const r of [...owners, ...members]) people.get(r.pageId)?.push(r.userId);
  }
  const billing = platformBilling(env);
  const [agencies, pros] = await Promise.all([billing.agenciesAmong([...people.values()].flat(), now), billing.proPagesAmong(ids, now)]);
  return new Map(
    ids.map((id) => {
      const plans: Plan[] = ["free"];
      if (pros.has(id)) plans.push("pro");
      if (people.get(id)!.some((u) => agencies.has(u))) plans.push("agency");
      return [id, plans];
    }),
  );
}

/**
 * Every plan a page has (plansOfPages), or just "free" when they can't be read: quietly before a plan's tables exist,
 * otherwise with the error logged.
 */
async function plansOfPage(env: Env, pageId: string): Promise<Plan[]> {
  try {
    return (await plansOfPages(env, [pageId])).get(pageId) ?? ["free"];
  } catch (e) {
    if (!missingTable(e)) console.error(`Plans: reading page ${pageId}'s plan failed, so it counts as free: ${String(e)}`);
    return ["free"];
  }
}

/**
 * The plan a page is on: the most of its plans (free < pro < agency), billing's grace days included. Never throws:
 * when the plans can't be read the page is treated as free, and the error logged. Before a plan's tables exist
 * there's none of it, quietly (billing reads them that way).
 */
export async function planFor(env: Env, pageId: string): Promise<Plan> {
  return highest(await plansOfPage(env, pageId));
}

/** Per-page numbers a page gets the most of, across its plans. */
const MOST_OF: readonly (keyof Limits)[] = ["helpers", "connections", "contacts", "webhookEndpoints"];

/**
 * The limits a page's plans give it: the most any of them allows for its people, connections, contacts and webhook
 * endpoints; Pro's own daily and per-minute numbers when it has Pro, else the free plan's (an Agency's numbers are its
 * shared pools, metered by who calls: callBucket). Per-account numbers are the free plan's.
 */
function limitsOfPlans(env: Pick<Env, "PLAN_LIMITS">, plans: Plan[]): Limits {
  const limits: Limits = { ...limitsFor(env, plans.includes("pro") ? "pro" : "free") };
  const free = limitsFor(env, "free");
  for (const key of ["pagesOwned", "pagesManaged", "staff"] as const) limits[key] = free[key];
  for (const key of MOST_OF) limits[key] = Math.max(...plans.map((p) => limitsFor(env, p)[key]));
  return limits;
}

/** A page's plan, every plan it has, and the limits that come with them. */
export async function pageLimits(env: Env, pageId: string): Promise<{ plan: Plan; plans: Plan[]; limits: Limits }> {
  const plans = await plansOfPage(env, pageId);
  return { plan: highest(plans), plans, limits: limitsOfPlans(env, plans) };
}

/**
 * How many client pages an Agency account may have: null unless its Agency is on; else its own cap (raised by hand),
 * else the offer's, else (the deployment stopped selling Agency) the free plan's pages owned.
 */
export async function agencyCap(env: Env, userId: string): Promise<number | null> {
  const billing = platformBilling(env);
  const status = await billing.agencyStatus(userId);
  if (!status.active) return null;
  return status.maxClients ?? billing.agencyOffer()?.maxClients ?? limitsFor(env, "free").pagesOwned;
}

/** The usage_counters key of an Agency account's shared daily pool: API and AI-app calls, or webhook deliveries. */
export const agencyPoolKey = (kind: "apiCallsPerDay" | "webhookDeliveriesPerDay", accountId: string) => `${kind === "apiCallsPerDay" ? "api" : "hook"}:acct:${accountId}`;

/**
 * How much an Agency account's shared pool allows a day: Agency's per-client number times the client pages on its
 * bill, never fewer than the price includes. So the pool grows with what the account pays.
 */
export function agencyPoolLimit(env: Env, kind: "apiCallsPerDay" | "webhookDeliveriesPerDay", billedClients: number): number {
  const included = platformBilling(env).agencyOffer()?.includedClients ?? 1;
  return limitsFor(env, "agency")[kind] * Math.max(billedClients, included);
}

/** Pro where people here can buy it, with its price: the store is on and Pro is sold with its fee (the checkout route's own test). */
export const proOnSale = (env: Env): { monthlyUsd: number } | null => (storeEnabled(env) ? sellingTerms(env).pro : null);

/** Whether people here can buy Pro (proOnSale). */
export const proForSale = (env: Env) => !!proOnSale(env);

/** Whether this deployment sells Agency. */
export const agencyForSale = (env: Env) => !!platformBilling(env).agencyOffer();

/** "1 helper", "25 helpers". */
export const helpersCount = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "helper" : "helpers"}`;

/**
 * What adding one more person to a full page says, with `n` its plans' number. On a free page where Pro or Agency is
 * sold, it says what raises it: "This page can have 1 helper on the free plan. Pro allows 25, or invite someone whose
 * account has Agency." (people whose account has Agency never count). On any other page: "… besides its owner."
 */
export function helpersMessage(env: Env, plans: Plan[], n: number): string {
  const pro = limitsFor(env, "pro").helpers;
  const proLine = plans.length === 1 && proForSale(env) && pro > n ? ` Pro allows ${pro.toLocaleString("en-US")}` : "";
  const agencyLine = plans.length === 1 && agencyForSale(env);
  if (!proLine && !agencyLine) return `This page can have ${helpersCount(n)} besides its owner.`;
  const raise = proLine && agencyLine ? `${proLine}, or invite someone whose account has Agency.` : proLine ? `${proLine}.` : " Invite someone whose account has Agency.";
  return `This page can have ${helpersCount(n)} on the free plan.${raise}`;
}

/**
 * The sentence to add to a limit's message on a free page, " Pro allows 25.", when Pro raises that limit and this
 * deployment sells Pro; otherwise "". It never names a price.
 */
export function raisedBy(env: Env, plan: Plan, key: keyof Limits): string {
  if (plan !== "free" || !proForSale(env)) return "";
  const pro = limitsFor(env, "pro")[key];
  return pro > limitsFor(env, "free")[key] ? ` Pro allows ${pro.toLocaleString("en-US")}.` : "";
}

/**
 * A daily count (its usage_counters key) of API and AI-app calls or of webhook deliveries, how many it allows, the plan
 * that sets that number, and whose it is: a person's own across their pages ("account"), one page's ("page"), or an
 * Agency account's pool, shared by the account and its staff ("agency").
 */
export type Bucket = { key: string; limit: number; plan: Plan; scope: "account" | "page" | "agency" };

/**
 * Which daily count an API or AI-app call goes to. Metering follows who's calling: an Agency account or its staff use
 * the account's pool (`api:acct:<id>`), about any page or none; otherwise a Pro page's own (`api:page:<id>`, Pro's
 * apiCallsPerDay); otherwise the person's (`api:user:<id>`, the free plan's), shared by every page of theirs without
 * Pro. Calls about no page (choosing one, claiming one, listing them) go to the person's (or their agency's). The
 * editor is never counted. The plan in force at the call decides: Stripe ends a plan at its period's end, with Pro's
 * grace days for a late renewal, so a pool never drops mid-period.
 */
export async function callBucket(env: Env, a: { userId: string; pageId: string | null }): Promise<Bucket> {
  const pool = await agencyPoolFor(env, a.userId, "apiCallsPerDay");
  if (pool) return pool;
  if (a.pageId && (await plansOfPage(env, a.pageId)).includes("pro")) return { key: `api:page:${a.pageId}`, limit: limitsFor(env, "pro").apiCallsPerDay, plan: "pro", scope: "page" };
  return { key: `api:user:${a.userId}`, limit: limitsFor(env, "free").apiCallsPerDay, plan: "free", scope: "account" };
}

/**
 * The Agency account whose pool a person uses: their own while its Agency is on, else the account of their oldest staff
 * link whose Agency is on (staff of two agencies use the older link's). Null for everyone else. Read straight from
 * agency_staff (services/staff.ts manages it), so plans.ts needn't import it.
 */
async function agencyAccountOf(env: Env, userId: string): Promise<{ accountId: string; billedClients: number } | null> {
  const billing = platformBilling(env);
  const own = await billing.agencyStatus(userId);
  if (own.active) return { accountId: userId, billedClients: own.billedClients };
  const links = await orEmpty(
    () =>
      getDb(env.DB)
        .select({ accountId: agencyStaff.accountId })
        .from(agencyStaff)
        .where(eq(agencyStaff.staffUserId, userId))
        .orderBy(asc(agencyStaff.addedAt), asc(agencyStaff.accountId)),
    [],
  );
  for (const { accountId } of links) {
    const status = await billing.agencyStatus(accountId);
    if (status.active) return { accountId, billedClients: status.billedClients };
  }
  return null;
}

/**
 * The agency's shared pool when userId is an Agency account or its staff: its calls (`api:acct:<id>`) or webhook
 * deliveries (`hook:acct:<id>`), Agency's per-client number times the client pages on its bill (at least the included
 * ones). Null for everyone else.
 */
export async function agencyPoolFor(env: Env, userId: string, kind: "apiCallsPerDay" | "webhookDeliveriesPerDay"): Promise<Bucket | null> {
  const account = await agencyAccountOf(env, userId);
  if (!account) return null;
  return { key: agencyPoolKey(kind, account.accountId), limit: agencyPoolLimit(env, kind, account.billedClients), plan: "agency", scope: "agency" };
}

/** What an agency at its pool's end is told it can do: " Need more? Email us at …", when the site has an address. */
export function agencyMore(env: Env): string {
  const contact = contactEmail(env);
  return contact ? ` Need more? Email us at ${contact}.` : "";
}

/** A page's own daily count of webhook deliveries (usage_counters key). */
export const pageDeliveryKey = (pageId: string) => `hook:page:${pageId}`;

/**
 * Which daily count a webhook delivery goes to: the pool of the agency whose people made the endpoint, else the page's
 * own (`hook:page:<id>`, its plan's webhookDeliveriesPerDay). Retries and tests count too: each is a request.
 */
export async function deliveryBucket(env: Env, e: { pageId: string; createdBy: string }): Promise<Bucket> {
  const pool = await agencyPoolFor(env, e.createdBy, "webhookDeliveriesPerDay");
  if (pool) return pool;
  // Pro's own number with Pro, else the free plan's (an Agency's deliveries are its pool's, above).
  const { plans, limits } = await pageLimits(env, e.pageId);
  return { key: pageDeliveryKey(e.pageId), limit: limits.webhookDeliveriesPerDay, plan: plans.includes("pro") ? "pro" : "free", scope: "page" };
}

/** The next midnight UTC, in milliseconds: when daily counts start again. */
const nextMidnightUtc = (now = Date.now()) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

/** What taking a use from a count says: how many are used now, or that none are left; and when the count starts again. */
export type Quota = { ok: true; used: number; limit: number; resetAt: number } | { ok: false; limit: number; resetAt: number };

/** Takes one of today's calls from the count, atomically (two at the last one: only one gets it), or says it's used up. */
export async function takeQuota(env: Env, bucket: Bucket, now = Date.now()): Promise<Quota> {
  const resetAt = nextMidnightUtc(now);
  const used = await takeUsageCount(getDb(env.DB), bucket.key, bucket.limit);
  return used === null ? { ok: false, limit: bucket.limit, resetAt } : { ok: true, used, limit: bucket.limit, resetAt };
}

/**
 * The per-minute count for one API key or app (`subject`, like "key:<id>" or "oauth:<grant id>"): one count for it,
 * whichever pages it calls, checked against the apiCallsPerMinute of the plan in force for this call (`day`'s). Only the
 * REST API counts minutes; AI apps over MCP have the day's cap.
 */
export function minuteBucket(env: Env, day: Bucket, subject: string): Bucket {
  return { key: `rpm:${subject}`, limit: limitsFor(env, day.plan).apiCallsPerMinute, plan: day.plan, scope: day.scope };
}

/** Today's count as it stands, without taking from it (for an answer's headers). */
export async function dayQuotaNow(env: Env, bucket: Bucket, now = Date.now()): Promise<Quota> {
  return { ok: true, used: await usageToday(getDb(env.DB), bucket.key), limit: bucket.limit, resetAt: nextMidnightUtc(now) };
}

/** Takes one of this minute's calls (UTC minutes), atomically, or says the minute's are used up until the next one. */
export async function takeMinuteQuota(env: Env, bucket: Bucket, now = Date.now()): Promise<Quota> {
  const resetAt = (Math.floor(now / 60_000) + 1) * 60_000;
  const used = await takeUsageCount(getDb(env.DB), bucket.key, bucket.limit, minuteWindow(now));
  return used === null ? { ok: false, limit: bucket.limit, resetAt } : { ok: true, used, limit: bucket.limit, resetAt };
}

/** What an AI app or an API caller is told when the day's calls are used up, and what raises the number here. */
export function dayQuotaMessage(env: Env, bucket: Bucket): string {
  const n = bucket.limit;
  const calls = `${n.toLocaleString("en-US")} API and AI-app ${n === 1 ? "call" : "calls"}`;
  if (bucket.scope === "agency") return `Your agency has used its ${calls} for today. They start again at midnight UTC.${agencyMore(env)}`;
  return `${bucket.scope === "page" ? "This page" : "This account"} has used its ${n.toLocaleString("en-US")} API and AI-app ${n === 1 ? "call" : "calls"} for today. They start again at midnight UTC.${raisedBy(env, bucket.plan, "apiCallsPerDay")}`;
}
