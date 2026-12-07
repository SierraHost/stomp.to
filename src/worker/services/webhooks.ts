import { and, asc, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import {
  type EventData, PAGE_CHANGE_GAP_MS, PAGE_CHANGE_MAX, type PageChange, WEBHOOK_EVENTS, WEBHOOK_FORMAT, WEBHOOK_HOLD_DAYS, WEBHOOK_LOG_DAYS, WEBHOOK_LOG_SIZE, WEBHOOK_PAUSE_AFTER, WEBHOOK_RETRY_DAYS, WEBHOOK_TEST_EVENT, WEBHOOK_TIMEOUT_MS, type WebhookDeliveryView,
  type WebhookEndpointView, type WebhookEvent, webhookInputSchema, webhookPatchSchema, type WebhookPayload,
} from "../../shared/webhooks";
import { pageGuardians } from "../auth/passkeyMail";
import { orEmpty } from "../auth/crypto";
import { type Db, getDb, newId } from "../db/client";
import { pages, users, webhookDeliveries, webhookEndpointApps, webhookEndpoints } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { currentOrigin, hostOf, siteUrl } from "../origin";
import { emailHtml, sendMail } from "./mail";
import { canAdmin, listPeople, type Role } from "./members";
import { agencyMore, type Bucket, deliveryBucket, pageLimits, raisedBy, takeQuota } from "./plans";
import { assertLinkAllowed } from "./safety";
import { open, seal } from "./sealed";
import { takeUsage } from "./usage";

/**
 * Webhooks: a page's events (src/shared/webhooks.ts), signed and sent to addresses its owner or an admin chose. The
 * editor, AI apps and the API all manage endpoints through these functions, which check who is asking (Actor), so
 * each way in gets the same rules.
 *
 * Webhooks need the INTEGRATIONS_KEY secret (it seals each endpoint's signing secret) and migration 0014. Until both
 * are there they're "almost ready": lists are empty, changes answer not_ready and no events are sent, so the code can
 * run before the migration does. The Webhook and Google Sheets connections (services/connections.ts) are separate and
 * keep their own payload and signature.
 */

/** Who is asking, on which page: endpoints carry emails and phone numbers, so only owners and admins manage them. */
export type Actor = { pageId: string; userId: string; role: Role };

const NOT_READY = "Webhooks are almost ready. Try again in a little while.";
const NOT_FOUND = "That webhook doesn't exist.";

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
/**
 * What went wrong, for the log: the database's own error, never drizzle's, whose message lists the query's values
 * (emails, phone numbers, messages).
 */
const reasonOf = (e: unknown) => String((e as { cause?: unknown })?.cause ?? e).slice(0, 300);

function assertAdmin(actor: Actor) {
  if (!canAdmin(actor.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can manage webhooks.");
}

/** Webhooks work once the key secret is set and migration 0014 has run. */
export async function webhooksReady(env: Env): Promise<boolean> {
  if (!env.INTEGRATIONS_KEY) return false;
  try {
    await getDb(env.DB).select({ id: webhookEndpoints.id }).from(webhookEndpoints).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

async function assertReady(env: Env) {
  if (!(await webhooksReady(env))) throw new ServiceError("not_ready", NOT_READY);
}

type EndpointRow = typeof webhookEndpoints.$inferSelect;

const eventsOf = (r: Pick<EndpointRow, "eventsJson">): WebhookEvent[] => {
  try {
    const list = JSON.parse(r.eventsJson) as unknown;
    return Array.isArray(list) ? WEBHOOK_EVENTS.filter((e) => list.includes(e)) : [];
  } catch {
    return [];
  }
};

/**
 * An endpoint as shown, with who added it (`emails`: the page's people, by user id), and the app they added it through
 * (`apps`: app names, by endpoint id): "Zapier for maya@example.com".
 */
const endpointView = (r: EndpointRow, emails: Map<string, string>, apps: Map<string, string> = new Map()): WebhookEndpointView => ({
  id: r.id,
  url: r.url,
  events: eventsOf(r),
  format: r.format,
  createdAt: r.createdAt,
  pausedAt: r.pausedAt,
  failures: r.failures,
  lastOkAt: r.lastOkAt,
  lastError: r.lastError,
  lastErrorAt: r.lastErrorAt,
  addedBy: `${apps.has(r.id) ? `${apps.get(r.id)} for ` : ""}${emails.get(r.createdBy) ?? "a former admin"}`,
});

/** The app each endpoint was added through, by endpoint id (services/connectedApps.ts); none before its table exists. */
async function endpointApps(db: Db, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await orEmpty(
    () => db.select({ id: webhookEndpointApps.endpointId, name: webhookEndpointApps.clientName }).from(webhookEndpointApps).where(inArray(webhookEndpointApps.endpointId, ids)),
    [] as { id: string; name: string }[],
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The OAuth app an endpoint is added through (an app's REST API call), so disconnecting the app removes it. */
export type AppOrigin = { clientId: string; clientName: string; grantId: string };

/**
 * The emails of the people who help run the page, by user id. An endpoint belongs to its page: it keeps sending after
 * the person who added it leaves, and the list says so.
 */
async function peopleEmails(db: Db, pageId: string): Promise<Map<string, string>> {
  return new Map((await listPeople(db, pageId)).people.map((p) => [p.userId, p.email]));
}

async function pageEndpoints(db: Db, pageId: string): Promise<EndpointRow[]> {
  try {
    return await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.pageId, pageId)).orderBy(asc(webhookEndpoints.createdAt));
  } catch (e) {
    if (missingTable(e)) return [];
    throw e;
  }
}

async function ownEndpoint(db: Db, actor: Actor, id: string): Promise<EndpointRow> {
  const row = await db.query.webhookEndpoints.findFirst({ where: and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.pageId, actor.pageId)) });
  if (!row) throw new ServiceError("not_found", NOT_FOUND);
  return row;
}

/** A page's endpoints, oldest first. Empty before webhooks are ready. */
export async function listEndpoints(env: Env, actor: Actor): Promise<WebhookEndpointView[]> {
  assertAdmin(actor);
  if (!env.INTEGRATIONS_KEY) return [];
  const db = getDb(env.DB);
  const rows = await pageEndpoints(db, actor.pageId);
  if (!rows.length) return [];
  const [emails, apps] = await Promise.all([peopleEmails(db, actor.pageId), endpointApps(db, rows.map((r) => r.id))]);
  return rows.map((r) => endpointView(r, emails, apps));
}

/** How many endpoints a page has (Settings → Usage), paused ones included. 0 before webhooks are ready. */
export async function endpointCount(env: Env, pageId: string): Promise<number> {
  return (await pageEndpoints(getDb(env.DB), pageId)).length;
}

/**
 * The site's own hosts, which webhooks can't go to (events sent to the site itself could loop back into it): the
 * address of this request, SITE_URL's with and without www., and MEDIA_URL's. Other workers.dev addresses stay allowed:
 * many people's own receivers run there.
 */
function siteHosts(env: Env): string[] {
  const hostOfUrl = (raw: string | null | undefined) => {
    try {
      return raw ? new URL(raw).hostname.toLowerCase() : null;
    } catch {
      return null;
    }
  };
  const site = hostOfUrl(siteUrl(env));
  const hosts = [hostOfUrl(currentOrigin()), site, site && (site.startsWith("www.") ? site.slice(4) : `www.${site}`), hostOfUrl(env.MEDIA_URL)];
  return [...new Set(hosts.filter((h): h is string => !!h))];
}

/** A new signing secret: recognizable to secret scanners by its prefix. */
const newSecret = () => `stomp_whsec_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/**
 * Adds an endpoint and returns its signing secret, this once (it's kept sealed). Nothing is sent yet: the receiver may
 * not be live, and "Send a test" is there for that. The page's plan limits how many it can have, checked only here, so a
 * page over a lowered limit keeps the ones it has. `via`: the app it's added through, kept with it in the same write,
 * so disconnecting the app removes it; until that table exists, apps can't add endpoints.
 */
export async function addEndpoint(env: Env, actor: Actor, input: unknown, via?: AppOrigin): Promise<{ endpoint: WebhookEndpointView; signingSecret: string }> {
  assertAdmin(actor);
  await assertReady(env);
  if (via && !(await orEmpty(async () => (await getDb(env.DB).select({ id: webhookEndpointApps.endpointId }).from(webhookEndpointApps).limit(1), true), false))) {
    throw new ServiceError("not_ready", "Webhooks added by apps are almost ready. Try again in a little while.");
  }
  const { url: raw, events } = webhookInputSchema.parse(input);
  const url = new URL(raw);
  url.hostname = url.hostname.replace(/\.$/, "");
  const db = getDb(env.DB);
  const [existing, { plan, limits }] = await Promise.all([pageEndpoints(db, actor.pageId), pageLimits(env, actor.pageId)]);
  if (existing.length >= limits.webhookEndpoints) {
    throw new ServiceError("limit_reached", `A page can have up to ${limits.webhookEndpoints.toLocaleString("en-US")} webhook endpoints.${raisedBy(env, plan, "webhookEndpoints")}`);
  }
  if (existing.some((e) => e.url === url.href)) throw new ServiceError("invalid_input", "That address already gets this page's events.");
  const own = siteHosts(env).find((h) => (h.startsWith(".") ? url.hostname.toLowerCase().endsWith(h) : url.hostname.toLowerCase() === h));
  if (own) throw new ServiceError("invalid_input", `Use an address outside ${own.replace(/^\./, "")}.`);
  await assertLinkAllowed(url.href);
  const signingSecret = newSecret();
  const row: EndpointRow = {
    id: newId(),
    pageId: actor.pageId,
    url: url.href,
    eventsJson: JSON.stringify(events),
    format: WEBHOOK_FORMAT,
    secretEnc: await seal(env, { secret: signingSecret }),
    createdBy: actor.userId,
    createdAt: Date.now(),
    failures: 0,
    pausedAt: null,
    lastOkAt: null,
    lastError: null,
    lastErrorAt: null,
  };
  const insert = db.insert(webhookEndpoints).values(row);
  if (via) {
    await db.batch([insert, db.insert(webhookEndpointApps).values({ endpointId: row.id, userId: actor.userId, ...via, createdAt: row.createdAt })]);
  } else {
    await insert;
  }
  const apps = new Map(via ? [[row.id, via.clientName]] : []);
  return { endpoint: endpointView(row, await peopleEmails(db, actor.pageId), apps), signingSecret };
}

/** Changes which events an endpoint gets, or turns a paused one back on (its failure count starts again). */
export async function updateEndpoint(env: Env, actor: Actor, id: string, patch: unknown): Promise<WebhookEndpointView> {
  assertAdmin(actor);
  await assertReady(env);
  const change = webhookPatchSchema.parse(patch);
  const db = getDb(env.DB);
  await ownEndpoint(db, actor, id);
  await db
    .update(webhookEndpoints)
    .set({ ...(change.events && { eventsJson: JSON.stringify(change.events) }), ...(change.paused === false && { pausedAt: null, failures: 0 }) })
    .where(eq(webhookEndpoints.id, id));
  return endpointView(await ownEndpoint(db, actor, id), await peopleEmails(db, actor.pageId), await endpointApps(db, [id]));
}

/** Removes an endpoint, with its waiting deliveries and its log. */
export async function removeEndpoint(env: Env, actor: Actor, id: string): Promise<void> {
  assertAdmin(actor);
  await assertReady(env);
  const db = getDb(env.DB);
  await ownEndpoint(db, actor, id);
  await db.delete(webhookDeliveries).where(eq(webhookDeliveries.endpointId, id));
  await db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id));
}

// --- Sending ---------------------------------------------------------------------------------------

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
/** Tests swap in a fake receiver (test/fixtures/webhooks.ts) so nothing goes to the network. */
export function setWebhookFetcher(next: Fetcher) {
  fetcher = next;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** X-Stomp-Signature: HMAC-SHA256 of `${timestamp}.${body}` with the endpoint's secret, so an old request can't be replayed. */
export async function signWebhook(secret: string, timestamp: number, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `sha256=${hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${timestamp}.${body}`)))}`;
}

type DeliveryRow = typeof webhookDeliveries.$inferSelect;

const deliveryView = (r: DeliveryRow): WebhookDeliveryView => ({
  id: r.id,
  eventId: r.eventId,
  event: r.event,
  status: r.status,
  attempts: r.attempts,
  statusCode: r.statusCode,
  error: r.error,
  createdAt: r.createdAt,
  lastTryAt: r.lastTryAt,
});

const MINUTE = 60_000;
/** When to try again after the nth failure in a row; every 12 hours after the last. */
const BACKOFF_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE, 360 * MINUTE];
const LAST_GAP_MS = 720 * MINUTE;
const RETRY_MS = WEBHOOK_RETRY_DAYS * 24 * 60 * MINUTE;
/** A claimed delivery is left alone this long, so a run that died mid-send doesn't hold it for good. */
const CLAIM_MS = MINUTE;
const PAUSED = "Not sent: the webhook was paused.";
const DAY_MS = 24 * 60 * MINUTE;

/** "500 webhook deliveries", "1 webhook delivery". */
const deliveries = (n: number) => `${n.toLocaleString("en-US")} webhook ${n === 1 ? "delivery" : "deliveries"}`;

/** A new event's payload: the same id on every endpoint and every retry. */
async function payloadFor<E extends keyof EventData>(db: Db, pageId: string, event: E, data: EventData[E], now: number): Promise<WebhookPayload<E>> {
  const handle = (await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, pageId) }))?.handle ?? "";
  return { id: `evt_${newId()}`, event, createdAt: new Date(now).toISOString(), page: { id: pageId, handle }, data };
}

/** Inserts deliveries a few at a time: D1 takes up to 100 values in one statement. */
async function insertDeliveries(db: Db, rows: (typeof webhookDeliveries.$inferInsert)[]) {
  for (let i = 0; i < rows.length; i += 6) await db.insert(webhookDeliveries).values(rows.slice(i, i + 6));
}

const newDelivery = (endpointId: string, payload: WebhookPayload<keyof EventData>, now: number, pageId: string): typeof webhookDeliveries.$inferInsert => ({
  id: newId(),
  endpointId,
  pageId,
  eventId: payload.id,
  event: payload.event,
  payloadJson: JSON.stringify(payload),
  status: "pending",
  attempts: 0,
  nextAt: now,
  createdAt: now,
});

/**
 * Sends `event` to every endpoint of the page that wants it: one delivery each, tried at once after the answer
 * (later.ts), then retried by the cron. Never throws and never holds up the action that caused it: anything that goes
 * wrong is logged. Without the key, the tables or an endpoint that wants the event, it does nothing.
 */
export async function emitEvent<E extends WebhookEvent>(env: Env, pageId: string, event: E, data: EventData[E] | (() => Promise<EventData[E] | null>)): Promise<void> {
  try {
    if (!env.INTEGRATIONS_KEY) return;
    const db = getDb(env.DB);
    const targets = (await pageEndpoints(db, pageId)).filter((e) => !e.pausedAt && eventsOf(e).includes(event));
    if (!targets.length) return;
    // Data that takes a read is read only when an endpoint wants it, and a failed read is this function's to log.
    const built = typeof data === "function" ? await data() : data;
    if (!built) return;
    const now = Date.now();
    const payload = await payloadFor(db, pageId, event, built, now);
    const rows = targets.map((e) => newDelivery(e.id, payload, now, pageId));
    await insertDeliveries(db, rows);
    await later("Sending webhooks", () => sendNow(env, rows.map((r) => r.id!)));
  } catch (e) {
    console.error(`Webhooks: ${event} for page ${pageId} wasn't sent: ${reasonOf(e)}`);
  }
}

/** Sends new deliveries at once, 50 at a time (D1 takes up to 100 values in one statement). */
async function sendNow(env: Env, ids: string[]) {
  for (let i = 0; i < ids.length; i += 50) await runDueDeliveries(env, { ids: ids.slice(i, i + 50), limit: 50 });
}

/**
 * A change to what visitors see on the page, by someone in the editor, an AI app or the API: a page.changed event, at
 * most one a minute per page. The first change goes at once; the rest of that minute are added to one event, sent when
 * the minute is up (up to PAGE_CHANGE_MAX changes, the newest kept). Never throws.
 */
export async function emitPageChange(env: Env, pageId: string, change: { action: string; userId: string; via: PageChange["via"] }): Promise<void> {
  try {
    if (!env.INTEGRATIONS_KEY) return;
    const db = getDb(env.DB);
    const endpoints = (await pageEndpoints(db, pageId)).filter((e) => !e.pausedAt && eventsOf(e).includes("page.changed"));
    if (!endpoints.length) return;
    const now = Date.now();
    const email = (await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, change.userId) }))?.email ?? "";
    const entry: PageChange = { action: change.action, by: { id: change.userId, email }, via: change.via, at: new Date(now).toISOString() };
    const pageChanges = and(eq(webhookDeliveries.pageId, pageId), eq(webhookDeliveries.event, "page.changed"));
    // Not sent or tried yet: waiting for its minute, or held for the day's limit.
    const unsent = and(inArray(webhookDeliveries.status, ["pending", "held"]), eq(webhookDeliveries.attempts, 0), sql`${webhookDeliveries.lastTryAt} IS NULL`);
    // Added to every delivery of the page's that's still gathering, in one statement, so changes made at the same
    // moment are all kept (the newest PAGE_CHANGE_MAX), and only to deliveries no run has taken yet. Endpoints can sit
    // on different events (one's delivery was taken while another's waited); each gets every change.
    const changes = "$.data.changes";
    const added = await db
      .update(webhookDeliveries)
      .set({
        payloadJson: sql`json_insert(CASE WHEN json_array_length(${webhookDeliveries.payloadJson}, ${changes}) >= ${PAGE_CHANGE_MAX} THEN json_remove(${webhookDeliveries.payloadJson}, ${`${changes}[0]`}) ELSE ${webhookDeliveries.payloadJson} END, ${`${changes}[#]`}, json(${JSON.stringify(entry)}))`,
      })
      .where(and(pageChanges, unsent))
      .returning({ endpointId: webhookDeliveries.endpointId });
    const covered = new Set(added.map((r) => r.endpointId));
    // Endpoints with nothing waiting get the change in a new event.
    const targets = endpoints.filter((e) => !covered.has(e.id));
    if (!targets.length) return;
    // A minute after the last one went (or is going now, or is due to go), or now. One held for the day's limit doesn't
    // count.
    const lastAt = sql<number>`coalesce(${webhookDeliveries.firstTryAt}, ${webhookDeliveries.lastTryAt}, ${webhookDeliveries.nextAt})`;
    const [{ last } = { last: null }] = await db
      .select({ last: sql<number | null>`max(${lastAt})` })
      .from(webhookDeliveries)
      .where(and(pageChanges, sql`${webhookDeliveries.status} != 'held'`, sql`${lastAt} > ${now - PAGE_CHANGE_GAP_MS}`));
    const nextAt = Math.max(now, (last ?? 0) + PAGE_CHANGE_GAP_MS);
    const payload = await payloadFor(db, pageId, "page.changed", { changes: [entry] }, now);
    const rows = targets.map((e) => ({ ...newDelivery(e.id, payload, now, pageId), nextAt }));
    await insertDeliveries(db, rows);
    if (nextAt <= now) await later("Sending webhooks", () => sendNow(env, rows.map((r) => r.id!)));
  } catch (e) {
    console.error(`Webhooks: page.changed for page ${pageId} wasn't sent: ${reasonOf(e)}`);
  }
}

type Sent = { ok: true; status: number } | { ok: false; status: number | null; error: string };

/** The first `max` bytes of a body, as text: an error page can be large, and only its start goes in the log. */
async function startOf(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // What came before the failure is enough.
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, max));
}

/** One request to the endpoint, signed. A redirect isn't followed, and anything but 2xx is a failure, in plain words. */
async function post(endpoint: EndpointRow, secret: string, row: Pick<DeliveryRow, "id" | "event" | "eventId" | "payloadJson">): Promise<Sent> {
  const timestamp = Math.floor(Date.now() / 1000);
  let res: Response;
  try {
    res = await fetcher(endpoint.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "stomp.to webhooks",
        "x-stomp-event": row.event,
        "x-stomp-event-id": row.eventId,
        "x-stomp-delivery": row.id,
        "x-stomp-format": String(endpoint.format),
        "x-stomp-timestamp": String(timestamp),
        "x-stomp-signature": await signWebhook(secret, timestamp, row.payloadJson),
      },
      body: row.payloadJson,
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = (e as { name?: string })?.name === "TimeoutError";
    return { ok: false, status: null, error: timedOut ? `Timed out after ${WEBHOOK_TIMEOUT_MS / 1000} seconds.` : "Couldn't reach it." };
  }
  if (res.status >= 200 && res.status < 300) {
    await res.body?.cancel();
    return { ok: true, status: res.status };
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return { ok: false, status: res.status, error: `Redirected (${res.status}). Use the final address.` };
  }
  const said = (await startOf(res, 1024)).replace(/\s+/g, " ").trim();
  return { ok: false, status: res.status, error: `Answered ${res.status}${said ? `: ${said}` : "."}`.slice(0, 300) };
}

/**
 * What one run knows about each endpoint it sends to, read once: its row, its secret (null when it can't be opened,
 * say after INTEGRATIONS_KEY changed) and the daily count it takes from.
 */
type Target = { endpoint: EndpointRow; secret: string | null; bucket: Bucket };
const SECRET_UNREADABLE = "Couldn't read this webhook's signing secret. Remove it and add it again.";

async function targetFor(env: Env, db: Db, cache: Map<string, Promise<Target | null>>, endpointId: string): Promise<Target | null> {
  let hit = cache.get(endpointId);
  if (!hit) {
    hit = (async () => {
      const endpoint = await db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, endpointId) });
      if (!endpoint) return null;
      const secret = await open(env, endpoint.secretEnc).then(
        (s) => s.secret ?? null,
        () => null,
      );
      return { endpoint, secret, bucket: await deliveryBucket(env, endpoint) };
    })();
    cache.set(endpointId, hit);
  }
  return hit;
}

/**
 * Takes a due delivery for this run, so two runs at once (the request's and the cron's) send it once. Returns it as it
 * is now (with the changes a page.changed event gathered since it was read, and its tries so far), or null when another
 * run has it or it isn't due any more.
 */
async function claim(db: Db, id: string, now: number): Promise<DeliveryRow | null> {
  const [taken] = await db
    .update(webhookDeliveries)
    .set({ nextAt: now + CLAIM_MS, lastTryAt: now })
    .where(and(eq(webhookDeliveries.id, id), inArray(webhookDeliveries.status, ["pending", "held"]), lte(webhookDeliveries.nextAt, now)))
    .returning();
  return taken ?? null;
}

/**
 * Whether an endpoint was added by an app (Zapier, Make…) rather than by someone in Settings → Webhooks. An app's
 * endpoint is a REST hook: the app subscribed it and owns it.
 */
async function addedByApp(db: Db, endpointId: string): Promise<boolean> {
  return orEmpty(async () => !!(await db.select({ id: webhookEndpointApps.endpointId }).from(webhookEndpointApps).where(eq(webhookEndpointApps.endpointId, endpointId)).get()), false);
}

/** Records a try: sent, or failed and when to try again (or given up), and keeps the endpoint's own record. */
async function record(env: Env, db: Db, t: Target, row: DeliveryRow, result: Sent, now: number): Promise<"sent" | "failed"> {
  const firstTryAt = row.firstTryAt ?? now;
  // 410 Gone from an app's endpoint means the app has unsubscribed it (Zapier answers 410 once a Zap is off), even if
  // its own unsubscribe never reached us: REST hooks say to stop, so the endpoint goes, instead of failing 50 times and
  // keeping one of the page's endpoints. One someone added by hand stays, failing like any other.
  if (!result.ok && result.status === 410 && (await addedByApp(db, t.endpoint.id))) {
    await db.batch([db.delete(webhookDeliveries).where(eq(webhookDeliveries.endpointId, t.endpoint.id)), db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, t.endpoint.id))]);
    console.log(`Webhooks: removed endpoint ${t.endpoint.id} of page ${t.endpoint.pageId}: the app that added it answered 410 Gone.`);
    return "failed";
  }
  if (result.ok) {
    await db.update(webhookDeliveries).set({ status: "sent", statusCode: result.status, error: null, firstTryAt, lastTryAt: now }).where(eq(webhookDeliveries.id, row.id));
    await db.update(webhookEndpoints).set({ failures: 0, lastOkAt: now, lastError: null }).where(eq(webhookEndpoints.id, t.endpoint.id));
    return "sent";
  }
  const [counted] = await db
    .update(webhookEndpoints)
    .set({ failures: sql`${webhookEndpoints.failures} + 1`, lastError: result.error, lastErrorAt: now })
    .where(eq(webhookEndpoints.id, t.endpoint.id))
    .returning({ failures: webhookEndpoints.failures, pausedAt: webhookEndpoints.pausedAt });
  const pause = !!counted && counted.pausedAt === null && counted.failures >= WEBHOOK_PAUSE_AFTER;
  const attempts = row.attempts + 1;
  const giveUp = now >= firstTryAt + RETRY_MS;
  await db
    .update(webhookDeliveries)
    .set({
      attempts,
      statusCode: result.status,
      firstTryAt,
      lastTryAt: now,
      ...(pause || giveUp ? { status: "failed", error: giveUp && !pause ? `Gave up after ${WEBHOOK_RETRY_DAYS} days.` : result.error } : { status: "pending", error: result.error, nextAt: now + (BACKOFF_MS[attempts - 1] ?? LAST_GAP_MS) }),
    })
    .where(eq(webhookDeliveries.id, row.id));
  if (pause) await pauseEndpoint(env, db, t.endpoint, now);
  return "failed";
}

/**
 * Pauses an endpoint that failed WEBHOOK_PAUSE_AFTER times in a row: what's waiting for it isn't sent, nothing new is
 * queued, and the page's owner and admins get one email. Turning it back on (updateEndpoint) starts the count again.
 */
async function pauseEndpoint(env: Env, db: Db, endpoint: EndpointRow, now: number) {
  const paused = await db
    .update(webhookEndpoints)
    .set({ pausedAt: now })
    .where(and(eq(webhookEndpoints.id, endpoint.id), sql`${webhookEndpoints.pausedAt} IS NULL`))
    .returning({ id: webhookEndpoints.id });
  if (!paused.length) return;
  await db
    .update(webhookDeliveries)
    .set({ status: "failed", error: PAUSED })
    .where(and(eq(webhookDeliveries.endpointId, endpoint.id), inArray(webhookDeliveries.status, ["pending", "held"])));
  const origin = currentOrigin();
  if (!origin) {
    console.warn(`Webhooks: paused ${endpoint.id}, with no SITE_URL to link the email to, so nobody was told.`);
    return;
  }
  const page = await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, endpoint.pageId) });
  const name = `${hostOf(origin)}/${page?.handle ?? ""}`;
  const url = new URL(endpoint.url);
  const subject = `We paused a webhook for ${name}`;
  const paragraphs = [
    `Your webhook to ${url.host}${url.pathname} failed ${WEBHOOK_PAUSE_AFTER} times in a row, so we stopped sending to it. Check the address and your server, then turn it back on in Settings → Webhooks.`,
  ];
  const button = { label: "Open webhooks", url: `${origin}/edit/settings/webhooks` };
  for (const g of await pageGuardians(db, endpoint.pageId)) {
    try {
      await sendMail(env, { kind: "webhook-paused", userId: g.userId, from: "team", to: g.email, subject, text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}`, html: emailHtml({ title: subject, paragraphs, button }) });
    } catch (e) {
      console.error(`Webhooks: the paused email to ${g.userId} failed: ${String(e)}`);
    }
  }
}

/**
 * The first time in a UTC day that a page's deliveries wait for its daily limit, its owner and admins get one email
 * saying so.
 */
async function tellHeld(env: Env, db: Db, pageId: string, bucket: Bucket) {
  const limit = bucket.limit;
  if (!(await takeUsage(db, `hook-held-mail:${pageId}`, 1))) return;
  const origin = currentOrigin();
  if (!origin) {
    console.warn(`Webhooks: page ${pageId} is over its daily deliveries, with no SITE_URL to link the email to, so nobody was told.`);
    return;
  }
  const [page, { plan }] = await Promise.all([db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, pageId) }), pageLimits(env, pageId)]);
  const name = `${hostOf(origin)}/${page?.handle ?? ""}`;
  const subject = `${name}'s webhooks are over today's limit`;
  const paragraphs = [
    `${bucket.scope === "agency" ? `Your agency has sent its ${deliveries(limit)} for today, so ${name}'s webhooks wait.` : `${name} has sent its ${deliveries(limit)} for today.`} The rest are waiting and go out after midnight UTC, oldest first. Anything still waiting after ${WEBHOOK_HOLD_DAYS} days isn't sent.${bucket.scope === "agency" ? agencyMore(env) : raisedBy(env, plan, "webhookDeliveriesPerDay")}`,
  ];
  const button = { label: "Open webhooks", url: `${origin}/edit/settings/webhooks` };
  for (const g of await pageGuardians(db, pageId)) {
    try {
      await sendMail(env, { kind: "webhooks-held", userId: g.userId, from: "team", to: g.email, subject, text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}`, html: emailHtml({ title: subject, paragraphs, button }) });
    } catch (e) {
      console.error(`Webhooks: the over-the-limit email to ${g.userId} failed: ${String(e)}`);
    }
  }
}

/**
 * Drops what waited too long without a try: past the daily limit for WEBHOOK_HOLD_DAYS (or, rarely, never picked up in
 * that time).
 */
async function expireWaiting(db: Db, now: number): Promise<number> {
  const before = now - WEBHOOK_HOLD_DAYS * DAY_MS;
  const stale = (status: "held" | "pending", error: string) =>
    db
      .update(webhookDeliveries)
      .set({ status: "failed", error })
      .where(and(eq(webhookDeliveries.status, status), eq(webhookDeliveries.attempts, 0), lt(webhookDeliveries.createdAt, before)))
      .returning({ id: webhookDeliveries.id });
  const held = await stale("held", `Not sent: over the daily limit for ${WEBHOOK_HOLD_DAYS} days.`);
  const pending = await stale("pending", `Not sent: it waited more than ${WEBHOOK_HOLD_DAYS} days.`);
  return held.length + pending.length;
}

/** Runs `run` on each item, `size` at a time. */
async function inTurns<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await run(items[next++]!);
  }));
}

/**
 * Sends what's due (all of it, `limit` at a time, or just `ids`): new events, retries, batched page changes and
 * deliveries held past a day's limit. Oldest first; each endpoint's in order, one at a time, and up to 10 endpoints at
 * once. Never runs before migration 0014 or without the key.
 */
export async function runDueDeliveries(env: Env, opts: { ids?: string[]; limit?: number } = {}): Promise<{ sent: number; failed: number; held: number; expired: number }> {
  const counts = { sent: 0, failed: 0, held: 0, expired: 0 };
  if (!env.INTEGRATIONS_KEY || opts.ids?.length === 0) return counts;
  const db = getDb(env.DB);
  const now = Date.now();
  let due: DeliveryRow[];
  try {
    // The cron's runs also drop what waited too long; a request's own run sends just its new deliveries.
    if (!opts.ids) counts.expired = await expireWaiting(db, now);
    due = await db
      .select()
      .from(webhookDeliveries)
      .where(and(inArray(webhookDeliveries.status, ["pending", "held"]), lte(webhookDeliveries.nextAt, now), opts.ids ? inArray(webhookDeliveries.id, opts.ids) : undefined))
      .orderBy(asc(webhookDeliveries.nextAt), asc(webhookDeliveries.createdAt))
      .limit(opts.limit ?? 50);
  } catch (e) {
    if (missingTable(e)) return counts;
    throw e;
  }
  const byEndpoint = new Map<string, DeliveryRow[]>();
  for (const row of due) byEndpoint.set(row.endpointId, [...(byEndpoint.get(row.endpointId) ?? []), row]);
  const targets = new Map<string, Promise<Target | null>>();
  // Daily counts found used up in this run, and when they start again: their other deliveries wait without asking.
  const spent = new Map<string, number>();
  await inTurns([...byEndpoint.values()], 10, async (rows) => {
    try {
      for (const read of rows) {
        // Claimed first, so a delivery whose endpoint can't be read still moves on instead of blocking the queue.
        const row = await claim(db, read.id, Date.now());
        if (!row) continue;
        const t = await targetFor(env, db, targets, row.endpointId);
        if (!t) continue;
        if (t.endpoint.pausedAt) {
          await db.update(webhookDeliveries).set({ status: "failed", error: PAUSED, lastTryAt: read.lastTryAt }).where(eq(webhookDeliveries.id, row.id));
          counts.failed++;
          continue;
        }
        if (t.secret === null) {
          counts[await record(env, db, t, row, { ok: false, status: null, error: SECRET_UNREADABLE }, Date.now())]++;
          continue;
        }
        let resetAt = spent.get(t.bucket.key);
        if (resetAt === undefined) {
          const quota = await takeQuota(env, t.bucket);
          if (!quota.ok) {
            spent.set(t.bucket.key, (resetAt = quota.resetAt));
            await tellHeld(env, db, row.pageId, t.bucket);
          }
        }
        if (resetAt !== undefined) {
          // As it was before this run took it: a page.changed event held this way still gathers changes.
          await db.update(webhookDeliveries).set({ status: "held", nextAt: resetAt, lastTryAt: read.lastTryAt }).where(eq(webhookDeliveries.id, row.id));
          counts.held++;
          continue;
        }
        // A failure that pauses the endpoint marks the rest of its deliveries failed, so their claims come up empty.
        counts[await record(env, db, t, row, await post(t.endpoint, t.secret, row), Date.now())]++;
      }
    } catch (e) {
      console.error(`Webhooks: sending to ${rows[0]?.endpointId} failed: ${reasonOf(e)}`);
    }
  });
  return counts;
}

/**
 * A cron run's share of the queue: batches of what's due until nothing is due, `budgetMs` has passed or `max` have
 * gone. Each delivery takes about five database queries and one run may make 1,000, so `max` stays well under that.
 */
export async function drainDeliveries(env: Env, opts: { budgetMs?: number; max?: number } = {}): Promise<{ sent: number; failed: number; held: number; expired: number }> {
  const budgetMs = opts.budgetMs ?? 25_000;
  const max = opts.max ?? 150;
  const start = Date.now();
  const total = { sent: 0, failed: 0, held: 0, expired: 0 };
  for (;;) {
    const room = Math.min(50, max - (total.sent + total.failed + total.held));
    if (room <= 0 || Date.now() - start >= budgetMs) break;
    const run = await runDueDeliveries(env, { limit: room });
    for (const k of ["sent", "failed", "held", "expired"] as const) total[k] += run[k];
    // Fewer than asked for: nothing more is due (or another run has it).
    if (run.sent + run.failed + run.held < room) break;
  }
  return total;
}

/**
 * Sends a test event to an endpoint now, paused or not, and says how it went. It's tried once: never retried, and it
 * doesn't count toward pausing.
 */
export async function sendTest(env: Env, actor: Actor, id: string): Promise<WebhookDeliveryView> {
  assertAdmin(actor);
  await assertReady(env);
  const db = getDb(env.DB);
  const endpoint = await ownEndpoint(db, actor, id);
  const bucket = await deliveryBucket(env, endpoint);
  const quota = await takeQuota(env, bucket);
  if (!quota.ok) {
    if (bucket.scope === "agency") throw new ServiceError("rate_limited", `Your agency has sent its ${deliveries(quota.limit)} for today. More can go after midnight UTC.${agencyMore(env)}`);
    throw new ServiceError("rate_limited", `This page has sent its ${deliveries(quota.limit)} for today. More can go after midnight UTC.`);
  }
  const now = Date.now();
  const payload = await payloadFor(db, actor.pageId, WEBHOOK_TEST_EVENT, { message: "A test from Settings → Webhooks." }, now);
  // Inserted as taken, so the cron leaves it alone.
  const row = { ...newDelivery(endpoint.id, payload, now, actor.pageId), nextAt: now + CLAIM_MS, lastTryAt: now };
  await db.insert(webhookDeliveries).values(row);
  const secret = await open(env, endpoint.secretEnc).then(
    (s) => s.secret ?? null,
    () => null,
  );
  const result: Sent = secret === null ? { ok: false, status: null, error: SECRET_UNREADABLE } : await post(endpoint, secret, { id: row.id!, event: row.event, eventId: row.eventId, payloadJson: row.payloadJson });
  const [done] = await db
    .update(webhookDeliveries)
    .set(result.ok ? { status: "sent", statusCode: result.status, firstTryAt: now } : { status: "failed", attempts: 1, statusCode: result.status, error: result.error, firstTryAt: now })
    .where(eq(webhookDeliveries.id, row.id!))
    .returning();
  return deliveryView(done!);
}

/** An endpoint's delivery log, newest first: what was sent and how it went, never what it held. */
export async function listDeliveries(env: Env, actor: Actor, id: string): Promise<WebhookDeliveryView[]> {
  assertAdmin(actor);
  if (!(await webhooksReady(env))) return [];
  const db = getDb(env.DB);
  await ownEndpoint(db, actor, id);
  const rows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, id)).orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)).limit(WEBHOOK_LOG_SIZE);
  return rows.map(deliveryView);
}

/**
 * Keeps the delivery log small, and personal data in it short-lived: sent and failed deliveries go after
 * WEBHOOK_LOG_DAYS, and past the newest WEBHOOK_LOG_SIZE of an endpoint's. Waiting ones stay.
 */
export async function pruneDeliveries(env: Env): Promise<{ removed: number }> {
  try {
    const old = await env.DB.prepare("DELETE FROM webhook_deliveries WHERE status IN ('sent', 'failed') AND created_at < ?").bind(Date.now() - WEBHOOK_LOG_DAYS * DAY_MS).run();
    const extra = await env.DB.prepare(
      "DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY endpoint_id ORDER BY created_at DESC, id DESC) AS n FROM webhook_deliveries WHERE status IN ('sent', 'failed')) WHERE n > ?)",
    )
      .bind(WEBHOOK_LOG_SIZE)
      .run();
    return { removed: old.meta.changes + extra.meta.changes };
  } catch (e) {
    if (missingTable(e)) return { removed: 0 };
    throw e;
  }
}
