import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { randomToken, sha256Hex } from "../auth/crypto";
import { type Db, getDb, newId } from "../db/client";
import { messages, pages, reports, subscriberPhones, subscribers, users } from "../db/schema";
import { PHONE_EXTENSION, phoneProblem, smsConsentText, toE164 } from "../../shared/phone";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { emailHtml, oneLine, sendMail } from "./mail";
import type { PageView } from "./pages";
import { olderThan, type PageQuery, pageOf, type Paged, parseCursor } from "./paging";
import { checkedLine, recheckProducts, type Reported, reportedProducts } from "./takedowns";
import { CAPS, takeUsage } from "./usage";
import { messageData, unsubscribedData } from "./webhookData";
import { queueContact } from "./connections";
import { emitEvent } from "./webhooks";
import { linkOrigin } from "../origin";

export type Via = "web" | "mcp";

export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address."));
export const messageInputSchema = z.object({
  fromName: z.string().trim().min(1, "Add your name.").max(80),
  fromEmail: emailSchema,
  message: z.string().trim().min(1, "Write a message.").max(2000),
});
export type MessageInput = z.infer<typeof messageInputSchema>;

export const REPORT_REASONS = ["Spam", "Scam or phishing", "Impersonation", "Illegal content", "Harassment or hate", "Sexual or adult content", "Violent extremism", "Other"] as const;
export const reportInputSchema = z.object({
  handle: z.string().trim().max(64).default(""),
  /** A product of the page (its link's slug), when the report came from that product's page. */
  product: z.union([z.string().regex(/^[a-z0-9-]{1,60}$/), z.literal("")]).default(""),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(2000).default(""),
  contact: z.union([emailSchema, z.literal("")]).default(""),
});

const name = (page: PageView) => page.displayName || page.handle;

/** The generic answer to a subscribe request, so nobody can learn whether an address is already on a list. */
export const SUBSCRIBE_SENT = "Check your inbox: we sent a link to confirm the subscription. Nothing happens until it's clicked.";

/**
 * Starts a double opt-in subscription. New and still-pending addresses get a fresh confirmation email;
 * confirmed ones get nothing. Returns the confirm link only in DEV_MODE, where no email is sent.
 */
export async function subscribe(
  env: Env,
  page: PageView,
  rawEmail: string,
  via: Via,
  origin: string,
  phoneInput?: { dialCode: string; number: string; consent: boolean },
): Promise<{ devLink?: string }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  if (!page.allowSubscribe) throw new ServiceError("not_found", `${name(page)} isn't taking subscribers.`);
  const email = emailSchema.parse(rawEmail);
  // A phone number is optional, only asked for when the owner turned it on, and needs the consent box.
  let phone: string | null = null;
  if (page.settings.askPhone && phoneInput?.number.trim()) {
    phone = toE164(phoneInput.dialCode, phoneInput.number);
    if (!phone) {
      const problem = phoneProblem(phoneInput.number);
      throw new ServiceError("invalid_input", problem === PHONE_EXTENSION ? problem : "That phone number doesn't look right. Check the country code and the number.");
    }
    if (!phoneInput.consent) throw new ServiceError("invalid_input", "Tick the box to agree to texts, or leave the phone number empty.");
  }
  const db = getDb(env.DB);
  const existing = await db.query.subscribers.findFirst({ where: and(eq(subscribers.pageId, page.id), eq(subscribers.email, email)) });
  if (existing?.status === "confirmed") return {};
  if (!(await takeUsage(db, `sub:${page.id}`, CAPS.subscribesPerPage))) throw new ServiceError("rate_limited", "This page has had a lot of sign-ups today. Try again tomorrow.");

  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const subscriberId = existing?.id ?? newId();
  if (existing) await db.update(subscribers).set({ tokenHash, createdAt: Date.now() }).where(eq(subscribers.id, existing.id));
  else await db.insert(subscribers).values({ id: subscriberId, pageId: page.id, email, status: "pending", tokenHash, via, createdAt: Date.now() });
  if (phone) {
    const row = { subscriberId, pageId: page.id, phone, consentText: smsConsentText(name(page)), consentedAt: Date.now() };
    try {
      await db.insert(subscriberPhones).values(row).onConflictDoUpdate({ target: subscriberPhones.subscriberId, set: { phone: row.phone, consentText: row.consentText, consentedAt: row.consentedAt } });
    } catch (e) {
      if (/no such table/i.test(String((e as { cause?: unknown })?.cause ?? e))) throw new ServiceError("not_ready", "Phone sign-ups are almost ready. Leave the phone number empty for now.");
      throw e;
    }
  }

  const confirm = `${origin}/s/confirm?t=${token}`;
  const remove = `${origin}/s/remove?t=${token}`;
  if (env.DEV_MODE === "1") return { devLink: confirm };
  const who = name(page);
  const asked = via === "mcp" ? "Your AI assistant asked" : "Someone asked";
  // The answer waits for the confirmation email: it's what the visitor needs next, so a failed send shows an error
  // they can try again after. Only its log line is written after the answer (sendMail).
  await sendMail(env, {
    kind: "subscribe-confirm",
    from: "login",
    to: email,
    subject: `Confirm your subscription to ${who}`,
    text: `${asked} to subscribe this address to updates from ${who} (${origin}/${page.handle}).\n\nConfirm: ${confirm}\n\nIf this wasn't you, ignore this email and nothing happens.\nChanged your mind later? Remove yourself: ${remove}`,
    html: emailHtml({
      title: `Subscribe to ${who}?`,
      paragraphs: [
        `${asked} to subscribe this address to updates from ${who} on stomp.to. Once you confirm, ${who} gets your email address${phone ? ` and your phone number (${phone}), with your consent to texts,` : ""} and sends updates themselves.`,
      ],
      button: { label: "Confirm subscription", url: confirm },
      footer: `If this wasn't you, ignore this email and nothing happens.\nChanged your mind later? Remove yourself: ${remove}`,
    }),
  });
  return {};
}

type TokenTarget = { id: string; status: "pending" | "confirmed"; pageName: string; handle: string };

/** Looks up the subscription a confirm or remove link points at, without changing it. */
export async function peekSubscription(db: Db, token: string): Promise<TokenTarget | null> {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({ id: subscribers.id, status: subscribers.status, displayName: pages.displayName, handle: pages.handle })
    .from(subscribers)
    .innerJoin(pages, eq(pages.id, subscribers.pageId))
    .where(eq(subscribers.tokenHash, await sha256Hex(token)));
  return row ? { id: row.id, status: row.status, pageName: row.displayName || row.handle, handle: row.handle } : null;
}

/** Confirms a subscription. justConfirmed is true only the first time, so it's sent to connections once. */
export async function confirmSubscription(db: Db, token: string): Promise<TokenTarget & { justConfirmed: boolean }> {
  const target = await peekSubscription(db, token);
  if (!target) throw new ServiceError("invalid_token");
  if (target.status === "pending") await db.update(subscribers).set({ status: "confirmed", confirmedAt: Date.now() }).where(eq(subscribers.id, target.id));
  return { ...target, status: "confirmed", justConfirmed: target.status === "pending" };
}

/** Removes a subscription (the email's remove link). A confirmed subscriber leaving is sent to the page's webhooks. */
export async function removeSubscription(env: Env, token: string): Promise<TokenTarget> {
  const db = getDb(env.DB);
  const target = await peekSubscription(db, token);
  if (!target) throw new ServiceError("invalid_token");
  const leaving = target.status === "confirmed" ? await db.query.subscribers.findFirst({ columns: { id: true, email: true, pageId: true }, where: eq(subscribers.id, target.id) }) : undefined;
  try {
    await db.delete(subscriberPhones).where(eq(subscriberPhones.subscriberId, target.id));
  } catch (e) {
    if (!/no such table/i.test(String((e as { cause?: unknown })?.cause ?? e))) throw e;
  }
  await db.delete(subscribers).where(eq(subscribers.id, target.id));
  if (leaving) await emitEvent(env, leaving.pageId, "subscriber.unsubscribed", async () => unsubscribedData(leaving, Date.now()));
  return target;
}

/** Stores a visitor's message and emails it to the page owner, with Reply-To set to the visitor. */
export async function sendMessage(env: Env, page: PageView, input: MessageInput, via: Via, origin: string): Promise<void> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  if (!page.allowMessages) throw new ServiceError("not_found", `${name(page)} isn't taking messages.`);
  const msg = messageInputSchema.parse(input);
  const db = getDb(env.DB);
  // The day's cap and the owner's address don't depend on each other, so they're read together.
  const [allowed, [owner]] = await Promise.all([
    takeUsage(db, `msg:${page.id}`, CAPS.messagesPerPage),
    db.select({ email: users.email }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(eq(pages.id, page.id)),
  ]);
  if (!allowed) throw new ServiceError("rate_limited", "This page has had a lot of messages today. Try again tomorrow.");
  if (!owner) throw new ServiceError("not_found");
  const fromName = oneLine(msg.fromName, 80);
  const row = { id: newId(), pageId: page.id, fromName, fromEmail: msg.fromEmail, body: msg.message, via, createdAt: Date.now() };
  await db.insert(messages).values(row);
  await emitEvent(env, page.id, "message.received", async () => messageData(row));
  await queueContact(env, page.id, { what: "messages", email: row.fromEmail, name: row.fromName });

  const how = via === "mcp" ? `${fromName}'s AI assistant sent this through your page's MCP server.` : `${fromName} sent this from your page.`;
  const off = `Turn messages off any time in your editor: ${origin}/edit`;
  // The message is saved, so the answer doesn't wait for the owner's email (later.ts).
  await later(`Emailing @${page.handle}'s owner a message`, () =>
    sendMail(env, {
      kind: "visitor-message",
      from: { sender: "login", name: `${fromName} via stomp.to` },
      to: owner.email,
      replyTo: { email: msg.fromEmail, name: fromName },
      subject: `${fromName} sent you a message on stomp.to`,
      text: `${msg.message}\n\n— ${fromName} <${msg.fromEmail}>\n\n${how} Reply to this email to answer them directly.\n${off}`,
      html: emailHtml({
        title: `Message from ${fromName}`,
        paragraphs: [msg.message, `${fromName} <${msg.fromEmail}>`],
        footer: `${how} Reply to this email to answer them directly.\n${off}`,
      }),
    }),
  );
}

/**
 * Files a visitor's report and emails it to hello@ (CONTACT_EMAIL) at once, before anything else can stop it. A report
 * on a page that sells also checks its products again (services/takedowns.ts: the one it names, or those on sale,
 * within the day's re-checks), taking down any that fail; that runs after the reporter has their answer (`defer`
 * starts it in the request's waitUntil; without it, it runs here), and hello@ gets a second email with what it found.
 */
export async function fileReport(env: Env, raw: z.input<typeof reportInputSchema>, origin: string, defer?: (start: () => Promise<unknown>) => void): Promise<void> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const { product, ...report } = reportInputSchema.parse(raw);
  const db = getDb(env.DB);
  if (!(await takeUsage(db, "reports", CAPS.reportsTotal))) throw new ServiceError("rate_limited");
  const productUrl = product && report.handle ? `${origin}/${report.handle}/p/${product}` : null;
  await db.insert(reports).values({ id: newId(), ...report, ...(productUrl && { details: `Product: ${productUrl}\n${report.details}`.trim() }), createdAt: Date.now() });
  let reported: Reported | null = null;
  let lookup: string[] = [];
  try {
    reported = await reportedProducts(env, report.handle, product);
    const n = reported?.candidates.length ?? 0;
    if (n) lookup = [`Checking ${n} ${n === 1 ? "product" : "products"} again; what that finds follows in a second email.`];
  } catch (e) {
    console.error(`Looking up the products reported on @${report.handle} failed: ${String(e)}`);
    lookup = ["Couldn't look up this page's products to check them again (look at them by hand)."];
  }
  const head = [`Page: ${report.handle ? `@${report.handle}` : "(not given)"}`, ...(productUrl ? [`Product: ${productUrl}`] : [])];
  const reportLines = [...head, `Reason: ${report.reason}`, `Details: ${report.details || "(none)"}`, `Reporter: ${report.contact || "(anonymous)"}`, ...lookup];
  await toHello(env, `Report: ${report.reason}${report.handle ? ` on @${oneLine(report.handle, 64)}` : ""}`, reportLines, report.contact).catch((e) =>
    console.error(`Sending the report on @${report.handle} to hello@ failed: ${String(e)}`),
  );
  const found = reported;
  if (!found) return;
  const start = async () => {
    let lines: string[];
    try {
      lines = (await recheckProducts(env, found, origin)).map(checkedLine);
    } catch (e) {
      console.error(`Checking the products reported on @${report.handle} again failed: ${String(e)}`);
      lines = ["Couldn't check this page's products again (look at them by hand)."];
    }
    await toHello(env, `Report on @${oneLine(found.page.handle, 64)}: products checked again`, [...head, ...lines]).catch((e) =>
      console.error(`Sending what the checks found on @${report.handle} to hello@ failed: ${String(e)}`),
    );
  };
  if (defer) defer(start);
  else await start();
}

/** An email to hello@ (CONTACT_EMAIL), if it's set: one line a paragraph. */
async function toHello(env: Env, subject: string, lines: string[], replyTo?: string) {
  const to = env.CONTACT_EMAIL;
  if (!to) return;
  await sendMail(env, {
    kind: "to-team",
    from: "team",
    to,
    ...(replyTo && { replyTo }),
    subject,
    text: lines.join("\n"),
    html: emailHtml({ title: subject, paragraphs: lines }),
  });
}

export async function listSubscribers(db: Db, pageId: string) {
  const rows = await db
    .select({ id: subscribers.id, email: subscribers.email, status: subscribers.status, via: subscribers.via, createdAt: subscribers.createdAt, confirmedAt: subscribers.confirmedAt })
    .from(subscribers)
    .where(eq(subscribers.pageId, pageId))
    .orderBy(desc(subscribers.createdAt));
  const phones = await phonesFor(db, pageId);
  return rows.map(({ id, ...r }) => ({ ...r, phone: phones.get(id)?.phone ?? null, smsConsentAt: phones.get(id)?.consentedAt ?? null }));
}

/** Phone numbers by subscriber (all of the page's, or just these subscribers'); empty before migration 0004 has run. */
async function phonesFor(db: Db, pageId: string, ids?: string[]): Promise<Map<string, { phone: string; consentedAt: number }>> {
  if (ids && !ids.length) return new Map();
  try {
    const rows = await db
      .select()
      .from(subscriberPhones)
      .where(and(eq(subscriberPhones.pageId, pageId), ids ? inArray(subscriberPhones.subscriberId, ids) : undefined));
    return new Map(rows.map((r) => [r.subscriberId, { phone: r.phone, consentedAt: r.consentedAt }]));
  } catch (e) {
    if (/no such table/i.test(String((e as { cause?: unknown })?.cause ?? e))) return new Map();
    throw e;
  }
}

/** A subscriber as the REST API lists them. `source` is where they signed up: the page ("web") or a visitor's AI ("ai"). */
export type SubscriberView = {
  id: string;
  email: string;
  status: "pending" | "confirmed";
  source: "web" | "ai";
  phone: string | null;
  smsConsentAt: number | null;
  createdAt: number;
  confirmedAt: number | null;
};

/** A page's subscribers, newest first, a page at a time (services/paging.ts), optionally only pending or confirmed ones. */
export async function pageSubscribers(db: Db, pageId: string, q: Partial<PageQuery> & { status?: "pending" | "confirmed" }): Promise<Paged<SubscriberView>> {
  const limit = q.limit ?? 50;
  const after = parseCursor(q.cursor, "subscribers");
  const rows = await db
    .select({ id: subscribers.id, email: subscribers.email, status: subscribers.status, via: subscribers.via, createdAt: subscribers.createdAt, confirmedAt: subscribers.confirmedAt })
    .from(subscribers)
    .where(and(eq(subscribers.pageId, pageId), q.status ? eq(subscribers.status, q.status) : undefined, olderThan(subscribers.createdAt, subscribers.id, after)))
    .orderBy(desc(subscribers.createdAt), desc(subscribers.id))
    .limit(limit + 1);
  const phones = await phonesFor(db, pageId, rows.slice(0, limit).map((r) => r.id));
  return pageOf(rows, limit, (r) => ({
    id: r.id,
    email: r.email,
    status: r.status,
    source: r.via === "mcp" ? "ai" : "web",
    phone: phones.get(r.id)?.phone ?? null,
    smsConsentAt: phones.get(r.id)?.consentedAt ?? null,
    createdAt: r.createdAt,
    confirmedAt: r.confirmedAt,
  }));
}

/** A visitor's message as the REST API lists them; `source` is where it was sent from, the page or a visitor's AI. */
export type MessageView = { id: string; fromName: string; fromEmail: string; message: string; source: "web" | "ai"; createdAt: number };

/** A page's messages, newest first, a page at a time. */
export async function pageMessages(db: Db, pageId: string, q: Partial<PageQuery>): Promise<Paged<MessageView>> {
  const limit = q.limit ?? 50;
  const after = parseCursor(q.cursor, "messages");
  const rows = await db
    .select({ id: messages.id, fromName: messages.fromName, fromEmail: messages.fromEmail, message: messages.body, via: messages.via, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.pageId, pageId), olderThan(messages.createdAt, messages.id, after)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);
  return pageOf(rows, limit, ({ via, ...m }) => ({ ...m, source: via === "mcp" ? "ai" : "web" }));
}

export async function listMessages(db: Db, pageId: string, limit = 20) {
  return db
    .select({ id: messages.id, fromName: messages.fromName, fromEmail: messages.fromEmail, message: messages.body, via: messages.via, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.pageId, pageId))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
}

export async function setVisitorSettings(db: Db, pageId: string, s: { allowSubscribe?: boolean; allowMessages?: boolean }) {
  if (s.allowSubscribe === undefined && s.allowMessages === undefined) return;
  await db
    .update(pages)
    .set({ ...(s.allowSubscribe !== undefined && { allowSubscribe: s.allowSubscribe }), ...(s.allowMessages !== undefined && { allowMessages: s.allowMessages }), updatedAt: Date.now() })
    .where(eq(pages.id, pageId));
}

/** CSV of confirmed subscribers, for importing into a newsletter tool. */
export function subscribersCsv(rows: Awaited<ReturnType<typeof listSubscribers>>): string {
  // A leading = + - @ would make spreadsheets run the cell as a formula.
  const cell = (raw: string) => {
    const v = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const lines = rows
    .filter((r) => r.status === "confirmed")
    .map((r) => [r.email, new Date(r.confirmedAt ?? r.createdAt).toISOString(), r.via === "mcp" ? "ai" : "web", r.phone ?? "", r.smsConsentAt ? new Date(r.smsConsentAt).toISOString() : ""].map(cell).join(","));
  return ["email,subscribed_at,source,phone,sms_consent_at", ...lines].join("\n") + "\n";
}
