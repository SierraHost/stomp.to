/**
 * A seller's sales (owners and admins only: routes/api.ts refuses editors): the order list with the last 30 days'
 * totals, sending a buyer's delivery email again, marking a physical order shipped (with an email to the buyer), and a
 * dispute's evidence to paste into Stripe. A sale is any order but a checkout still open or abandoned and a payment that
 * failed. Nothing here ever gives out an order's download secret (its token).
 */
import { and, count, desc, eq, gt, lt, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db/client";
import { orders } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { logged, type OrderRow, type OrderSnapshot } from "./checkout";
import { assertTextAllowed } from "./guard";
import { sendMail } from "./mail";
import { sellerName, sendDeliveryAgain, shippedMail } from "./orderMail";
import { checkNoteLinks } from "./products";
import { CAPS, refundUsage, takeUsage } from "./usage";

export const TOTALS_DAYS = 30;

export const listQuerySchema = z.object({
  cursor: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const shippedInputSchema = z.object({ note: z.string().trim().max(200, "Keep the note to 200 characters.").optional() });

/** An order as its seller sees it (never its token). */
export type SaleView = {
  id: string;
  createdAt: number;
  productTitle: string;
  bumpTitle: string | null;
  buyerEmail: string;
  amountCents: number;
  feeCents: number;
  /** What Stripe says was refunded of a sale that's still paid (a partial refund); 0 for none. */
  refundedCents: number;
  status: OrderRow["status"];
  physical: boolean;
  /** Where a physical order goes: the name and address Stripe collected. Null for other orders. */
  shippingAddress: { name: string | null; address: Record<string, string | null> } | null;
  shippedAt: number | null;
  deliveredAt: number | null;
  question: string | null;
  answer: string | null;
};

const snapshotOf = (o: Pick<OrderRow, "productJson">) => JSON.parse(o.productJson) as OrderSnapshot;
const isPhysical = (s: OrderSnapshot) => s.kind === "physical" || s.bump?.kind === "physical";

function shippingOf(o: Pick<OrderRow, "shippingJson">): SaleView["shippingAddress"] {
  try {
    const parsed = JSON.parse(o.shippingJson ?? "null") as SaleView["shippingAddress"];
    return parsed && typeof parsed === "object" ? { name: parsed.name ?? null, address: parsed.address ?? {} } : null;
  } catch {
    return null;
  }
}

export function saleView(o: OrderRow): SaleView {
  const s = snapshotOf(o);
  const physical = isPhysical(s);
  return {
    id: o.id,
    createdAt: o.createdAt,
    productTitle: s.title,
    bumpTitle: s.bump?.title ?? null,
    buyerEmail: o.buyerEmail,
    amountCents: o.amountCents,
    feeCents: o.feeCents,
    refundedCents: s.refundedCents ?? 0,
    status: o.status,
    physical,
    shippingAddress: physical ? shippingOf(o) : null,
    shippedAt: o.shippedAt,
    deliveredAt: o.deliveredAt,
    question: s.question ?? null,
    answer: s.answer ?? null,
  };
}

/** The cursor of the page after `o`: where it sits in the newest-first order. */
const cursorOf = (o: Pick<OrderRow, "createdAt" | "id">) => `${o.createdAt}.${o.id}`;
function parseCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  const m = cursor ? /^(\d{1,15})\.([0-9A-Za-z]{1,40})$/.exec(cursor) : null;
  if (cursor && !m) throw new ServiceError("invalid_input", "That page of orders doesn't exist.");
  return m ? { createdAt: Number(m[1]), id: m[2]! } : null;
}

/** What was refunded of an order, in cents (kept in its snapshot). */
const REFUNDED = sql`coalesce(json_extract(${orders.productJson}, '$.refundedCents'), 0)`;

type Totals = { days: number; count: number; grossCents: number; feeCents: number; netCents: number };

/**
 * A page's sales, newest first (`limit` at a time; `next` continues), and the last 30 days' totals: paid sales only
 * (refunded, disputed and lost ones aren't counted; a partial refund is taken off, with the share of the fee that went
 * back with it), what buyers paid (with shipping and any sales tax), stomp.to's fee, and what that leaves the seller before Stripe's own fees.
 */
export async function listSales(env: Env, pageId: string, q: z.infer<typeof listQuerySchema>, now = Date.now()): Promise<{ orders: SaleView[]; next: string | null; totals: Totals }> {
  const db = getDb(env.DB);
  const after = parseCursor(q.cursor);
  const sales = and(eq(orders.pageId, pageId), notInArray(orders.status, ["open", "failed"]));
  const [rows, [sums]] = await Promise.all([
    db
      .select()
      .from(orders)
      .where(and(sales, after ? or(lt(orders.createdAt, after.createdAt), and(eq(orders.createdAt, after.createdAt), lt(orders.id, after.id))) : undefined))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(q.limit + 1),
    db
      .select({
        count: count(),
        gross: sql<number>`coalesce(sum(${orders.amountCents} - ${REFUNDED}), 0)`,
        // Stripe takes the fee back in proportion to the refund (services/orders.ts settle), rounded the same way.
        fee: sql<number>`coalesce(sum(${orders.feeCents} - cast(round(${orders.feeCents} * 1.0 * ${REFUNDED} / max(${orders.amountCents}, 1)) as integer)), 0)`,
      })
      .from(orders)
      .where(and(eq(orders.pageId, pageId), eq(orders.status, "paid"), gt(orders.createdAt, now - TOTALS_DAYS * 86_400_000))),
  ]);
  const shown = rows.slice(0, q.limit);
  const { count: n = 0, gross = 0, fee = 0 } = sums ?? {};
  return {
    orders: shown.map(saleView),
    next: rows.length > q.limit ? cursorOf(shown.at(-1)!) : null,
    totals: { days: TOTALS_DAYS, count: n, grossCents: gross, feeCents: fee, netCents: gross - fee },
  };
}

/** One of the page's sales, or 404. */
async function saleOf(env: Env, pageId: string, orderId: string): Promise<OrderRow> {
  const order = orderId.length <= 40 ? await getDb(env.DB).select().from(orders).where(and(eq(orders.id, orderId), eq(orders.pageId, pageId))).get() : undefined;
  if (!order || order.status === "open" || order.status === "failed") throw new ServiceError("not_found", "Order not found.");
  return order;
}

const EMAIL_DOWN = "The email didn't go. Try again in a minute.";

/** Sends the buyer their delivery email again: paid orders only, 5 times an order a day. */
export async function resendSale(env: Env, pageId: string, orderId: string, origin: string): Promise<{ sent: boolean; order: SaleView }> {
  const order = await saleOf(env, pageId, orderId);
  if (order.status !== "paid") throw new ServiceError("invalid_input", "Only paid orders can be sent again.");
  if (!order.buyerEmail) throw new ServiceError("invalid_input", "This order has no email address to send to.");
  const db = getDb(env.DB);
  const key = `resend:${order.id}`;
  if (!(await takeUsage(db, key, CAPS.resendsPerOrder))) throw new ServiceError("rate_limited", `That order's email went ${CAPS.resendsPerOrder} times today. Try again tomorrow.`);
  let sent: boolean;
  try {
    sent = await sendDeliveryAgain(env, order, origin);
  } catch (e) {
    await refundUsage(db, key);
    console.error(`Sending order ${order.id}'s email again failed: ${logged(e)}`);
    throw new ServiceError("not_ready", EMAIL_DOWN);
  }
  const now = await getDb(env.DB).select().from(orders).where(eq(orders.id, order.id)).get();
  return { sent, order: saleView(now ?? order) };
}

/**
 * Marks a physical, paid order shipped, once: the first time it's marked, the buyer gets "Your order from <seller> has
 * shipped" with the seller's note (200 characters, checked like the page's text, its links like any link). Marked again,
 * nothing changes and nobody's emailed. If the email can't go, the mark is taken back so the seller can try again.
 */
export async function markShipped(env: Env, pageId: string, orderId: string, input: z.infer<typeof shippedInputSchema>, origin: string): Promise<{ order: SaleView; emailed: boolean }> {
  const order = await saleOf(env, pageId, orderId);
  if (!isPhysical(snapshotOf(order))) throw new ServiceError("invalid_input", "Only physical products are shipped.");
  if (order.status !== "paid") throw new ServiceError("invalid_input", "Only paid orders can be marked shipped.");
  const note = input.note?.trim() || null;
  if (note) {
    await assertTextAllowed(pageId, note);
    await checkNoteLinks(note);
  }
  const at = Date.now();
  const marked = await env.DB.prepare("UPDATE orders SET shipped_at = ? WHERE id = ? AND page_id = ? AND status = 'paid' AND shipped_at IS NULL").bind(at, order.id, pageId).run();
  const db = getDb(env.DB);
  const read = async () => saleView((await db.select().from(orders).where(eq(orders.id, order.id)).get()) ?? order);
  if (!marked.meta.changes) return { order: await read(), emailed: false };
  const page = order.pageId ? await env.DB.prepare("SELECT handle FROM pages WHERE id = ?").bind(order.pageId).first<{ handle: string }>() : null;
  let emailed = false;
  try {
    if (order.buyerEmail) emailed = await sendMail(env, shippedMail({ order, seller: await sellerName(db, order.pageId), handle: page?.handle ?? null, note, origin }));
  } catch (e) {
    await env.DB.prepare("UPDATE orders SET shipped_at = NULL WHERE id = ? AND shipped_at = ?").bind(order.id, at).run();
    console.error(`The shipped email for order ${order.id} failed: ${logged(e)}`);
    throw new ServiceError("not_ready", EMAIL_DOWN);
  }
  return { order: await read(), emailed };
}

const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** What was bought, as the evidence shows it: files by name and size only, never where they're stored (their keys). */
function evidenceProduct(s: OrderSnapshot) {
  const files = (list: OrderSnapshot["files"]) => list.map((f) => ({ name: f.name, size: f.size }));
  // mailSkipped and submission are stomp.to's own bookkeeping, not what was bought.
  const { files: _files, bump, mailSkipped: _mailSkipped, submission: _submission, ...rest } = s;
  return { ...rest, files: files(s.files), bump: bump && { ...bump, files: files(bump.files) } };
}

/**
 * What a seller pastes into a Stripe dispute: the order, what was bought (its files by name and size), the refund policy
 * the buyer accepted and when, the buyer's email, the billing and shipping states and the address, when the delivery
 * email went and when it shipped, and every download (time, address, browser; kept 180 days). Never what opens the
 * order (its token, or its Checkout Session's id, which the thank-you page takes) or where its files are stored.
 */
export async function saleEvidence(env: Env, pageId: string, orderId: string) {
  const o = await saleOf(env, pageId, orderId);
  const files = (await env.DB.prepare("SELECT file_key, name FROM order_files WHERE order_id = ?").bind(o.id).all<{ file_key: string; name: string }>()).results;
  const snapshot = snapshotOf(o);
  const allFiles = [...snapshot.files, ...(snapshot.bump?.files ?? [])];
  const nameOf = (key: string) => files.find((f) => f.file_key === key)?.name ?? allFiles.find((f) => f.key === key)?.name ?? "a newer version of a file";
  const downloads = (await env.DB.prepare("SELECT at, file_key, ip, user_agent FROM downloads WHERE order_id = ? ORDER BY at, id").bind(o.id).all<{ at: number; file_key: string; ip: string; user_agent: string }>())
    .results;
  const shipping = shippingOf(o);
  return {
    order: {
      id: o.id,
      createdAt: isoOrNull(o.createdAt),
      status: o.status,
      amountCents: o.amountCents,
      feeCents: o.feeCents,
      currency: o.currency,
      stripeAccountId: o.stripeAccountId,
      paymentIntentId: o.paymentIntentId,
      chargeId: o.chargeId,
    },
    product: evidenceProduct(snapshot),
    policy: o.acceptedPolicy !== null ? { text: o.acceptedPolicy, acceptedAt: isoOrNull(o.acceptedAt) } : null,
    buyerEmail: o.buyerEmail,
    billingState: o.billingState,
    shippingState: o.shippingState,
    shippingAddress: shipping,
    deliveredAt: isoOrNull(o.deliveredAt),
    shippedAt: isoOrNull(o.shippedAt),
    downloads: downloads.map((d) => ({ at: new Date(d.at).toISOString(), file: nameOf(d.file_key), ip: d.ip, userAgent: d.user_agent })),
  };
}
