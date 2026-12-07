/**
 * The store's emails to buyers, from stomp.to: what they bought and its links ("Your purchase from <seller>"), that it
 * shipped, and the note that a seller closed their page. The delivery email goes once, normally: whichever path
 * recorded the sale (Stripe's webhook, the thank-you page, or a free claim) sends it, the hourly sweep
 * (services/orders.ts deliverMissed) sends one that never went, and the seller can send it again (services/sales.ts).
 */
import { asc, eq, sql } from "drizzle-orm";
import { type Db, getDb } from "../db/client";
import { orderFiles, orders, pages } from "../db/schema";
import type { Env } from "../env";
import type { OrderRow, OrderSnapshot } from "./checkout";
import { emailHtml, type Mail, oneLine, sendMail } from "./mail";
import { linkOrigin } from "../origin";

/** Where every purchase of an email address is listed (the purchases library). */
export const purchasesUrl = (origin: string) => `${origin}/purchases`;
const ALL_PURCHASES = "All your purchases in one place";

/** The seller as buyers know them: the page's name, or its handle. */
export async function sellerName(db: Db, pageId: string | null): Promise<string> {
  const page = pageId ? await db.select({ displayName: pages.displayName, handle: pages.handle }).from(pages).where(eq(pages.id, pageId)).get() : undefined;
  return oneLine(page?.displayName || page?.handle || "The seller", 80);
}

type File = { fileId: string; name: string };

/** Where a physical order goes, as the buyer reads it: "Portland, OR" (or nothing, if Stripe gave no city or state). */
function shipsTo(order: Pick<OrderRow, "shippingJson">): string {
  try {
    const address = (JSON.parse(order.shippingJson ?? "null") as { address?: { city?: string | null; state?: string | null } } | null)?.address;
    return [address?.city, address?.state].filter((s): s is string => !!s?.trim()).join(", ");
  } catch {
    return "";
  }
}

/** A free order (a free product, or a code that made it $0): made by checkout.ts's claim, without Stripe. */
const isFree = (order: Pick<OrderRow, "checkoutSessionId">) => order.checkoutSessionId.startsWith("free_");

/**
 * The delivery email: the product (and its order bump), one link per file, the seller's note, where it ships. A free
 * order's email leaves the seller's note out (anyone can have one sent to any address): it says the note is waiting
 * in the buyer's purchases, where it is, as on the thank-you page.
 */
export function deliveryMail(a: { order: OrderRow; seller: string; files: File[]; origin: string }): Mail {
  const { order, seller, origin } = a;
  const s = JSON.parse(order.productJson) as OrderSnapshot;
  const what = boughtWhat(s);
  const links = a.files.map((f) => ({ label: f.name, url: `${origin}/d/${order.token}/${f.fileId}` }));
  const sellerNotes = [
    s.kind === "service" || s.kind === "tip" ? s.serviceNote : null,
    s.bump && (s.bump.kind === "service" || s.bump.kind === "tip") ? s.bump.serviceNote : null,
  ].filter((n): n is string => !!n?.trim());
  const notes = isFree(order) ? (sellerNotes.length ? [`A note from ${seller} is waiting in your purchases.`] : []) : sellerNotes;
  const physical = s.kind === "physical" || s.bump?.kind === "physical";
  const where = shipsTo(order);
  const shipping = physical ? [`The seller will ship it to ${where || "you"}.`] : [];
  const thanks = `Thanks for buying ${what} from ${seller}.`;
  const library = `${ALL_PURCHASES}: ${purchasesUrl(origin)}`;
  const text = [
    thanks,
    ...(links.length ? ["", "Your downloads:", ...links.map((l) => `${l.label}: ${l.url}`)] : []),
    ...notes.flatMap((n) => ["", n]),
    ...shipping.flatMap((line) => ["", line]),
    "",
    library,
  ].join("\n");
  return {
    kind: "order-delivery",
    from: "team",
    to: order.buyerEmail,
    subject: `Your purchase from ${seller}`,
    text,
    html: emailHtml({
      title: `Your purchase from ${seller}`,
      paragraphs: [thanks, ...(links.length ? ["Your downloads:"] : [])],
      links,
      after: [...notes, ...shipping],
      footerLink: { label: ALL_PURCHASES, url: purchasesUrl(origin) },
    }),
  };
}

/** How old a sale is before the hourly sweep sends an email nobody tried: the path that recorded it goes first. */
export const DELIVERY_HOLD_MS = 10 * 60_000;
/** The shortest wait before a delivery email that was tried (and failed, or never finished) is tried again. */
export const RETRY_MIN_MS = 60 * 60_000;

/**
 * SQL for "this order's delivery email may be tried now": never tried, or the last try was at least a quarter of the
 * order's age ago, and at least RETRY_MIN_MS. So an address that keeps refusing is tried less and less often (a day-old
 * order every 8 hours or so, a month-old one every 10 days) but never given up on: a dispute won weeks later still gets
 * its email. Binds: retryDue(now).
 */
export const RETRY_DUE = "(delivery_tried_at IS NULL OR ? - delivery_tried_at >= max(?, (? - created_at) / 4))";
export const retryDue = (now: number) => [now, RETRY_MIN_MS, now];
/** SQL for "this order's delivery email may go at all": not a free claim past its address's daily emails (mailSkipped). */
export const MAIL_ALLOWED = "json_extract(product_json, '$.mailSkipped') IS NOT 1";

/** Emails a paid order's delivery email (its files and notes as they are now); false when nothing went (dev, no email). */
async function mailDelivery(env: Env, order: OrderRow, origin: string): Promise<boolean> {
  const db = getDb(env.DB);
  const files = await db.select({ fileId: orderFiles.fileId, name: orderFiles.name }).from(orderFiles).where(eq(orderFiles.orderId, order.id)).orderBy(asc(sql`rowid`));
  return sendMail(env, deliveryMail({ order, seller: await sellerName(db, order.pageId), files, origin }));
}

/** Notes that the delivery email went: the first time only. */
const markDelivered = (env: Env, orderId: string) => env.DB.prepare("UPDATE orders SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL").bind(Date.now(), orderId).run();

/**
 * Sends an order's delivery email if it hasn't gone yet and the order is paid now (a refund or dispute that landed
 * meanwhile stops it). The sender first takes the order (delivery_tried_at, one statement), so senders at the same
 * moment send it once; once the email has gone, delivered_at is set. An email that failed (or a sender that never
 * finished) is left to the hourly sweep, which tries it again on the backoff in RETRY_DUE. False when nothing was sent.
 */
export async function sendDelivery(env: Env, orderId: string, origin: string, now = Date.now()): Promise<boolean> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const order = await env.DB.prepare(
    `UPDATE orders SET delivery_tried_at = ? WHERE id = ? AND status = 'paid' AND buyer_email <> '' AND delivered_at IS NULL AND ${MAIL_ALLOWED} AND ${RETRY_DUE} RETURNING id`,
  )
    .bind(now, orderId, ...retryDue(now))
    .first<{ id: string }>();
  if (!order) return false;
  const row = await getDb(env.DB).select().from(orders).where(eq(orders.id, orderId)).get();
  if (!row || row.status !== "paid") return false;
  const sent = await mailDelivery(env, row, origin);
  if (sent) await markDelivered(env, orderId);
  return sent;
}

/**
 * The seller's "send it again": the delivery email to the buyer of a paid order, whether or not it went before (and the
 * first time it goes, it counts as delivered). False when nothing was sent.
 */
export async function sendDeliveryAgain(env: Env, order: OrderRow, origin: string): Promise<boolean> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  if (order.status !== "paid" || !order.buyerEmail) return false;
  const sent = await mailDelivery(env, order, origin);
  if (sent) await markDelivered(env, order.id);
  return sent;
}

/** What an order bought, as the buyer reads it: "Bread guide", or "Bread guide and Starter". */
export function boughtWhat(s: Pick<OrderSnapshot, "title" | "bump">): string {
  return s.bump ? `${s.title} and ${s.bump.title}` : s.title;
}

/** "Your order from <seller> has shipped": what shipped, the seller's note, and how to reach them. */
export function shippedMail(a: { order: OrderRow; seller: string; handle: string | null; note: string | null; origin: string }): Mail {
  const s = JSON.parse(a.order.productJson) as OrderSnapshot;
  const subject = `Your order from ${a.seller} has shipped`;
  const line = `${a.seller} shipped ${boughtWhat(s)}.`;
  const note = a.note ? `${a.seller} added: ${a.note}` : null;
  const contact = a.handle ? `Questions about it? Message ${a.seller}: ${a.origin}/${a.handle}/message` : null;
  const library = `${ALL_PURCHASES}: ${purchasesUrl(a.origin)}`;
  return {
    kind: "order-shipped",
    from: "team",
    to: a.order.buyerEmail,
    subject,
    text: [line, ...(note ? ["", note] : []), ...(contact ? ["", contact] : []), "", library].join("\n"),
    html: emailHtml({ title: subject, paragraphs: [line, ...(note ? [note] : []), ...(contact ? [contact] : [])], footerLink: { label: ALL_PURCHASES, url: purchasesUrl(a.origin) } }),
  };
}

/** The six-digit code that opens the purchases library, from the sign-in address. */
export function purchaseCodeMail(a: { to: string; code: string; minutes: number; origin: string }): Mail {
  const line = `Your code is ${a.code}. It works for ${a.minutes} minutes.`;
  const where = `Enter it at ${purchasesUrl(a.origin)} to see everything you bought with this email on stomp.to.`;
  const footer = "If you didn't ask for it, ignore this email: nobody gets in without the code.";
  return {
    kind: "purchase-code",
    from: "login",
    to: a.to,
    subject: `${a.code} is your code for your stomp.to purchases`,
    text: [line, "", where, "", footer].join("\n"),
    html: emailHtml({ title: "Your purchases on stomp.to", paragraphs: [line, where], footer }),
  };
}

/** The date downloads end, as buyers read it: "November 24, 2027". */
export const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** The note to a buyer whose seller closed their page: their downloads keep working until `keepUntil`. */
export function pageClosedMail(a: { to: string; seller: string; keepUntil: number; origin: string }): Mail {
  const line = `${a.seller} closed their page. Your downloads work until ${longDate(a.keepUntil)}.`;
  return {
    kind: "store-closed",
    from: "team",
    to: a.to,
    subject: `Your downloads from ${a.seller}`,
    text: `${line}\n\n${ALL_PURCHASES}: ${purchasesUrl(a.origin)}`,
    html: emailHtml({ title: `Your downloads from ${a.seller}`, paragraphs: [line], footerLink: { label: ALL_PURCHASES, url: purchasesUrl(a.origin) } }),
  };
}
