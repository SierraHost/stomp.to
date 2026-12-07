/**
 * Buying. A buyer picks their options on stomp.to's product sheet (the pay-what-you-want amount, the order bump, a
 * discount code, and the refund policy box), then pays on the payment provider's hosted checkout (Stripe Checkout
 * today) on the seller's own account there (a direct charge). The site's fee (PLATFORM_FEE_PERCENT, services/fees.ts)
 * is the checkout's platform fee, fixed here before the provider's page opens: that percent of the product after the
 * discount, plus the bump; never shipping or sales tax; nothing while the page has Pro (platform billing, billing/).
 * Money goes straight to the seller; the site never holds it.
 * Every call to the provider goes through paymentsFor(env) (payments/).
 *
 * - US only: paid products are sold only to visitors Cloudflare places in the US; physical products ship only to US
 *   addresses; a digital sale whose billing country isn't the US is refunded (with the fee) and not delivered.
 * - An order is written as `open` when the checkout is made, holding the product's quantity for CHECKOUT_HOLD_MS.
 *   The same submission of the sheet (its nonce, with the same choices) sent again goes to the same checkout: a second
 *   tap is sent where the first went, never to "Sold out" by its own hold.
 *   recordPaidSession turns it `paid` once the provider says so: the thank-you page and the provider's webhook
 *   (services/orders.ts) both ask, only the first of them changes anything, and that one sends the delivery email.
 * - Free products (and a discount that brings the price to $0) skip the provider: the buyer gives an email and gets the
 *   files at once, and by email. The same email claiming the same product again within a day gets the same order.
 *   Nothing that ships is ever free (only the provider's page collects the address): physical products need a price,
 *   and a discount can't take an order with one to $0.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { isLive } from "../../shared/blocks";
import type { ProductKind } from "../../shared/schema";
import { randomToken, sha256Hex } from "../auth/crypto";
import { platformBilling } from "../billing";
import { type Db, getDb, newId } from "../db/client";
import { blocks, orderFiles, orders, stripeAccounts } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { CHECKOUT_ID, type CheckoutRequest, logged, PaymentError, paymentsFor, type PaymentsEnv, type SellerPayments } from "../payments";
import { centsOff, usableDiscount } from "./discounts";
import { assertWordsAllowed } from "./guard";
import { withOrigin } from "./media";
import { platformFeePercent } from "./fees";
import { sendDelivery } from "./orderMail";
import type { BlockView, PageView } from "./pages";
import { formatCents, readFiles } from "./products";
import { CHECKOUT_HOLD_MS, SOLD_STATUSES, storeOn, storeRead, storeReady } from "./store";
import { readStoreSettings } from "./storeSettings";
import { CAPS, refundUsage, takePageUsage, takeUsage, today } from "./usage";
import { emailSchema, subscribe } from "./visitors";
import { orderData } from "./webhookData";
import { emitEvent } from "./webhooks";

export { logged };
/** Pro's grace after its paid period, for the pages that quote it (/pricing, the Terms). */
export { PRO_GRACE_MS } from "../billing";

export type ProductView = Extract<BlockView, { type: "product" }>;
export type OrderRow = typeof orders.$inferSelect;

export const OUTSIDE_US = "Available in the US";
export const SOLD_OUT = "Sold out.";
export const AGREE = "Tick the box to agree to the refund policy.";
export const CHECKOUT_DOWN = "Checkout isn't available right now. Try again in a minute.";
const NO_CODE_ON_TIP = "Codes don't work on tips.";
const UNDER_MINIMUM = "A discount can't bring the price under $0.50.";
/** Only the provider's checkout collects a shipping address, so nothing that ships is ever $0 (free orders skip it). */
const SHIPS_FREE = "A discount can't bring something that ships down to $0: your address is collected when you pay.";
const FREE_SHIPPED = "Something that ships can't be free: your address is collected when you pay.";
export const FREE_CLAIMS_FULL = "This page has had a lot of free claims today. Try again tomorrow.";
/** A free claim from the same email within this long gets the order it already has (and no second email). */
const REPEAT_CLAIM_MS = 24 * 3_600_000;
const ALMOST_READY = "Selling is almost ready. Try again in a little while.";

/** A free order's checkout id: free_<order id>. Every other order's is the payment provider's checkout. */
const FREE_CHECKOUT = "free_";
/**
 * Whether an id is one of the payment provider's checkouts, by its shape (the provider says): only those are looked up
 * as checkouts, so a junk ?session= never reaches the database and a free order never opens by its id.
 */
export const providerCheckout = (env: PaymentsEnv, checkoutId: string) => paymentsFor(env).isCheckoutId(checkoutId);
const invalid = (message: string) => new ServiceError("invalid_input", message);

/** What an order remembers of what was bought, frozen at checkout (orders.product_json). */
export type OrderSnapshot = {
  title: string;
  kind: ProductKind;
  slug: string;
  /** The product's price, or the amount chosen for pay what you want; 0 when free. Before any discount. */
  priceCents: number;
  /** What the product cost after the discount. */
  paidCents: number;
  /** The order bump; takenDown once that product is taken down for breaking the rules (its downloads stop). */
  bump: { blockId: string; title: string; kind: ProductKind; priceCents: number; serviceNote: string | null; files: SnapshotFile[]; takenDown?: boolean } | null;
  discount: { code: string; percent: number | null; cents: number | null; offCents: number } | null;
  shippingCents: number;
  feeCents: number;
  /** The refund policy the buyer agreed to. */
  policy: string;
  /** Calls, services and tips: what the buyer reads after paying. */
  serviceNote: string | null;
  /** The seller's checkout question, and the buyer's answer. */
  question: string | null;
  answer: string | null;
  /** The product's files when checkout started, delivered if the product is gone by the time it's paid. */
  files: SnapshotFile[];
  /** A digital sale paid from outside the US: refunded, not delivered. */
  refundedOutsideUs?: boolean;
  /** How much of the charge the provider says is refunded (set when a refund event is settled, see services/orders.ts). Sales subtracts it. */
  refundedCents?: number;
  /** A free claim past the address's daily emails (CAPS.freeClaimEmailsPerAddress): no delivery email goes, ever. */
  mailSkipped?: boolean;
  /** A paid checkout: which submission of the sheet made it (a hash of its nonce and the buyer's choices; see buy). */
  submission?: string;
  /** The product was taken down for breaking stomp.to's rules since (services/takedowns.ts): its downloads stop. */
  takenDown?: boolean;
};

/** Whether an order's file is of a product taken down since it was bought (its key names it: products/<page>/<block>/…). */
export function takenDownFile(order: Pick<OrderRow, "productJson" | "bumpBlockId">, fileKey: string): boolean {
  const s = JSON.parse(order.productJson) as Partial<OrderSnapshot>;
  return order.bumpBlockId && fileKey.split("/")[2] === order.bumpBlockId ? s.bump?.takenDown === true : s.takenDown === true;
}

/** Whether a product of the order (it, or its order bump) was taken down since it was bought. */
export const takenDownIn = (s: Pick<OrderSnapshot, "takenDown" | "bump">) => s.takenDown === true || s.bump?.takenDown === true;
type SnapshotFile = { id: string; key: string; name: string; size: number };

/** The fee (`percent` of what the buyer pays for), to the nearest cent. */
export function feeCents(subtotalCents: number, percent: number): number {
  return Math.round((subtotalCents * percent) / 100);
}

export const isPaid = (p: Pick<ProductView, "priceCents" | "pwyw">) => p.priceCents !== null || p.pwyw !== null;

/**
 * The product at /<handle>/p/<slug>, if visitors can see and buy it: the store is on, it's ready to sell
 * (productReady), switched on and inside its dates. If two products ever share a slug, the one made first wins.
 */
export async function productAt(db: Db, page: PageView, slug: string): Promise<ProductView | null> {
  if (!storeOn() || !slug) return null;
  const row = await db
    .select({ id: blocks.id })
    .from(blocks)
    .where(and(eq(blocks.pageId, page.id), eq(blocks.type, "product"), sql`json_extract(${blocks.dataJson}, '$.slug') = ${slug}`))
    .orderBy(sql`rowid`)
    .limit(1)
    .get();
  const view = row && page.blocks.find((b): b is ProductView => b.type === "product" && b.id === row.id);
  return view && view.ready && isLive(view) ? view : null;
}

/**
 * The order bump a product offers: another product of the page that can be bought now (ready, switched on, inside
 * its dates, not sold out), at a fixed price.
 */
export function bumpFor(page: PageView, product: ProductView): ProductView | null {
  if (!product.bumpBlockId) return null;
  const bump = page.blocks.find((b): b is ProductView => b.type === "product" && b.id === product.bumpBlockId);
  return bump && bump.ready && isLive(bump) && !bump.soldOut && bump.priceCents !== null ? bump : null;
}

/** The fields of the product sheet (a plain form): see render/product.tsx. `nonce` is new each time the sheet is shown. */
export type BuyFields = Partial<Record<"amount" | "other" | "bump" | "code" | "policy" | "email" | "updates" | "answer" | "nonce", string>>;
const NONCE = /^[A-Za-z0-9_-]{16,100}$/;
/** Where the buyer goes next: the provider's checkout, their order, or (a code made it free) the sheet, for an email. */
export type BuyResult = { kind: "checkout"; url: string } | { kind: "delivered"; token: string } | { kind: "email"; code: string };

const DOLLARS = /^\$?\s*(\d{1,6})(?:\.(\d{1,2}))?$/;

export const ANSWER_MAX = 500;

/**
 * The buyer's answer to the seller's checkout question (required when there is one). Anyone can send one, so it's
 * checked against the word list only: no AI check (that budget is for page owners), and nothing goes to reports.
 */
function answerOf(product: ProductView, fields: BuyFields): string | null {
  if (!product.question) return null;
  const answer = (fields.answer ?? "").trim();
  if (!answer) throw invalid(`Answer the question first: ${product.question}`);
  if (answer.length > ANSWER_MAX) throw invalid(`Keep your answer to ${ANSWER_MAX} characters.`);
  assertWordsAllowed(answer);
  return answer;
}

/**
 * What the buyer pays for the product before any discount: its price, or the amount they chose (at least the smallest).
 * The sheet sends `amount` (a suggestion's cents, or "other") and `other` (typed dollars); a typed amount always counts.
 */
function amountOf(product: ProductView, fields: BuyFields): number {
  if (product.priceCents !== null) return product.priceCents;
  if (!product.pwyw) return 0;
  const pick = (fields.amount ?? "").trim();
  const typed = (fields.other ?? "").replace(/,/g, "").trim();
  let cents: number | null = null;
  // A typed amount always wins: without script the first suggestion stays picked while the buyer types.
  if (typed || !pick || pick === "other") {
    const m = DOLLARS.exec(typed);
    if (m) cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  } else cents = /^\d{1,7}$/.test(pick) ? Number(pick) : null;
  if (cents === null) throw invalid("Enter an amount in dollars, like 5 or 12.50.");
  if (cents < product.pwyw.minCents) throw invalid(`The smallest amount is ${formatCents(product.pwyw.minCents)}.`);
  if (cents > 999_999) throw invalid("The most you can pay here is $9,999.99.");
  return cents;
}

/** Product files as an order keeps them (the newest version of each), read from the blocks themselves. */
async function filesNow(db: Db, ids: string[]): Promise<Map<string, SnapshotFile[]>> {
  const rows = ids.length ? await db.select({ id: blocks.id, dataJson: blocks.dataJson }).from(blocks).where(inArray(blocks.id, ids)) : [];
  return new Map(rows.map((r) => [r.id, readFiles(JSON.parse(r.dataJson) as Record<string, unknown>).map((f) => ({ id: f.id, key: f.key, name: f.name, size: f.size }))]));
}

/**
 * What an order delivers, for each product: its files as they are now (the newest version of each, and any added since
 * checkout started), and every file it had at checkout that the seller took off since (products.ts keeps those in FILES
 * while a checkout is open). As they were at checkout if the product is gone.
 */
async function deliverable(db: Db, blockId: string | null, snap: OrderSnapshot): Promise<SnapshotFile[]> {
  const ids = [blockId, snap.bump?.blockId].filter((id): id is string => !!id);
  const now = await filesNow(db, ids);
  const of = (id: string | null, atCheckout: SnapshotFile[]) => {
    const current = id ? now.get(id) : undefined;
    return current ? [...current, ...atCheckout.filter((f) => !current.some((c) => c.id === f.id))] : atCheckout;
  };
  const main = of(blockId, snap.files);
  const bump = snap.bump ? of(snap.bump.blockId, snap.bump.files) : [];
  return [...main, ...bump.filter((f) => !main.some((m) => m.key === f.key))];
}

type Cond = { sql: string; binds: unknown[] };

/** True while the product's block is there: an order is never opened for a product the seller deleted meanwhile. */
const stillThere = (id: string): Cond => ({ sql: "EXISTS (SELECT 1 FROM blocks WHERE id = ?)", binds: [id] });
export const GONE = "This product isn't for sale any more.";

/** True while a product has some left: no quantity limit, or fewer sales (SOLD_STATUSES, or held by an open checkout) than it. */
function inStock(p: { id: string; quantity: number | null }, now: number): Cond {
  if (p.quantity === null) return { sql: "1", binds: [] };
  return {
    sql: `(SELECT COUNT(*) FROM orders WHERE (block_id = ? OR bump_block_id = ?) AND (status IN (${SOLD_STATUSES.map((s) => `'${s}'`).join(", ")}) OR (status = 'open' AND created_at > ?))) < ?`,
    binds: [p.id, p.id, now - CHECKOUT_HOLD_MS, p.quantity],
  };
}

const ORDER_COLUMNS = [
  "id", "page_id", "block_id", "bump_block_id", "stripe_account_id", "product_json", "buyer_email", "amount_cents", "fee_cents", "currency",
  "status", "accepted_policy", "accepted_at", "checkout_session_id", "token", "created_at",
] as const;
type NewOrder = Record<(typeof ORDER_COLUMNS)[number], string | number | null>;

/** Inserts an order only if every condition holds when it lands (one statement, so two buyers can't both get the last one). */
function insertOrder(d1: D1Database, row: NewOrder, conds: Cond[]): D1PreparedStatement {
  return d1
    .prepare(`INSERT INTO orders (${ORDER_COLUMNS.join(", ")}) SELECT ${ORDER_COLUMNS.map(() => "?").join(", ")} WHERE ${conds.map((c) => c.sql).join(" AND ") || "1"}`)
    .bind(...ORDER_COLUMNS.map((c) => row[c]), ...conds.flatMap((c) => c.binds));
}

/**
 * Runs a call to the payment provider; what it says goes to the log (with `ref`, never a secret: logged() keeps the
 * adapter's cut-down message), and the buyer gets a plain sentence. The provider's error stays on it as `cause`, so
 * the webhook can tell "try again" from "never will".
 */
async function askProvider<T>(payments: SellerPayments, what: string, ref: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof PaymentError) && !(e instanceof ServiceError)) throw e;
    console.error(`${payments.name}: ${what} (${ref}) failed: ${logged(e)}`);
    const down = new ServiceError("not_ready", CHECKOUT_DOWN);
    down.cause = e;
    throw down;
  }
}

type BuyArgs = {
  page: PageView;
  product: ProductView;
  fields: BuyFields;
  country: string;
  origin: string;
  /** Runs work after the answer (the request's waitUntil): a free order's delivery email. Without it, it's awaited. */
  defer?: (work: Promise<unknown>) => void;
};

/**
 * Buys a product from its sheet. A paid product gets a checkout on the seller's account at the payment provider and
 * an open order, and the buyer goes to the provider's page; a free one (or one a discount makes free) is delivered at
 * once.
 */
export async function buy(env: Env, a: BuyArgs): Promise<BuyResult> {
  const db = getDb(env.DB);
  const { page, product, fields } = a;
  if (!(await storeReady(db))) throw new ServiceError("not_ready", ALMOST_READY);
  const paid = isPaid(product);
  if (paid && a.country !== "US") throw invalid(OUTSIDE_US);
  // A paid product is sold out after a look for this very submission's checkout (its own hold may be the last unit).
  if (product.soldOut && !paid) throw new ServiceError("limit_reached", SOLD_OUT);
  const settings = await readStoreSettings(db, page.id);
  // Free: where to send it first, then the seller's question.
  if (!paid) {
    // Products can't be saved free and physical; this is for one that was anyway.
    if (product.kind === "physical") throw invalid(FREE_SHIPPED);
    const email = emailSchema.parse(fields.email ?? "");
    return claim(env, a, { email, priceCents: 0, discount: null, policy: settings.policyText, answer: answerOf(product, fields) });
  }

  if (product.kind === "tip" && fields.code?.trim()) throw invalid(NO_CODE_ON_TIP);
  const priceCents = amountOf(product, fields);
  const bump = fields.bump === "1" ? bumpFor(page, product) : null;
  let discount: OrderSnapshot["discount"] = null;
  if (fields.code?.trim()) {
    const row = await usableDiscount(db, page.id, fields.code);
    discount = { code: row.code, percent: row.percent, cents: row.cents, offCents: centsOff(row, priceCents) };
  }
  const productCents = priceCents - (discount?.offCents ?? 0);
  if (productCents > 0 && productCents < 50) throw invalid(UNDER_MINIMUM);
  if (fields.policy !== "1") throw invalid(AGREE);
  const bumpCents = bump?.priceCents ?? 0;
  const subtotal = productCents + bumpCents;
  const physical = product.kind === "physical" || bump?.kind === "physical";
  if (subtotal === 0 && physical) throw invalid(SHIPS_FREE);
  // A code that makes it free: no provider checkout, and the buyer gives an email instead (checked before the answer).
  const email = subtotal === 0 && fields.email?.trim() ? emailSchema.parse(fields.email) : null;
  const answer = answerOf(product, fields);
  if (subtotal === 0) {
    if (product.soldOut) throw new ServiceError("limit_reached", SOLD_OUT);
    return email ? claim(env, a, { email, priceCents, discount, policy: settings.policyText, answer }) : { kind: "email", code: discount?.code ?? "" };
  }

  // The seller's account at the payment provider (stripe_accounts keeps the provider's account id).
  const account = (await db.select({ id: stripeAccounts.accountId }).from(stripeAccounts).where(eq(stripeAccounts.pageId, page.id)).get())?.id;
  if (!account) throw new ServiceError("not_ready", CHECKOUT_DOWN);
  const payments = paymentsFor(env);
  // Which submission of the sheet this is: its nonce (one per showing of the sheet; a request without one is its own)
  // and the buyer's choices. Sent again, it goes to the checkout it already opened, while that's still open.
  const nonce = NONCE.test(fields.nonce ?? "") ? fields.nonce! : randomToken();
  const submission = await sha256Hex(JSON.stringify(["stomp-checkout", nonce, product.id, priceCents, bump?.id ?? null, discount?.code ?? null, answer]));
  const earlier = await checkoutOf(env, payments, account, product.id, submission);
  if (earlier) return { kind: "checkout", url: earlier };
  if (product.soldOut) throw new ServiceError("limit_reached", SOLD_OUT);
  // The deployment's fee, unless the page has Pro (asked only when there's a fee for Pro to take away).
  const percent = platformFeePercent(env);
  const fee = percent > 0 && !(await platformBilling(env).isPro(page.id)) ? feeCents(subtotal, percent) : 0;
  const policy = settings.policyText;
  const files = await filesNow(db, [product.id, ...(bump ? [bump.id] : [])]);
  const digital = product.kind !== "physical" || (!!bump && bump.kind !== "physical");
  const shippingCents = (product.kind === "physical" ? (product.shippingCents ?? 0) : 0) + (bump?.kind === "physical" ? (bump.shippingCents ?? 0) : 0);
  const snapshot: OrderSnapshot = {
    title: product.title,
    kind: product.kind,
    slug: product.slug,
    priceCents,
    paidCents: productCents,
    bump: bump && { blockId: bump.id, title: bump.title, kind: bump.kind, priceCents: bumpCents, serviceNote: bump.serviceNote, files: files.get(bump.id) ?? [] },
    discount,
    shippingCents,
    feeCents: fee,
    policy,
    serviceNote: product.serviceNote,
    question: product.question,
    answer,
    files: files.get(product.id) ?? [],
    submission,
  };
  const now = Date.now();
  const request: CheckoutRequest = {
    currency: "usd",
    // Exact amounts: the discount is taken off here, so the provider's own coupons and promotion codes stay out of it.
    items: [{ name: product.title, amountCents: productCents }, ...(bump ? [{ name: bump.title, amountCents: bumpCents }] : [])],
    // With Pro there's no fee.
    feeCents: fee,
    collectBilling: digital,
    shipping: physical ? { countries: ["US"], cents: shippingCents } : null,
    tax: settings.chargeTax,
    // The seller on the top of the page.
    brand: { name: page.displayName.trim() || page.handle, imageUrl: page.avatarUrl ? withOrigin(page.avatarUrl, a.origin) : null, siteIconUrl: `${a.origin}/apple-touch-icon.png` },
    successUrl: `${a.origin}/${page.handle}/thanks?session=${CHECKOUT_ID}`,
    cancelUrl: `${a.origin}/${page.handle}/p/${product.slug}`,
    notice: `Refund policy: ${policy}`,
    metadata: {
      page_id: page.id,
      block_id: product.id,
      bump_block_id: bump?.id ?? "",
      discount_code: discount?.code ?? "",
      fee_cents: String(fee),
      accepted_policy: policy,
      ...(answer && { answer }),
    },
    expiresAt: now + CHECKOUT_HOLD_MS,
  };
  // The submission dedupes: sent twice at once, it gets one checkout from the provider.
  const session = await askProvider(payments, "making a checkout session", `product ${product.id}`, () => payments.createCheckout(account, request, submission));
  if (!session.url) throw new ServiceError("not_ready", CHECKOUT_DOWN);
  const order: NewOrder = {
    id: newId(),
    page_id: page.id,
    block_id: product.id,
    bump_block_id: bump?.id ?? null,
    stripe_account_id: account,
    product_json: JSON.stringify(snapshot),
    buyer_email: "",
    amount_cents: subtotal,
    fee_cents: fee,
    currency: "usd",
    status: "open",
    accepted_policy: policy,
    accepted_at: now,
    checkout_session_id: session.id,
    token: randomToken(),
    created_at: now,
  };
  let held: boolean;
  try {
    held = (await insertOrder(env.DB, order, [stillThere(product.id), inStock(product, now), ...(bump ? [stillThere(bump.id), inStock(bump, now)] : [])]).run()).meta.changes > 0;
  } catch (e) {
    // The same session's order is there already (the unique index on checkout_session_id): see below.
    if (!/UNIQUE constraint failed/i.test(String((e as { cause?: unknown })?.cause ?? e))) throw e;
    held = false;
  }
  if (!held) {
    // The same submission sent twice at once: the provider answered both with one checkout, and the other request's
    // order holds it (its unit too). This one goes there as well.
    if (await orderBySession(db, session.id)) return { kind: "checkout", url: session.url };
    // Or a second apart, with checkouts of their own: this one closes, and goes to the first.
    const twin = await checkoutOf(env, payments, account, product.id, submission);
    // Otherwise someone else got the last one while the checkout was being made, or the seller deleted the product.
    await payments
      .expireCheckout(account, session.id)
      .catch((e) => console.warn(`${payments.name}: closing a checkout that lost the last unit of product ${product.id} failed: ${logged(e)}`));
    if (twin) return { kind: "checkout", url: twin };
    const there = await db.select({ id: blocks.id }).from(blocks).where(inArray(blocks.id, [product.id, ...(bump ? [bump.id] : [])])).all();
    if (there.length < (bump ? 2 : 1)) throw new ServiceError("not_found", GONE);
    throw new ServiceError("limit_reached", SOLD_OUT);
  }
  return { kind: "checkout", url: session.url };
}

/**
 * Where an earlier, identical submission of the sheet went: its checkout's page, while its order is open and the
 * checkout still is at the provider (not paid, not expired). Null otherwise.
 */
async function checkoutOf(env: Env, payments: SellerPayments, account: string, productId: string, submission: string): Promise<string | null> {
  const earlier = await env.DB.prepare(
    "SELECT id, checkout_session_id FROM orders WHERE block_id = ? AND status = 'open' AND created_at > ? AND json_extract(product_json, '$.submission') = ? ORDER BY created_at LIMIT 1",
  )
    .bind(productId, Date.now() - CHECKOUT_HOLD_MS, submission)
    .first<{ id: string; checkout_session_id: string }>();
  if (!earlier) return null;
  const session = await askProvider(payments, "reading a checkout session", `order ${earlier.id}`, () => payments.readCheckout(account, earlier.checkout_session_id));
  return session.open && session.url ? session.url : null;
}

/**
 * A free order: no payment provider. It's paid (for $0) at once, with the product's files and a use of the code, all
 * or nothing, and only while there are some left and the code still works. The buyer gets the delivery email. The opt-in
 * starts the page's usual double opt-in subscription, which sends its own confirmation.
 *
 * Each free claim sends an email, so a page takes CAPS.freeClaimsPerPage a day (and its owner's pages together
 * CAPS.freeClaimsPerUser); the same email claiming the same
 * product again within a day gets the order it has (and no second email), cap or not. Anyone can type anyone's
 * address, so one address gets at most CAPS.freeClaimEmailsPerAddress of these emails a day from every page together:
 * past that the order is still made and the thank-you page shows it, but no email goes (nor later, from the sweep).
 * The email never carries the seller's note (orderMail.ts), so it can't carry a seller's words to a stranger.
 */
async function claim(env: Env, a: BuyArgs, c: { email: string; priceCents: number; discount: OrderSnapshot["discount"]; policy: string; answer: string | null }): Promise<BuyResult> {
  const db = getDb(env.DB);
  const { page, product } = a;
  const { email } = c;
  const repeat = await env.DB.prepare(
    "SELECT token FROM orders WHERE block_id = ? AND buyer_email = ? AND status = 'paid' AND substr(checkout_session_id, 1, 5) = 'free_' AND created_at > ? ORDER BY created_at DESC LIMIT 1",
  )
    .bind(product.id, email, Date.now() - REPEAT_CLAIM_MS)
    .first<{ token: string }>();
  if (repeat) return { kind: "delivered", token: repeat.token };
  const taken = await takePageUsage(db, "free-claims", page.id, CAPS.freeClaimsPerPage, CAPS.freeClaimsPerUser);
  if ("full" in taken) throw new ServiceError("rate_limited", FREE_CLAIMS_FULL);
  // Counted by a hash of the address, so the counters hold no addresses.
  const mailKey = `free-claim-mail:${await sha256Hex(email)}`;
  const mailed = await takeUsage(db, mailKey, CAPS.freeClaimEmailsPerAddress);
  const files = (await filesNow(db, [product.id])).get(product.id) ?? [];
  const now = Date.now();
  const id = newId();
  const token = randomToken();
  const snapshot: OrderSnapshot = {
    title: product.title,
    kind: product.kind,
    slug: product.slug,
    priceCents: c.priceCents,
    paidCents: 0,
    bump: null,
    discount: c.discount,
    shippingCents: 0,
    feeCents: 0,
    policy: c.policy,
    serviceNote: product.serviceNote,
    question: product.question,
    answer: c.answer,
    files,
    ...(!mailed && { mailSkipped: true }),
  };
  const account = (await db.select({ id: stripeAccounts.accountId }).from(stripeAccounts).where(eq(stripeAccounts.pageId, page.id)).get())?.id ?? "";
  const conds = [stillThere(product.id), inStock(product, now)];
  if (c.discount) {
    conds.push({
      sql: "EXISTS (SELECT 1 FROM discount_codes WHERE page_id = ? AND code = ? AND (ends_at IS NULL OR ends_at > ?) AND (max_uses IS NULL OR uses < max_uses))",
      binds: [page.id, c.discount.code, now],
    });
  }
  const order: NewOrder = {
    id,
    page_id: page.id,
    block_id: product.id,
    bump_block_id: null,
    stripe_account_id: account,
    product_json: JSON.stringify(snapshot),
    buyer_email: email,
    amount_cents: 0,
    fee_cents: 0,
    currency: "usd",
    status: "paid",
    // A free product has nothing to refund; a discount to $0 was agreed to on the paid sheet.
    accepted_policy: isPaid(product) ? c.policy : null,
    accepted_at: isPaid(product) ? now : null,
    checkout_session_id: `${FREE_CHECKOUT}${id}`,
    token,
    created_at: now,
  };
  const placed = "EXISTS (SELECT 1 FROM orders WHERE id = ?)";
  const [inserted] = await env.DB.batch([
    insertOrder(env.DB, order, conds),
    ...files.map((f) => env.DB.prepare(`INSERT OR IGNORE INTO order_files (order_id, file_id, file_key, name, size) SELECT ?, ?, ?, ?, ? WHERE ${placed}`).bind(id, f.id, f.key, f.name, f.size, id)),
    ...(c.discount ? [env.DB.prepare(`UPDATE discount_codes SET uses = uses + 1 WHERE page_id = ? AND code = ? AND ${placed}`).bind(page.id, c.discount.code, id)] : []),
  ]);
  if (!inserted!.meta.changes) {
    for (const k of taken.keys) await refundUsage(db, k);
    if (mailed) await refundUsage(db, mailKey);
    // The seller deleted it, the last one went, or the code just ran out (usableDiscount says so).
    if (!(await db.select({ id: blocks.id }).from(blocks).where(eq(blocks.id, product.id)).get())) throw new ServiceError("not_found", GONE);
    if (c.discount) await usableDiscount(db, page.id, c.discount.code);
    throw new ServiceError("limit_reached", SOLD_OUT);
  }
  await emitEvent(env, page.id, "order.free_claimed", async () => {
    const claimed = await db.select().from(orders).where(eq(orders.id, id)).get();
    return claimed ? orderData(claimed) : null;
  });
  if (mailed) {
    const delivery = sendDelivery(env, id, a.origin).catch((e) => console.error(`Delivery email for free order ${id} failed: ${logged(e)}`));
    if (a.defer) a.defer(delivery);
    else await delivery;
  }
  if (a.fields.updates === "1" && page.allowSubscribe) {
    // The order is done either way: a sign-up that fails (a busy page, say) doesn't take it back.
    await subscribe(env, page, email, "web", a.origin).catch((e) => console.warn(`Subscribing a free order's buyer on page ${page.id} failed: ${logged(e)}`));
  }
  return { kind: "delivered", token };
}

const orderBy = (db: Db, column: typeof orders.checkoutSessionId | typeof orders.token | typeof orders.paymentIntentId, value: string) =>
  storeRead(() => db.select().from(orders).where(eq(column, value)).get(), undefined);

export const orderBySession = (db: Db, sessionId: string) => orderBy(db, orders.checkoutSessionId, sessionId);
export const orderByToken = (db: Db, token: string) => orderBy(db, orders.token, token);
/** The order a payment paid for, once it's recorded (recordPaidSession keeps the payment intent's id). */
export const orderByIntent = (db: Db, paymentIntentId: string) => orderBy(db, orders.paymentIntentId, paymentIntentId);

type RecordEnv = Pick<Env, "DB"> & PaymentsEnv;

/** A checkout's order, and whether this call is the one that recorded it (took it off `open`). */
export type Recorded = { order: OrderRow; transitioned: boolean };

/**
 * Records a checkout once the payment provider says it's paid, and returns its order (null for a checkout stomp.to
 * didn't make). Safe to call any number of times, at once too: only the call that finds the order still open changes
 * it, and everything it writes (status and buyer, the order's files, the code's use, the day's sales in the buyer's
 * state) lands together or not at all. An unpaid checkout leaves the order as it is. `transitioned` is true for that
 * one call only, so exactly one caller sends the delivery email.
 *
 * A digital sale whose billing country isn't the US is refunded on the seller's account, stomp.to's fee included,
 * and delivers nothing.
 */
export async function recordPaidSession(env: RecordEnv, sessionId: string): Promise<Recorded | null> {
  // Only the provider's checkouts: a free order (checkout_session_id free_<id>) opens by its token alone.
  const payments = paymentsFor(env);
  if (!payments.isCheckoutId(sessionId)) return null;
  const db = getDb(env.DB);
  const order = await orderBySession(db, sessionId);
  if (!order) return null;
  if (order.status !== "open") return { order, transitioned: false };
  const session = await askProvider(payments, "reading a checkout session", `order ${order.id}`, () => payments.readCheckout(order.stripeAccountId, sessionId));
  if (!session.paid) return { order, transitioned: false };
  const after = async (changes: number): Promise<Recorded | null> => {
    const now = await orderBySession(db, sessionId);
    return now ? { order: now, transitioned: changes > 0 } : null;
  };

  const snap = JSON.parse(order.productJson) as OrderSnapshot;
  const billing = session.billing;
  const shipping = session.shipping;
  const intent = session.paymentId;
  const physical = snap.kind === "physical" || snap.bump?.kind === "physical";
  const digital = snap.kind !== "physical" || (!!snap.bump && snap.bump.kind !== "physical");
  const amount = session.totalCents ?? order.amountCents;
  const buyer = [
    (session.email ?? "").trim().toLowerCase(),
    amount,
    snap.feeCents,
    intent,
    billing?.state || null,
    physical ? shipping?.address?.state || null : null,
    physical && shipping ? JSON.stringify({ name: shipping.name, address: shipping.address }) : null,
  ];
  const set = "buyer_email = ?, amount_cents = ?, fee_cents = ?, payment_intent_id = ?, billing_state = ?, shipping_state = ?, shipping_json = ?";

  if (digital && billing?.country !== "US") {
    // The same key every time, so a second call (or the webhook) gets the provider's first answer, not a second refund.
    if (intent) {
      // stomp.to's fee goes back with it, but only when there is one (with Pro there's none). A payment the seller
      // already refunded by hand is as good as refunded here.
      const withFee = snap.feeCents > 0;
      await askProvider(payments, "refunding a sale outside the US", `order ${order.id}`, () =>
        payments.refundPayment(order.stripeAccountId, intent, {
          withFee,
          metadata: { order_id: order.id, reason: "outside_us" },
          idempotencyKey: `stomp-outside-us-${order.id}-${withFee ? "fee" : "nofee"}`,
        }),
      );
    }
    const refunded = await env.DB.prepare(`UPDATE orders SET status = 'refunded', ${set}, product_json = json_set(product_json, '$.refundedOutsideUs', json('true')) WHERE id = ? AND status = 'open'`)
      .bind(...buyer, order.id)
      .run();
    return after(refunded.meta.changes);
  }

  const files = await deliverable(db, order.blockId, snap);
  const state = physical ? (shipping?.address?.state ?? null) : (billing?.state ?? null);
  // Each statement runs only while the order is still open; the last one closes it. One transaction, so a second
  // call either finds it open (and none of this happened yet) or paid (and all of it did).
  const open = "EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'open')";
  const written = await env.DB.batch([
    ...files.map((f) =>
      env.DB.prepare(`INSERT OR IGNORE INTO order_files (order_id, file_id, file_key, name, size) SELECT ?, ?, ?, ?, ? WHERE ${open}`).bind(order.id, f.id, f.key, f.name, f.size, order.id),
    ),
    ...(snap.discount && order.pageId ? [env.DB.prepare(`UPDATE discount_codes SET uses = uses + 1 WHERE page_id = ? AND code = ? AND ${open}`).bind(order.pageId, snap.discount.code, order.id)] : []),
    ...(state
      ? [
          env.DB.prepare(`INSERT INTO state_totals (state, day, count, cents) SELECT ?, ?, 1, ? WHERE ${open} ON CONFLICT (state, day) DO UPDATE SET count = count + 1, cents = cents + excluded.cents`).bind(
            state,
            today(),
            amount,
            order.id,
          ),
        ]
      : []),
    env.DB.prepare(`UPDATE orders SET status = 'paid', ${set} WHERE id = ? AND status = 'open'`).bind(...buyer, order.id),
  ]);
  return after(written.at(-1)!.meta.changes);
}

/**
 * What analytics (Meta Pixel, Google Analytics) know a purchase by: the same on every reload, so a purchase counts
 * once, but a one-way hash of the order's token, so it can't be turned back into the order or its downloads.
 */
export async function purchaseRef(order: Pick<OrderRow, "token">): Promise<string> {
  return (await sha256Hex(`stomp-purchase:${order.token}`)).slice(0, 24);
}

/** An order's downloads, in the order they were added (links are /d/<token>/<fileId>), but a taken-down product's. */
export async function orderDownloads(db: Db, order: Pick<OrderRow, "id" | "productJson" | "bumpBlockId">): Promise<{ fileId: string; name: string; size: number }[]> {
  const rows = await db.select({ fileId: orderFiles.fileId, name: orderFiles.name, size: orderFiles.size, key: orderFiles.fileKey }).from(orderFiles).where(eq(orderFiles.orderId, order.id)).orderBy(asc(sql`rowid`));
  return rows.filter((r) => !takenDownFile(order, r.key)).map(({ key: _key, ...f }) => f);
}
