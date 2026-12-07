/**
 * A fake Stripe API for tests. Plug it into the SDK with setStripeFetch(fake.fetch): every request is recorded
 * (method, path, key, Stripe-Account, body) and answered from a small in-memory store of accounts, account links,
 * checkout sessions, charges, application fees and refunds. Objects made on a connected account (Stripe-Account
 * header) can only be read back on that account, as on Stripe, and a POST repeated with the same Idempotency-Key is
 * answered from the first one (refused while the first is still running, or with other parameters). A fee refund
 * larger than what's left of the fee is refused, as on Stripe. Later tasks add the endpoints they need.
 *
 * stomp.to's own account also sells Pro: subscription Checkout Sessions (completeSubscription makes the customer, the
 * subscription and its first paid invoice; startSubscription leaves that first payment pending or settling, for
 * payLatestInvoice or expireSubscription later), subscriptions (read, updated as the Customer Portal does, cancelled),
 * renewals that pay or fail (renewSubscription), invoices and their payments, refunds of those payments, and Customer
 * Portal sessions. It sells Agency the same way: a graduated price (AGENCY_PRICE) whose quantity, the account's client
 * pages, comes from the checkout and changes with POST /v1/subscription_items/:id.
 *
 * Stripe Tax's settings (GET /v1/tax/settings) answer per account: "pending" (no head office address yet, as a new
 * account starts) until setTaxStatus makes them "active".
 */
import { env } from "cloudflare:test";
import Stripe from "stripe";
import { call } from "../helpers";

export type StripeRequest = {
  method: string;
  /** Path without the query, e.g. /v1/checkout/sessions. */
  path: string;
  query: URLSearchParams;
  /** The API key from the Authorization header. */
  key: string | null;
  /** The Stripe-Account header: the connected account the call acts on, or null for stomp.to's own account. */
  account: string | null;
  version: string | null;
  idempotencyKey: string | null;
  /** v1 bodies are form-encoded and parsed into nested objects (values stay strings); thin-event and v2 bodies are JSON. */
  body: Record<string, any>;
};

type Obj = Record<string, any> & { id: string };

export type FakeStripe = {
  fetch: typeof fetch;
  requests: StripeRequest[];
  accounts: Map<string, Obj>;
  accountLinks: Obj[];
  checkoutSessions: Map<string, Obj>;
  charges: Map<string, Obj>;
  applicationFees: Map<string, Obj>;
  refunds: Map<string, Obj>;
  disputes: Map<string, Obj>;
  /** stomp.to's own account: Pro's customers, subscriptions, invoices, invoice payments and portal sessions. */
  customers: Map<string, Obj>;
  subscriptions: Map<string, Obj>;
  invoices: Map<string, Obj>;
  invoicePayments: Map<string, Obj>;
  portalSessions: Obj[];
  /** Which connected account owns an object (null: stomp.to's own account). */
  owners: Map<string, string | null>;
  /** An account's Stripe Tax settings: "active" once they have what Stripe Tax needs (the seller set them up in Stripe). */
  setTaxStatus(accountId: string, status: "active" | "pending"): void;
  /**
   * Marks a checkout session paid, with its payment intent, charge and (if it had one) application fee. The buyer's
   * billing address goes in customer_details; a session that collected a shipping address gets `shipping` (US by default).
   */
  paySession(id: string, buyer?: Buyer): { session: Obj; charge: Obj; fee: Obj | null };
  /** The seller finished Stripe's onboarding: nothing is due and card payments are active. */
  finishOnboarding(accountId: string): Obj;
  /**
   * The seller refunds a charge in their Stripe Dashboard (all of what's left, or `amount` cents). As on Stripe for a
   * direct charge, stomp.to's application fee stays where it is: the platform refunds it itself.
   */
  refundCharge(chargeId: string, amount?: number): Obj;
  /**
   * A refund fails after it was made (the buyer's card was closed, say): Stripe marks it failed and puts the money back
   * in the seller's balance, so its charge's amount_refunded goes down again. Returns the refund, as its events carry it.
   */
  failRefund(refundId: string): Obj;
  /** The buyer's bank disputes a charge: a dispute on the seller's account, needing a response (or an inquiry, warning_needs_response). */
  openDispute(chargeId: string, status?: "needs_response" | "warning_needs_response"): Obj;
  /** The card network decides a dispute (won or lost; a lost one can still be won on appeal), or an inquiry closes (warning_closed). */
  closeDispute(disputeId: string, status: "won" | "lost" | "warning_closed"): Obj;
  /**
   * The buyer pays a subscription Checkout Session on stomp.to's own account (Pro): its customer (or a new one with
   * the session's customer_email), an active subscription for a month with the session's subscription_data.metadata,
   * and its first invoice, paid (an invoice payment and a charge on stomp.to's account).
   */
  completeSubscription(sessionId: string): { session: Obj; subscription: Obj; customer: Obj; invoice: Obj; charge: Obj };
  /**
   * The next period starts. `paid` bills it (a new paid invoice; active). `failed` and `unpaid` move the period on all
   * the same, as Stripe does, with an open invoice and the status past_due or unpaid.
   */
  renewSubscription(subscriptionId: string, outcome: "paid" | "failed" | "unpaid"): { subscription: Obj; invoice: Obj; charge: Obj | null };
  /** A subscription set to cancel at its period's end gets there: Stripe ends it (canceled). */
  endSubscription(subscriptionId: string): Obj;
  /**
   * Like completeSubscription, but the first payment hasn't landed: `pending` (3D Secure not done yet, say) leaves the
   * subscription incomplete; `processing` (a bank debit still settling) has Stripe call it active already. Either
   * way its first invoice and the invoice payment stay open, with no charge yet.
   */
  startSubscription(sessionId: string, payment: "pending" | "processing"): { session: Obj; subscription: Obj; customer: Obj; invoice: Obj };
  /** The subscription's open latest invoice gets paid: a charge on stomp.to's account, and the subscription is active. */
  payLatestInvoice(subscriptionId: string): { subscription: Obj; invoice: Obj; charge: Obj };
  /** An incomplete subscription's first payment never came: Stripe expires it (incomplete_expired) and voids its invoice. */
  expireSubscription(subscriptionId: string): Obj;
};

/** What Pro costs in the fake: the test price (STRIPE_PRO_PRICE_ID in vitest.config.ts), $15 a month. */
export const PRO_PRICE = { id: "price_test_pro", unit_amount: 1500 };

/**
 * Agency's test price (STRIPE_AGENCY_PRICE_ID in vitest.config.ts): graduated, the first 10 units for a flat $20, then
 * $2 a unit, as the README tells a deployment to make it. Its quantity is the account's client pages.
 */
export const AGENCY_PRICE = { id: "price_test_agency", flat: 2000, included: 10, unit_amount: 200 };
/** The domain plan's test price (STRIPE_DOMAIN_PRICE_ID in vitest.config.ts): $15 a year. */
export const DOMAIN_PRICE = { id: "price_test_domain", unit_amount: 1500 };
/** What a subscription item costs a period in the fake, in cents. */
const itemAmount = (price: string, quantity: number) =>
  price === AGENCY_PRICE.id
    ? AGENCY_PRICE.flat + Math.max(0, quantity - AGENCY_PRICE.included) * AGENCY_PRICE.unit_amount
    : (price === DOMAIN_PRICE.id ? DOMAIN_PRICE.unit_amount : PRO_PRICE.unit_amount) * quantity;
const MONTH_S = 30 * 86_400;
const YEAR_S = 365 * 86_400;
/** How long one period of a price lasts in the fake: a year for the domain plan, a month for the rest. */
const periodOf = (price: string) => (price === DOMAIN_PRICE.id ? YEAR_S : MONTH_S);

export type Address = { name?: string; line1?: string; city?: string; state?: string; postal_code?: string; country?: string };
export type Buyer = { email?: string; country?: string; state?: string; shipping?: Address };

/** Parses a v1 form body (line_items[0][price_data][currency]=usd, expand[]=x) into nested objects and arrays. */
export function parseForm(text: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const parts = key.replace(/\]/g, "").split("[");
    let node: any = out;
    parts.forEach((part, i) => {
      const k = part === "" ? node.length : part;
      if (i === parts.length - 1) node[k] = value;
      else node = node[k] ??= /^\d*$/.test(parts[i + 1]!) ? [] : {};
    });
  }
  return out;
}

/** What Stripe answers in tests that don't plug in a fake; stripe-should-retry stops the SDK retrying (and waiting). */
export const offlineStripeFetch: typeof fetch = async () =>
  new Response("no network in tests", { status: 503, headers: { "stripe-should-retry": "false" } });

function stripeError(status: number, message: string, code?: string): Response {
  return Response.json({ error: { type: "invalid_request_error", message, code } }, { status });
}

/** Unix seconds, as v1 objects carry them. */
const now = () => Math.floor(Date.now() / 1000);

/** What a new account owes Stripe before it can take payments: details only the seller can give, due now. */
const ONBOARDING_DUE = ["business_type", "external_account", "representative.first_name", "tos_acceptance.date"];

export function fakeStripe(): FakeStripe {
  let n = 0;
  // Unique across fakes too: orders keep session ids in the test database, which outlives each test.
  const run = crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36);
  const id = (prefix: string) => `${prefix}_test_${run}${++n}`;
  const requests: StripeRequest[] = [];
  const accounts = new Map<string, Obj>();
  const accountLinks: Obj[] = [];
  const checkoutSessions = new Map<string, Obj>();
  const charges = new Map<string, Obj>();
  const applicationFees = new Map<string, Obj>();
  const refunds = new Map<string, Obj>();
  const disputes = new Map<string, Obj>();
  const customers = new Map<string, Obj>();
  const subscriptions = new Map<string, Obj>();
  const invoices = new Map<string, Obj>();
  const invoicePayments = new Map<string, Obj>();
  const portalSessions: Obj[] = [];
  const owners = new Map<string, string | null>();
  const taxStatus = new Map<string, "active" | "pending">();
  const idempotent = new Map<string, { sent: string; status: number; answer: string; running: boolean }>();

  function put<T extends Obj>(table: Map<string, Obj>, account: string | null, obj: T): T {
    table.set(obj.id, obj);
    owners.set(obj.id, account);
    return obj;
  }
  /** Reads an object only on the account that owns it. */
  function read(table: Map<string, Obj>, objId: string, account: string | null): Obj | undefined {
    const obj = table.get(objId);
    return obj && owners.get(objId) === account ? obj : undefined;
  }

  /** The line items, plus the flat shipping rate when there's one (as Stripe totals a session with one shipping option). */
  function sessionTotal(body: Record<string, any>): number {
    const items: any[] = body.line_items ?? [];
    const shipping = Number(body.shipping_options?.[0]?.shipping_rate_data?.fixed_amount?.amount ?? 0);
    const cost = (item: any) =>
      item.price === PRO_PRICE.id || item.price === AGENCY_PRICE.id || item.price === DOMAIN_PRICE.id
        ? itemAmount(item.price, Number(item.quantity ?? 1))
        : Number(item.price_data?.unit_amount ?? 0) * Number(item.quantity ?? 1);
    return items.reduce((sum, item) => sum + cost(item), 0) + shipping;
  }

  /** A subscription's first item: where its period lives in this API version. */
  const itemOf = (sub: Obj) => sub.items.data[0] as Obj;

  /** An invoice for a subscription's current period; paid, it gets an invoice payment and a charge on stomp.to's account. */
  function billPeriod(sub: Obj, paid: boolean): { invoice: Obj; charge: Obj | null } {
    const amount = itemAmount(itemOf(sub).price.id, Number(itemOf(sub).quantity ?? 1));
    const invoiceId = id("in");
    const paymentIntent = id("pi");
    const charge = paid
      ? put(charges, null, { id: id("ch"), object: "charge", amount, amount_refunded: 0, refunded: false, currency: "usd", payment_intent: paymentIntent, application_fee: null, created: now() })
      : null;
    const invoice = put(invoices, null, {
      id: invoiceId,
      object: "invoice",
      customer: sub.customer,
      status: paid ? "paid" : "open",
      amount_due: amount,
      amount_paid: paid ? amount : 0,
      currency: "usd",
      period_start: itemOf(sub).current_period_start,
      period_end: itemOf(sub).current_period_end,
      parent: { type: "subscription_details", quote_details: null, subscription_details: { subscription: sub.id, metadata: sub.metadata } },
      created: now(),
      livemode: false,
    });
    put(invoicePayments, null, {
      id: id("inpay"),
      object: "invoice_payment",
      invoice: invoiceId,
      amount_requested: amount,
      amount_paid: paid ? amount : null,
      currency: "usd",
      is_default: true,
      status: paid ? "paid" : "open",
      payment: { type: "payment_intent", payment_intent: paymentIntent },
      status_transitions: { paid_at: paid ? now() : null, canceled_at: null },
      created: now(),
      livemode: false,
    });
    sub.latest_invoice = invoiceId;
    return { invoice, charge };
  }

  async function handle(req: StripeRequest): Promise<Response> {
    const { method, path, account, body } = req;
    const seg = path.split("/").filter(Boolean);

    // Accounts v1 (controller properties): created and read by stomp.to's own account, never on a connected account.
    if (path === "/v1/accounts" && method === "POST") {
      if (account) return stripeError(400, "Accounts are created by the platform.");
      const requested = (name: string) => body.capabilities?.[name]?.requested === "true";
      // As on Stripe now: card payments come with transfers.
      if (requested("card_payments") && !requested("transfers")) return stripeError(400, "Accounts do not currently support `card_payments` without `transfers`.");
      const capabilities = Object.fromEntries(["card_payments", "transfers"].filter(requested).map((name) => [name, "inactive"]));
      const acct = put(accounts, null, {
        id: id("acct"),
        object: "account",
        type: "none",
        country: body.country,
        email: body.email ?? null,
        business_profile: { name: body.business_profile?.name ?? null },
        controller: { is_controller: true, type: "application", ...structuredClone(body.controller ?? {}) },
        capabilities,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        default_currency: body.default_currency,
        metadata: structuredClone(body.metadata ?? {}),
        requirements: { currently_due: [...ONBOARDING_DUE], past_due: [...ONBOARDING_DUE], disabled_reason: "requirements.past_due" },
        created: now(),
      });
      return Response.json(acct);
    }
    if (seg[0] === "v1" && seg[1] === "accounts" && seg.length === 3 && method === "GET") {
      const acct = accounts.get(seg[2]!);
      if (!acct || account) return stripeError(404, "No such account.", "resource_missing");
      return Response.json(acct);
    }
    if (path === "/v1/account_links" && method === "POST") {
      if (!accounts.has(body.account)) return stripeError(404, "No such account.", "resource_missing");
      const link = {
        id: id("alink"),
        object: "account_link",
        account: body.account,
        type: body.type,
        refresh_url: body.refresh_url,
        return_url: body.return_url,
        created: now(),
        expires_at: now() + 300,
        url: `https://connect.stripe.test/setup/${body.account}`,
      };
      accountLinks.push(link);
      return Response.json(link);
    }

    // Checkout Sessions: direct charges live on the seller's account.
    if (path === "/v1/checkout/sessions" && method === "POST") {
      const sessionId = id("cs");
      const session = put(checkoutSessions, account, {
        id: sessionId,
        object: "checkout.session",
        status: "open",
        payment_status: "unpaid",
        payment_intent: null,
        subscription: null,
        customer: null,
        client_reference_id: null,
        customer_details: null,
        collected_information: null,
        amount_total: sessionTotal(body),
        currency: body.line_items?.[0]?.price_data?.currency ?? "usd",
        url: `https://checkout.stripe.test/c/pay/${sessionId}`,
        created: now(),
        livemode: false,
        ...body,
      });
      return Response.json(session);
    }
    if (path === "/v1/checkout/sessions" && method === "GET") {
      const pi = req.query.get("payment_intent");
      const data = [...checkoutSessions.values()].filter((s) => owners.get(s.id) === account && (!pi || s.payment_intent === pi));
      return Response.json({ object: "list", url: path, has_more: false, data });
    }
    if (seg[1] === "checkout" && seg[2] === "sessions" && seg[3]) {
      const session = read(checkoutSessions, seg[3], account);
      if (!session) return stripeError(404, `No such checkout.session: '${seg[3]}'`, "resource_missing");
      if (seg[4] === "expire" && method === "POST") Object.assign(session, { status: "expired" });
      return Response.json(session);
    }

    if (path.startsWith("/v1/charges/") && method === "GET") {
      const charge = read(charges, seg[2]!, account);
      return charge ? Response.json(charge) : stripeError(404, `No such charge: '${seg[2]}'`, "resource_missing");
    }
    if (path === "/v1/disputes" && method === "GET") {
      const charge = req.query.get("charge");
      const pi = req.query.get("payment_intent");
      const data = [...disputes.values()].filter((d) => owners.get(d.id) === account && (!charge || d.charge === charge) && (!pi || d.payment_intent === pi));
      return Response.json({ object: "list", url: path, has_more: false, data });
    }
    if (path.startsWith("/v1/disputes/") && method === "GET") {
      const dispute = read(disputes, seg[2]!, account);
      return dispute ? Response.json(dispute) : stripeError(404, `No such dispute: '${seg[2]}'`, "resource_missing");
    }

    // Application fees belong to stomp.to's own account.
    if (seg[1] === "application_fees" && seg[2]) {
      const fee = read(applicationFees, seg[2], account);
      if (!fee) return stripeError(404, `No such application fee: '${seg[2]}'`, "resource_missing");
      if (seg[3] === "refunds" && method === "POST") {
        const left = fee.amount - fee.amount_refunded;
        const amount = Number(body.amount ?? left);
        if (!Number.isInteger(amount) || amount <= 0) return stripeError(400, "Invalid positive integer.", "parameter_invalid_integer");
        if (amount > left) return stripeError(400, `Refund amount (${amount}) is greater than the unrefunded amount on the fee (${left}).`);
        const refund = put(refunds, null, { id: id("fr"), object: "fee_refund", amount, fee: fee.id, currency: fee.currency, created: now() });
        fee.amount_refunded += amount;
        fee.refunded = fee.amount_refunded >= fee.amount;
        return Response.json(refund);
      }
      return Response.json(fee);
    }

    // Pro's billing lives on stomp.to's own account only.
    if (seg[1] === "subscriptions" && seg[2] && seg.length === 3) {
      const sub = read(subscriptions, seg[2], account);
      if (!sub) return stripeError(404, `No such subscription: '${seg[2]}'`, "resource_missing");
      if (method === "POST") {
        if (sub.status === "canceled") return stripeError(400, "A canceled subscription can only update its cancellation_details and metadata.");
        if (body.cancel_at_period_end !== undefined) sub.cancel_at_period_end = body.cancel_at_period_end === "true";
        if (body.metadata) sub.metadata = { ...sub.metadata, ...body.metadata };
      }
      if (method === "DELETE") {
        if (sub.status === "canceled") return stripeError(400, `This subscription has already been canceled.`);
        Object.assign(sub, { status: "canceled", canceled_at: now(), ended_at: now() });
      }
      return Response.json(sub);
    }
    // A subscription item's quantity (Agency's client count), set as the daily job does; Stripe prorates.
    if (seg[1] === "subscription_items" && seg[2] && seg.length === 3) {
      const sub = [...subscriptions.values()].find((x) => owners.get(x.id) === account && x.items.data.some((i: Obj) => i.id === seg[2]));
      const item = sub?.items.data.find((i: Obj) => i.id === seg[2]);
      if (!sub || !item) return stripeError(404, `No such subscription item: '${seg[2]}'`, "resource_missing");
      if (method === "POST") {
        if (sub.status === "canceled") return stripeError(400, "A canceled subscription can't be updated.");
        if (body.quantity !== undefined) item.quantity = Number(body.quantity);
      }
      return Response.json(item);
    }
    if (seg[1] === "invoices" && seg[2] && method === "GET") {
      const invoice = read(invoices, seg[2], account);
      return invoice ? Response.json(invoice) : stripeError(404, `No such invoice: '${seg[2]}'`, "resource_missing");
    }
    if (path === "/v1/invoice_payments" && method === "GET") {
      const invoice = req.query.get("invoice");
      const status = req.query.get("status");
      const data = [...invoicePayments.values()].filter((p) => owners.get(p.id) === account && (!invoice || p.invoice === invoice) && (!status || p.status === status));
      return Response.json({ object: "list", url: path, has_more: false, data });
    }
    if (path === "/v1/billing_portal/sessions" && method === "POST") {
      if (!read(customers, body.customer, account)) return stripeError(404, `No such customer: '${body.customer}'`, "resource_missing");
      const portalId = id("bps");
      const portal = { id: portalId, object: "billing_portal.session", customer: body.customer, return_url: body.return_url ?? null, url: `https://billing.stripe.test/p/session/${portalId}`, created: now(), livemode: false };
      portalSessions.push(portal);
      return Response.json(portal);
    }

    // Stripe Tax's settings, as https://docs.stripe.com/api/tax/settings/object has them (read 2026-11-25).
    if (path === "/v1/tax/settings" && method === "GET") {
      const status = taxStatus.get(account ?? "") ?? "pending";
      const address = { city: "Portland", country: "US", line1: "1 Main St", line2: null, postal_code: "97201", state: "OR" };
      return Response.json({
        object: "tax.settings",
        defaults: { provider: "stripe", tax_behavior: null, tax_code: null },
        head_office: status === "active" ? { address } : null,
        livemode: false,
        status,
        status_details: status === "active" ? { active: {} } : { pending: { missing_fields: ["head_office"] } },
      });
    }

    if (path === "/v1/refunds" && method === "POST") {
      const charge = body.charge
        ? read(charges, body.charge, account)
        : [...charges.values()].find((c) => c.payment_intent === body.payment_intent && owners.get(c.id) === account);
      if (!charge) return stripeError(404, "No such charge or payment intent.", "resource_missing");
      if (charge.amount_refunded >= charge.amount) return stripeError(400, `Charge ${charge.id} has already been refunded.`, "charge_already_refunded");
      const noFee = !(charge.application_fee && applicationFees.get(charge.application_fee));
      if (body.refund_application_fee === "true" && noFee) return stripeError(400, `The record ${charge.id} has no application fee to refund. Remove \`refund_application_fee\` from the request.`, "parameter_invalid_empty");
      const amount = Number(body.amount ?? charge.amount - charge.amount_refunded);
      const refund = put(refunds, account, {
        id: id("re"),
        object: "refund",
        amount,
        charge: charge.id,
        payment_intent: charge.payment_intent,
        currency: charge.currency,
        reason: body.reason ?? null,
        status: "succeeded",
        created: now(),
        metadata: body.metadata ?? {},
      });
      charge.amount_refunded += amount;
      charge.refunded = charge.amount_refunded >= charge.amount;
      // refund_application_fee: stomp.to's fee goes back in proportion to what was refunded.
      const fee = charge.application_fee ? applicationFees.get(charge.application_fee) : undefined;
      if (fee && body.refund_application_fee === "true") {
        fee.amount_refunded = Math.min(fee.amount, fee.amount_refunded + Math.round((fee.amount * amount) / charge.amount));
        fee.refunded = fee.amount_refunded >= fee.amount;
      }
      return Response.json(refund);
    }

    return stripeError(404, `Unrecognized request URL (${method}: ${path}). The fake doesn't know this endpoint yet.`);
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = new TextDecoder().decode(await request.arrayBuffer());
    const isJson = (request.headers.get("content-type") ?? "").includes("application/json");
    const record: StripeRequest = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      key: request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
      account: request.headers.get("stripe-account"),
      version: request.headers.get("stripe-version"),
      idempotencyKey: request.headers.get("idempotency-key"),
      // The SDK sends a DELETE's parameters in the query, as a GET's.
      body: text
        ? isJson
          ? JSON.parse(text)
          : parseForm(text)
        : request.method === "GET"
          ? Object.fromEntries(url.searchParams)
          : request.method === "DELETE"
            ? parseForm(url.searchParams.toString())
            : {},
    };
    requests.push(record);
    if (record.method !== "POST" || !record.idempotencyKey) return handle(record);
    // Idempotency keys, as on Stripe: per account, the same key answers again what the first request got (without
    // doing it twice), refuses different parameters, and refuses (409) while the first request is still running. The
    // fake keeps only answers that worked.
    const scope = `${record.account ?? ""} ${record.idempotencyKey}`;
    const sent = `${record.path} ${text}`;
    const seen = idempotent.get(scope);
    if (seen && seen.sent !== sent) {
      return Response.json({ error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } }, { status: 400 });
    }
    if (seen?.running) {
      // The SDK tries a 409 again after a moment, as it does with Stripe.
      return Response.json(
        { error: { type: "invalid_request_error", code: "idempotency_key_in_use", message: "There is currently another in-progress request using this idempotency key." } },
        { status: 409 },
      );
    }
    if (seen) return new Response(seen.answer, { status: seen.status, headers: { "content-type": "application/json", "idempotent-replayed": "true" } });
    idempotent.set(scope, { sent, status: 0, answer: "", running: true });
    const res = await handle(record);
    if (res.ok) idempotent.set(scope, { sent, status: res.status, answer: await res.clone().text(), running: false });
    else idempotent.delete(scope);
    return res;
  };

  function paySession(sessionId: string, buyer: Buyer = {}) {
    const session = checkoutSessions.get(sessionId);
    if (!session) throw new Error(`No session ${sessionId} in the fake`);
    const account = owners.get(sessionId) ?? null;
    const paymentIntent = id("pi");
    const feeAmount = session.payment_intent_data?.application_fee_amount;
    const charge = put(charges, account, {
      id: id("ch"),
      object: "charge",
      amount: session.amount_total,
      amount_refunded: 0,
      refunded: false,
      currency: session.currency,
      payment_intent: paymentIntent,
      application_fee: null as string | null,
      billing_details: { email: buyer.email ?? "buyer@example.com", address: { country: buyer.country ?? "US", state: buyer.state ?? null } },
      created: now(),
    });
    const fee = feeAmount
      ? put(applicationFees, null, {
          id: id("fee"),
          object: "application_fee",
          account,
          amount: Number(feeAmount),
          amount_refunded: 0,
          refunded: false,
          currency: session.currency,
          charge: charge.id,
          created: now(),
        })
      : null;
    charge.application_fee = fee?.id ?? null;
    const ship = { name: "Pat Buyer", line1: "1 Main St", city: "Portland", state: "OR", postal_code: "97201", country: "US", ...buyer.shipping };
    Object.assign(session, {
      status: "complete",
      payment_status: "paid",
      payment_intent: paymentIntent,
      customer_details: { email: buyer.email ?? "buyer@example.com", address: { country: buyer.country ?? "US", state: buyer.state ?? null } },
      collected_information: session.shipping_address_collection
        ? { shipping_details: { name: ship.name, address: { line1: ship.line1, line2: null, city: ship.city, state: ship.state, postal_code: ship.postal_code, country: ship.country } } }
        : null,
    });
    return { session, charge, fee };
  }

  function finishOnboarding(accountId: string) {
    const acct = accounts.get(accountId);
    if (!acct) throw new Error(`No account ${accountId} in the fake`);
    acct.requirements = { currently_due: [], past_due: [], disabled_reason: null };
    acct.charges_enabled = true;
    acct.payouts_enabled = true;
    acct.details_submitted = true;
    acct.capabilities = { ...acct.capabilities, card_payments: "active", transfers: "active" };
    return acct;
  }

  function refundCharge(chargeId: string, amount?: number) {
    const charge = charges.get(chargeId);
    if (!charge) throw new Error(`No charge ${chargeId} in the fake`);
    const cents = amount ?? charge.amount - charge.amount_refunded;
    put(refunds, owners.get(chargeId) ?? null, { id: id("re"), object: "refund", amount: cents, charge: charge.id, payment_intent: charge.payment_intent, currency: charge.currency, status: "succeeded", created: now(), metadata: {} });
    charge.amount_refunded += cents;
    charge.refunded = charge.amount_refunded >= charge.amount;
    return structuredClone(charge);
  }

  function failRefund(refundId: string) {
    const refund = refunds.get(refundId);
    if (!refund || refund.object !== "refund") throw new Error(`No refund ${refundId} in the fake`);
    const charge = charges.get(refund.charge)!;
    Object.assign(refund, { status: "failed", failure_reason: "expired_or_canceled_card" });
    charge.amount_refunded -= refund.amount;
    charge.refunded = charge.amount_refunded >= charge.amount;
    return structuredClone(refund);
  }

  function openDispute(chargeId: string, status: "needs_response" | "warning_needs_response" = "needs_response") {
    const charge = charges.get(chargeId);
    if (!charge) throw new Error(`No charge ${chargeId} in the fake`);
    charge.disputed = true;
    return structuredClone(
      put(disputes, owners.get(chargeId) ?? null, {
        id: id("dp"),
        object: "dispute",
        amount: charge.amount,
        charge: charge.id,
        payment_intent: charge.payment_intent,
        currency: charge.currency,
        reason: "fraudulent",
        status,
        created: now(),
      }),
    );
  }

  function closeDispute(disputeId: string, status: "won" | "lost" | "warning_closed") {
    const dispute = disputes.get(disputeId);
    if (!dispute) throw new Error(`No dispute ${disputeId} in the fake`);
    dispute.status = status;
    return structuredClone(dispute);
  }

  /** A subscription Checkout Session finished: its customer, subscription (with `status`) and first invoice (paid or open). */
  function subscribe(sessionId: string, status: "active" | "incomplete", paid: boolean) {
    const session = checkoutSessions.get(sessionId);
    if (!session || session.mode !== "subscription") throw new Error(`No subscription session ${sessionId} in the fake`);
    if (owners.get(sessionId) !== null) throw new Error("Subscriptions are sold on stomp.to's own account");
    const customer =
      (session.customer && customers.get(session.customer)) ||
      put(customers, null, { id: id("cus"), object: "customer", email: session.customer_email ?? null, created: now(), livemode: false });
    const start = now();
    const subId = id("sub");
    const price = session.line_items?.[0]?.price ?? PRO_PRICE.id;
    // The session's quantity goes on the item (Agency's: its client pages).
    const quantity = Number(session.line_items?.[0]?.quantity ?? 1);
    const priceObj =
      price === AGENCY_PRICE.id
        ? { id: price, unit_amount: null, billing_scheme: "tiered", tiers_mode: "graduated", recurring: { interval: "month", usage_type: "licensed" } }
        : price === DOMAIN_PRICE.id
          ? { id: price, unit_amount: DOMAIN_PRICE.unit_amount, recurring: { interval: "year" } }
          : { id: price, unit_amount: PRO_PRICE.unit_amount, recurring: { interval: "month" } };
    const sub = put(subscriptions, null, {
      id: subId,
      object: "subscription",
      status,
      customer: customer.id,
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      ended_at: null,
      latest_invoice: null as string | null,
      metadata: { ...(session.subscription_data?.metadata ?? {}) },
      items: {
        object: "list",
        has_more: false,
        url: `/v1/subscription_items?subscription=${subId}`,
        data: [{ id: id("si"), object: "subscription_item", subscription: subId, quantity, price: priceObj, current_period_start: start, current_period_end: start + periodOf(price) }],
      },
      created: start,
      livemode: false,
    });
    const { invoice, charge } = billPeriod(sub, paid);
    Object.assign(session, { status: "complete", payment_status: paid ? "paid" : "unpaid", customer: customer.id, subscription: subId });
    return { session, subscription: sub, customer, invoice, charge };
  }

  function completeSubscription(sessionId: string) {
    const done = subscribe(sessionId, "active", true);
    return { ...done, charge: done.charge! };
  }

  function startSubscription(sessionId: string, payment: "pending" | "processing") {
    const { charge: _none, ...started } = subscribe(sessionId, payment === "pending" ? "incomplete" : "active", false);
    return started;
  }

  function payLatestInvoice(subscriptionId: string) {
    const sub = subscriptions.get(subscriptionId);
    const invoice = sub && invoices.get(sub.latest_invoice);
    if (!sub || !invoice || invoice.status !== "open") throw new Error(`No open latest invoice for ${subscriptionId} in the fake`);
    const payment = [...invoicePayments.values()].find((p) => p.invoice === invoice.id)!;
    const charge = put(charges, null, {
      id: id("ch"),
      object: "charge",
      amount: invoice.amount_due,
      amount_refunded: 0,
      refunded: false,
      currency: "usd",
      payment_intent: payment.payment.payment_intent,
      application_fee: null,
      created: now(),
    });
    Object.assign(invoice, { status: "paid", amount_paid: invoice.amount_due });
    Object.assign(payment, { status: "paid", amount_paid: invoice.amount_due, status_transitions: { paid_at: now(), canceled_at: null } });
    sub.status = "active";
    return { subscription: sub, invoice, charge };
  }

  function expireSubscription(subscriptionId: string) {
    const sub = subscriptions.get(subscriptionId);
    if (!sub || sub.status !== "incomplete") throw new Error(`No incomplete subscription ${subscriptionId} in the fake`);
    const invoice = invoices.get(sub.latest_invoice);
    if (invoice) invoice.status = "void";
    for (const p of invoicePayments.values()) if (p.invoice === sub.latest_invoice) p.status = "canceled";
    return Object.assign(sub, { status: "incomplete_expired", ended_at: now() });
  }

  function renewSubscription(subscriptionId: string, outcome: "paid" | "failed" | "unpaid") {
    const sub = subscriptions.get(subscriptionId);
    if (!sub) throw new Error(`No subscription ${subscriptionId} in the fake`);
    const item = itemOf(sub);
    item.current_period_start = item.current_period_end;
    item.current_period_end += periodOf(item.price.id);
    sub.status = outcome === "paid" ? "active" : outcome === "failed" ? "past_due" : "unpaid";
    return { subscription: sub, ...billPeriod(sub, outcome === "paid") };
  }

  function endSubscription(subscriptionId: string) {
    const sub = subscriptions.get(subscriptionId);
    if (!sub) throw new Error(`No subscription ${subscriptionId} in the fake`);
    return Object.assign(sub, { status: "canceled", canceled_at: sub.canceled_at ?? now(), ended_at: now() });
  }

  return {
    fetch: fakeFetch,
    requests,
    accounts,
    accountLinks,
    checkoutSessions,
    charges,
    applicationFees,
    refunds,
    disputes,
    customers,
    subscriptions,
    invoices,
    invoicePayments,
    portalSessions,
    owners,
    setTaxStatus: (accountId, status) => void taxStatus.set(accountId, status),
    paySession,
    finishOnboarding,
    refundCharge,
    failRefund,
    openDispute,
    closeDispute,
    completeSubscription,
    startSubscription,
    payLatestInvoice,
    expireSubscription,
    renewSubscription,
    endSubscription,
  };
}

export type WebhookKind = "connect" | "platform";

/** The signing secret tests use for each webhook endpoint (fake values from vitest.config.ts). */
export function webhookSecret(kind: WebhookKind): string {
  return (kind === "connect" ? env.STRIPE_CONNECT_WEBHOOK_SECRET : env.STRIPE_PLATFORM_WEBHOOK_SECRET)!;
}

/** A Stripe-Signature header for a payload, as Stripe signs it. */
export function signPayload(payload: string, secret: string, timestamp?: number): Promise<string> {
  return Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, timestamp, cryptoProvider: Stripe.createSubtleCryptoProvider() });
}

let eventCount = 0;

/** A v1 snapshot event as Stripe sends it; pass account for events from a connected account. */
export function stripeEvent(type: string, object: Record<string, unknown>, opts: { account?: string } = {}): Record<string, unknown> {
  return {
    id: `evt_test_${++eventCount}`,
    object: "event",
    api_version: Stripe.API_VERSION,
    created: now(),
    type,
    data: { object },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    ...(opts.account ? { account: opts.account } : {}),
  };
}

/** A thin event (event destinations, v2 events such as v2.core.account[requirements].updated). */
export function thinEvent(type: string, relatedObject: { id: string; type: string; url: string }, opts: { account?: string } = {}): Record<string, unknown> {
  return {
    id: `evt_test_${++eventCount}`,
    object: "v2.core.event",
    type,
    created: new Date().toISOString(),
    livemode: false,
    related_object: relatedObject,
    ...(opts.account ? { context: opts.account } : {}),
  };
}

/** Posts an event to /stripe/<kind>, signed with that endpoint's secret unless the test passes its own. */
export async function postWebhook(
  kind: WebhookKind,
  event: Record<string, unknown>,
  opts: { secret?: string; signature?: string | null; timestamp?: number } = {},
): Promise<Response> {
  const body = JSON.stringify(event);
  const signature = opts.signature !== undefined ? opts.signature : await signPayload(body, opts.secret ?? webhookSecret(kind), opts.timestamp);
  const headers: Record<string, string> = { "content-type": "application/json", origin: "" };
  if (signature !== null) headers["stripe-signature"] = signature;
  return call(`/stripe/${kind}`, { method: "POST", headers, body });
}
