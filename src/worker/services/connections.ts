import { and, asc, eq, inArray, lte, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { AUDIENCE_INFO, AUDIENCE_KINDS, type AudienceKind, CONNECTION_INFO, type ConnectionInput, type ConnectionKind, type ConnectionOptions, type ConnectionView } from "../../shared/connections";
import { type Db, getDb, newId } from "../db/client";
import { pageRequiresPasskey } from "../auth/passkeys";
import { orEmpty } from "../auth/crypto";
import { platformBilling } from "../billing";
import { accountConnections, connectionBackfills, connectionJobMeta, connectionJobs, connectionPages, connections, pages, pageSecurity, subscriberPhones, subscribers, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { currentOrigin, hostOf } from "../origin";
import { CONTACT_TAGS, memberStatus, nameMerge, pageTag, subscriberHash } from "./mailchimp";
import { accessiblePages, canAdmin, clientPagesOf, listPeople } from "./members";
import { limitsFor, pageLimits, raisedBy } from "./plans";
import { staffOfAccounts } from "./staff";
import { assertLinkAllowed } from "./safety";
import { open, seal } from "./sealed";
import { subscriberData } from "./webhookData";
import { emitEvent } from "./webhooks";

export { open, seal };

/**
 * Sends new confirmed subscribers to the owner's newsletter tools. Each delivery is a job: tried right
 * after the subscriber confirms, then retried by the hourly cron with growing gaps, up to 8 tries.
 * API keys and webhook secrets are sealed (services/sealed.ts).
 */
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
/** Tests swap in a fake so nothing goes to the network. */
export function setConnectionFetcher(next: Fetcher) {
  fetcher = next;
}

const TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 8;
const USER_AGENT = "stomp.to (https://stomp.to)";
const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

/** Connections work once the key secret is set and migration 0005 has run. */
export async function connectionsReady(env: Env): Promise<boolean> {
  if (!env.INTEGRATIONS_KEY) return false;
  try {
    await getDb(env.DB).select({ id: connections.id }).from(connections).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

/** Who is adding or changing a connection, and whether they signed in with a passkey (for pages that require one). */
export type ConnectionActor = { userId: string; passkey: boolean };

const CONTACTS_NOT_READY = "Sending contacts to Mailchimp is almost ready. Try again in a little while.";

/**
 * Mailchimp can get contacts and message senders, and cover several pages, once connections work and migration 0017's
 * tables are there. Until then today's connections work as they always did.
 */
export async function contactKindsReady(env: Env): Promise<boolean> {
  if (!(await connectionsReady(env))) return false;
  const db = getDb(env.DB);
  try {
    await Promise.all([
      db.select({ id: accountConnections.connectionId }).from(accountConnections).limit(1),
      db.select({ id: connectionPages.connectionId }).from(connectionPages).limit(1),
      db.select({ id: connectionJobMeta.jobId }).from(connectionJobMeta).limit(1),
      db.select({ id: connectionBackfills.id }).from(connectionBackfills).limit(1),
    ]);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

// --- What a connection sends ---------------------------------------------------------------------

/**
 * A connection's settings_json holds, besides the tool's ids: `sends` (a comma list of kinds; missing means subscribers
 * only, as every connection did before), `optIn` ("1" when Mailchimp should ask non-subscribers first) and `nameFields`
 * (the audience's name merge fields, "FNAME,LNAME"). Each is written only when it differs from the default, so a
 * connection made the old way keeps exactly the settings it had.
 */
export function sendsOf(s: Settings): AudienceKind[] {
  const listed = new Set((s.sends ?? "").split(","));
  const kinds = AUDIENCE_KINDS.filter((k) => listed.has(k));
  return kinds.length ? kinds : ["subscribers"];
}
export const optInOf = (s: Settings) => s.optIn === "1";
export const nameFieldsOf = (s: Settings) => (s.nameFields ?? "").split(",").filter(Boolean);
/** True when a connection sends only subscribers: what every connection did before kinds. */
export const subscribersOnly = (sends: readonly AudienceKind[]) => sends.every((k) => k === "subscribers");

function withOptions(s: Settings, o: { sends: readonly AudienceKind[]; optIn: boolean; nameFields: string[] }): Settings {
  const out: Settings = { ...s };
  delete out.sends;
  delete out.optIn;
  delete out.nameFields;
  const sends = AUDIENCE_KINDS.filter((k) => o.sends.includes(k));
  if (sends.length && !subscribersOnly(sends)) out.sends = sends.join(",");
  if (o.optIn) out.optIn = "1";
  if (o.nameFields.length && !subscribersOnly(sends)) out.nameFields = o.nameFields.join(",");
  return out;
}

// --- The tools -----------------------------------------------------------------------------------

type Settings = Record<string, string>;
type Secrets = Record<string, string>;
/**
 * One person to send. `what` is the kind (a subscriber unless a job says otherwise), `name` fills Mailchimp's name
 * fields for the other kinds, and `extraTags` go on with the kind's own tag (a connection that covers several pages adds
 * the page's address).
 */
export type Delivery = { email: string; phone: string | null; page: string; confirmedAt: number; what: AudienceKind; name: string | null; extraTags: string[] };

async function call(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
  try {
    return await fetcher(url, { ...init, headers: { "user-agent": USER_AGENT, ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ServiceError("invalid_input", "It didn't answer. Try again in a minute.");
  }
}

/** A plain-words reason for a failed answer. */
export async function reason(res: Response, tool: string): Promise<string> {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 401 || res.status === 403) return `${tool} refused the API key. Check it, and that it can add subscribers.`;
  if (res.status === 404) return `${tool} couldn't find that list or publication. Check the ID.`;
  if (res.status === 429) return `${tool} asked us to slow down. We'll try again.`;
  return `${tool} answered with an error (${res.status})${body ? `: ${body.replace(/\s+/g, " ")}` : ""}`;
}

const basic = (user: string, pass: string) => `Basic ${btoa(`${user}:${pass}`)}`;
const mailchimpBase = (apiKey: string) => `https://${apiKey.split("-").pop()}.api.mailchimp.com/3.0`;
const json = { "content-type": "application/json", accept: "application/json" };

/** One call to Mailchimp's Marketing API: `path` after /3.0, like "/lists/abc/members". The data center comes from the key. */
export function mailchimpFetch(apiKey: string, path: string, init: { method: string; body?: string } = { method: "GET" }): Promise<Response> {
  return call(`${mailchimpBase(apiKey)}${path}`, { method: init.method, headers: { ...json, authorization: basic("stomp", apiKey) }, ...(init.body !== undefined && { body: init.body }) });
}

/** The audience's name fields we fill in: FNAME and LNAME, when it has them. Other fields are never touched. */
async function mailchimpNameFields(s: Settings, k: Secrets): Promise<string[]> {
  const res = await mailchimpFetch(k.apiKey!, `/lists/${encodeURIComponent(s.listId!)}/merge-fields?count=100&fields=merge_fields.tag`);
  if (!res.ok) throw new ServiceError("invalid_input", await reason(res, "Mailchimp"));
  const tags = new Set((((await res.json()) as { merge_fields?: { tag?: string }[] }).merge_fields ?? []).map((f) => f.tag));
  return ["FNAME", "LNAME"].filter((t) => tags.has(t));
}

async function signature(secret: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function postWebhook(url: string, secret: string, payload: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(payload);
  return call(url, { method: "POST", headers: { ...json, "x-stomp-signature": `sha256=${await signature(secret, body)}` }, body });
}

/** Checks the key and ids work, and names what it sends to. Throws a plain message when they don't. */
async function probe(kind: ConnectionKind, s: Settings, k: Secrets): Promise<string> {
  const name = CONNECTION_INFO[kind].name;
  const ok = async (res: Response) => {
    if (!res.ok) throw new ServiceError("invalid_input", await reason(res, name));
    return res;
  };
  switch (kind) {
    case "mailchimp": {
      const res = await ok(await mailchimpFetch(k.apiKey!, `/lists/${encodeURIComponent(s.listId!)}?fields=name`));
      return `Mailchimp: ${((await res.json()) as { name?: string }).name ?? s.listId}`;
    }
    case "kit": {
      const res = await ok(await call("https://api.kit.com/v4/account", { headers: { ...json, "x-kit-api-key": k.apiKey! } }));
      const account = ((await res.json()) as { account?: { name?: string } }).account?.name;
      return `Kit${account ? `: ${account}` : ""}${s.tagId ? `, tag ${s.tagId}` : ""}`;
    }
    case "beehiiv": {
      const res = await ok(await call(`https://api.beehiiv.com/v2/publications/${encodeURIComponent(s.publicationId!)}`, { headers: { ...json, authorization: `Bearer ${k.apiKey}` } }));
      return `beehiiv: ${((await res.json()) as { data?: { name?: string } }).data?.name ?? s.publicationId}`;
    }
    case "klaviyo": {
      const res = await ok(await call(`https://a.klaviyo.com/api/lists/${encodeURIComponent(s.listId!)}`, { headers: { accept: "application/vnd.api+json", revision: "2024-10-15", authorization: `Klaviyo-API-Key ${k.apiKey}` } }));
      return `Klaviyo: ${((await res.json()) as { data?: { attributes?: { name?: string } } }).data?.attributes?.name ?? s.listId}`;
    }
    case "flodesk": {
      await ok(await call("https://api.flodesk.com/v1/segments?per_page=1", { headers: { ...json, authorization: basic(k.apiKey!, "") } }));
      return `Flodesk${s.segmentId ? `, segment ${s.segmentId}` : ""}`;
    }
    case "sheets":
    case "webhook": {
      await ok(await postWebhook(s.url!, k.secret!, { event: "test", sentAt: new Date().toISOString() }));
      return kind === "sheets" ? "Google Sheets" : `Webhook: ${new URL(s.url!).hostname}`;
    }
  }
}

/** Adds one subscriber. Someone already on the list counts as done. */
async function deliver(kind: ConnectionKind, s: Settings, k: Secrets, d: Delivery): Promise<void> {
  const name = CONNECTION_INFO[kind].name;
  const check = async (res: Response, alreadyThere?: (body: string) => boolean) => {
    if (res.ok) return;
    const body = await res.clone().text().catch(() => "");
    if (alreadyThere?.(body)) return;
    throw new ServiceError("invalid_input", await reason(res, name));
  };
  switch (kind) {
    case "mailchimp":
      return deliverMailchimp(s, k, d);
    case "kit": {
      await check(await call("https://api.kit.com/v4/subscribers", { method: "POST", headers: { ...json, "x-kit-api-key": k.apiKey! }, body: JSON.stringify({ email_address: d.email, state: "active" }) }));
      if (s.tagId) await check(await call(`https://api.kit.com/v4/tags/${encodeURIComponent(s.tagId)}/subscribers`, { method: "POST", headers: { ...json, "x-kit-api-key": k.apiKey! }, body: JSON.stringify({ email_address: d.email }) }));
      return;
    }
    case "beehiiv":
      return check(
        await call(`https://api.beehiiv.com/v2/publications/${encodeURIComponent(s.publicationId!)}/subscriptions`, {
          method: "POST",
          headers: { ...json, authorization: `Bearer ${k.apiKey}` },
          body: JSON.stringify({ email: d.email, reactivate_existing: false, send_welcome_email: true, utm_source: "stomp.to", referring_site: d.page }),
        }),
      );
    case "klaviyo":
      return check(
        await call("https://a.klaviyo.com/api/profile-subscription-bulk-create-jobs", {
          method: "POST",
          headers: { "content-type": "application/vnd.api+json", accept: "application/vnd.api+json", revision: "2024-10-15", authorization: `Klaviyo-API-Key ${k.apiKey}` },
          body: JSON.stringify({
            data: {
              type: "profile-subscription-bulk-create-job",
              attributes: { custom_source: "stomp.to", profiles: { data: [{ type: "profile", attributes: { email: d.email, subscriptions: { email: { marketing: { consent: "SUBSCRIBED" } } } } }] } },
              relationships: { list: { data: { type: "list", id: s.listId } } },
            },
          }),
        }),
      );
    case "flodesk":
      return check(
        await call("https://api.flodesk.com/v1/subscribers", {
          method: "POST",
          headers: { ...json, authorization: basic(k.apiKey!, "") },
          body: JSON.stringify({ email: d.email, ...(s.segmentId && { segment_ids: [s.segmentId] }) }),
        }),
      );
    case "sheets":
    case "webhook":
      return check(await postWebhook(s.url!, k.secret!, { event: "subscriber.confirmed", email: d.email, phone: d.phone, page: d.page, confirmedAt: new Date(d.confirmedAt).toISOString() }));
  }
}

const memberExists = (body: string) => /Member Exists/i.test(body);

/**
 * Adds one person to the Mailchimp audience. A subscriber goes in as subscribed, with today's exact request. Anyone else
 * goes in as transactional (or pending, when the owner chose to have Mailchimp ask), with their kind's tag. Someone
 * already in the audience keeps their status and fields and only gains tags, with one exception: a subscriber Mailchimp
 * holds as transactional or pending under one of our contact tags is now subscribed, since they confirmed on the page.
 */
async function deliverMailchimp(s: Settings, k: Secrets, d: Delivery): Promise<void> {
  const list = `/lists/${encodeURIComponent(s.listId!)}`;
  const fail = async (res: Response) => {
    throw new ServiceError("invalid_input", await reason(res, "Mailchimp"));
  };
  const tagged = async (hash: string, tags: string[], notThere: "done" | "fail") => {
    const res = await mailchimpFetch(k.apiKey!, `${list}/members/${hash}/tags`, { method: "POST", body: JSON.stringify({ tags: tags.map((name) => ({ name, status: "active" })) }) });
    if (!res.ok && !(res.status === 404 && notThere === "done")) await fail(res);
  };
  if (d.what === "subscribers") {
    const tags = [AUDIENCE_INFO.subscribers.tag, ...d.extraTags];
    const res = await mailchimpFetch(k.apiKey!, `${list}/members`, { method: "POST", body: JSON.stringify({ email_address: d.email, status: "subscribed", tags }) });
    if (res.ok) return;
    if (!memberExists(await res.clone().text().catch(() => ""))) return fail(res);
    // Already there. A connection that sends only subscribers, on one page, stops here, as it always did.
    if (subscribersOnly(sendsOf(s)) && !d.extraTags.length) return;
    const hash = await subscriberHash(d.email);
    const found = await mailchimpFetch(k.apiKey!, `${list}/members/${hash}?fields=status,tags`);
    if (!found.ok) return fail(found);
    const member = (await found.json()) as { status?: string; tags?: { name?: string }[] };
    const ours = (member.tags ?? []).some((t) => !!t.name && CONTACT_TAGS.has(t.name));
    if ((member.status === "transactional" || member.status === "pending") && ours) {
      const up = await mailchimpFetch(k.apiKey!, `${list}/members/${hash}`, { method: "PATCH", body: JSON.stringify({ status: "subscribed" }) });
      if (!up.ok) return fail(up);
    }
    return tagged(hash, tags, "fail");
  }
  const tags = [AUDIENCE_INFO[d.what].tag, ...d.extraTags];
  const merge = nameMerge(d.name, nameFieldsOf(s));
  const res = await mailchimpFetch(k.apiKey!, `${list}/members?skip_merge_validation=true`, {
    method: "POST",
    body: JSON.stringify({ email_address: d.email, status: memberStatus(d.what, optInOf(s)), tags, ...(merge && { merge_fields: merge }) }),
  });
  if (res.ok) return;
  if (!memberExists(await res.clone().text().catch(() => ""))) return fail(res);
  // Already there: only tags change, never their status or fields.
  return tagged(await subscriberHash(d.email), tags, "done");
}

// --- Managing connections ------------------------------------------------------------------------

type Row = typeof connections.$inferSelect;
type Account = typeof accountConnections.$inferSelect;
const settingsOf = (r: Row) => JSON.parse(r.settingsJson) as Settings;

const NOT_YOURS = "Only the person who added this connection can change it.";
const CHOOSE_MINE = "Choose pages you own or help run as an admin, including this one.";
const NOT_FOUND = "That connection doesn't exist.";

/** How one that covers several pages looks to `viewerId`: its scope, the pages it covers, and who made it. */
type AccountView = { account: Account; pages: string[]; removed: { id: string; handle: string }[]; makerEmail: string | null; viewerId?: string };

const view = (r: Row, a?: AccountView): ConnectionView => ({
  id: r.id,
  kind: r.kind,
  label: r.label,
  lastOkAt: r.lastOkAt,
  lastError: r.lastError,
  lastErrorAt: r.lastErrorAt,
  createdAt: r.createdAt,
  sends: sendsOf(settingsOf(r)),
  optIn: optInOf(settingsOf(r)),
  scope: a ? a.account.scope : "page",
  pages: a ? a.pages.length : null,
  pageIds: a && a.viewerId === a.account.userId ? a.pages : null,
  removedFrom: a && a.viewerId === a.account.userId ? a.removed : null,
  addedBy: a && a.viewerId !== a.account.userId ? a.makerEmail : null,
  canEdit: !a || a.viewerId === a.account.userId,
  backfill: null,
});

// --- Connections that cover several pages --------------------------------------------------------

/*
 * A Mailchimp connection can cover every page its maker can admin ("all", now and later) or chosen ones ("pages"). It's
 * stored on the page it was made on, with a row in account_connections; which pages it covers is worked out live, so
 * losing admin on a page, or a page turning on Require passkeys (when it wasn't made in a passkey session), stops it
 * there at once. Another admin can take it off their page (an excluded row for "all"; their page's row goes for
 * "pages"). Only its maker can change it, send everyone so far through it, or remove it everywhere. It counts as one
 * connection on each page it covers.
 */

/** account_connections rows; none before migration 0017. */
async function accountRows(db: Db, where: SQL | undefined): Promise<Account[]> {
  try {
    return await db.select().from(accountConnections).where(where);
  } catch (e) {
    if (missingTable(e)) return [];
    throw e;
  }
}

/** The account_connections row of a connection that covers several pages, or null for a page's own. */
export async function accountOf(db: Db, connectionId: string): Promise<Account | null> {
  return (await accountRows(db, eq(accountConnections.connectionId, connectionId)))[0] ?? null;
}

/**
 * Everyone who can admin the page: its owner and its admins, and the staff of any of them that has Agency (staff take
 * the account's role, an owner's as admin, as accessiblePages works it out).
 */
export async function pageAdminIds(db: Db, pageId: string): Promise<string[]> {
  const admins = (await listPeople(db, pageId)).people.filter((p) => canAdmin(p.role)).map((p) => p.userId);
  const staff = await staffOfAccounts(db, admins);
  return [...new Set([...admins, ...staff.map((s) => s.staffUserId)])];
}

const adminPagesOf = async (db: Db, userId: string) => (await accessiblePages(db, userId)).filter((p) => canAdmin(p.role));

/**
 * For an Agency account, how many connections covering several pages it may have (Agency's `connections`); null for
 * anyone else. An Agency's own such connections don't count against its client pages, so adding one skips the pages'
 * check. Connections its staff make count as anyone's do.
 */
export async function agencyConnectionAllowance(env: Env, userId: string): Promise<number | null> {
  return (await platformBilling(env).isAgency(userId)) ? limitsFor(env, "agency").connections : null;
}

/** Which of these pages require passkeys. None before the passkeys migration. */
async function passkeyPagesAmong(db: Db, pageIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < pageIds.length; i += 90) {
    const rows = await orEmpty(
      () =>
        db
          .select({ pageId: pageSecurity.pageId })
          .from(pageSecurity)
          .where(and(eq(pageSecurity.requirePasskey, true), inArray(pageSecurity.pageId, pageIds.slice(i, i + 90)))),
      [] as { pageId: string }[],
    );
    for (const r of rows) out.add(r.pageId);
  }
  return out;
}

/**
 * The pages a connection like this would cover: the maker's admin pages (staff pages included), all or the chosen ones,
 * never one an admin there took it off (excluded, in either scope), and leaving out pages that require passkeys unless
 * it was made in a passkey session.
 */
async function wouldCover(db: Db, o: { userId: string; scope: "all" | "pages"; madeWithPasskey: boolean; included: Set<string>; excluded: Set<string> }): Promise<string[]> {
  const mine = (await adminPagesOf(db, o.userId)).map((p) => p.pageId).filter((id) => !o.excluded.has(id) && (o.scope === "all" || o.included.has(id)));
  if (o.madeWithPasskey) return mine;
  const locked = await passkeyPagesAmong(db, mine);
  return mine.filter((id) => !locked.has(id));
}

async function choicesOf(db: Db, connectionId: string): Promise<{ included: Set<string>; excluded: Set<string> }> {
  const rows = await db.select().from(connectionPages).where(eq(connectionPages.connectionId, connectionId));
  return { included: new Set(rows.filter((r) => !r.excluded).map((r) => r.pageId)), excluded: new Set(rows.filter((r) => r.excluded).map((r) => r.pageId)) };
}

async function coveredBy(db: Db, a: Account): Promise<string[]> {
  return wouldCover(db, { ...a, ...(await choicesOf(db, a.connectionId)) });
}

/** The pages a connection reaches now: its own page, or every page one covering several pages covers. */
export async function pagesCoveredBy(db: Db, connectionId: string): Promise<string[]> {
  const a = await accountOf(db, connectionId);
  if (a) return coveredBy(db, a);
  const row = await db.query.connections.findFirst({ columns: { pageId: true }, where: eq(connections.id, connectionId) });
  return row ? [row.pageId] : [];
}

/** Whether one covering several pages covers this page now (`admins`: the page's admins, when already read). */
async function coversPage(db: Db, a: Account, pageId: string, admins?: string[]): Promise<boolean> {
  if (!(admins ?? (await pageAdminIds(db, pageId))).includes(a.userId)) return false;
  const choice = await db.query.connectionPages.findFirst({ where: and(eq(connectionPages.connectionId, a.connectionId), eq(connectionPages.pageId, pageId)) });
  // Taken off by an admin there (either scope), or, for chosen pages, not chosen.
  if (choice?.excluded || (a.scope === "pages" && !choice)) return false;
  return a.madeWithPasskey || !(await pageRequiresPasskey(db, pageId));
}

/** Whether a connection reaches this page now. */
export async function covers(db: Db, connectionId: string, pageId: string): Promise<boolean> {
  const a = await accountOf(db, connectionId);
  if (a) return coversPage(db, a, pageId);
  return !!(await db.query.connections.findFirst({ columns: { id: true }, where: and(eq(connections.id, connectionId), eq(connections.pageId, pageId)) }));
}

/** The connections on a page: its own, and those covering several pages that cover it (not ones only stored here). */
async function connectionsOn(db: Db, pageId: string): Promise<{ rows: Row[]; accounts: Map<string, Account> }> {
  let stored: Row[];
  try {
    stored = await db.select().from(connections).where(eq(connections.pageId, pageId));
  } catch (e) {
    if (missingTable(e)) return { rows: [], accounts: new Map() };
    throw e;
  }
  const storedHere = stored.length ? new Set((await accountRows(db, inArray(accountConnections.connectionId, stored.map((r) => r.id)))).map((a) => a.connectionId)) : new Set<string>();
  const own = stored.filter((r) => !storedHere.has(r.id));
  const admins = await pageAdminIds(db, pageId);
  const candidates = admins.length ? await accountRows(db, inArray(accountConnections.userId, admins)) : [];
  const covering: Account[] = [];
  for (const a of candidates) if (await coversPage(db, a, pageId, admins)) covering.push(a);
  const theirs = covering.length ? await db.select().from(connections).where(inArray(connections.id, covering.map((a) => a.connectionId))) : [];
  return { rows: [...own, ...theirs].sort((x, y) => x.createdAt - y.createdAt), accounts: new Map(covering.map((a) => [a.connectionId, a])) };
}

/** Views of rows on a page, from `viewerId`'s side: one covering several pages says how many and who made it. */
async function viewsOf(db: Db, rows: Row[], accounts: Map<string, Account>, viewerId?: string): Promise<ConnectionView[]> {
  const makers = [...new Set([...accounts.values()].map((a) => a.userId))];
  const emails = new Map(makers.length ? (await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, makers))).map((u) => [u.id, u.email]) : []);
  return Promise.all(
    rows.map(async (r) => {
      const account = accounts.get(r.id);
      if (!account) return view(r);
      const removed = account.userId === viewerId ? await removedFor(db, account) : [];
      return view(r, { account, pages: await coveredBy(db, account), removed, makerEmail: emails.get(account.userId) ?? null, viewerId });
    }),
  );
}

/** The maker's pages an admin there took this connection off, for its maker to see. */
async function removedFor(db: Db, a: Account): Promise<{ id: string; handle: string }[]> {
  const { excluded } = await choicesOf(db, a.connectionId);
  if (!excluded.size) return [];
  return (await adminPagesOf(db, a.userId)).filter((p) => excluded.has(p.pageId)).map((p) => ({ id: p.pageId, handle: p.handle }));
}

/**
 * Connections covering several pages that an admin took off this page, while their maker still runs it: shown to the
 * page's admins, who can add one back (restoreConnection). Their maker can't.
 */
export async function connectionsRemovedFrom(db: Db, pageId: string, viewerId?: string): Promise<ConnectionView[]> {
  const admins = await pageAdminIds(db, pageId);
  const candidates = admins.length ? await accountRows(db, inArray(accountConnections.userId, admins)) : [];
  if (!candidates.length) return [];
  const off = new Set(
    (
      await db
        .select({ id: connectionPages.connectionId })
        .from(connectionPages)
        .where(and(eq(connectionPages.pageId, pageId), eq(connectionPages.excluded, true), inArray(connectionPages.connectionId, candidates.map((a) => a.connectionId))))
    ).map((r) => r.id),
  );
  const locked = off.size ? await pageRequiresPasskey(db, pageId) : false;
  const accounts = candidates.filter((a) => off.has(a.connectionId) && (a.madeWithPasskey || !locked));
  if (!accounts.length) return [];
  const rows = await db.select().from(connections).where(inArray(connections.id, accounts.map((a) => a.connectionId)));
  return viewsOf(db, rows, new Map(accounts.map((a) => [a.connectionId, a])), viewerId);
}

/** The page's connections, oldest first. `viewerId` is who is looking (it decides addedBy and canEdit). */
export async function listConnections(db: Db, pageId: string, viewerId?: string): Promise<ConnectionView[]> {
  const { rows, accounts } = await connectionsOn(db, pageId);
  return viewsOf(db, rows, accounts, viewerId);
}

/**
 * How many connections a page has as its plan counts them: its own, and each covering it, except those an Agency
 * account made itself when this is one of its client pages.
 */
export async function countedConnections(env: Env, pageId: string): Promise<number> {
  const db = getDb(env.DB);
  const { rows, accounts } = await connectionsOn(db, pageId);
  const makers = [...new Set([...accounts.values()].map((a) => a.userId))];
  const agencies = makers.length ? await platformBilling(env).agenciesAmong(makers) : new Set<string>();
  const clientOf = new Set<string>();
  for (const id of agencies) if ((await clientPagesOf(db, id)).some((p) => p.pageId === pageId)) clientOf.add(id);
  return rows.filter((r) => {
    const a = accounts.get(r.id);
    return !a || !clientOf.has(a.userId);
  }).length;
}

const handlesList = (handles: string[]) => {
  const at = handles.map((h) => `@${h}`);
  if (at.length <= 2) return at.join(" and ");
  if (at.length === 3) return `${at[0]}, ${at[1]} and ${at[2]}`;
  return `${at[0]}, ${at[1]} and ${at.length - 2} more`;
};

/**
 * Room for one more connection that covers several pages on each of `pageIds`, or, for an Agency's own, room in the
 * Agency's number of them (`adding` a new one). Checked only when it's added or covers new pages.
 */
async function assertRoomFor(env: Env, makerId: string, pageIds: string[], adding: boolean): Promise<void> {
  const db = getDb(env.DB);
  const allowance = await agencyConnectionAllowance(env, makerId);
  if (allowance !== null) {
    if (adding && (await accountRows(db, eq(accountConnections.userId, makerId))).length >= allowance) {
      throw new ServiceError("limit_reached", `An Agency account can have up to ${allowance} connections that cover several pages.`);
    }
    return;
  }
  const full: { pageId: string; n: number; plan: Awaited<ReturnType<typeof pageLimits>>["plan"] }[] = [];
  for (const pageId of pageIds) {
    const [n, { plan, limits }] = await Promise.all([countedConnections(env, pageId), pageLimits(env, pageId)]);
    if (n >= limits.connections) full.push({ pageId, n: limits.connections, plan });
  }
  if (!full.length) return;
  const handles = await db.select({ id: pages.id, handle: pages.handle }).from(pages).where(inArray(pages.id, full.slice(0, 50).map((f) => f.pageId)));
  const names = full.map((f) => handles.find((h) => h.id === f.pageId)?.handle ?? "a page");
  throw new ServiceError(
    "limit_reached",
    `${handlesList(names)} can't take another connection (a page can send to up to ${full[0]!.n} places). Choose other pages, or remove a connection there first.${raisedBy(env, full[0]!.plan, "connections")}`,
  );
}

/** The chosen pages' rows, in statements small enough for D1 (100 values each). */
const choiceRows = (db: Db, connectionId: string, pageIds: string[]) =>
  Array.from({ length: Math.ceil(pageIds.length / 30) }, (_, i) => db.insert(connectionPages).values(pageIds.slice(i * 30, (i + 1) * 30).map((pageId) => ({ connectionId, pageId, excluded: false }))));

/**
 * Moves the connections covering several pages that are stored on `pageId` to another page they cover, before that page
 * goes; one that covers no other page goes with it. Nothing deletes pages in the core yet: a path that does calls this
 * first.
 */
export async function rehomeAccountConnections(db: Db, pageId: string): Promise<void> {
  const stored = await db.select({ id: connections.id }).from(connections).where(eq(connections.pageId, pageId));
  if (!stored.length) return;
  for (const a of await accountRows(db, inArray(accountConnections.connectionId, stored.map((r) => r.id)))) {
    const next = (await coveredBy(db, a)).find((id) => id !== pageId);
    if (next) await db.update(connections).set({ pageId: next }).where(eq(connections.id, a.connectionId));
    else await db.delete(connections).where(eq(connections.id, a.connectionId));
  }
}

// --- Adding, changing and removing ---------------------------------------------------------------

/**
 * Checks the details with the tool, then saves them, keys encrypted. Webhooks get a signing secret,
 * returned this once so the owner can verify our requests. A Mailchimp connection can cover several pages (`scope`):
 * the maker's (`actor`) admin pages, all of them or chosen ones that include this one, each with room for it.
 */
export async function addConnection(env: Env, pageId: string, input: ConnectionInput, actor?: ConnectionActor): Promise<{ connection: ConnectionView; signingSecret?: string }> {
  const db = getDb(env.DB);
  if (!(await connectionsReady(env))) throw new ServiceError("not_ready", "Connections are almost ready. Try again in a little while.");
  const sends = AUDIENCE_KINDS.filter((k) => (input.sends ?? ["subscribers"]).includes(k));
  const scope = input.scope ?? "page";
  if ((!subscribersOnly(sends) || scope !== "page") && !(await contactKindsReady(env))) throw new ServiceError("not_ready", CONTACTS_NOT_READY);
  let chosen: string[] = [];
  if (scope === "page") {
    // Checked only when adding: a page over its plan's number (its Pro ended) keeps the connections it has.
    const [n, { plan, limits }] = await Promise.all([countedConnections(env, pageId), pageLimits(env, pageId)]);
    if (n >= limits.connections) {
      throw new ServiceError("limit_reached", `A page can send subscribers to up to ${limits.connections} places.${raisedBy(env, plan, "connections")}`);
    }
  } else {
    if (!actor) throw new ServiceError("unauthorized", NOT_YOURS);
    const mine = new Set((await adminPagesOf(db, actor.userId)).map((p) => p.pageId));
    chosen = scope === "pages" ? [...new Set(input.pageIds ?? [])] : [];
    if (!mine.has(pageId) || chosen.some((id) => !mine.has(id)) || (scope === "pages" && !chosen.includes(pageId))) throw new ServiceError("invalid_input", CHOOSE_MINE);
    const reach = await wouldCover(db, { userId: actor.userId, scope, madeWithPasskey: actor.passkey, included: new Set(chosen), excluded: new Set() });
    await assertRoomFor(env, actor.userId, reach, true);
  }
  const fields = CONNECTION_INFO[input.kind].fields;
  const settings: Settings = {};
  const secrets: Secrets = {};
  for (const f of fields) {
    const v = input.values[f.key]?.trim();
    if (v) (f.secret ? secrets : settings)[f.key] = v;
  }
  const hook = input.kind === "webhook" || input.kind === "sheets";
  if (hook) {
    await assertLinkAllowed(settings.url!);
    secrets.secret = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const label = await probe(input.kind, settings, secrets);
  const nameFields = input.kind === "mailchimp" && !subscribersOnly(sends) ? await mailchimpNameFields(settings, secrets) : [];
  const stored = withOptions(settings, { sends, optIn: input.kind === "mailchimp" && !!input.optIn, nameFields });
  const now = Date.now();
  const row: Row = { id: newId(), pageId, kind: input.kind, label: label.slice(0, 120), settingsJson: JSON.stringify(stored), secretEnc: await seal(env, secrets), lastOkAt: now, lastError: null, lastErrorAt: null, createdAt: now };
  if (scope === "page" || !actor) {
    await db.insert(connections).values(row);
    return { connection: view(row), ...(input.kind === "webhook" && { signingSecret: secrets.secret }) };
  }
  const account: Account = { connectionId: row.id, userId: actor.userId, scope, madeWithPasskey: actor.passkey, createdAt: now };
  await db.batch([db.insert(connections).values(row), db.insert(accountConnections).values(account), ...choiceRows(db, row.id, chosen)]);
  const [maker] = await db.select({ email: users.email }).from(users).where(eq(users.id, actor.userId));
  return { connection: view(row, { account, pages: await coveredBy(db, account), removed: [], makerEmail: maker?.email ?? null, viewerId: actor.userId }) };
}

/** A connection that reaches this page (its own, or one covering it), with its account row when it covers several. */
async function connectionFor(db: Db, pageId: string, id: string): Promise<{ row: Row; account: Account | null }> {
  const row = await db.query.connections.findFirst({ where: eq(connections.id, id) });
  if (!row) throw new ServiceError("not_found", NOT_FOUND);
  const account = await accountOf(db, id);
  if (account ? !(await coversPage(db, account, pageId)) : row.pageId !== pageId) throw new ServiceError("not_found", NOT_FOUND);
  return { row, account };
}

/** A connection that reaches this page, or not_found. */
export async function connectionOnPage(db: Db, pageId: string, id: string): Promise<Row> {
  return (await connectionFor(db, pageId, id)).row;
}

/** The view of one connection on this page, from `viewerId`'s side. */
async function viewOn(db: Db, row: Row, account: Account | null, viewerId?: string): Promise<ConnectionView> {
  return (await viewsOf(db, [row], account ? new Map([[row.id, account]]) : new Map(), viewerId))[0]!;
}

/**
 * Changes who a connection sends and whether Mailchimp asks non-subscribers first. Choosing more than subscribers reads
 * the audience's name fields again. A connection made for one page stays on it. One covering several pages can change
 * which (only by its maker), and pages it newly covers need room for it.
 */
export async function updateConnection(env: Env, pageId: string, id: string, patch: ConnectionOptions, actor: ConnectionActor): Promise<ConnectionView> {
  const db = getDb(env.DB);
  const { row, account } = await connectionFor(db, pageId, id);
  if (account && account.userId !== actor.userId) throw new ServiceError("unauthorized", NOT_YOURS);
  if (!account && patch.scope && patch.scope !== "page") throw new ServiceError("invalid_input", "A connection made for one page stays on that page. Add a new one to cover several pages.");
  if (account && patch.scope === "page") throw new ServiceError("invalid_input", "This connection covers several pages. Choose its pages, or add a new one for this page.");
  const settings = settingsOf(row);
  const sends = patch.sends ? AUDIENCE_KINDS.filter((k) => patch.sends!.includes(k)) : sendsOf(settings);
  if (row.kind !== "mailchimp" && !subscribersOnly(sends)) throw new ServiceError("invalid_input", "Only Mailchimp can get contacts and message senders for now.");
  const optIn = row.kind === "mailchimp" && (patch.optIn ?? optInOf(settings));
  let nameFields = nameFieldsOf(settings);
  if (!subscribersOnly(sends)) {
    if (!(await contactKindsReady(env))) throw new ServiceError("not_ready", CONTACTS_NOT_READY);
    nameFields = await mailchimpNameFields(settings, await open(env, row.secretEnc));
  }
  let next = account;
  const writes: BatchItem<"sqlite">[] = [];
  if (account && (patch.scope || patch.pageIds)) {
    const scope = (patch.scope ?? account.scope) as "all" | "pages";
    const before = await choicesOf(db, id);
    const chosen = scope === "pages" ? [...new Set(patch.pageIds ?? [...before.included])] : [];
    const mine = new Set((await adminPagesOf(db, actor.userId)).map((p) => p.pageId));
    if (scope === "pages" && (!chosen.includes(pageId) || chosen.some((p) => !mine.has(p)))) throw new ServiceError("invalid_input", CHOOSE_MINE);
    // A page an admin took it off stays off, whatever the maker changes: only that page's admins can add it back.
    const off = chosen.filter((p) => before.excluded.has(p));
    if (off.length) {
      const [first] = await db.select({ handle: pages.handle }).from(pages).where(eq(pages.id, off[0]!));
      throw new ServiceError("invalid_input", `An admin of @${first?.handle ?? "that page"} took this connection off it. Only they can add it back.`);
    }
    const was = new Set(await coveredBy(db, account));
    const reach = await wouldCover(db, { ...account, scope, included: new Set(chosen), excluded: before.excluded });
    await assertRoomFor(env, actor.userId, reach.filter((p) => !was.has(p)), false);
    next = { ...account, scope };
    writes.push(
      db.update(accountConnections).set({ scope }).where(eq(accountConnections.connectionId, id)),
      // The chosen pages are written again; the pages admins took it off keep their rows.
      db.delete(connectionPages).where(and(eq(connectionPages.connectionId, id), eq(connectionPages.excluded, false))),
      ...choiceRows(db, id, chosen),
    );
  }
  const settingsJson = JSON.stringify(withOptions(settings, { sends, optIn, nameFields }));
  await db.batch([db.update(connections).set({ settingsJson }).where(eq(connections.id, id)), ...writes]);
  return viewOn(db, { ...row, settingsJson }, next, actor.userId);
}

/** Checks a saved connection again and records the result. One covering several pages is checked only by its maker. */
export async function testConnection(env: Env, pageId: string, id: string, actorId?: string): Promise<ConnectionView> {
  const db = getDb(env.DB);
  const { row, account } = await connectionFor(db, pageId, id);
  if (account && account.userId !== actorId) throw new ServiceError("unauthorized", NOT_YOURS);
  try {
    await probe(row.kind, JSON.parse(row.settingsJson) as Settings, await open(env, row.secretEnc));
    await db.update(connections).set({ lastOkAt: Date.now(), lastError: null, lastErrorAt: null }).where(eq(connections.id, id));
  } catch (e) {
    const message = e instanceof ServiceError ? e.message : "It didn't work. Try again in a minute.";
    await db.update(connections).set({ lastError: message, lastErrorAt: Date.now() }).where(eq(connections.id, id));
  }
  const fresh = await db.query.connections.findFirst({ where: eq(connections.id, id) });
  return viewOn(db, fresh ?? row, account, actorId);
}

/**
 * Removes a connection: a page's own, or one covering several pages when its maker removes it, goes everywhere. When
 * another admin removes one covering several pages, it only leaves their page (and goes if that was its last page).
 */
export async function removeConnection(db: Db, pageId: string, id: string, actorId: string): Promise<"page" | "everywhere"> {
  const { account } = await connectionFor(db, pageId, id);
  if (!account || account.userId === actorId) {
    await db.delete(connectionJobs).where(eq(connectionJobs.connectionId, id));
    await db.delete(connections).where(eq(connections.id, id));
    return "everywhere";
  }
  // Marked, in either scope, so its maker can't put it back: only this page's admins can (restoreConnection).
  await db.batch([
    db.insert(connectionPages).values({ connectionId: id, pageId, excluded: true }).onConflictDoUpdate({ target: [connectionPages.connectionId, connectionPages.pageId], set: { excluded: true } }),
    db.delete(connectionJobs).where(and(eq(connectionJobs.connectionId, id), eq(connectionJobs.pageId, pageId))),
  ]);
  if (account.scope === "pages" && !(await coveredBy(db, account)).length) await db.delete(connections).where(eq(connections.id, id));
  return "page";
}

/**
 * Puts a connection covering several pages back on this page, after an admin took it off: by one of the page's admins,
 * never its maker, and only with room for it here.
 */
export async function restoreConnection(env: Env, pageId: string, id: string, actorId: string): Promise<ConnectionView> {
  const db = getDb(env.DB);
  const account = await accountOf(db, id);
  const row = await db.query.connections.findFirst({ where: eq(connections.id, id) });
  const choice = account && (await db.query.connectionPages.findFirst({ where: and(eq(connectionPages.connectionId, id), eq(connectionPages.pageId, pageId)) }));
  if (!account || !row || !choice?.excluded || !(await pageAdminIds(db, pageId)).includes(account.userId)) throw new ServiceError("not_found", NOT_FOUND);
  if (account.userId === actorId) throw new ServiceError("unauthorized", "An admin of this page took this connection off it, so only they can add it back.");
  await assertRoomFor(env, account.userId, [pageId], false);
  if (account.scope === "all") await db.delete(connectionPages).where(and(eq(connectionPages.connectionId, id), eq(connectionPages.pageId, pageId)));
  else await db.update(connectionPages).set({ excluded: false }).where(and(eq(connectionPages.connectionId, id), eq(connectionPages.pageId, pageId)));
  return viewOn(db, row, account, actorId);
}

// --- Deliveries ----------------------------------------------------------------------------------

/**
 * Sends a newly confirmed subscriber everywhere the page sends them: its connections and its webhooks. Connections get
 * a job each, tried right away.
 */
export async function sendNewSubscriber(env: Env, subscriberId: string, origin: string): Promise<void> {
  const db = getDb(env.DB);
  const sub = await db.query.subscribers.findFirst({ where: eq(subscribers.id, subscriberId) });
  if (!sub || sub.status !== "confirmed") return;
  let phone: string | null = null;
  try {
    phone = (await db.query.subscriberPhones.findFirst({ where: eq(subscriberPhones.subscriberId, subscriberId) }))?.phone ?? null;
  } catch (e) {
    if (!missingTable(e)) throw e;
  }
  await emitEvent(env, sub.pageId, "subscriber.confirmed", async () => subscriberData(sub, phone));
  const list = (await listConnections(db, sub.pageId)).filter((c) => c.sends.includes("subscribers"));
  if (!list.length || !env.INTEGRATIONS_KEY) return;
  const now = Date.now();
  const jobs = list.map((c) => ({ id: newId(), connectionId: c.id, pageId: sub.pageId, email: sub.email, phone, attempts: 0, nextAt: now, createdAt: now }));
  try {
    await insertJobs(db, jobs, { what: "subscribers", name: null });
  } catch (e) {
    // Before migration 0017 there are no kinds: every job is a subscriber, as it always was.
    if (!missingTable(e)) throw e;
    await db.batch(asBatch(inParts(jobs).map((part) => db.insert(connectionJobs).values(part))));
  }
  await runDueJobs(env, origin, sub.pageId);
}

type NewJob = typeof connectionJobs.$inferInsert & { id: string };

/** Jobs a statement inserts: each binds 8 values, and D1 takes up to 100 in one statement. */
const JOBS_PER_INSERT = 12;
const inParts = <T>(list: T[], n = JOBS_PER_INSERT) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
const asBatch = (items: BatchItem<"sqlite">[]) => items as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

/** Jobs and their kind, in one batch of small statements: a job is never saved without what it sends. */
async function insertJobs(db: Db, jobs: NewJob[], kind: { what: AudienceKind; name: string | null }): Promise<void> {
  if (!jobs.length) return;
  await db.batch(
    asBatch(inParts(jobs).flatMap((part) => [db.insert(connectionJobs).values(part), db.insert(connectionJobMeta).values(part.map((j) => ({ jobId: j.id, what: kind.what, name: kind.name })))])),
  );
}

/**
 * Sends a swap, a contact or a message sender to every Mailchimp connection on the page that sends that kind: a job
 * each, with its kind in connection_job_meta, saved together so a job can never go without its kind (and be sent as a
 * subscriber). Then tries them at once; with no address for the site (a cron run without SITE_URL), the hourly cron
 * sends them. Only people with an email go. Runs after the answer (later.ts) and never throws: a failure is logged.
 */
export async function queueContact(env: Env, pageId: string, person: { what: Exclude<AudienceKind, "subscribers">; email: string | null; name: string | null }): Promise<void> {
  const email = person.email?.trim();
  if (!email || !env.INTEGRATIONS_KEY) return;
  await later(`Sending a contact to Mailchimp for page ${pageId}`, async () => {
    try {
      const db = getDb(env.DB);
      const list = (await listConnections(db, pageId)).filter((c) => c.kind === "mailchimp" && c.sends.includes(person.what));
      if (!list.length) return;
      const now = Date.now();
      const jobs = list.map((c) => ({ id: newId(), connectionId: c.id, pageId, email, phone: null, attempts: 0, nextAt: now, createdAt: now }));
      await insertJobs(db, jobs, { what: person.what, name: person.name?.trim() || null });
      const origin = currentOrigin();
      if (origin) await runDueJobs(env, origin, pageId);
    } catch (e) {
      console.error(`Connections: a ${person.what} contact for page ${pageId} wasn't queued: ${String((e as { cause?: unknown })?.cause ?? e).slice(0, 300)}`);
    }
  });
}

/** How long a runner holds a job it's sending: another runner skips it meanwhile, and the cron takes it back after. */
const LEASE_MS = 10 * 60_000;

type DueJob = typeof connectionJobs.$inferSelect & { what: AudienceKind | null; name: string | null };

/**
 * Due jobs with their kind, read in the same statement, so a job and its kind are always seen together. Before
 * migration 0017 there are no kinds and every job is a subscriber (a contact can't be queued without the table).
 */
async function dueJobs(db: Db, pageId?: string): Promise<DueJob[]> {
  const due = pageId ? and(eq(connectionJobs.pageId, pageId), lte(connectionJobs.nextAt, Date.now())) : lte(connectionJobs.nextAt, Date.now());
  try {
    const rows = await db
      .select({ job: connectionJobs, what: connectionJobMeta.what, name: connectionJobMeta.name })
      .from(connectionJobs)
      .leftJoin(connectionJobMeta, eq(connectionJobMeta.jobId, connectionJobs.id))
      .where(due)
      .orderBy(asc(connectionJobs.nextAt))
      .limit(50);
    return rows.map((r) => ({ ...r.job, what: r.what, name: r.name }));
  } catch (e) {
    if (!missingTable(e)) throw e;
  }
  try {
    const rows = await db.select().from(connectionJobs).where(due).orderBy(asc(connectionJobs.nextAt)).limit(50);
    return rows.map((j) => ({ ...j, what: "subscribers" as const, name: null }));
  } catch (e) {
    if (missingTable(e)) return [];
    throw e;
  }
}

/**
 * Tries every due delivery (for one page, or all for the cron). Failures wait longer each time. Each job is claimed
 * before it's sent (its next try moved past the lease, only if no one else has), so two runners never send one twice.
 */
export async function runDueJobs(env: Env, origin: string, pageId?: string): Promise<{ sent: number; failed: number }> {
  if (!env.INTEGRATIONS_KEY) return { sent: 0, failed: 0 };
  const db = getDb(env.DB);
  const jobs = await dueJobs(db, pageId);
  let sent = 0;
  let failed = 0;
  const ids = [...new Set(jobs.map((j) => j.connectionId))];
  const accounts = new Map(ids.length ? (await accountRows(db, inArray(accountConnections.connectionId, ids))).map((a) => [a.connectionId, a]) : []);
  for (const job of jobs) {
    const conn = await db.query.connections.findFirst({ where: eq(connections.id, job.connectionId) });
    const settings = conn ? (JSON.parse(conn.settingsJson) as Settings) : null;
    const account = accounts.get(job.connectionId);
    // A job without a kind is a subscriber, queued before migration 0017, when subscribers were the only jobs. That's
    // safe now: every job since is written with its kind in one batch (insertJobs), the kind is read in the same
    // statement as its job (dueJobs), and a job is claimed before it's sent, so a job another runner already sent (and
    // deleted, kind and all) can't be claimed and sent again as a subscriber.
    const what: AudienceKind = job.what ?? "subscribers";
    // Gone, no longer sending this kind (the owner changed what it sends), or no longer covering the page (its maker
    // lost admin there, say): the job goes, unsent.
    if (!conn || !settings || !sendsOf(settings).includes(what) || (account && !(await coversPage(db, account, job.pageId)))) {
      await db.delete(connectionJobs).where(eq(connectionJobs.id, job.id));
      continue;
    }
    const claimed = await db
      .update(connectionJobs)
      .set({ nextAt: Date.now() + LEASE_MS })
      .where(and(eq(connectionJobs.id, job.id), eq(connectionJobs.nextAt, job.nextAt)))
      .returning({ id: connectionJobs.id });
    if (!claimed.length) continue;
    const kind = { what, name: job.name };
    const handle = (await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, job.pageId) }))?.handle ?? "";
    // One covering several pages tags each person with their page and kind: stomp.to/maya, or stomp.to/maya swap.
    const extraTags = account && handle ? [pageTag(`${hostOf(origin)}/${handle}`, kind.what)] : [];
    try {
      await deliver(conn.kind, settings, await open(env, conn.secretEnc), { email: job.email, phone: job.phone, page: `${origin}/${handle}`, confirmedAt: job.createdAt, ...kind, extraTags });
      await db.delete(connectionJobs).where(eq(connectionJobs.id, job.id));
      await db.update(connections).set({ lastOkAt: Date.now(), lastError: null, lastErrorAt: null }).where(eq(connections.id, conn.id));
      sent++;
    } catch (e) {
      failed++;
      const message = e instanceof ServiceError ? e.message : "It didn't work.";
      const attempts = job.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) await db.delete(connectionJobs).where(eq(connectionJobs.id, job.id));
      else await db.update(connectionJobs).set({ attempts, nextAt: Date.now() + Math.min(24, 0.25 * 2 ** attempts) * 3_600_000 }).where(eq(connectionJobs.id, job.id));
      const gaveUp = attempts >= MAX_ATTEMPTS ? ` We stopped trying for ${job.email}.` : " We'll try again.";
      await db.update(connections).set({ lastError: (message + gaveUp).slice(0, 400), lastErrorAt: Date.now() }).where(eq(connections.id, conn.id));
    }
  }
  return { sent, failed };
}
