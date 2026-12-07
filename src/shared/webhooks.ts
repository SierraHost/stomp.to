import { z } from "zod";

/**
 * Webhooks: the events a page sends, signed, to addresses its owner or an admin picks (services/webhooks.ts sends
 * them). This is the contract receivers rely on: the event names, what each one's `data` holds and the envelope around
 * it. Shared with the editor, so nothing here imports server code.
 *
 * A change to an event's shape is a new format (WEBHOOK_FORMAT): each endpoint keeps the format it was made with.
 */
export const WEBHOOK_EVENTS = [
  "subscriber.confirmed",
  "subscriber.unsubscribed",
  "message.received",
  "contact.swapped",
  "contact.added",
  "order.paid",
  "order.refunded",
  "order.free_claimed",
  "page.changed",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** What "Send a test" sends. No endpoint subscribes to it. */
export const WEBHOOK_TEST_EVENT = "webhook.test";
/** The payload format new endpoints get (sent as X-Stomp-Format). */
export const WEBHOOK_FORMAT = 1;

export const WEBHOOK_EVENT_INFO: Record<WebhookEvent, { label: string; help: string }> = {
  "subscriber.confirmed": { label: "New subscriber", help: "Someone confirms their email to get your updates." },
  "subscriber.unsubscribed": { label: "Someone unsubscribed", help: "A confirmed subscriber leaves your list." },
  "message.received": { label: "New message", help: "A visitor sends you a message from your page." },
  "contact.swapped": { label: "Contact swap", help: "A visitor swaps contact details with you." },
  "contact.added": { label: "New contact", help: "A contact is added by hand, from a scan or a message, or by an AI app." },
  "order.paid": { label: "New sale", help: "A buyer pays for a product." },
  "order.refunded": { label: "Refund", help: "A sale is refunded, in part or in full." },
  "order.free_claimed": { label: "Free product claimed", help: "Someone claims a free product." },
  "page.changed": { label: "Page changed", help: "What visitors see on your page changes. At most one a minute, listing each change." },
};

/** How long a failing delivery is tried again. */
export const WEBHOOK_RETRY_DAYS = 3;
/** How long a delivery waits past a day's limit before it's dropped. */
export const WEBHOOK_HOLD_DAYS = 7;
/** How long the delivery log keeps a delivery (and what it sent). */
export const WEBHOOK_LOG_DAYS = 14;
/** The delivery log's size, per endpoint. */
export const WEBHOOK_LOG_SIZE = 100;
/** Failed deliveries in a row that pause an endpoint. */
export const WEBHOOK_PAUSE_AFTER = 50;
/** How long a receiver has to answer. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** page.changed goes at most once in this long, per page. */
export const PAGE_CHANGE_GAP_MS = 60_000;
/** The most changes one page.changed lists (the newest are kept). */
export const PAGE_CHANGE_MAX = 50;
export const WEBHOOK_URL_MAX = 400;

type Iso = string;
export type SubscriberData = { id: string; email: string; phone: string | null; confirmedAt: Iso };
export type ContactData = {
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
  /** swap, scan, manual, message or mcp (an AI app). */
  source: string;
  sourceDetail: string | null;
  createdAt: Iso;
};
export type OrderData = {
  id: string;
  /** open, paid, refunded, failed, expired, disputed or lost. */
  status: string;
  productTitle: string;
  bumpTitle: string | null;
  /** What the buyer paid, in the currency's smallest unit (cents). */
  amountCents: number;
  feeCents: number;
  refundedCents: number;
  /** Lowercase ISO 4217, like "usd". */
  currency: string;
  buyerEmail: string;
  physical: boolean;
  shippingAddress: { name: string | null; address: Record<string, string | null> } | null;
  question: string | null;
  answer: string | null;
  createdAt: Iso;
};
export type PageChange = {
  /** The change in words, like "added a block". */
  action: string;
  by: { id: string; email: string };
  via: "editor" | "ai" | "api";
  at: Iso;
};

/** Each event's `data`. */
export type EventData = {
  "subscriber.confirmed": { subscriber: SubscriberData };
  "subscriber.unsubscribed": { subscriber: { id: string; email: string; unsubscribedAt: Iso } };
  "message.received": { message: { id: string; fromName: string; fromEmail: string; body: string; via: "web" | "mcp"; createdAt: Iso } };
  "contact.swapped": { contact: ContactData };
  "contact.added": { contact: ContactData };
  "order.paid": { order: OrderData };
  "order.refunded": { order: OrderData };
  "order.free_claimed": { order: OrderData };
  "page.changed": { changes: PageChange[] };
  "webhook.test": { message: string };
};

/** What each request's body is. `id` is the same on every endpoint and every retry of one event. */
export type WebhookPayload<E extends keyof EventData> = { id: string; event: E; createdAt: Iso; page: { id: string; handle: string }; data: EventData[E] };

/** An endpoint as the editor and the API show it: never its secret. */
export type WebhookEndpointView = {
  id: string;
  url: string;
  events: WebhookEvent[];
  format: number;
  createdAt: number;
  pausedAt: number | null;
  /** Failed deliveries in a row. */
  failures: number;
  lastOkAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  /** Who added it: their email while they help run the page, else "a former admin". It keeps sending either way. */
  addedBy: string;
};

/** One delivery in an endpoint's log: never what it sent. */
export type WebhookDeliveryView = {
  id: string;
  eventId: string;
  event: string;
  /** pending: sending or waiting to try again. held: over the day's limit, goes after midnight UTC. */
  status: "pending" | "held" | "sent" | "failed";
  attempts: number;
  statusCode: number | null;
  error: string | null;
  createdAt: number;
  lastTryAt: number | null;
};

/** Why an address can't take webhooks, or null when it can. The site's own address is checked by the service. */
function urlProblem(raw: string): string | null {
  if (raw.length > WEBHOOK_URL_MAX) return `Keep the address to ${WEBHOOK_URL_MAX} characters.`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Enter the full address, starting with https://";
  }
  if (url.protocol !== "https:") return "Use an https:// address.";
  if (url.username || url.password) return "Leave the user name and password out of the address.";
  // "localhost." and "localhost" are the same host: the dot that ends a fully qualified name goes before any check.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // The URL parser writes every IP address as one (0x7f.1 becomes 127.0.0.1): what's left must be a public domain name.
  const ip = /^\d+(\.\d+){3}$/.test(host) || host.startsWith("[");
  if (ip || !host.includes(".") || /(^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(host)) return "Use your server's domain name, not an IP address or localhost.";
  if (url.port) return "Leave the port out of the address.";
  return null;
}

export const webhookUrlSchema = z
  .string()
  .trim()
  .superRefine((raw, ctx) => {
    const message = urlProblem(raw);
    if (message) ctx.addIssue({ code: "custom", message });
  });

const eventsSchema = z
  .array(z.enum(WEBHOOK_EVENTS, { error: "Pick events from the list." }))
  .min(1, "Pick at least one event.")
  .max(WEBHOOK_EVENTS.length * 2)
  .transform((events) => [...new Set(events)]);

export const webhookInputSchema = z.object({ url: webhookUrlSchema, events: eventsSchema });

/** Change an endpoint's events, or turn a paused one back on (paused: false). Pausing is ours alone. */
export const webhookPatchSchema = z
  .object({ events: eventsSchema.optional(), paused: z.literal(false).optional() })
  .refine((p) => p.events !== undefined || p.paused !== undefined, "Change the events, or turn the webhook back on.");

/** How a receiver checks a request came from us, in Node. Shown under a new endpoint's secret, and in the docs. */
export const VERIFY_SNIPPET = [
  // Plain "crypto" (Node's own module): test/app/bundle.test.ts takes a node-prefixed import in a source file for server code.
  'import crypto from "crypto";',
  "",
  "// The signing secret from Settings → Webhooks. Keep it out of your code.",
  "const SECRET = process.env.STOMP_WEBHOOK_SECRET;",
  "",
  "// body: the request's raw text, before you parse the JSON. headers: its headers, lowercase.",
  "export function fromStomp(body, headers) {",
  '  const timestamp = headers["x-stomp-timestamp"];',
  '  const signature = headers["x-stomp-signature"] ?? "";',
  "  // More than 5 minutes off: refuse it, so an old request can't be sent again.",
  "  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;",
  '  const expected = "sha256=" + crypto.createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");',
  "  const a = Buffer.from(signature);",
  "  const b = Buffer.from(expected);",
  "  return a.length === b.length && crypto.timingSafeEqual(a, b);",
  "}",
].join("\n");
