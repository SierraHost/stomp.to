/**
 * Cuts Stripe's object ids in text to their kind ("cs_…"), so logs never hold the secrets an order is opened with (a
 * Checkout Session's id opens the thank-you page). Pro's customers, subscriptions, invoices and portal sessions too.
 * No Stripe SDK here: logged() (payments/errors.ts) runs it over every error.
 */
export function cutIds(text: string): string {
  return text.replace(/\b(cs|pi|ch|re|py|fr|fee|acct|cus|sub|si|in|inpay|bps)_[A-Za-z0-9_]+/g, "$1_…");
}

/** Whether an id is a Checkout Session's. */
export const isSessionId = (id: string) => id.startsWith("cs_");
