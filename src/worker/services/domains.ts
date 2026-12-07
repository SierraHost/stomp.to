import { and, asc, eq } from "drizzle-orm";
import { platformBilling } from "../billing";
import { type Db, getDb } from "../db/client";
import { pageDomains, pageMembers, pages, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { hostOf } from "../origin";
import { companyForNs, type DnsCompanyId, type DomainState, type DomainView, parseHostname } from "../../shared/domains";
import { dollars } from "../../shared/prices";
import { lookupDns } from "./dns";
import { emailHtml, sendMail } from "./mail";
import { assertTextAllowed } from "./guard";
import { customHostnames, domainsConfig, HostnameError, type HostnameState } from "./hostnames";
import { mediaBaseHost } from "./mediaBase";
import { plansOfPages, proOnSale } from "./plans";
import { assertLinkAllowed } from "./safety";
import { CAPS, refundUsage, takeUsage } from "./usage";

/**
 * Custom domains: a page's own domain (www.example.org), one per page, served through Cloudflare for SaaS
 * (services/hostnames.ts). Who may have one: where the site sells Pro, Agency or a domain plan, a page with Pro, a page
 * an Agency account covers (one of its client pages) or a page with its own domain plan; where it sells none of them,
 * any page. Off everywhere until domainsConfig has its settings, and "almost ready" until migration 0018 has made
 * page_domains.
 *
 * Each domain gets its own CNAME target (`<token>.<CUSTOM_DOMAINS_TARGET>`), and goes live only when Cloudflare says
 * it's active and the domain's CNAME points at that target: a record left over from another connection (Cloudflare
 * would call that active too) never puts this page on someone else's domain.
 */

export const DOMAINS_OFF = "Custom domains aren't on for this site.";
export const DOMAINS_ALMOST_READY = "Custom domains are almost ready. Try again soon.";

/** A page that loses what covers its domain keeps it this long, with a warning this long before the end. */
export const DOMAIN_GRACE_DAYS = 30;
export const DOMAIN_WARN_DAYS = 23;
/** A domain still pending after this many days, never having gone live, is given up on. */
export const PENDING_DAYS = 14;
/** A live domain that stopped working is given this many days to work again before it's let go. */
export const FAILING_DAYS = 7;
/**
 * Certificate statuses Cloudflare shows while it renews a live domain's certificate (the old one still serves it): the
 * domain is still live then.
 */
const RENEWING = new Set(["pending_validation", "pending_issuance", "pending_deployment"]);

/** Whether Cloudflare still serves a live domain: the hostname active, its certificate active or being renewed. */
export const stillServed = (state: HostnameState | null) => !!state && state.status === "active" && (state.sslStatus === "active" || RENEWING.has(state.sslStatus));
const DAY = 86_400_000;
/** A pending domain is checked again at most this often when someone looks at it. */
const RECHECK_MS = 10_000;

/** Refuses while custom domains are off: the editor API answers 404, as for a route that isn't there. */
export function requireDomains(env: Env) {
  const config = domainsConfig(env);
  if (!config) throw new ServiceError("not_found", DOMAINS_OFF);
  return config;
}

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

/** Whether migration 0018 has made page_domains. */
export async function domainsReady(db: Db): Promise<boolean> {
  try {
    await db.select({ pageId: pageDomains.pageId }).from(pageDomains).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

/** What covers each page's domain: its own Pro, an Agency account it's a client page of, its own domain plan. */
export type Cover = { pro: boolean; agency: boolean; plan: boolean };

const covered = (c: Cover) => c.pro || c.agency || c.plan;

/** What covers each of these pages' domains (each plan with its grace days), read in a few grouped reads. */
export async function coversOf(env: Env, pageIds: string[], now = Date.now()): Promise<Map<string, Cover>> {
  const [plans, withPlan] = await Promise.all([plansOfPages(env, pageIds, now), platformBilling(env).domainPlansAmong(pageIds, now)]);
  return new Map(pageIds.map((id) => [id, { pro: !!plans.get(id)?.includes("pro"), agency: !!plans.get(id)?.includes("agency"), plan: withPlan.has(id) }]));
}

/** What this deployment sells that covers a domain. Pro counts only where people can buy it (the store on, with a fee). */
function domainCovers(env: Env) {
  const billing = platformBilling(env);
  return { pro: proOnSale(env), agency: !!billing.agencyOffer(), plan: billing.domainOffer() };
}

/** Whether this deployment sells anything that covers a domain: then only covered pages may have one. */
const domainsSold = (env: Env) => {
  const sold = domainCovers(env);
  return !!sold.pro || sold.agency || !!sold.plan;
};

/**
 * Which of these pages may have a custom domain now: every one where the site sells none of Pro, Agency and a domain
 * plan; otherwise the ones with Pro, an Agency account or a domain plan covering them (each with its grace days).
 */
export async function domainsAllowed(env: Env, pageIds: string[], now = Date.now()): Promise<Set<string>> {
  if (!domainsSold(env)) return new Set(pageIds);
  const covers = await coversOf(env, pageIds, now);
  return new Set(pageIds.filter((id) => covered(covers.get(id)!)));
}

/** Whether this page may have a custom domain now (domainsAllowed). */
export async function domainAllowed(env: Env, pageId: string, now = Date.now()): Promise<boolean> {
  return (await domainsAllowed(env, [pageId], now)).has(pageId);
}

/**
 * Why a page that isn't covered can't connect a domain, naming only what this site sells, with prices from config: "A
 * custom domain comes with Pro ($5 a month) or Agency, or on its own for $15 a year." Null where it sells none of them
 * (then every page may).
 */
export function notCoveredReason(env: Env): string | null {
  const { pro, agency, plan } = domainCovers(env);
  const proWords = pro && `Pro (${dollars(pro.monthlyUsd)} a month)`;
  const plans = [proWords, agency && "Agency"].filter((w): w is string => !!w).join(" or ");
  if (plans && plan) return `A custom domain comes with ${plans}, or on its own for ${dollars(plan.yearlyUsd)} a year.`;
  if (plan) return `A custom domain comes with a domain plan (${dollars(plan.yearlyUsd)} a year).`;
  if (agency && !pro) return "A custom domain comes with Agency. This page needs to be a client page of an Agency account.";
  if (plans) return `A custom domain comes with ${plans}.`;
  return null;
}

export const PRO_COVERS = "Pro already covers this page's domain.";
export const AGENCY_COVERS = "An Agency account already covers this page's domain.";

/**
 * Stripe's checkout for the page's domain plan (owners and admins; the route checks). Refused while custom domains are
 * off, and for a page its Pro or an Agency account covers already (a domain plan it has from before stays until it's
 * cancelled).
 */
export async function domainPlanCheckout(env: Env, a: { pageId: string; userId: string; origin: string }): Promise<{ url: string }> {
  requireDomains(env);
  const cover = (await coversOf(env, [a.pageId])).get(a.pageId)!;
  if (cover.pro) throw new ServiceError("invalid_input", PRO_COVERS);
  if (cover.agency) throw new ServiceError("invalid_input", AGENCY_COVERS);
  return platformBilling(env).startDomainCheckout(a);
}

/** Stripe's portal for the page's domain plan (owners and admins), while custom domains are on. */
export async function domainPlanPortal(env: Env, a: { pageId: string; origin: string }): Promise<{ url: string }> {
  requireDomains(env);
  return platformBilling(env).openDomainPortal(a);
}

type Row = typeof pageDomains.$inferSelect;

const rowOf = (db: Db, pageId: string) => db.select().from(pageDomains).where(eq(pageDomains.pageId, pageId)).get();

/** The domain's own CNAME target. */
export const targetOf = (row: Pick<Row, "token">, target: string) => `${row.token}.${target}`;

/** The editor's view of a row. */
function viewOf(row: Row, target: string): DomainView {
  const parsed = parseHostname(row.hostname, []);
  return {
    hostname: row.hostname,
    apex: parsed.ok ? parsed.apex : row.hostname,
    name: parsed.ok ? parsed.name : "",
    target: targetOf(row, target),
    status: row.status,
    problem: row.status === "pending" ? row.problem : null,
    dnsCompany: (row.dnsCompany as DnsCompanyId | null) ?? null,
    keepsWorkingUntil: row.graceStartedAt ? row.graceStartedAt + DOMAIN_GRACE_DAYS * DAY : null,
    disconnectsAt: row.status === "pending" && row.failingSince ? row.failingSince + FAILING_DAYS * DAY : null,
  };
}

/**
 * Settings → Custom domain: whether the page may connect one, what covers it, and its domain if it has one. A pending
 * domain is checked again first, at most once every 10 seconds, so the screen moves on by itself while it polls.
 */
export async function domainState(env: Env, pageId: string, now = Date.now()): Promise<DomainState> {
  const config = requireDomains(env);
  const db = getDb(env.DB);
  const billing = platformBilling(env);
  const [ready, cover, plan] = await Promise.all([domainsReady(db), coversOf(env, [pageId], now).then((m) => m.get(pageId)!), billing.domainStatus(pageId, now)]);
  const allowed = !domainsSold(env) || covered(cover);
  const base = {
    ready,
    allowed,
    reason: allowed ? null : notCoveredReason(env),
    offer: billing.domainOffer(),
    proOffer: proOnSale(env),
    plan,
    pro: cover.pro,
    agency: cover.agency,
  };
  if (!ready) return { ...base, domain: null };
  let row = await rowOf(db, pageId);
  if (row?.status === "pending" && (row.checkedAt === null || now - row.checkedAt >= RECHECK_MS)) {
    await refreshDomain(env, pageId, now);
    row = await rowOf(db, pageId);
  }
  return { ...base, domain: row ? viewOf(row, config.target) : null };
}

/** 10 random letters and digits that DNS treats alike in any case (RFC 4648 base32: a-z, 2-7). */
function newToken(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => alphabet[b % 32]).join("");
}

const unique = (e: unknown, column: string) => new RegExp(`UNIQUE constraint failed: page_domains\\.${column}`, "i").test(`${String(e)} ${String((e as { cause?: unknown })?.cause ?? "")}`);

const ONE_DOMAIN = "This page already has a custom domain. Remove it to connect another.";
const TAKEN_HERE = "That domain is already connected to another page.";
const TAKEN_ELSEWHERE = "That domain is set up with another service on Cloudflare. Remove it there, then try again.";
const CLOUDFLARE_DOWN = "We couldn't reach Cloudflare. Try again in a minute.";

/**
 * Connects a domain to the page (owners and admins; the route checks): it must be on, ready and allowed for the page,
 * the page must have none yet, and the domain must be a subdomain no page has, past the same checks as any link and
 * text. Then the custom hostname is made at Cloudflare, with the page's own CNAME target. Nothing is left behind when
 * Cloudflare refuses or doesn't answer.
 */
export async function connectDomain(env: Env, pageId: string, userId: string, raw: string, now = Date.now()): Promise<DomainState> {
  const config = requireDomains(env);
  const db = getDb(env.DB);
  if (!(await domainsReady(db))) throw new ServiceError("not_ready", DOMAINS_ALMOST_READY);
  if (!(await domainAllowed(env, pageId, now))) throw new ServiceError("limit_reached", notCoveredReason(env) ?? "This page can't have a custom domain.");
  if (await rowOf(db, pageId)) throw new ServiceError("limit_reached", ONE_DOMAIN);
  const media = mediaBaseHost(env);
  const parsed = parseHostname(raw, [hostOf(config.site), config.target, ...(media ? [media] : [])]);
  if (!parsed.ok) throw new ServiceError("invalid_input", parsed.message);
  const { hostname, apex } = parsed;
  if (await db.select({ pageId: pageDomains.pageId }).from(pageDomains).where(eq(pageDomains.hostname, hostname)).get()) throw new ServiceError("invalid_input", TAKEN_HERE);
  await Promise.all([assertTextAllowed(pageId, hostname), assertLinkAllowed(`https://${hostname}/`)]);
  const usageKey = `domains:${userId}`;
  if (!(await takeUsage(db, usageKey, CAPS.domainConnectsPerUser))) {
    throw new ServiceError("rate_limited", `You've connected ${CAPS.domainConnectsPerUser} domains today. Try again tomorrow.`);
  }
  const dnsCompany = companyForNs((await lookupDns(apex, "NS")) ?? []);
  const row: Row = {
    pageId,
    hostname,
    token: newToken(),
    cfId: null,
    status: "pending",
    problem: null,
    dnsCompany,
    createdBy: userId,
    createdAt: now,
    checkedAt: null,
    liveAt: null,
    graceStartedAt: null,
    warnedAt: null,
    failingSince: null,
  };
  try {
    await db.insert(pageDomains).values(row);
  } catch (e) {
    // Two taps at once, or someone else just took the same domain.
    if (unique(e, "hostname")) throw new ServiceError("invalid_input", TAKEN_HERE);
    if (unique(e, "page_id")) throw new ServiceError("limit_reached", ONE_DOMAIN);
    throw e;
  }
  const drop = () => db.delete(pageDomains).where(and(eq(pageDomains.pageId, pageId), eq(pageDomains.hostname, hostname)));
  const hostnames = customHostnames(env)!;
  let made: HostnameState;
  try {
    made = await hostnames.create(hostname);
  } catch (e) {
    if (!(e instanceof HostnameError)) {
      await drop();
      throw e;
    }
    if (e.code === "taken") {
      // Ours already (left from an earlier try that no page holds now): take it. Anyone else's: refuse.
      const found = await hostnames.find(hostname).catch(() => null);
      const held = found && (await db.select({ pageId: pageDomains.pageId }).from(pageDomains).where(eq(pageDomains.cfId, found.id)).get());
      if (!found || held) {
        await drop();
        throw new ServiceError("invalid_input", TAKEN_ELSEWHERE);
      }
      made = found;
    } else {
      await drop();
      if (e.code === "invalid") throw new ServiceError("invalid_input", `Cloudflare can't use that domain: ${e.message}`);
      // A call that timed out may have made the hostname anyway: take it away again, if Cloudflare answers now. With
      // our API token refused nothing was made, and the owner is told plainly that it isn't their domain.
      if (!e.tokenRefused) await forgetAtCloudflare(env, hostname);
      await refundUsage(db, usageKey);
      throw new ServiceError("not_ready", e.tokenRefused ? e.message : CLOUDFLARE_DOWN);
    }
  }
  const kept = await db
    .update(pageDomains)
    .set({ cfId: made.id })
    .where(and(eq(pageDomains.pageId, pageId), eq(pageDomains.hostname, hostname)))
    .returning({ pageId: pageDomains.pageId });
  // Removed while Cloudflare was making it (the row went before it had Cloudflare's id): nothing may stay billed.
  if (!kept.length) await hostnames.remove(made.id).catch((err: unknown) => console.error(`Custom domains: removing a hostname whose connection was cancelled failed: ${err instanceof Error ? err.message : String(err)}`));
  return domainState(env, pageId, now);
}

/**
 * Best effort, for a hostname no row holds: removes it at Cloudflare if it's there. Never throws: what it can't remove
 * now answers nothing anyway (unknown hosts get a plain not-found) and is taken back by the next connection of it.
 */
async function forgetAtCloudflare(env: Env, hostname: string): Promise<void> {
  try {
    await stopHostname(env, { cfId: null, hostname });
  } catch (e) {
    console.error(`Custom domains: a hostname left at Cloudflare couldn't be removed yet: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Removes the page's domain: at Cloudflare first, so a hostname we're billed for is never left without its row; then
 * the row. When Cloudflare doesn't answer, the domain stays as it is and the person is told to try again.
 */
export async function removeDomain(env: Env, pageId: string): Promise<void> {
  requireDomains(env);
  const db = getDb(env.DB);
  if (!(await domainsReady(db))) return;
  const row = await rowOf(db, pageId);
  if (!row) return;
  await stopHostname(env, row);
  await db.delete(pageDomains).where(and(eq(pageDomains.pageId, pageId), eq(pageDomains.hostname, row.hostname)));
  forgetHost(row.hostname);
}

/**
 * Removes a domain's custom hostname at Cloudflare, by its id, or by its name when its id was never stored. Cloudflare
 * not answering is a 503 for the caller.
 */
export async function stopHostname(env: Env, row: Pick<Row, "cfId" | "hostname">): Promise<void> {
  const hostnames = customHostnames(env)!;
  try {
    if (row.cfId) await hostnames.remove(row.cfId);
    else {
      // Cloudflare's id never got stored (the connection was cut short): find the hostname by name, unless another
      // row holds it.
      const found = await hostnames.find(row.hostname);
      if (found) {
        const held = await getDb(env.DB).select({ pageId: pageDomains.pageId }).from(pageDomains).where(eq(pageDomains.cfId, found.id)).get();
        if (!held) await hostnames.remove(found.id);
      }
    }
  } catch (e) {
    if (e instanceof HostnameError) throw new ServiceError("not_ready", e.tokenRefused ? e.message : "We couldn't reach Cloudflare to remove it. Try again in a minute.");
    throw e;
  }
}

/**
 * What stops a pending domain going live, or null when nothing does: Cloudflare must have it and call it active, and
 * its CNAME must point at its own target (`expected`).
 */
export function pendingProblem(hostname: string, expected: string, state: HostnameState | null, cnames: string[] | null): string | null {
  if (state === null) return "Cloudflare no longer has this domain. Remove it and connect it again.";
  if (cnames === null) return "We couldn't check your DNS just now. We'll try again.";
  if (!cnames.length) return `We can't see a CNAME record for ${hostname} yet. DNS changes can take up to a few hours.`;
  if (!cnames.includes(expected)) return `${hostname} points to ${cnames[0]}. It needs to point to ${expected}.`;
  if (state.active) return null;
  if (state.errors[0]) return `Cloudflare says: ${state.errors[0]}`;
  return "Your DNS is right. The secure connection is being set up; this usually takes a few minutes.";
}

/**
 * Checks a pending domain with Cloudflare and DNS, and makes it live when both agree, or says what's missing. When
 * Cloudflare doesn't answer, it stays as it was (checked again later).
 */
export async function refreshDomain(env: Env, pageId: string, now = Date.now()): Promise<void> {
  const config = domainsConfig(env);
  const hostnames = customHostnames(env);
  if (!config || !hostnames) return;
  const db = getDb(env.DB);
  const row = await rowOf(db, pageId);
  if (!row || row.status !== "pending") return;
  const same = and(eq(pageDomains.pageId, pageId), eq(pageDomains.hostname, row.hostname), eq(pageDomains.status, "pending"));
  let state: HostnameState | null = null;
  try {
    state = row.cfId ? await hostnames.get(row.cfId) : null;
  } catch (e) {
    if (!(e instanceof HostnameError)) throw e;
    await db.update(pageDomains).set({ checkedAt: now }).where(same);
    return;
  }
  const expected = targetOf(row, config.target);
  const cnames = state ? await lookupDns(row.hostname, "CNAME") : [];
  const problem = pendingProblem(row.hostname, expected, state, cnames);
  if (problem === null) {
    await db.update(pageDomains).set({ status: "live", liveAt: now, problem: null, checkedAt: now, failingSince: null }).where(same);
    forgetHost(row.hostname);
    return;
  }
  await db.update(pageDomains).set({ problem, checkedAt: now }).where(same);
}

export { liveDomainOf } from "./pageDomain";

/** Which domain each host serves, per isolate: see pageForHost. */
const hostCache = new Map<string, { match: HostMatch | null; at: number }>();

/** A page's own domain as a request reaches it. */
export type HostMatch = { pageId: string; handle: string; hostname: string; live: boolean };

/** Forgets what the host cache knows about a domain (it just went live, or was removed). */
export function forgetHost(hostname: string) {
  hostCache.delete(hostname.toLowerCase());
}

/** How long the host cache trusts what it read, and how many hosts it keeps. */
const HOST_CACHE_MS = 60_000;
const HOST_CACHE_SIZE = 500;
/** A pending domain someone visits is checked again at most this often. */
const VISIT_RECHECK_MS = 60_000;

/**
 * The page a host is the domain of, or null: read from page_domains (joined to the page's handle), and kept a minute per
 * isolate, misses included, so a stranger's host costs one read a minute. A pending match is checked again first (at
 * most once a minute), so a domain goes live on its first visit after its DNS is right. Null before migration 0018.
 */
export async function pageForHost(env: Env, host: string, now = Date.now()): Promise<HostMatch | null> {
  const key = host.toLowerCase().replace(/\.$/, "");
  const cached = hostCache.get(key);
  if (cached && now - cached.at < HOST_CACHE_MS) return cached.match;
  const db = getDb(env.DB);
  const read = async () => {
    try {
      return (
        (await db
          .select({ pageId: pageDomains.pageId, handle: pages.handle, hostname: pageDomains.hostname, status: pageDomains.status, checkedAt: pageDomains.checkedAt })
          .from(pageDomains)
          .innerJoin(pages, eq(pages.id, pageDomains.pageId))
          .where(eq(pageDomains.hostname, key))
          .get()) ?? null
      );
    } catch (e) {
      if (missingTable(e)) return null;
      throw e;
    }
  };
  let row = await read();
  if (row?.status === "pending" && (row.checkedAt === null || now - row.checkedAt >= VISIT_RECHECK_MS)) {
    await refreshDomain(env, row.pageId, now);
    row = await read();
  }
  const match = row ? { pageId: row.pageId, handle: row.handle, hostname: row.hostname, live: row.status === "live" } : null;
  if (hostCache.size >= HOST_CACHE_SIZE) hostCache.delete(hostCache.keys().next().value!);
  hostCache.set(key, { match, at: now });
  return match;
}

/** Pending and live domains checked with Cloudflare in one daily run, oldest check first: the rest wait a day. */
export const DOMAIN_CHECKS_A_RUN = 100;

const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The page's owner and admins (never editors), with their emails: who hears about its domain. */
async function domainPeople(db: Db, pageId: string): Promise<{ userId: string; email: string }[]> {
  const owner = await db.select({ userId: users.id, email: users.email }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(eq(pages.id, pageId));
  const admins = await db
    .select({ userId: users.id, email: users.email })
    .from(pageMembers)
    .innerJoin(users, eq(users.id, pageMembers.userId))
    .where(and(eq(pageMembers.pageId, pageId), eq(pageMembers.role, "admin")))
    .catch(() => []);
  const seen = new Set<string>();
  return [...owner, ...admins].filter((p) => !seen.has(p.userId) && seen.add(p.userId));
}

/** "Pro", "Pro or Agency", "Pro, Agency or a domain plan". */
const orList = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`);

/** What the grace emails say covers a domain and how to keep it, naming only what this site sells. */
function coverWords(env: Env, handle: string): { why: string; keep: string } {
  const sold = domainCovers(env);
  const pro = !!sold.pro;
  const plan = !!sold.plan;
  const names = [pro && "Pro", sold.agency && "Agency", plan && "a domain plan"].filter((w): w is string => !!w);
  if (names.length > 1) {
    const buy = [pro && "Pro", plan && "a domain plan"].filter((w): w is string => !!w);
    const ways = [buy.length ? `get ${buy.join(" or ")} in Settings` : "", sold.agency ? "make the page a client page of an Agency account again" : ""].filter(Boolean);
    return {
      why: `A custom domain comes with ${orList(names)}, and @${handle} has ${names.length === 2 ? "neither" : "none of them"} now.`,
      keep: `To keep the domain, ${ways.join(", or ")}.`,
    };
  }
  if (pro) return { why: `A custom domain comes with Pro, and @${handle}'s has ended.`, keep: "To keep the domain, get Pro again in Settings." };
  if (plan) return { why: `A custom domain comes with a domain plan, and @${handle}'s has ended.`, keep: "To keep the domain, get a domain plan again in Settings." };
  return {
    why: `Custom domains come with Agency, and @${handle} is no longer one of an Agency account's client pages.`,
    keep: "To keep the domain, make the page a client page of an Agency account again.",
  };
}

/** Tells the page's owner and admins that its domain stops working on `end` (kind: domain-grace or domain-ending). */
async function sendGraceEmail(env: Env, origin: string, row: Row & { handle: string }, kind: "domain-grace" | "domain-ending", end: number) {
  const db = getDb(env.DB);
  const date = longDate(end);
  const subject = kind === "domain-grace" ? `${row.hostname} stops working on ${date}` : `${row.hostname} stops working in 7 days`;
  const words = coverWords(env, row.handle);
  const paragraphs = [
    `${row.hostname} shows @${row.handle}'s page until ${date}. ${words.why}`,
    `After that date the domain stops working, and the page stays at ${hostOf(origin)}/${row.handle}. ${words.keep}`,
  ];
  const button = { label: "Open Settings", url: `${origin}/edit/settings/domain` };
  for (const person of await domainPeople(db, row.pageId)) {
    await sendMail(env, {
      kind,
      userId: person.userId,
      from: "team",
      to: person.email,
      subject,
      text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}\n`,
      html: emailHtml({ title: subject, paragraphs, button }),
    });
  }
}

/** Tells whoever connected a domain that it never went live, so it was let go. */
async function sendExpiredEmail(env: Env, origin: string, row: Row) {
  const db = getDb(env.DB);
  const person = await db.select({ email: users.email }).from(users).where(eq(users.id, row.createdBy)).get();
  if (!person) return;
  const subject = `We stopped connecting ${row.hostname}`;
  const paragraphs = [`We couldn't see the DNS record for ${row.hostname} after ${PENDING_DAYS} days, so we stopped trying. Connect it again any time in Settings → Custom domain.`];
  const button = { label: "Open Settings", url: `${origin}/edit/settings/domain` };
  await sendMail(env, {
    kind: "domain-expired",
    userId: row.createdBy,
    from: "team",
    to: person.email,
    subject,
    text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}\n`,
    html: emailHtml({ title: subject, paragraphs, button }),
  });
}

/** Tells the page's owner and admins that its live domain stopped working, and when it's let go if it doesn't again. */
async function sendFailingEmail(env: Env, origin: string, row: Row & { handle: string }, target: string, until: number) {
  const subject = `${row.hostname} stopped working`;
  const paragraphs = [
    `${row.hostname} no longer shows @${row.handle}'s page: Cloudflare can't reach it through its DNS record. Check that its CNAME record still points to ${target}.`,
    `If it isn't working again by ${longDate(until)}, we'll disconnect it. The page stays at ${hostOf(origin)}/${row.handle} either way.`,
  ];
  const button = { label: "Open Settings", url: `${origin}/edit/settings/domain` };
  for (const person of await domainPeople(getDb(env.DB), row.pageId)) {
    await sendMail(env, {
      kind: "domain-failing",
      userId: person.userId,
      from: "team",
      to: person.email,
      subject,
      text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}\n`,
      html: emailHtml({ title: subject, paragraphs, button }),
    });
  }
}

export type DomainJobResult = {
  graced: number;
  cleared: number;
  warned: number;
  stopped: number;
  expired: number;
  failing: number;
  disconnected: number;
  checked: number;
  failed: number;
};

/**
 * The daily job for custom domains, each row on its own (one failure never stops the rest):
 * - a live domain whose page has lost what covers it (Pro, Agency and a domain plan, all gone) starts 30 days' grace
 *   (its owner and admins are emailed), is warned 7 days before the end, and then the domain is removed at Cloudflare
 *   and here; covered again, the grace is cleared;
 * - a domain still pending 14 days after it was connected, never having gone live, is let go, and whoever connected it
 *   is emailed;
 * - a live domain Cloudflare no longer serves (a certificate being renewed still counts as served) goes back to
 *   pending, its owner and admins are emailed, and it's let go if it doesn't work again within 7 days;
 * - up to DOMAIN_CHECKS_A_RUN others are checked, oldest first: pending ones as a visit would, live ones with
 *   Cloudflare (above).
 * Cloudflare not answering leaves a row for tomorrow. Returns what it did, or "skipped: …" while domains are off or
 * before migration 0018.
 */
export async function runDomainJobs(env: Env, now: number, origin: string): Promise<DomainJobResult | string> {
  const config = domainsConfig(env);
  const hostnames = customHostnames(env);
  if (!config || !hostnames) return "skipped: custom domains are off";
  const db = getDb(env.DB);
  if (!(await domainsReady(db))) return "skipped: migration 0018 isn't applied";
  const rows = await db
    .select({ row: pageDomains, handle: pages.handle })
    .from(pageDomains)
    .innerJoin(pages, eq(pages.id, pageDomains.pageId))
    .orderBy(asc(pageDomains.checkedAt), asc(pageDomains.createdAt));
  const allowed = await domainsAllowed(env, rows.map((r) => r.row.pageId), now);
  const n: DomainJobResult = { graced: 0, cleared: 0, warned: 0, stopped: 0, expired: 0, failing: 0, disconnected: 0, checked: 0, failed: 0 };
  const same = (r: Row) => and(eq(pageDomains.pageId, r.pageId), eq(pageDomains.hostname, r.hostname));
  for (const { row: r, handle } of rows) {
    try {
      const row = { ...r, handle };
      const covered = allowed.has(r.pageId);
      // A domain never connected after 14 days: let go, whoever covers it.
      // A live domain that stopped working and didn't work again within 7 days: let go.
      if (r.status === "pending" && r.failingSince !== null && r.failingSince + FAILING_DAYS * DAY <= now) {
        await stopHostname(env, r);
        await db.delete(pageDomains).where(same(r));
        forgetHost(r.hostname);
        n.disconnected++;
        continue;
      }
      if (r.status === "pending" && r.liveAt === null && r.failingSince === null && r.createdAt + PENDING_DAYS * DAY <= now) {
        await stopHostname(env, r);
        await db.delete(pageDomains).where(same(r));
        forgetHost(r.hostname);
        await sendExpiredEmail(env, origin, r);
        n.expired++;
        continue;
      }
      if (covered && r.graceStartedAt !== null) {
        await db.update(pageDomains).set({ graceStartedAt: null, warnedAt: null }).where(same(r));
        n.cleared++;
      } else if (!covered && r.graceStartedAt === null && r.status === "live") {
        // Only a live domain starts a grace (its email says it shows the page): a pending one goes live first, or is let go.
        await db.update(pageDomains).set({ graceStartedAt: now, warnedAt: null }).where(same(r));
        await sendGraceEmail(env, origin, row, "domain-grace", now + DOMAIN_GRACE_DAYS * DAY);
        n.graced++;
        continue;
      } else if (!covered && r.graceStartedAt !== null) {
        const end = r.graceStartedAt + DOMAIN_GRACE_DAYS * DAY;
        if (now >= end) {
          await stopHostname(env, r);
          await db.delete(pageDomains).where(same(r));
          forgetHost(r.hostname);
          n.stopped++;
          continue;
        }
        if (now >= r.graceStartedAt + DOMAIN_WARN_DAYS * DAY && r.warnedAt === null) {
          await db.update(pageDomains).set({ warnedAt: now }).where(same(r));
          await sendGraceEmail(env, origin, row, "domain-ending", end);
          n.warned++;
        }
      }
      if (n.checked >= DOMAIN_CHECKS_A_RUN) continue;
      n.checked++;
      if (r.status === "pending") {
        await refreshDomain(env, r.pageId, now);
        continue;
      }
      const state = r.cfId ? await hostnames.get(r.cfId) : null;
      if (stillServed(state)) {
        await db.update(pageDomains).set({ checkedAt: now }).where(same(r));
        continue;
      }
      // Stopped working: pending again (visitors see "almost ready"), with 7 days to work again, and its owner and
      // admins told once. It keeps when it went live, so it's never mistaken for one that never connected.
      const target = targetOf(r, config.target);
      const demoted = await db
        .update(pageDomains)
        .set({ status: "pending", failingSince: now, checkedAt: now, problem: `${r.hostname} stopped working. Check that its CNAME still points to ${target}.` })
        .where(and(same(r), eq(pageDomains.status, "live")))
        .returning({ pageId: pageDomains.pageId });
      forgetHost(r.hostname);
      if (demoted.length) {
        await sendFailingEmail(env, origin, row, target, now + FAILING_DAYS * DAY);
        n.failing++;
      }
    } catch (e) {
      // Cloudflare down, or one row's mail: this row waits for tomorrow, the rest go on.
      n.failed++;
      console.error(`Custom domains: one domain's daily check failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return n;
}
