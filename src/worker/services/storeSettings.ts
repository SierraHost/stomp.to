/**
 * A store's settings: its refund policy, shown on every product page and accepted by every buyer (the words they
 * agreed to are kept with their order), and "Charge sales tax", which has the payment provider work out sales tax on
 * the page's checkouts (Stripe Tax today). Until the seller picks a policy, it's "All sales final." Owners and admins
 * change these (the API checks).
 *
 * "Charge sales tax" turns on only while the provider can work out tax on the seller's own account (Stripe Tax's
 * settings are "active"), and Selling warns when it stops being so. Checkout never leaves the tax out: with sales tax
 * on, every checkout asks the provider for it, and fails there rather than sell without the tax the seller asked for.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type Db, getDb } from "../db/client";
import { storeSettings, stripeAccounts } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { logged, PaymentError, paymentsFor, type PaymentsEnv } from "../payments";
import { assertTextAllowed } from "./guard";
import { storeRead } from "./store";
import { policyText, REFUND_POLICIES, REFUND_TEXT_MAX, type RefundPolicy } from "../../shared/store";

export { POLICY_TEXT, REFUND_POLICIES, REFUND_TEXT_MAX, type RefundPolicy } from "../../shared/store";

export type StoreSettings = { refundPolicy: RefundPolicy; refundText: string; chargeTax: boolean; policyText: string };

const view = (s: { refundPolicy: RefundPolicy; refundText: string; chargeTax: boolean }): StoreSettings => ({
  refundPolicy: s.refundPolicy,
  refundText: s.refundText,
  chargeTax: s.chargeTax,
  policyText: policyText(s),
});

/** Before the seller picks anything (and before migration 0008). */
export const DEFAULT_STORE_SETTINGS: StoreSettings = view({ refundPolicy: "final", refundText: "", chargeTax: false });

export async function readStoreSettings(db: Db, pageId: string): Promise<StoreSettings> {
  const row = await storeRead(() => db.select().from(storeSettings).where(eq(storeSettings.pageId, pageId)).get(), undefined);
  return row ? view(row) : DEFAULT_STORE_SETTINGS;
}

export const storeSettingsPatchSchema = z
  .object({
    refundPolicy: z.enum(REFUND_POLICIES, "Pick all sales final, refunds within 14 days, or your own policy."),
    refundText: z.string().trim().max(REFUND_TEXT_MAX, `Keep the refund policy to ${REFUND_TEXT_MAX} characters.`),
    chargeTax: z.boolean(),
  })
  .partial()
  .strict();
export type StoreSettingsPatch = z.infer<typeof storeSettingsPatchSchema>;

export const TAX_NEEDS_STRIPE = "Connect Stripe first, then turn on sales tax.";
export const TAX_NOT_SET_UP = `Stripe Tax isn't set up on your Stripe account yet. Finish its settings in Stripe, then turn this on.`;
export const TAX_NOT_ACTIVE = `Stripe Tax isn't set up on your Stripe account any more, so sales tax can't be worked out at checkout. Finish its settings in Stripe, or turn sales tax off.`;
const STRIPE_DOWN = "Stripe isn't answering right now. Try again in a minute.";

type TaxEnv = Pick<Env, "DB"> & PaymentsEnv;

/**
 * Whether the provider can work out tax on the seller's account (taxReady in payments: Stripe Tax's settings, read on
 * the connected account). Null when the page has no seller account; throws ServiceError("not_ready") when the provider
 * doesn't answer (logged).
 */
export async function sellerTaxStatus(env: TaxEnv, pageId: string): Promise<"active" | "pending" | null> {
  const account = (await getDb(env.DB).select({ id: stripeAccounts.accountId }).from(stripeAccounts).where(eq(stripeAccounts.pageId, pageId)).get())?.id;
  if (!account) return null;
  const payments = paymentsFor(env);
  try {
    return (await payments.taxReady(account)) ? "active" : "pending";
  } catch (e) {
    if (!(e instanceof PaymentError)) throw e;
    console.error(`${payments.name}: reading tax settings for page ${pageId} failed: ${logged(e)}`);
    throw new ServiceError("not_ready", STRIPE_DOWN);
  }
}

/**
 * What Selling warns about sales tax: with "Charge sales tax" on, when the provider can't work out tax on the seller's
 * account. Nothing when sales tax is off, the page has no seller account, or the provider doesn't answer just now.
 */
export async function taxProblem(env: TaxEnv, pageId: string, settings: Pick<StoreSettings, "chargeTax">): Promise<string | null> {
  if (!settings.chargeTax) return null;
  try {
    return (await sellerTaxStatus(env, pageId)) === "pending" ? TAX_NOT_ACTIVE : null;
  } catch (e) {
    if (e instanceof ServiceError) return null;
    throw e;
  }
}

/**
 * Changes the page's store settings. A policy of the seller's own needs its words, which go through the content
 * check. Turning on "Charge sales tax" needs tax set up at the provider (refused with how to, otherwise).
 */
export async function updateStoreSettings(env: TaxEnv, pageId: string, patch: StoreSettingsPatch): Promise<StoreSettings> {
  const db = getDb(env.DB);
  const current = await readStoreSettings(db, pageId);
  const next = {
    refundPolicy: patch.refundPolicy ?? current.refundPolicy,
    refundText: patch.refundText ?? current.refundText,
    chargeTax: patch.chargeTax ?? current.chargeTax,
  };
  if (next.refundPolicy === "custom" && !next.refundText) throw new ServiceError("invalid_input", "Write your refund policy, or pick one of the others.");
  if (patch.refundText !== undefined) await assertTextAllowed(pageId, patch.refundText);
  if (next.chargeTax && !current.chargeTax) {
    const tax = await sellerTaxStatus(env, pageId);
    if (tax === null) throw new ServiceError("invalid_input", TAX_NEEDS_STRIPE);
    if (tax !== "active") throw new ServiceError("invalid_input", TAX_NOT_SET_UP);
  }
  await db
    .insert(storeSettings)
    .values({ pageId, ...next, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: storeSettings.pageId, set: { ...next, updatedAt: Date.now() } });
  return view(next);
}
