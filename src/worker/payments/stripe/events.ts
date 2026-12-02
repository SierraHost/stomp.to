import type Stripe from "stripe";
import type { PaymentEvent } from "../types";
import { idOf } from "./client";

/**
 * A Stripe event from a seller's account (/stripe/connect) as the store's PaymentEvent, or null for one it doesn't act
 * on: an event without an account (not a seller's), and every type not listed here (account.updated among them).
 */
export function paymentEvent(event: Stripe.Event): PaymentEvent | null {
  const account = event.account;
  if (!account) return null;
  const base = { id: event.id, name: event.type, account };
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return { ...base, type: "checkout.completed", checkoutId: event.data.object.id };
    case "checkout.session.async_payment_failed":
      return { ...base, type: "checkout.failed", checkoutId: event.data.object.id };
    case "checkout.session.expired":
      return { ...base, type: "checkout.expired", checkoutId: event.data.object.id };
    case "charge.refunded":
      return { ...base, type: "charge.changed", chargeId: event.data.object.id, paymentId: idOf(event.data.object.payment_intent) };
    // A refund that changed after charge.refunded, or failed (the money went back to the seller).
    case "charge.refund.updated":
    case "refund.failed":
      return { ...base, type: "charge.changed", chargeId: idOf(event.data.object.charge), paymentId: idOf(event.data.object.payment_intent) };
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated":
      return { ...base, type: "charge.changed", chargeId: idOf(event.data.object.charge), paymentId: idOf(event.data.object.payment_intent) };
    case "account.application.deauthorized":
      return { ...base, type: "account.disconnected" };
    default:
      return null;
  }
}
