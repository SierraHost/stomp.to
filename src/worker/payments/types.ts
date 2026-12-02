/**
 * Seller payments, without any provider in it. Sellers connect their own account at a payment provider, and every sale
 * is a direct charge on that account: the provider hosts the checkout, takes stomp.to's platform fee off the charge,
 * and pays the seller. stomp.to never holds money.
 *
 * The store's business code (services/checkout.ts, orders.ts, sellers.ts, storeSettings.ts, the webhook route) works
 * with these types only, and gets a provider from paymentsFor(env) (payments/index.ts). An adapter turns them into its
 * provider's calls: payments/stripe/ is the only one today.
 *
 * Ids are the provider's own (accounts, checkouts, payments, charges, fees), kept as opaque strings.
 */

/** A postal address as the provider collected it. Orders keep it as given (orders.shipping_json), so the keys are fixed. */
export type PostalAddress = {
  city: string | null;
  country: string | null;
  line1: string | null;
  line2: string | null;
  postal_code: string | null;
  state: string | null;
};

/** A seller's account, as far as the store cares: whether it can take payments, and whether the seller owes details. */
export type SellerAccount = { id: string; canSell: boolean; detailsSubmitted: boolean };

/** A new seller account. The store sells in the US, in dollars. */
export type NewSellerAccount = { email: string; name: string; pageId: string; country: "US"; currency: "usd" };

/** Put in a checkout's successUrl where the provider should put the checkout's id (the thank-you page reads it back). */
export const CHECKOUT_ID = "{CHECKOUT_ID}";

/**
 * A checkout for one order, on the seller's account. Each adapter also leaves out pay-later payment methods (the
 * store has no buy now, pay later) and the provider's own discount codes (stomp.to's are taken off the amounts here).
 */
export type CheckoutRequest = {
  currency: "usd";
  /** What's bought, at exact amounts (any discount already taken off). */
  items: { name: string; amountCents: number }[];
  /** stomp.to's platform fee on the charge; 0 takes none. */
  feeCents: number;
  /** Ask for the buyer's billing address (digital goods: it says which state the sale is in). */
  collectBilling: boolean;
  /** Ship to an address the buyer gives, in these countries, at this flat price. Null when nothing ships. */
  shipping: { countries: string[]; cents: number } | null;
  /** Work out sales tax and add it (the seller set that up with the provider). */
  tax: boolean;
  /**
   * Who the checkout page says it's from: the page's name, and its photo (an absolute URL) if it has one, else the
   * site's own icon (an absolute URL).
   */
  brand: { name: string; imageUrl: string | null; siteIconUrl: string };
  /** Where the buyer goes once they've paid; CHECKOUT_ID in it becomes the checkout's id. */
  successUrl: string;
  /** Where the buyer goes if they turn back. */
  cancelUrl: string;
  /** Shown by the pay button: the refund policy the buyer agrees to. */
  notice: string;
  /** Kept with the checkout at the provider, so the seller sees what it was for. */
  metadata: Record<string, string>;
  /** When the checkout closes, in milliseconds. */
  expiresAt: number;
};

/** A checkout as the provider has it now. */
export type CheckoutState = {
  id: string;
  /** The checkout's page, while it has one. */
  url: string | null;
  /** Still waiting for the buyer: not paid, not expired. */
  open: boolean;
  /** The buyer has paid (a delayed payment method counts once its money has landed). */
  paid: boolean;
  email: string | null;
  /** What the buyer paid in all (shipping and tax included), when the provider says. */
  totalCents: number | null;
  /** The payment that paid for it (orders.payment_intent_id). */
  paymentId: string | null;
  billing: PostalAddress | null;
  shipping: { name: string | null; address: PostalAddress | null } | null;
};

/** A charge as the provider has it now: what was paid, how much of it is refunded, and stomp.to's fee on it. */
export type ChargeState = { paymentId: string | null; amountCents: number; refundedCents: number; feeId: string | null };

/** Where a dispute of a charge stands: still open (an inquiry, a chargeback or an appeal), lost, or over otherwise. */
export type DisputeOutcome = "open" | "lost" | "closed";

/**
 * An event from a seller's account, read from a verified webhook. `id` and `name` are the provider's, for logs; every
 * handler reads the state from the provider again rather than trust what an event says.
 */
export type PaymentEvent = { id: string; name: string; account: string } & (
  /** A checkout finished, or its delayed payment went through: read it to see whether it's paid. */
  | { type: "checkout.completed"; checkoutId: string }
  /** A checkout's delayed payment failed. */
  | { type: "checkout.failed"; checkoutId: string }
  /** A checkout ran out before anyone paid. */
  | { type: "checkout.expired"; checkoutId: string }
  /** A charge was refunded, a refund of it changed or failed, or a dispute of it opened, changed or closed. */
  | { type: "charge.changed"; chargeId: string | null; paymentId: string | null }
  /** The seller disconnected stomp.to from their account. */
  | { type: "account.disconnected" }
);

/** What the store asks of a payment provider. Calls that fail at the provider throw PaymentError (payments/errors.ts). */
export interface SellerPayments {
  /** The provider's name, as logs say it: "Stripe". */
  readonly name: string;
  /** Where sellers manage payouts, refunds and disputes themselves. */
  readonly dashboardUrl: string;
  /**
   * Whether an id has the shape of this provider's checkout ids. Only those are looked up as checkouts (the thank-you
   * page's ?session=, say): anything else, a free order's id among them, is never opened as one.
   */
  isCheckoutId(id: string): boolean;

  /** Makes a seller's account. The same key gets the same account (two taps on Connect at once). */
  createAccount(account: NewSellerAccount, idempotencyKey: string): Promise<SellerAccount>;
  readAccount(accountId: string): Promise<SellerAccount>;
  /** A one-time link to the provider's onboarding; refreshUrl is where an expired link sends the seller. */
  onboardingUrl(accountId: string, urls: { returnUrl: string; refreshUrl: string }): Promise<string>;
  /** Whether the provider can work out sales tax on the seller's account. */
  taxReady(accountId: string): Promise<boolean>;

  /**
   * Makes a checkout on the seller's account. The same `dedupe` with the same request gets the same checkout, so a
   * request sent twice at once makes one.
   */
  createCheckout(accountId: string, request: CheckoutRequest, dedupe: string): Promise<{ id: string; url: string | null }>;
  readCheckout(accountId: string, checkoutId: string): Promise<CheckoutState>;
  /** Closes a checkout nobody has paid yet. */
  expireCheckout(accountId: string, checkoutId: string): Promise<void>;
  /** The checkouts a payment paid for (a refund or dispute can come before the checkout's own event). */
  checkoutsForPayment(accountId: string, paymentId: string): Promise<string[]>;

  /** Refunds a payment in full, with stomp.to's fee if `withFee`. A payment already refunded counts as done. */
  refundPayment(accountId: string, paymentId: string, opts: { withFee: boolean; metadata: Record<string, string>; idempotencyKey: string }): Promise<void>;
  readCharge(accountId: string, chargeId: string): Promise<ChargeState>;
  listDisputes(accountId: string, chargeId: string): Promise<DisputeOutcome[]>;
  /**
   * Gives back stomp.to's fee up to `targetCents` in all: it reads how much is back already and refunds only the rest
   * (a target below that takes nothing back). Two calls that read the same amount can't both refund on top of it.
   */
  returnFee(feeId: string, targetCents: number): Promise<void>;

  /**
   * Verifies a webhook from sellers' accounts and reads its event. Null for an event the store doesn't act on (or one
   * not from a seller's account). A request that isn't signed by the provider is a ServiceError("invalid_input").
   */
  parseWebhook(request: Request): Promise<PaymentEvent | null>;
}
