/**
 * Orders after checkout. Events from sellers' accounts at the payment provider (POST /stripe/connect, read by
 * paymentsFor(env).parseWebhook) drive them:
 *
 * - A paid checkout becomes a paid order (recordPaidSession), and whichever path recorded it (this webhook, the
 *   thank-you page, or a free claim) sends the delivery email, once.
 * - After a refund or a dispute, the order's status is worked out from how its charge stands at the provider now (see
 *   chargeStatus): refunded in full, or a dispute lost or still open, stops its downloads; otherwise they work. A
 *   refund that fails later is read the same way: the order is paid again. stomp.to's fee given back for that refund
 *   stays given back.
 * - The site's fee (the platform fee, on the platform's own account) goes back as the money does: in proportion to what
 *   was refunded, all of it once a dispute is lost. Never taken back again.
 *
 * Every handler goes by the order's state and by the provider's numbers, never by which events came before (there's
 * no table of seen events) or by what an event says: an event that's replayed, or arrives before the one it follows,
 * ends the same way. A refund or dispute for a sale not recorded yet records the sale first. An event is only acted on
 * for the seller account the order was sold on. The provider hears 200 once the work is done, and 503 when it didn't
 * answer or another event was changing the same thing, so sending the event again can help (webhookWork).
 *
 * Also here: what happens to a page's orders when the page goes (keepOrdersForPage), and the hourly sweep that sends a
 * delivery email that never went (deliverMissed).
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { orders } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { type ChargeState, type DisputeOutcome, logged, type PaymentEvent, paymentsFor, type SellerPayments, webhookWork } from "../payments";
import { orderByIntent, orderBySession, type OrderRow, type OrderSnapshot, type Recorded, recordPaidSession } from "./checkout";
import { sendMail } from "./mail";
import { DELIVERY_HOLD_MS, MAIL_ALLOWED, pageClosedMail, RETRY_DUE, retryDue, sellerName, sendDelivery } from "./orderMail";
import { storeRead } from "./store";
import { orderData } from "./webhookData";
import { emitEvent } from "./webhooks";
import { linkOrigin } from "../origin";

/** How long buyers keep their downloads once the seller's page is gone. */
export const KEEP_MS = 365 * 86_400_000;

/** Where links in emails point (the request's origin), and how to run work after the answer (waitUntil). */
export type AfterWork = { origin: string; defer: (work: Promise<unknown>) => void };

/** The delivery email, after the answer; a failure is logged (never the buyer's address or the order's token). */
function deliver(env: Env, orderId: string, w: AfterWork) {
  w.defer(sendDelivery(env, orderId, w.origin).catch((e) => console.error(`Delivery email for order ${orderId} failed: ${logged(e)}`)));
}

/**
 * Records a checkout if the provider says it's paid (recordPaidSession), and sends the delivery email if this call is
 * the one that recorded the sale. For the provider's webhook and the thank-you page alike.
 */
export async function finishSession(env: Env, sessionId: string, w: AfterWork): Promise<OrderRow | null> {
  const recorded = await recordPaidSession(env, sessionId);
  if (recorded?.transitioned && recorded.order.status === "paid") {
    deliver(env, recorded.order.id, w);
    await toldPaid(env, recorded.order);
  }
  return recorded?.order ?? null;
}

/** A newly recorded paid sale, to the page's webhooks: once, from whichever path recorded it. */
const toldPaid = (env: Env, order: OrderRow) => (order.pageId ? emitEvent(env, order.pageId, "order.paid", async () => orderData(order)) : Promise.resolve());

/**
 * Handles a verified event from a seller's account. Throws ServiceError("not_ready") when the provider couldn't be
 * reached (the route answers 503, and the provider sends it again); an event the provider can never help with (it
 * refused a call) is logged and dropped.
 */
export async function handlePaymentEvent(env: Env, event: PaymentEvent, w: AfterWork): Promise<void> {
  const payments = paymentsFor(env);
  await webhookWork(payments.name, event, () => dispatch(env, payments, event, w));
}

async function dispatch(env: Env, payments: SellerPayments, event: PaymentEvent, w: AfterWork): Promise<void> {
  const { account } = event;
  switch (event.type) {
    case "checkout.completed":
      if (await ownSession(env, event.checkoutId, account)) await finishSession(env, event.checkoutId, w);
      return;
    case "checkout.failed": {
      const order = await ownSession(env, event.checkoutId, account);
      if (order) await env.DB.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'open'").bind(order.id).run();
      return;
    }
    case "checkout.expired": {
      // Nobody paid: the open order goes, so it no longer keeps its product from being deleted.
      const order = await ownSession(env, event.checkoutId, account);
      if (order) await env.DB.prepare("DELETE FROM orders WHERE id = ? AND status = 'open'").bind(order.id).run();
      return;
    }
    case "charge.changed":
      // A refund, a refund that changed or failed (the money went back to the seller), or a dispute: the charge says
      // how things stand now, so an order a failed refund had stopped is paid again, with its downloads.
      return settle(env, payments, account, event.chargeId, event.paymentId, w);
    case "account.disconnected":
      // The seller disconnected stomp.to: their products stop being ready to sell. Orders stay (files are in R2).
      await env.DB.prepare("DELETE FROM stripe_accounts WHERE account_id = ?").bind(account).run();
      return;
  }
}

/** A checkout's order, only if it was sold on this account. */
async function ownSession(env: Env, sessionId: string, account: string): Promise<OrderRow | null> {
  const order = await orderBySession(getDb(env.DB), sessionId);
  return order && order.stripeAccountId === account ? order : null;
}

type Found = { order: OrderRow; recorded: Recorded | null };

/**
 * The order a payment paid for, sold on this account. A refund or dispute can come before the checkout's own event:
 * then the payment's checkout is looked up on the seller's account and recorded first.
 */
async function orderForPayment(env: Env, payments: SellerPayments, account: string, paymentId: string | null): Promise<Found | null> {
  if (!paymentId) return null;
  const db = getDb(env.DB);
  const known = await orderByIntent(db, paymentId);
  if (known) return known.stripeAccountId === account ? { order: known, recorded: null } : null;
  for (const checkoutId of await payments.checkoutsForPayment(account, paymentId)) {
    if (!(await ownSession(env, checkoutId, account))) continue;
    const recorded = await recordPaidSession(env, checkoutId);
    if (recorded) return { order: recorded.order, recorded };
  }
  return null;
}

/** After a refund or dispute recorded the sale: the delivery email, if the order is still paid once it's applied. */
async function deliverIfRecorded(env: Env, found: Found, w: AfterWork) {
  if (!found.recorded?.transitioned) return;
  deliver(env, found.order.id, w);
  // As it was recorded: paid (a sale outside the US was refunded on the spot, and never paid).
  if (found.recorded.order.status === "paid") await toldPaid(env, found.recorded.order);
}

const noteCharge = (env: Env, orderId: string, chargeId: string | null) =>
  chargeId ? env.DB.prepare("UPDATE orders SET charge_id = coalesce(charge_id, ?) WHERE id = ?").bind(chargeId, orderId).run() : null;

type OrderStatus = OrderRow["status"];

/**
 * What an order is, from how its charge stands at the provider: refunded in full; otherwise lost if any of its
 * disputes was lost; otherwise disputed while any is still open; otherwise paid (a won dispute, a closed inquiry, a
 * partial refund).
 */
export function chargeStatus(charge: Pick<ChargeState, "amountCents" | "refundedCents">, disputes: DisputeOutcome[]): OrderStatus {
  if (charge.refundedCents >= charge.amountCents) return "refunded";
  if (disputes.includes("lost")) return "lost";
  if (disputes.includes("open")) return "disputed";
  return "paid";
}

/**
 * After a refund or a dispute event: the order's status from its charge as the provider has it now (the charge and all
 * its disputes, read on the seller's account), whatever the event says. The order is read first, then the provider,
 * and the status is written only if the order is still as read; a write that loses to another event's is tried again,
 * so the last reading wins. Then stomp.to's fee goes back as far as that state says. An order still open is
 * recordPaidSession's (orderForPayment records it first if the provider says it's paid), and one whose payment failed
 * has nothing to settle.
 */
async function settle(env: Env, payments: SellerPayments, account: string, chargeId: string | null, paymentHint: string | null, w: AfterWork) {
  if (!chargeId) return;
  const paymentId = paymentHint ?? (await payments.readCharge(account, chargeId)).paymentId;
  const found = await orderForPayment(env, payments, account, paymentId);
  if (!found) return;
  await noteCharge(env, found.order.id, chargeId);
  const db = getDb(env.DB);
  for (let attempt = 1; ; attempt++) {
    const order = await db.select().from(orders).where(eq(orders.id, found.order.id)).get();
    if (!order || order.status === "open" || order.status === "failed") return;
    const charge = await payments.readCharge(account, chargeId);
    const disputes = await payments.listDisputes(account, chargeId);
    const status = chargeStatus(charge, disputes);
    // What's refunded is kept on the order (in its snapshot, no column of its own) so Sales can take it off.
    const was = (JSON.parse(order.productJson) as OrderSnapshot).refundedCents ?? 0;
    const unchanged = status === order.status && charge.refundedCents === was;
    const written =
      unchanged ||
      (
        await env.DB.prepare("UPDATE orders SET status = ?, product_json = json_set(product_json, '$.refundedCents', ?) WHERE id = ? AND status = ? AND coalesce(json_extract(product_json, '$.refundedCents'), 0) = ?")
          .bind(status, charge.refundedCents, order.id, order.status, was)
          .run()
      ).meta.changes > 0;
    if (!written) {
      if (attempt === 3) throw new ServiceError("not_ready", "The order kept changing. Send the event again.");
      continue;
    }
    if (order.feeCents > 0 && charge.amountCents > 0) {
      const target = status === "lost" ? order.feeCents : Math.round((order.feeCents * charge.refundedCents) / charge.amountCents);
      await refundFee(payments, charge.feeId, target);
    }
    await deliverIfRecorded(env, found, w);
    // More of it refunded: to the page's webhooks, each time. Not the automatic refund of a sale outside the US.
    const snap = JSON.parse(order.productJson) as OrderSnapshot;
    if (!unchanged && charge.refundedCents > was && !snap.refundedOutsideUs && order.pageId) {
      await emitEvent(env, order.pageId, "order.refunded", async () => {
        const now = await db.select().from(orders).where(eq(orders.id, order.id)).get();
        return now ? orderData(now) : null;
      });
    }
    return;
  }
}

/** Gives back stomp.to's fee up to `targetCents` in all (the provider reads how much is back already: returnFee). */
async function refundFee(payments: SellerPayments, feeId: string | null, targetCents: number) {
  if (!feeId || targetCents <= 0) return;
  await payments.returnFee(feeId, targetCents);
}

/**
 * When a page goes (its owner deletes it or their account, or it's taken down), its buyers keep their downloads for 12
 * months: every order of the page without an end date gets one, and each buyer with a paid order hears so once.
 * Calling it again changes nothing and emails nobody. Run it before the page is deleted (the email names the seller).
 *
 * Nothing deletes pages or accounts yet. Whatever does, even a deletion by hand in D1, must first cancel the page's Pro
 * subscription on stomp.to's Stripe account (it would otherwise go on billing a page that's gone) and then call this:
 * a page deleted without it leaves its orders with no end date, so their downloads last for ever, and its buyers are
 * never told.
 */
export async function keepOrdersForPage(env: Env, pageId: string, origin: string): Promise<{ orders: number; emailed: number }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const keepUntil = Date.now() + KEEP_MS;
  const { results } = await env.DB.prepare("UPDATE orders SET keep_until = ? WHERE page_id = ? AND keep_until IS NULL RETURNING buyer_email, status")
    .bind(keepUntil, pageId)
    .all<{ buyer_email: string; status: string }>();
  const buyers = [...new Set(results.filter((r) => r.status === "paid" && r.buyer_email).map((r) => r.buyer_email))];
  const seller = await sellerName(getDb(env.DB), pageId);
  let emailed = 0;
  for (const to of buyers) {
    try {
      if (await sendMail(env, pageClosedMail({ to, seller, keepUntil, origin }))) emailed++;
    } catch (e) {
      // One address that fails doesn't stop the rest.
      console.warn(`Telling a buyer that page ${pageId} closed failed: ${logged(e)}`);
    }
  }
  return { orders: results.length, emailed };
}

/** Delivery emails the hourly sweep sends at most, per run. */
export const SWEEP_DELIVERIES = 100;

/**
 * The hourly sweep: the delivery email of each paid order it never reached, once the order is DELIVERY_HOLD_MS old.
 * That covers an email that failed, a webhook cut short after it recorded the sale (the provider sends the event again,
 * but the sale is recorded already, so nothing sends then), and a sale first recorded by a dispute that was later won. Free
 * orders too (not a free claim past its address's daily emails: that one never goes). An email already tried is tried again on a backoff (RETRY_DUE: a quarter of the order's age, at least an
 * hour), never given up on. Up to SWEEP_DELIVERIES a run, the longest waiting first. Nothing before migration 0008.
 */
export async function deliverMissed(env: Env, origin: string, now = Date.now()): Promise<{ sent: number; tried: number }> {
  const due = await storeRead(
    async () =>
      (
        await env.DB.prepare(
          `SELECT id FROM orders WHERE status = 'paid' AND delivered_at IS NULL AND buyer_email <> '' AND created_at <= ? AND ${MAIL_ALLOWED} AND ${RETRY_DUE}
           AND (keep_until IS NULL OR keep_until > ?) ORDER BY coalesce(delivery_tried_at, 0), created_at, id LIMIT ?`,
        )
          .bind(now - DELIVERY_HOLD_MS, ...retryDue(now), now, SWEEP_DELIVERIES)
          .all<{ id: string }>()
      ).results,
    [] as { id: string }[],
  );
  let sent = 0;
  for (const { id } of due) {
    try {
      if (await sendDelivery(env, id, origin, now)) sent++;
    } catch (e) {
      console.error(`Delivery email for order ${id} failed again: ${logged(e)}`);
    }
  }
  return { sent, tried: due.length };
}
