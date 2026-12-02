/**
 * The Stripe client, shared by the two Stripe implementations: seller payments (payments/stripe/index.ts) and Pro's
 * platform billing (billing/stripe/). One restricted key and one test fake serve both.
 *
 * - `stripeFor(env)` calls stomp.to's own account (creating connected accounts, account links, Pro billing).
 * - `stripeFor(env, accountId)` acts on a seller's account (Stripe-Account header): Checkout Sessions, refunds.
 * - The SDK's own API version (Stripe.API_VERSION, 2026-10-28.endive in stripe@23.1.0) is used for every call.
 * - Never pass `payment_method_types`: Stripe shows the payment methods the seller turned on. Pay-later methods are
 *   left out with `excluded_payment_method_types` (NO_PAY_LATER): the store's spec has no buy now, pay later.
 *
 * Webhook events: v1 events arrive as snapshot events (object "event", account set for connected accounts). Event
 * destinations can also send thin events (object "v2.core.event"), which carry only ids; verifyWebhook accepts both
 * kinds, though nothing sends thin events to the store today.
 */
import Stripe from "stripe";
import type { Env } from "../../env";
import { ServiceError } from "../../errors";
import { PaymentError } from "../errors";
import { cutIds } from "./ids";

let stripeFetch: typeof fetch | undefined;

/** Tests answer Stripe with a fake (test/fixtures/stripe.ts); undefined restores the network. */
export function setStripeFetch(f: typeof fetch | undefined) {
  stripeFetch = f;
}

/** One fetch client for every Stripe call; it reads the test fake at call time. */
const httpClient = Stripe.createFetchHttpClient((input, init) => (stripeFetch ?? fetch)(input, init));

export type StripeEnv = Pick<Env, "STRIPE_SECRET_KEY" | "DEV_MODE">;

/** A Stripe client for stomp.to's own account, or acting on a seller's connected account. */
export function stripeFor(env: StripeEnv, stripeAccount?: string): Stripe {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new ServiceError("not_ready", "The store isn't set up yet.");
  // A restricted key has only the permissions the store needs; a leaked secret key could do anything.
  if (!key.startsWith("rk_")) throw new Error("STRIPE_SECRET_KEY must be a Stripe restricted key (rk_…), not a secret key.");
  if (env.DEV_MODE === "1" && !key.startsWith("rk_test_")) throw new Error("DEV_MODE needs a test-mode key (rk_test_…), never a live one.");
  return new Stripe(key, { httpClient, stripeAccount });
}

/** Payment methods that split a price into instalments, or aren't card or bank, left out of every Checkout Session. */
export const NO_PAY_LATER: Stripe.Checkout.SessionCreateParams.ExcludedPaymentMethodType[] = ["klarna", "affirm", "afterpay_clearpay", "zip", "sunbit", "scalapay", "sequra", "alma", "billie", "paypal"];

/**
 * Stripe failures worth trying again: it didn't answer, it can't yet (keys, limits), or another request was using the
 * same idempotency key (409 while it ran, idempotency_error after): tried again, the work is read afresh under a new key.
 */
export function retryable(e: Stripe.errors.StripeError): boolean {
  return (
    e instanceof Stripe.errors.StripeIdempotencyError ||
    e instanceof Stripe.errors.StripeConnectionError ||
    e instanceof Stripe.errors.StripeAPIError ||
    e instanceof Stripe.errors.StripeRateLimitError ||
    e instanceof Stripe.errors.StripeAuthenticationError ||
    e instanceof Stripe.errors.StripePermissionError ||
    e.statusCode === 409 ||
    (e.statusCode ?? 500) >= 500
  );
}

/** An error for the log: Stripe names objects in its messages, so their ids are cut to their kind (cutIds). */
export function stripeErrorText(e: unknown): string {
  return cutIds(e instanceof Stripe.errors.StripeError ? `${e.type} ${e.statusCode ?? ""} ${e.code ?? ""} ${e.message}` : String(e));
}

/** Runs Stripe calls; a Stripe error comes out as a PaymentError (with Stripe's own error as its cause). */
export async function stripeCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Stripe.errors.StripeError) throw new PaymentError(stripeErrorText(e), { retryable: retryable(e), cause: e });
    throw e;
  }
}

export type WebhookKind = "connect" | "platform";

/** A verified event: v1 snapshot events carry the object; thin events carry ids to fetch. */
export type VerifiedWebhook =
  | { payload: "snapshot"; event: Stripe.Event }
  | { payload: "thin"; event: Stripe.V2.Core.EventNotification };

const WEBHOOK_SECRET = { connect: "STRIPE_CONNECT_WEBHOOK_SECRET", platform: "STRIPE_PLATFORM_WEBHOOK_SECRET" } as const;

/** What verifying one endpoint's webhooks reads: the key, and that endpoint's signing secret only. */
export type WebhookEnv<K extends WebhookKind> = StripeEnv & Pick<Env, (typeof WEBHOOK_SECRET)[K]>;

const refused = () => new ServiceError("invalid_input", "That request isn't signed by Stripe.");

/**
 * Checks a webhook's Stripe-Signature against the endpoint's signing secret (and that it was signed in the last
 * five minutes) and returns the event. Anything else is a 400, so Stripe's retries and forgeries never get further.
 * /stripe/connect (sellers' accounts) and /stripe/platform (Pro) each have their own secret.
 */
export async function verifyWebhook<K extends WebhookKind>(env: WebhookEnv<K>, kind: K, request: Request): Promise<VerifiedWebhook> {
  const secret = (env as Partial<Record<(typeof WEBHOOK_SECRET)[WebhookKind], string>>)[WEBHOOK_SECRET[kind]];
  if (!secret) {
    console.error(`${WEBHOOK_SECRET[kind]} isn't set: Stripe's ${kind} webhook can't be verified`);
    throw new ServiceError("not_ready", "Stripe webhooks aren't set up yet.");
  }
  const signature = request.headers.get("stripe-signature");
  const body = await request.text();
  if (!signature) throw refused();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw refused();
  }
  const crypto = Stripe.createSubtleCryptoProvider();
  try {
    if (parsed && typeof parsed === "object" && (parsed as { object?: unknown }).object === "v2.core.event") {
      // Thin events come with fetchEvent() and fetchRelatedObject(), so they need a client.
      return { payload: "thin", event: await stripeFor(env).parseEventNotificationAsync(body, signature, secret, undefined, crypto) };
    }
    return { payload: "snapshot", event: await Stripe.webhooks.constructEventAsync(body, signature, secret, undefined, crypto) };
  } catch (e) {
    if (e instanceof Stripe.errors.StripeSignatureVerificationError) throw refused();
    throw e;
  }
}

/** An id from a field Stripe may expand into its object. */
export const idOf = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : (v?.id ?? null));
