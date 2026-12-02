/**
 * Seller payments: the one door business code uses. paymentsFor(env) gives the provider, and the types and errors come
 * from here too. Nothing outside src/worker/payments/ imports an adapter (test/payments/boundaries.test.ts checks).
 *
 * The provider is pinned to Stripe. PAYMENT_PROVIDER is one switch for the whole deployment, and neither
 * stripe_accounts nor orders records which provider an account or a sale belongs to, so switching would send every
 * existing seller and order to the wrong provider. A second provider needs that column first; then it's a folder
 * beside stripe/ and a case in paymentsFor.
 */
import type { Env } from "../env";
import { stripePayments } from "./stripe";
import type { SellerPayments } from "./types";

export * from "./types";
export { logged, PaymentError, webhookWork } from "./errors";

/** What seller payments read from env: which provider, and Stripe's key and Connect webhook secret. */
export type PaymentsEnv = Pick<Env, "PAYMENT_PROVIDER" | "STRIPE_SECRET_KEY" | "DEV_MODE" | "STRIPE_CONNECT_WEBHOOK_SECRET">;

/** Fake providers that tests add (registerTestPaymentProvider). Production never has any. */
const TEST_PROVIDERS = new Map<string, (env: PaymentsEnv) => SellerPayments>();

/**
 * For tests only: a fake provider that PAYMENT_PROVIDER can name, to run the store's flows on something that isn't
 * Stripe. It can't take Stripe's place: "stripe" is refused.
 */
export function registerTestPaymentProvider(name: string, make: (env: PaymentsEnv) => SellerPayments) {
  if (!name || name === "stripe") throw new Error(`A test provider can't be called "${name}".`);
  TEST_PROVIDERS.set(name, make);
}

/** The seller payments provider: Stripe, the only one (PAYMENT_PROVIDER unset or "stripe"). */
export function paymentsFor(env: PaymentsEnv): SellerPayments {
  const name = env.PAYMENT_PROVIDER || "stripe";
  if (name === "stripe") return stripePayments(env);
  const test = TEST_PROVIDERS.get(name);
  if (test) return test(env);
  throw new Error(`PAYMENT_PROVIDER is "${name}": only "stripe" works until seller accounts and orders record which provider they belong to.`);
}
