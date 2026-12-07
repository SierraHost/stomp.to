import { type AnyColumn, and, count, desc, eq, gte, lte, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { isLive } from "../../shared/blocks";
import { CONTACT_LIMITS, type ContactSource, SOURCE_LABELS } from "../../shared/contacts";
import { type ContactCard, phoneLabel, vcard } from "../../shared/contact";
import { phoneProblem, toE164 } from "../../shared/phone";
import { urlSchema } from "../../shared/schema";
import { type Db, getDb, newId } from "../db/client";
import { contacts, pages, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { emailHtml, mailOn, oneLine, sendMail } from "./mail";
import { hostOf, linkOrigin } from "../origin";
import type { PageView } from "./pages";
import { olderThan, type PageQuery, pageOf, type Paged, parseCursor } from "./paging";
import { pageLimits, raisedBy } from "./plans";
import { readSettings, type StoredSettings, writeSettings } from "./settings";
import { CAPS, refundUsage, takeUsage, usageToday } from "./usage";
import { contactData } from "./webhookData";
import { queueContact } from "./connections";
import { emitEvent } from "./webhooks";

/**
 * Contacts: the people a page's owner met. Visitors who swapped contacts, cards and codes the owner scanned, people
 * added by hand, from a message or by their AI. They belong to the page (its owner and admins see them, as with
 * messages), stay until deleted, and go when the page does. Every way in goes through addContact.
 */

export { CONTACT_LIMITS, type ContactSource, SOURCE_LABELS };

export type ContactView = {
  id: string;
  name: string;
  email: string | null;
  /** E.164, like +15035550123. */
  phone: string | null;
  company: string | null;
  jobTitle: string | null;
  website: string | null;
  note: string | null;
  tag: string | null;
  source: ContactSource;
  /** Where it came from, like the link a scan read. */
  sourceDetail: string | null;
  createdAt: number;
  updatedAt: number;
};

const REACH = "Add an email address or a phone number.";

const short = z.string().trim().max(CONTACT_LIMITS.short, `Keep it to ${CONTACT_LIMITS.short} characters.`);
const email = z.union([z.literal(""), z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address."))]);
const website = z.union([
  z.literal(""),
  urlSchema.refine((u) => /^https?:/i.test(u), "Enter a web address, like acme.co."),
]);
const fields = {
  name: z.string().trim().min(1, "Add their name.").max(CONTACT_LIMITS.name, `Keep the name to ${CONTACT_LIMITS.name} characters.`),
  email,
  phone: z.string().trim().max(40),
  /** The country code for a phone typed without one; +1 when left out. */
  dialCode: z.string().trim().max(5),
  company: short,
  jobTitle: short,
  website,
  note: z.string().trim().max(CONTACT_LIMITS.note, `Keep the note to ${CONTACT_LIMITS.note} characters.`),
  tag: short,
};

/** A phone as typed, in E.164 (the dial code, +1 by default, for numbers typed without a +), or "" for none. */
function e164(raw: string | undefined, dialCode: string | undefined, ctx: z.RefinementCtx): string | undefined {
  if (raw === undefined) return undefined;
  if (!raw) return "";
  const phone = toE164(dialCode || "+1", raw);
  if (!phone) ctx.addIssue({ code: "custom", message: phoneProblem(raw), path: ["phone"] });
  return phone ?? "";
}

/**
 * A contact as the editor, the swap form, a scan or an AI sends it. Only the name is required here; addContact also
 * wants an email or phone, except for scans and people added by hand. Empty fields are left blank.
 */
export const contactInputSchema = z
  .object({ ...fields, email: fields.email.default(""), phone: fields.phone.default(""), dialCode: fields.dialCode.optional() })
  .partial({ company: true, jobTitle: true, website: true, note: true, tag: true })
  .transform(({ dialCode, ...c }, ctx) => ({ ...c, phone: e164(c.phone, dialCode, ctx) ?? "" }));
export type ContactInput = z.input<typeof contactInputSchema>;

/** An edit: only the fields sent change, and "" clears one (the name can't be cleared). */
export const contactPatchSchema = z
  .object(fields)
  .partial()
  .transform(({ dialCode, ...c }, ctx) => ({ ...c, phone: e164(c.phone, dialCode, ctx) }));

const blank = (v: string | undefined | null) => (v ? v : null);

/** The contacts table comes with migration 0013; code ships before it's applied. */
const missingTable = (e: unknown) => /no such table: contacts/i.test(`${String(e)} ${String((e as { cause?: unknown })?.cause ?? "")}`);
const NOT_READY = "Contacts are almost ready. Try again in a little while.";

/** A contacts query, saying "almost ready" instead of failing before migration 0013. */
async function ready<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (e) {
    if (missingTable(e)) throw new ServiceError("not_ready", NOT_READY);
    throw e;
  }
}

type Row = typeof contacts.$inferSelect;
const toView = (r: Row): ContactView => ({
  id: r.id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  company: r.company,
  jobTitle: r.jobTitle,
  website: r.website,
  note: r.note,
  tag: r.tag,
  source: r.source,
  sourceDetail: r.sourceDetail,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/** The day's tag while it lasts, else null. */
export function liveContactTag(stored: StoredSettings, now: number): string | null {
  const t = stored.contactTag;
  return t && t.until > now && t.tag ? t.tag : null;
}

/** The day's tag and when it ends, while it lasts (the editor shows it), else null. */
export async function readContactTag(db: Db, pageId: string, now = Date.now()): Promise<{ tag: string; until: number } | null> {
  const { stored } = await readSettings(db, pageId);
  return liveContactTag(stored, now) ? stored.contactTag! : null;
}

/** "Tag new contacts today": a tag until `until` (the end of the owner's day, from their browser), or none. */
export async function setContactTag(db: Db, pageId: string, tag: string | null, until: number | null, now = Date.now()): Promise<void> {
  const text = tag?.trim() ?? "";
  const { stored } = await readSettings(db, pageId);
  if (!text) {
    if (!stored.contactTag) return;
    delete stored.contactTag;
    return writeSettings(db, pageId, stored);
  }
  if (text.length > CONTACT_LIMITS.short) throw new ServiceError("invalid_input", `Keep the tag to ${CONTACT_LIMITS.short} characters.`);
  // The end of today, somewhere on Earth: never in the past, never more than two days away.
  if (until === null || !Number.isFinite(until) || until <= now || until > now + 2 * 86_400_000) {
    throw new ServiceError("invalid_input", "The tag lasts until the end of today. Refresh the page and try again.");
  }
  stored.contactTag = { tag: text, until };
  await writeSettings(db, pageId, stored);
}

/**
 * Stores a contact on the page. The day's tag goes on it when it has none of its own. A swap or an AI's contact needs
 * an email or phone; a scan or one added by hand can be just a name. A page keeps as many as its plan's contacts
 * (services/plans.ts), checked only when adding: a page over that number keeps what it has.
 */
export async function addContact(env: Env, pageId: string, input: unknown, source: ContactSource, opts: { sourceDetail?: string | null; now?: number } = {}): Promise<ContactView> {
  const db = getDb(env.DB);
  const c = contactInputSchema.parse(input);
  if (source !== "scan" && source !== "manual" && !c.email && !c.phone) throw new ServiceError("invalid_input", REACH);
  const now = opts.now ?? Date.now();
  const [[{ n } = { n: 0 }], { plan, limits }] = await Promise.all([ready(db.select({ n: count() }).from(contacts).where(eq(contacts.pageId, pageId))), pageLimits(env, pageId)]);
  if (n >= limits.contacts) {
    throw new ServiceError("limit_reached", `A page keeps up to ${limits.contacts.toLocaleString("en-US")} contacts. Export and delete some to add more.${raisedBy(env, plan, "contacts")}`);
  }
  const tag = c.tag || liveContactTag((await readSettings(db, pageId)).stored, now);
  const row: Row = {
    id: newId(),
    pageId,
    name: c.name,
    email: blank(c.email),
    phone: blank(c.phone),
    company: blank(c.company),
    jobTitle: blank(c.jobTitle),
    website: blank(c.website),
    note: blank(c.note),
    tag: blank(tag),
    source,
    sourceDetail: blank(opts.sourceDetail?.trim().slice(0, CONTACT_LIMITS.sourceDetail)),
    createdAt: now,
    updatedAt: now,
  };
  await ready(db.insert(contacts).values(row));
  const view = toView(row);
  await emitEvent(env, pageId, source === "swap" ? "contact.swapped" : "contact.added", async () => contactData(view));
  await queueContact(env, pageId, { what: source === "swap" ? "swaps" : "contacts", email: view.email, name: view.name });
  return view;
}

/** One contact on the page, or not_found (also for another page's contact). */
export async function getContact(db: Db, pageId: string, id: string): Promise<ContactView> {
  const row = await ready(db.query.contacts.findFirst({ where: and(eq(contacts.id, id), eq(contacts.pageId, pageId)) }));
  if (!row) throw new ServiceError("not_found", "That contact isn't on this page.");
  return toView(row);
}

/** "100%" matches a literal percent sign: LIKE's wildcards are escaped. */
const likeAny = (q: string) => `%${q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

type ContactFilter = { search?: string; tag?: string; since?: number };

/** The page's contacts, newest first. search matches name, company, email or tag; tag is an exact (any case) tag. */
export async function listContacts(db: Db, pageId: string, q: ContactFilter = {}): Promise<ContactView[]> {
  const rows = await ready(db.select().from(contacts).where(contactsWhere(pageId, q)).orderBy(desc(contacts.createdAt), desc(contacts.id)));
  return rows.map(toView);
}

/** listContacts a page at a time (services/paging.ts), for the REST API. */
export async function pageContacts(db: Db, pageId: string, q: Partial<PageQuery> & ContactFilter): Promise<Paged<ContactView>> {
  const limit = q.limit ?? 50;
  const after = parseCursor(q.cursor, "contacts");
  const rows = await ready(
    db
      .select()
      .from(contacts)
      .where(and(contactsWhere(pageId, q), olderThan(contacts.createdAt, contacts.id, after)))
      .orderBy(desc(contacts.createdAt), desc(contacts.id))
      .limit(limit + 1),
  );
  return pageOf(rows, limit, toView);
}

function contactsWhere(pageId: string, q: ContactFilter): SQL | undefined {
  const where: (SQL | undefined)[] = [eq(contacts.pageId, pageId)];
  const search = q.search?.trim();
  if (search) {
    const pat = likeAny(search);
    const hit = (col: AnyColumn) => sql`lower(coalesce(${col}, '')) like ${pat} escape '\\'`;
    where.push(or(hit(contacts.name), hit(contacts.company), hit(contacts.email), hit(contacts.tag)));
  }
  if (q.tag?.trim()) where.push(sql`lower(${contacts.tag}) = ${q.tag.trim().toLowerCase()}`);
  if (q.since !== undefined && Number.isFinite(q.since)) where.push(gte(contacts.createdAt, q.since));
  return and(...where);
}

/** Changes the fields sent; "" clears a field. */
export async function updateContact(db: Db, pageId: string, id: string, patch: unknown, now = Date.now()): Promise<ContactView> {
  const p = contactPatchSchema.parse(patch);
  const set: Partial<Row> = { updatedAt: now };
  if (p.name !== undefined) set.name = p.name;
  for (const f of ["email", "phone", "company", "jobTitle", "website", "note", "tag"] as const) if (p[f] !== undefined) set[f] = blank(p[f]);
  const updated = await ready(db.update(contacts).set(set).where(and(eq(contacts.id, id), eq(contacts.pageId, pageId))).returning());
  if (!updated[0]) throw new ServiceError("not_found", "That contact isn't on this page.");
  return toView(updated[0]);
}

export async function removeContact(db: Db, pageId: string, id: string): Promise<void> {
  const gone = await ready(db.delete(contacts).where(and(eq(contacts.id, id), eq(contacts.pageId, pageId))).returning({ id: contacts.id }));
  if (!gone.length) throw new ServiceError("not_found", "That contact isn't on this page.");
}

/**
 * A spreadsheet cell. A leading = + - @ would make spreadsheets run it as a formula, so it gets a ' in front, except a
 * phone number in E.164 (+15035550123) in the Phone column: that's a number, and CRMs import it as one.
 */
function cell(raw: string | null, phone = false): string {
  const value = raw ?? "";
  const v = /^[=+\-@]/.test(value) && !(phone && /^\+\d{6,15}$/.test(value)) ? `'${value}` : value;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Every contact as CSV (UTF-8, CRLF lines), for Excel, Google Sheets or a CRM. */
export function contactsCsv(rows: ContactView[]): string {
  const header = "Name,Email,Phone,Company,Job title,Website,Note,Tag,Source,Added";
  const lines = rows.map((r) =>
    [r.name, r.email, r.phone, r.company, r.jobTitle, r.website, r.note, r.tag, SOURCE_LABELS[r.source], new Date(r.createdAt).toISOString().slice(0, 10)].map((v, i) => cell(v, i === 2)).join(","),
  );
  return [header, ...lines].join("\r\n") + "\r\n";
}

const asCard = (c: ContactView): ContactCard => ({
  name: c.name,
  phone: c.phone,
  email: c.email,
  company: c.company ?? "",
  jobTitle: c.jobTitle ?? "",
  website: c.website,
  address: "",
  times: null,
});

/** One contact as a vCard, for "Save to my phone". */
export const contactVcf = (c: ContactView) => vcard(asCard(c), null, { note: c.note, categories: c.tag });

/** Every contact in one .vcf file: phones import them all at once. */
export const contactsVcf = (rows: ContactView[]) => rows.map(contactVcf).join("");

/** How many contacts the page got since `since` (the Monday summary's week); 0 before migration 0013. */
export async function countContactsSince(db: Db, pageId: string, since: number): Promise<number> {
  try {
    const [row] = await db.select({ n: count() }).from(contacts).where(and(eq(contacts.pageId, pageId), gte(contacts.createdAt, since)));
    return row?.n ?? 0;
  } catch (e) {
    if (missingTable(e)) return 0;
    throw e;
  }
}

/** What a swap did: the contact, and whether its owner was emailed (the first 10 a day, while email lasts). */
export type SwapResult = ContactView & { emailed: boolean };

const DAY_MS = 86_400_000;
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** The page's contact card while visitors see it, and whether it takes swaps. */
export function swapCard(page: PageView, now = Date.now()) {
  const card = page.blocks.find((b) => b.type === "contact");
  return card?.type === "contact" ? { block: card, open: card.swap && isLive(card, now) } : null;
}

/**
 * How a swap arrives. A visitor's comes through /:handle/swap, which checks a private page's passcode first
 * (unlocked). A swap-back is a scanner's card sent with "Also send them your card" (scan.ts: sendCardBack), with caps
 * of its own, so it doesn't use the page's swapsPerPage.
 */
export type SwapOptions = { now?: number; unlocked?: boolean; swapBack?: boolean };

/**
 * A visitor sends their details back from a card with swap on (/:handle/swap). They're stored on the page as a swap
 * (with the day's tag), and the owner is emailed, Reply-To the visitor. The same person sending again within a day (a
 * double tap, the back button) updates the swap they sent instead of adding a second, without another email and
 * without counting again; contacts the owner scanned or added are never changed. A page takes CAPS.swapsPerPage
 * visitors' swaps a day; the owner is emailed about the first CAPS.swapEmailsPerPage, while the site-wide
 * CAPS.swapEmailsTotal lasts, and the rest go straight to Contacts. A private page takes swaps only past its passcode.
 */
export async function receiveSwap(env: Env, page: PageView, input: unknown, origin: string, opts: SwapOptions = {}): Promise<SwapResult> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const db = getDb(env.DB);
  const now = opts.now ?? Date.now();
  if (page.settings.private && !opts.unlocked) throw new ServiceError("not_found", "That page doesn't exist.");
  const found = swapCard(page, now);
  const cardName = found?.block.card.name || page.displayName || page.handle;
  if (!found?.open) throw new ServiceError("not_found", `${cardName} isn't swapping contacts right now.`);
  const raw = (input ?? {}) as Record<string, unknown>;
  const text = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "");
  if (!text("name").trim()) throw new ServiceError("invalid_input", "Add your name.");
  // Only what the form asks for: a visitor can't set the tag, the website or the job title.
  const sentIn = { name: text("name"), email: text("email"), phone: text("phone"), dialCode: text("dialCode"), company: text("company"), note: text("note") };
  const visitor = contactInputSchema.parse(sentIn);
  if (!visitor.email && !visitor.phone) throw new ServiceError("invalid_input", REACH);

  // The same person's own swap from the last day: updated, and not counted again.
  const same = [visitor.email ? eq(contacts.email, visitor.email) : undefined, visitor.phone ? eq(contacts.phone, visitor.phone) : undefined].filter((x) => x !== undefined);
  const earlier = await ready(
    db.query.contacts.findFirst({
      where: and(eq(contacts.pageId, page.id), eq(contacts.source, "swap"), gte(contacts.createdAt, now - DAY_MS), lte(contacts.createdAt, now), or(...same)),
      orderBy: desc(contacts.createdAt),
    }),
  );
  if (earlier) {
    const set: Partial<Row> = { name: visitor.name, updatedAt: now };
    if (visitor.email) set.email = visitor.email;
    if (visitor.phone) set.phone = visitor.phone;
    if (visitor.company) set.company = visitor.company;
    if (visitor.note) set.note = visitor.note;
    if (!earlier.tag) set.tag = liveContactTag((await readSettings(db, page.id)).stored, now);
    const [row] = await db.update(contacts).set(set).where(eq(contacts.id, earlier.id)).returning();
    return { ...toView(row ?? earlier), emailed: false };
  }
  if (!opts.swapBack && !(await takeUsage(db, `swap:${page.id}`, CAPS.swapsPerPage))) {
    throw new ServiceError("rate_limited", `${firstName(cardName)} has had a lot of swaps today. Try again tomorrow.`);
  }
  const contact = await addContact(env, page.id, sentIn, "swap", { now });
  return { ...contact, emailed: await emailSwap(env, page, contact, origin) };
}

/**
 * The owner's email about a swap, within the day's caps. True when it's going: that's decided here, before it's sent,
 * and the visitor doesn't wait for the email itself (later.ts).
 */
async function emailSwap(env: Env, page: PageView, c: ContactView, origin: string): Promise<boolean> {
  const db = getDb(env.DB);
  const pageKey = `swapmail:${page.id}`;
  // The page's cap and the owner's address don't depend on each other, so they're read together.
  const [allowed, [owner]] = await Promise.all([
    takeUsage(db, pageKey, CAPS.swapEmailsPerPage),
    db.select({ email: users.email }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(eq(pages.id, page.id)),
  ]);
  if (!allowed) return false;
  if (!(await takeUsage(db, "swapmail", CAPS.swapEmailsTotal))) {
    await refundUsage(db, pageKey);
    return false;
  }
  if (!owner || !mailOn(env)) return false;
  await later(`Emailing @${page.handle}'s owner about a swap`, () => sendSwapMail(env, page, c, origin, owner.email));
  return true;
}

/** The swap email itself. A failure is only logged: the contact is saved either way. */
async function sendSwapMail(env: Env, page: PageView, c: ContactView, origin: string, to: string): Promise<void> {
  const last = (await usageToday(getDb(env.DB), `swapmail:${page.id}`)) >= CAPS.swapEmailsPerPage;
  const who = oneLine(c.name, 80);
  const link = `${origin}/edit/audience?page=${encodeURIComponent(page.handle)}&view=contacts`;
  const details = [
    `Name: ${c.name}`,
    ...(c.email ? [`Email: ${c.email}`] : []),
    ...(c.phone ? [`Phone: ${phoneLabel(c.phone)}`] : []),
    ...(c.company ? [`Company: ${c.company}`] : []),
    ...(c.note ? [`Note: ${c.note}`] : []),
    ...(c.tag ? [`Tag: ${c.tag}`] : []),
  ];
  const reply = c.email ? "Reply to this email to write to them." : "They left a phone number, not an email.";
  const more = last ? ["More swaps today go straight to your Contacts without an email."] : [];
  try {
    await sendMail(env, {
      kind: "contact-swap",
      from: { sender: "login", name: `${who} via stomp.to` },
      to,
      ...(c.email && { replyTo: { email: c.email, name: who } }),
      subject: `${who} swapped contacts with you`,
      text: [`${who} saved your card on ${hostOf(origin)}/${page.handle} and sent theirs back.`, "", ...details, "", `${reply} They're in your Contacts: ${link}`, ...more].join("\n"),
      html: emailHtml({
        title: `${who} swapped contacts with you`,
        paragraphs: [`${who} saved your card on ${hostOf(origin)}/${page.handle} and sent theirs back.`, details.join("\n"), reply],
        button: { label: "Open your contacts", url: link },
        ...(more.length && { footer: more[0] }),
      }),
    });
  } catch (e) {
    // The contact is saved either way; the owner finds it in Contacts.
    console.error(`Emailing @${page.handle}'s owner about a swap failed: ${String(e)}`);
  }
}
