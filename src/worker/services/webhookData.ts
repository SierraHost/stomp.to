import type { ContactView } from "./contacts";
import type { EventData } from "../../shared/webhooks";
import type { messages } from "../db/schema";
import type { OrderRow } from "./checkout";
import { saleView } from "./sales";

/**
 * Each event's `data`, from the rows the services write (src/shared/webhooks.ts has the shapes). Times go out as ISO
 * 8601 and money as whole cents with the order's currency, so receivers never guess a unit.
 */
const iso = (ms: number) => new Date(ms).toISOString();

export function subscriberData(s: { id: string; email: string; confirmedAt: number | null }, phone: string | null): EventData["subscriber.confirmed"] {
  return { subscriber: { id: s.id, email: s.email, phone, confirmedAt: iso(s.confirmedAt ?? Date.now()) } };
}

export function unsubscribedData(s: { id: string; email: string }, at: number): EventData["subscriber.unsubscribed"] {
  return { subscriber: { id: s.id, email: s.email, unsubscribedAt: iso(at) } };
}

export function messageData(m: typeof messages.$inferSelect): EventData["message.received"] {
  return { message: { id: m.id, fromName: m.fromName, fromEmail: m.fromEmail, body: m.body, via: m.via, createdAt: iso(m.createdAt) } };
}

export function contactData(c: ContactView): EventData["contact.added"] {
  return {
    contact: {
      id: c.id,
      name: c.name,
      email: c.email,
      phone: c.phone,
      company: c.company,
      jobTitle: c.jobTitle,
      website: c.website,
      note: c.note,
      tag: c.tag,
      source: c.source,
      sourceDetail: c.sourceDetail,
      createdAt: iso(c.createdAt),
    },
  };
}

/** A sale as its seller sees it (saleView, never the order's token), with its currency. */
export function orderData(o: OrderRow): EventData["order.paid"] {
  const { shippedAt: _shipped, deliveredAt: _delivered, createdAt, ...sale } = saleView(o);
  return { order: { ...sale, currency: o.currency, createdAt: iso(createdAt) } };
}
