import { and, asc, eq, lte } from "drizzle-orm";
import { CONNECTION_INFO, type ConnectionInput, type ConnectionKind, type ConnectionView, MAX_CONNECTIONS } from "../../shared/connections";
import { type Db, getDb, newId } from "../db/client";
import { connectionJobs, connections, pages, subscriberPhones, subscribers } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { assertLinkAllowed } from "./safety";

/**
 * Sends new confirmed subscribers to the owner's newsletter tools. Each delivery is a job: tried right
 * after the subscriber confirms, then retried by the hourly cron with growing gaps, up to 8 tries.
 * API keys and webhook secrets are encrypted with AES-GCM (key: the INTEGRATIONS_KEY secret).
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

// --- Encryption ----------------------------------------------------------------------------------

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key(env: Env): Promise<CryptoKey> {
  const raw = env.INTEGRATIONS_KEY ? unb64(env.INTEGRATIONS_KEY) : null;
  if (!raw || raw.length !== 32) throw new ServiceError("not_ready", "Connections are almost ready. Try again in a little while.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function seal(env: Env, value: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), new TextEncoder().encode(JSON.stringify(value))));
  return `${b64(iv)}.${b64(box)}`;
}
export async function open(env: Env, sealed: string): Promise<Record<string, string>> {
  const [iv, box] = sealed.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv!) }, await key(env), unb64(box!));
  return JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
}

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

// --- The tools -----------------------------------------------------------------------------------

type Settings = Record<string, string>;
type Secrets = Record<string, string>;
export type Delivery = { email: string; phone: string | null; page: string; confirmedAt: number };

async function call(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
  try {
    return await fetcher(url, { ...init, headers: { "user-agent": USER_AGENT, ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ServiceError("invalid_input", "It didn't answer. Try again in a minute.");
  }
}

/** A plain-words reason for a failed answer. */
async function reason(res: Response, tool: string): Promise<string> {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 401 || res.status === 403) return `${tool} refused the API key. Check it, and that it can add subscribers.`;
  if (res.status === 404) return `${tool} couldn't find that list or publication. Check the ID.`;
  if (res.status === 429) return `${tool} asked us to slow down. We'll try again.`;
  return `${tool} answered with an error (${res.status})${body ? `: ${body.replace(/\s+/g, " ")}` : ""}`;
}

const basic = (user: string, pass: string) => `Basic ${btoa(`${user}:${pass}`)}`;
const mailchimpBase = (apiKey: string) => `https://${apiKey.split("-").pop()}.api.mailchimp.com/3.0`;
const json = { "content-type": "application/json", accept: "application/json" };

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
      const res = await ok(await call(`${mailchimpBase(k.apiKey!)}/lists/${encodeURIComponent(s.listId!)}?fields=name`, { headers: { ...json, authorization: basic("stomp", k.apiKey!) } }));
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
      return check(
        await call(`${mailchimpBase(k.apiKey!)}/lists/${encodeURIComponent(s.listId!)}/members`, {
          method: "POST",
          headers: { ...json, authorization: basic("stomp", k.apiKey!) },
          body: JSON.stringify({ email_address: d.email, status: "subscribed", tags: ["stomp.to"] }),
        }),
        (b) => /Member Exists/i.test(b),
      );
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

// --- Managing connections ------------------------------------------------------------------------

type Row = typeof connections.$inferSelect;
const view = (r: Row): ConnectionView => ({ id: r.id, kind: r.kind, label: r.label, lastOkAt: r.lastOkAt, lastError: r.lastError, lastErrorAt: r.lastErrorAt, createdAt: r.createdAt });

export async function listConnections(db: Db, pageId: string): Promise<ConnectionView[]> {
  try {
    return (await db.select().from(connections).where(eq(connections.pageId, pageId)).orderBy(asc(connections.createdAt))).map(view);
  } catch (e) {
    if (missingTable(e)) return [];
    throw e;
  }
}

/**
 * Checks the details with the tool, then saves them, keys encrypted. Webhooks get a signing secret,
 * returned this once so the owner can verify our requests.
 */
export async function addConnection(env: Env, pageId: string, input: ConnectionInput): Promise<{ connection: ConnectionView; signingSecret?: string }> {
  const db = getDb(env.DB);
  if (!(await connectionsReady(env))) throw new ServiceError("not_ready", "Connections are almost ready. Try again in a little while.");
  if ((await listConnections(db, pageId)).length >= MAX_CONNECTIONS) throw new ServiceError("limit_reached", `A page can send subscribers to up to ${MAX_CONNECTIONS} places.`);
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
  const now = Date.now();
  const row: Row = { id: newId(), pageId, kind: input.kind, label: label.slice(0, 120), settingsJson: JSON.stringify(settings), secretEnc: await seal(env, secrets), lastOkAt: now, lastError: null, lastErrorAt: null, createdAt: now };
  await db.insert(connections).values(row);
  return { connection: view(row), ...(input.kind === "webhook" && { signingSecret: secrets.secret }) };
}

async function ownConnection(db: Db, pageId: string, id: string): Promise<Row> {
  const row = await db.query.connections.findFirst({ where: and(eq(connections.id, id), eq(connections.pageId, pageId)) });
  if (!row) throw new ServiceError("not_found", "That connection doesn't exist.");
  return row;
}

/** Checks a saved connection again and records the result. */
export async function testConnection(env: Env, pageId: string, id: string): Promise<ConnectionView> {
  const db = getDb(env.DB);
  const row = await ownConnection(db, pageId, id);
  try {
    await probe(row.kind, JSON.parse(row.settingsJson) as Settings, await open(env, row.secretEnc));
    await db.update(connections).set({ lastOkAt: Date.now(), lastError: null, lastErrorAt: null }).where(eq(connections.id, id));
  } catch (e) {
    const message = e instanceof ServiceError ? e.message : "It didn't work. Try again in a minute.";
    await db.update(connections).set({ lastError: message, lastErrorAt: Date.now() }).where(eq(connections.id, id));
  }
  return view((await ownConnection(db, pageId, id))!);
}

export async function removeConnection(db: Db, pageId: string, id: string): Promise<void> {
  await ownConnection(db, pageId, id);
  await db.delete(connectionJobs).where(eq(connectionJobs.connectionId, id));
  await db.delete(connections).where(eq(connections.id, id));
}

// --- Deliveries ----------------------------------------------------------------------------------

/** Queues a newly confirmed subscriber for every connection the page has, then tries them right away. */
export async function sendNewSubscriber(env: Env, subscriberId: string, origin: string): Promise<void> {
  const db = getDb(env.DB);
  const list = await listConnections(db, (await db.query.subscribers.findFirst({ columns: { pageId: true }, where: eq(subscribers.id, subscriberId) }))?.pageId ?? "");
  if (!list.length || !env.INTEGRATIONS_KEY) return;
  const sub = await db.query.subscribers.findFirst({ where: eq(subscribers.id, subscriberId) });
  if (!sub || sub.status !== "confirmed") return;
  let phone: string | null = null;
  try {
    phone = (await db.query.subscriberPhones.findFirst({ where: eq(subscriberPhones.subscriberId, subscriberId) }))?.phone ?? null;
  } catch (e) {
    if (!missingTable(e)) throw e;
  }
  const now = Date.now();
  await db.insert(connectionJobs).values(list.map((c) => ({ id: newId(), connectionId: c.id, pageId: sub.pageId, email: sub.email, phone, attempts: 0, nextAt: now, createdAt: now })));
  await runDueJobs(env, origin, sub.pageId);
}

/** Tries every due delivery (for one page, or all for the cron). Failures wait longer each time. */
export async function runDueJobs(env: Env, origin: string, pageId?: string): Promise<{ sent: number; failed: number }> {
  if (!env.INTEGRATIONS_KEY) return { sent: 0, failed: 0 };
  const db = getDb(env.DB);
  let jobs: (typeof connectionJobs.$inferSelect)[];
  try {
    jobs = await db
      .select()
      .from(connectionJobs)
      .where(pageId ? and(eq(connectionJobs.pageId, pageId), lte(connectionJobs.nextAt, Date.now())) : lte(connectionJobs.nextAt, Date.now()))
      .orderBy(asc(connectionJobs.nextAt))
      .limit(50);
  } catch (e) {
    if (missingTable(e)) return { sent: 0, failed: 0 };
    throw e;
  }
  let sent = 0;
  let failed = 0;
  for (const job of jobs) {
    const conn = await db.query.connections.findFirst({ where: eq(connections.id, job.connectionId) });
    if (!conn) {
      await db.delete(connectionJobs).where(eq(connectionJobs.id, job.id));
      continue;
    }
    const handle = (await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, job.pageId) }))?.handle ?? "";
    try {
      await deliver(conn.kind, JSON.parse(conn.settingsJson) as Settings, await open(env, conn.secretEnc), { email: job.email, phone: job.phone, page: `${origin}/${handle}`, confirmedAt: job.createdAt });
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
