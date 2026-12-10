/**
 * The email log behind /admin's Emails section: every email stomp.to sends, kept 90 days. Getting-started emails and
 * Monday summaries are tracked: a 1px image counts opens, and their button goes through /mail/c/<id>, which counts
 * the click and sends the reader on to a stomp.to page (never anywhere else). Opens are rough (Apple Mail and some
 * other apps load images by themselves); clicks are the reliable number. Delivery and bounces live in Cloudflare's
 * Email Sending dashboard.
 */
import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { type Db, getDb, newId } from "../db/client";
import { emailLog } from "../db/schema";
import type { Env } from "../env";

const DAY = 86_400_000;
const KEEP_DAYS = 90;

/** A tracked email's id, its open pixel and its click links (to a path on stomp.to, like "/edit?from=start-1"). */
export type Tracker = { id: string; pixel: string; link: (path: string) => string };

export function newTracker(origin: string): Tracker {
  const id = newId();
  return { id, pixel: `${origin}/mail/o/${id}.gif`, link: (path) => `${origin}/mail/c/${id}?u=${encodeURIComponent(path)}` };
}

/** Records an email that went out. Never throws: a log failure must not look like a failed send. */
export async function logEmail(
  env: Env,
  mail: { kind: string; to: string; subject: string; userId?: string | null; trackId?: string },
  now = Date.now(),
): Promise<void> {
  try {
    await getDb(env.DB)
      .insert(emailLog)
      .values({ id: mail.trackId ?? newId(), kind: mail.kind, to: mail.to, subject: mail.subject.slice(0, 300), userId: mail.userId ?? null, sentAt: now, tracked: Boolean(mail.trackId) })
      .onConflictDoNothing();
  } catch (e) {
    console.error("Email log failed", mail.kind, e);
  }
}

export async function recordOpen(db: Db, id: string, now = Date.now()): Promise<void> {
  await db
    .update(emailLog)
    .set({ opens: sql`${emailLog.opens} + 1`, openedAt: sql`coalesce(${emailLog.openedAt}, ${now})` })
    .where(and(eq(emailLog.id, id), eq(emailLog.tracked, true)));
}

/** A click is also an open, for mail apps that block images. */
export async function recordClick(db: Db, id: string, now = Date.now()): Promise<void> {
  await db
    .update(emailLog)
    .set({ clicks: sql`${emailLog.clicks} + 1`, clickedAt: sql`coalesce(${emailLog.clickedAt}, ${now})`, openedAt: sql`coalesce(${emailLog.openedAt}, ${now})` })
    .where(and(eq(emailLog.id, id), eq(emailLog.tracked, true)));
}

/**
 * Where a click link may send someone: a path on stomp.to, or the home page. The address is checked after parsing too,
 * since the parser drops tabs and newlines ("/\t/evil.example" reads as "//evil.example").
 */
export function clickTarget(origin: string, u: string | undefined): string {
  const path = u ?? "";
  if (path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\")) {
    const url = new URL(path, origin);
    if (url.origin === new URL(origin).origin) return url.toString();
  }
  return `${origin}/`;
}

/** Someone started their page: their latest getting-started email gets the credit. */
export async function creditStartEmail(db: Db, userId: string, now = Date.now()): Promise<void> {
  const [last] = await db
    .select({ id: emailLog.id })
    .from(emailLog)
    .where(and(eq(emailLog.userId, userId), sql`${emailLog.kind} like 'start-%'`, isNull(emailLog.convertedAt)))
    .orderBy(desc(emailLog.sentAt))
    .limit(1);
  if (last) await db.update(emailLog).set({ convertedAt: now }).where(eq(emailLog.id, last.id));
}

export async function cleanupEmailLog(db: Db, now = Date.now()): Promise<{ removed: number }> {
  const res = await db.delete(emailLog).where(lt(emailLog.sentAt, now - KEEP_DAYS * DAY));
  return { removed: res.meta.changes ?? 0 };
}

const START_DAYS = [1, 3, 7, 10, 15, 18, 21, 25, 30];
const LABELS: Record<string, string> = {
  weekly: "Monday summary",
  "sign-in": "Sign-in link",
  "passkey-added": "Passkey added",
  "passkey-removed": "Passkey removed",
  "purchase-code": "Buyer's purchase code",
  "order-delivery": "Buyer's downloads",
  "order-shipped": "Buyer's shipping note",
  "store-closed": "Store closed notice",
  "takedown": "Product taken down",
  "tax-watch": "Sales-tax watch",
  "release-reminder": "Release reminder",
  "subscribe-confirm": "Subscriber confirmation",
  "visitor-message": "Message from a visitor",
  "contact-swap": "Contact swap",
  "passkeys-required": "Require passkeys turned on or off",
  "passkey-helper": "A helper added a passkey",
  "member-invite": "Page helper invite",
  "member-handover": "Page handover offer",
  "to-team": "Note to the stomp.to team",
};

export function emailLabel(kind: string): string {
  const start = /^start-(\d)$/.exec(kind);
  if (start) return `Getting started, day ${START_DAYS[Number(start[1]) - 1] ?? start[1]}`;
  return LABELS[kind] ?? kind;
}

/** Getting-started emails first, in order, then the rest by how many went out. */
const order = (kind: string) => (kind.startsWith("start-") ? Number(kind.slice(6)) : 100);

export type EmailKindStats = { kind: string; label: string; sent: number; opened: number; clicked: number; started: number; tracked: boolean };
export type RecentEmail = { id: string; kind: string; label: string; to: string; subject: string; sentAt: number; tracked: boolean; opened: boolean; clicked: boolean };
export type EmailStats = { kinds: EmailKindStats[]; recent: RecentEmail[] };

export async function emailStats(db: Db, since: number): Promise<EmailStats> {
  const rows = await db
    .select({
      kind: emailLog.kind,
      sent: sql<number>`count(*)`,
      opened: sql<number>`count(${emailLog.openedAt})`,
      clicked: sql<number>`count(${emailLog.clickedAt})`,
      started: sql<number>`count(${emailLog.convertedAt})`,
      tracked: sql<number>`max(${emailLog.tracked})`,
    })
    .from(emailLog)
    .where(gte(emailLog.sentAt, since))
    .groupBy(emailLog.kind);
  const kinds = rows
    .map((r) => ({ kind: r.kind, label: emailLabel(r.kind), sent: r.sent, opened: r.opened, clicked: r.clicked, started: r.started, tracked: Boolean(r.tracked) }))
    .sort((a, b) => order(a.kind) - order(b.kind) || b.sent - a.sent);
  const latest = await db.select().from(emailLog).orderBy(desc(emailLog.sentAt)).limit(50);
  const recent = latest.map((r) => ({
    id: r.id,
    kind: r.kind,
    label: emailLabel(r.kind),
    to: r.to,
    subject: r.subject,
    sentAt: r.sentAt,
    tracked: r.tracked,
    opened: r.openedAt !== null,
    clicked: r.clickedAt !== null,
  }));
  return { kinds, recent };
}
