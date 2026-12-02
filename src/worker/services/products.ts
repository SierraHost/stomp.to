/**
 * Products: things a seller sells from their page (a download, a call or service, something shipped, or a tip).
 * A product is a block (`type: "product"` in blocks.data_json); its files live in the private FILES bucket and its
 * images are gallery images in MEDIA. Products show only while STORE_ENABLED is on; visitors see the ones that are
 * ready (productReady), and buy them through services/checkout.ts.
 *
 * Who can do what: the owner and admins add and remove products and change prices, files and selling details;
 * editors change a product's title, description, images, question and placement, and see no sales. The checks are
 * here and in pages.ts, which every caller (the editor API, the AI tools) goes through.
 *
 * Buyers keep what they paid for: a product that sold (as itself or as an order bump), or whose files an order holds,
 * is retired (hidden) instead of deleted, and a file is only deleted from FILES when no order holds it. A file taken off
 * a product while a buyer is on Stripe's page for it is kept too (data.removedFiles, like a previous version): that
 * buyer gets it when they pay (checkout.ts), and it goes from FILES once no checkout could still deliver it.
 *
 * A product's data is only ever written if it's still what was read (compare and swap on data_json), because its files
 * live outside it: an edit, an upload and a removal landing at once would otherwise undo each other. The loser is
 * applied again to the winner's result, once, and then refused with PRODUCT_CHANGED.
 */
import { and, count, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import type { BlockInput, BlockPatch, ProductKind } from "../../shared/schema";
import { type KeptFor, money } from "../../shared/selling";
import { extensionOf, FILE_TYPES, fileNeedsSeller, MAX_FILE_BYTES, MAX_FILES } from "../../shared/store";
import { type Db, getDb, newId } from "../db/client";
import { blocks, orderFiles, orders, pages, stripeAccounts } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { assertListingAllowed, assertTextAllowed } from "./guard";
import { canAdmin, type Role } from "./members";
import { getPageById, type PageView } from "./pages";
import { assertLinkAllowed } from "./safety";
import { NOT_CONNECTED, sellerStatus } from "./sellers";
import { CHECKOUT_HOLD_MS, SOLD_STATUSES, storeEnabled, storeOn, storeRead } from "./store";
import { CAPS, refundUsage, takePageUsage } from "./usage";

type BlockData = Record<string, unknown>;
export type Pwyw = { minCents: number; suggestedCents: number[] };
/** A file as stored in the block. `key` is the newest version; older versions stay for people who bought them. */
export type ProductFile = { id: string; key: string; name: string; size: number; type: string; previousKeys: string[] };
/** A file as the editor sees it: never its keys in the bucket. */
export type ProductFileView = { id: string; name: string; size: number; type: string };

/** Everything the editor needs about a product (the images come from pages.ts, like a gallery's). */
export type ProductFields = {
  kind: ProductKind;
  title: string;
  description: string;
  /** The product's link on the page: stomp.to/<handle>/p/<slug>. */
  slug: string;
  currency: "usd";
  /** null is free, or pay what you want. */
  priceCents: number | null;
  /** "$12.00", "Free", or "Pay what you want, from $5.00". */
  price: string;
  pwyw: Pwyw | null;
  /** Pay what you want: the suggested amounts, formatted. */
  suggested: string[];
  /** The price before a sale, shown struck through. */
  compareAtCents: number | null;
  compareAt: string | null;
  files: ProductFileView[];
  quantity: number | null;
  /** Paid orders and checkouts open right now (see productContext). null for editors, who don't see sales. */
  sold: number | null;
  soldOut: boolean;
  /** Another product offered at checkout; null when it's gone from the page. */
  bumpBlockId: string | null;
  question: string | null;
  /** Calls, services and tips: what the buyer reads after paying. */
  serviceNote: string | null;
  shippingCents: number | null;
  /** "Free shipping" or "$6.50" for physical products. */
  shipping: string | null;
  /** It can be bought once products show on the page (see productReady). Never while it's taken down. */
  ready: boolean;
  /** Taken down for breaking stomp.to's rules: it can't be changed or sold again (only removed); the seller can appeal. */
  takenDown: boolean;
};

export { FREE_FILE_BYTES, MAX_FILE_BYTES, MAX_FILES } from "../../shared/store";

const SELLING_OFF = "Selling isn't available yet.";
const OWNERS_ONLY = "Only the page's owner or an admin can change a product's price, files and selling details.";
const FILE_KINDS = "Upload a PDF, ZIP, EPUB, image, audio or video file.";
const PROGRAM = "That file is a program, and programs can't be sold on stomp.to.";
const BUMP = "The order bump has to be another product on your page (not a tip).";
const SLUG_TAKEN = "Another product on your page already uses that link.";
const NEEDS_SELLER_PAID = "Files on a paid product need a Stripe account that can take payments. Connect Stripe in Settings → Selling first.";
const NEEDS_SELLER_FILE = "ZIPs, videos and files over 25 MB need a Stripe account that can take payments, even on a free product. Connect Stripe in Settings → Selling first.";
/** A free order skips Stripe, and so the address it ships to: physical products always cost something. */
export const PHYSICAL_NEEDS_PRICE = "Physical products need a price. Stripe collects the shipping address when the buyer pays.";

/** Two changes to one product at the same moment: the second is applied again to the first's result, once. */
export const PRODUCT_CHANGED = "This product just changed. Try again.";

const invalid = (message: string) => new ServiceError("invalid_input", message);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const cents = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : null);
/** Money as the editor shows it ("$12.00"). */
export const formatCents = money;

export const isRetired = (data: BlockData) => data.retired === true;
/** Taken down for breaking stomp.to's rules (services/takedowns.ts): off the page, not buyable, its downloads stopped. */
export const isTakenDown = (data: BlockData) => data.takenDown === true;
/** What its buyers' links and purchases say once it's taken down. */
export const TAKEN_DOWN = "This product was taken down for breaking stomp.to's rules.";
/** What its seller hears when they try to change it: it stays as it was, for the appeal. */
export const TAKEN_DOWN_LOCKED = "This product was taken down for breaking stomp.to's rules, so it can't be changed. Reply to our email about it to appeal, or remove it.";
/** Products show in the editor while the store is on, until they're retired. */
export const productShown = (data: BlockData) => storeOn() && !isRetired(data);

// --- Reading ---------------------------------------------------------------------------------------

const readPwyw = (v: unknown): Pwyw | null => {
  const p = v as Partial<Pwyw> | null;
  const min = cents(p?.minCents);
  if (min === null) return null;
  return { minCents: min, suggestedCents: Array.isArray(p?.suggestedCents) ? p.suggestedCents.filter((c): c is number => cents(c) !== null) : [] };
};

/**
 * A product's files (`files`), or the ones taken off it while a checkout for it was open (`removedFiles`: on no one's
 * product any more, but kept in FILES for that buyer).
 */
export function readFiles(data: BlockData, field: "files" | "removedFiles" = "files"): ProductFile[] {
  const list = data[field];
  if (!Array.isArray(list)) return [];
  return (list as Partial<ProductFile>[])
    .filter((f) => f && typeof f.id === "string" && typeof f.key === "string" && f.key.startsWith("products/"))
    .map((f) => ({ id: f.id!, key: f.key!, name: str(f.name), size: typeof f.size === "number" ? f.size : 0, type: str(f.type), previousKeys: Array.isArray(f.previousKeys) ? f.previousKeys.filter((k): k is string => typeof k === "string") : [] }));
}

const KINDS = new Set<string>(["download", "service", "physical", "tip"]);
/** The product's selling details, from its stored data. */
export function readProduct(data: BlockData) {
  return {
    kind: (KINDS.has(str(data.kind)) ? str(data.kind) : "download") as ProductKind,
    title: str(data.title),
    description: str(data.description),
    slug: str(data.slug),
    priceCents: cents(data.priceCents),
    pwyw: readPwyw(data.pwyw),
    compareAtCents: cents(data.compareAtCents),
    quantity: cents(data.quantity),
    bumpBlockId: str(data.bumpBlockId) || null,
    question: str(data.question) || null,
    serviceNote: str(data.serviceNote) || null,
    shippingCents: cents(data.shippingCents),
    files: readFiles(data),
  };
}
type Product = ReturnType<typeof readProduct>;

const isPaid = (p: { priceCents: number | null; pwyw?: Pwyw | null }) => p.priceCents !== null || !!p.pwyw;

/**
 * Whether a product can be bought: the store is on; a download has a file; a call or service has its note for
 * buyers; and anything paid (or with ZIPs, videos or files over 25 MB) has a Stripe account that can take payments.
 */
export function productReady(
  p: { kind: ProductKind; priceCents: number | null; pwyw?: Pwyw | null; files: { size: number; type: string }[]; serviceNote?: string | null },
  ctx: { storeOn: boolean; canSell: boolean },
): boolean {
  if (!ctx.storeOn) return false;
  if (p.kind === "download" && p.files.length === 0) return false;
  if (p.kind === "service" && !p.serviceNote?.trim()) return false;
  if ((isPaid(p) || p.files.some(fileNeedsSeller)) && !ctx.canSell) return false;
  return true;
}

/**
 * What the page's products need from the store's tables: can the page sell, and how many sold. Empty before 0008.
 * Sold counts sold orders (SOLD_STATUSES: paid, disputed, lost) and checkouts still open on Stripe's page (they hold
 * the product for CHECKOUT_HOLD_MS, so the last one isn't sold twice); an open checkout older than that counts for nothing.
 */
export type ProductContext = { canSell: boolean; sold: Map<string, number>; products: Map<string, ProductKind> };

export async function productContext(db: Db, pageId: string, rows: { id: string; type: string; dataJson: string }[], now = Date.now()): Promise<ProductContext> {
  const products = new Map<string, ProductKind>();
  for (const r of rows) if (r.type === "product") products.set(r.id, readProduct(JSON.parse(r.dataJson) as BlockData).kind);
  if (!products.size) return { canSell: false, sold: new Map(), products };
  const sales = and(eq(orders.pageId, pageId), or(inArray(orders.status, [...SOLD_STATUSES]), and(eq(orders.status, "open"), gt(orders.createdAt, now - CHECKOUT_HOLD_MS))));
  const [canSell, asItself, asBump] = await Promise.all([
    storeRead(async () => (await db.select({ canSell: stripeAccounts.canSell }).from(stripeAccounts).where(eq(stripeAccounts.pageId, pageId)).get())?.canSell ?? false, false),
    // Sold as itself, and as another product's order bump.
    storeRead(() => db.select({ blockId: orders.blockId, n: count() }).from(orders).where(sales).groupBy(orders.blockId), []),
    storeRead(() => db.select({ blockId: orders.bumpBlockId, n: count() }).from(orders).where(and(sales, isNotNull(orders.bumpBlockId))).groupBy(orders.bumpBlockId), []),
  ]);
  const sold = new Map<string, number>();
  for (const r of [...asItself, ...asBump]) if (r.blockId) sold.set(r.blockId, (sold.get(r.blockId) ?? 0) + r.n);
  return { canSell, sold, products };
}

/** The editor's view of a product. `ctx.products` lists the page's products shown in the editor (for the order bump). */
export function productFields(id: string, data: BlockData, ctx: ProductContext): ProductFields {
  const p = readProduct(data);
  const sold = ctx.sold.get(id) ?? 0;
  const bump = p.bumpBlockId && p.bumpBlockId !== id && ctx.products.has(p.bumpBlockId) && ctx.products.get(p.bumpBlockId) !== "tip" ? p.bumpBlockId : null;
  return {
    kind: p.kind,
    title: p.title,
    description: p.description,
    slug: p.slug,
    currency: "usd",
    priceCents: p.priceCents,
    price: p.priceCents !== null ? formatCents(p.priceCents) : p.pwyw ? `Pay what you want, from ${formatCents(p.pwyw.minCents)}` : "Free",
    pwyw: p.pwyw,
    suggested: (p.pwyw?.suggestedCents ?? []).map(formatCents),
    compareAtCents: p.compareAtCents,
    compareAt: p.compareAtCents !== null ? formatCents(p.compareAtCents) : null,
    files: p.files.map((f) => ({ id: f.id, name: f.name, size: f.size, type: f.type })),
    quantity: p.quantity,
    sold,
    soldOut: p.quantity !== null && sold >= p.quantity,
    bumpBlockId: bump,
    question: p.question,
    serviceNote: p.serviceNote,
    shippingCents: p.kind === "physical" ? p.shippingCents : null,
    shipping: p.kind === "physical" && p.shippingCents !== null ? (p.shippingCents === 0 ? "Free shipping" : formatCents(p.shippingCents)) : null,
    ready: !isTakenDown(data) && productReady(p, { storeOn: storeOn(), canSell: ctx.canSell }),
    takenDown: isTakenDown(data),
  };
}

/** Editors see no sales: takes the sold counts out of a page (or `{ page }`) before it's sent to one. */
export function withoutSales<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const v = value as Record<string, unknown>;
  if (Array.isArray(v.blocks)) return { ...v, blocks: v.blocks.map((b) => (b && (b as { type?: unknown }).type === "product" ? { ...b, sold: null } : b)) } as T;
  if (v.page && typeof v.page === "object") return { ...v, page: withoutSales(v.page) } as T;
  return value;
}

// --- Rules -----------------------------------------------------------------------------------------

/** The rules every product follows, checked on the whole product after any change. */
function checkProduct(p: Omit<Product, "title" | "description" | "slug" | "bumpBlockId" | "question">) {
  if (p.priceCents !== null && p.pwyw) throw invalid("Pick a price or pay what you want, not both.");
  if (p.kind === "tip") {
    if (!p.pwyw) throw invalid("A tip jar is pay what you want: set the smallest amount.");
    if (p.quantity !== null) throw invalid("Tips don't have a quantity.");
    if (p.compareAtCents !== null) throw invalid("Tips don't have a sale price.");
    if (p.files.length) throw invalid("Tips don't have files. Remove the files first.");
  }
  if (p.pwyw) {
    if (p.pwyw.suggestedCents.some((c) => c < p.pwyw!.minCents)) throw invalid("Suggested amounts can't be below the smallest amount.");
    if (p.compareAtCents !== null) throw invalid("Pay what you want can't have a sale price.");
  }
  if (p.compareAtCents !== null && p.priceCents !== null && p.compareAtCents <= p.priceCents) throw invalid("The price before the sale has to be more than the price.");
  if (p.kind === "physical" && p.shippingCents === null) throw invalid("Add a shipping price (0 for free shipping).");
  if (p.kind !== "physical" && p.shippingCents !== null) throw invalid("Only physical products have shipping.");
  if (p.kind === "physical" && !((p.priceCents ?? 0) > 0 || p.pwyw)) throw invalid(PHYSICAL_NEEDS_PRICE);
  if (p.serviceNote && p.kind !== "service" && p.kind !== "tip") throw invalid("Only calls, services and tips have a note for buyers.");
}

/** Links in a note for buyers (https://…, http://… or www.…) are checked like any link on a page. */
export async function checkNoteLinks(note: string | null) {
  for (const m of (note ?? "").matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi)) {
    const raw = m[0].replace(/[.,;:!?]+$/, "");
    await assertLinkAllowed(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  }
}

/** The page's other products: their slugs (retired ones too, since old orders link to them) and live ids and kinds. */
async function pageProducts(db: Db, pageId: string, exceptId?: string) {
  const rows = await db.select({ id: blocks.id, dataJson: blocks.dataJson }).from(blocks).where(and(eq(blocks.pageId, pageId), eq(blocks.type, "product")));
  const others = rows.filter((r) => r.id !== exceptId).map((r) => ({ id: r.id, data: JSON.parse(r.dataJson) as BlockData }));
  return { slugs: new Set(others.map((o) => str(o.data.slug))), live: new Map(others.filter((o) => !isRetired(o.data)).map((o) => [o.id, readProduct(o.data).kind])) };
}

function checkBump(bumpBlockId: string | null, live: Map<string, ProductKind>) {
  if (bumpBlockId && (!live.has(bumpBlockId) || live.get(bumpBlockId) === "tip")) throw invalid(BUMP);
}

/** A link made from the title: lowercase letters, numbers and dashes, at most 60 characters. */
export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return s || "product";
}

function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const s = `${base.slice(0, 60 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(s)) return s;
  }
}

const listingWords = (p: { title: string; description: string; question: string | null; serviceNote: string | null }) => [p.title, p.description, p.question ?? undefined, p.serviceNote ?? undefined];

/**
 * A new product's data. Only while selling is on, and only for the owner and admins; the listing's words go
 * through the PG-13 and prohibited-category checks, and links in the note for buyers through the link check.
 */
export async function newProductData(db: Db, pageId: string, input: Extract<BlockInput, { type: "product" }>, role: Role | undefined): Promise<BlockData> {
  if (!storeOn()) throw invalid(SELLING_OFF);
  if (!role || !canAdmin(role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can add products.");
  const p: Product = {
    kind: input.kind,
    title: input.title,
    description: input.description,
    slug: "",
    priceCents: input.priceCents ?? null,
    pwyw: input.pwyw ?? null,
    compareAtCents: input.compareAtCents ?? null,
    quantity: input.quantity ?? null,
    bumpBlockId: input.bumpBlockId ?? null,
    question: input.question || null,
    serviceNote: input.serviceNote || null,
    shippingCents: input.shippingCents ?? null,
    files: [],
  };
  checkProduct(p);
  const { slugs, live } = await pageProducts(db, pageId);
  checkBump(p.bumpBlockId, live);
  if (input.slug && slugs.has(input.slug)) throw invalid(SLUG_TAKEN);
  p.slug = input.slug ?? uniqueSlug(slugify(p.title), slugs);
  await assertListingAllowed(pageId, ...listingWords(p));
  await checkNoteLinks(p.serviceNote);
  return toData(p, {
    ...(input.startsAt && { startsAt: input.startsAt }),
    ...(input.endsAt && { endsAt: input.endsAt }),
    ...(input.spotlight && { spotlight: true }),
  });
}

/** Stored data: optional fields are left out rather than stored empty. */
function toData(p: Product, rest: BlockData): BlockData {
  return {
    kind: p.kind,
    title: p.title,
    description: p.description,
    slug: p.slug,
    ...(p.priceCents !== null && { priceCents: p.priceCents }),
    ...(p.pwyw && { pwyw: p.pwyw }),
    ...(p.compareAtCents !== null && { compareAtCents: p.compareAtCents }),
    ...(p.quantity !== null && { quantity: p.quantity }),
    ...(p.bumpBlockId && { bumpBlockId: p.bumpBlockId }),
    ...(p.question && { question: p.question }),
    ...(p.serviceNote && { serviceNote: p.serviceNote }),
    ...(p.shippingCents !== null && { shippingCents: p.shippingCents }),
    ...rest,
  };
}

/** Patch fields that are for the owner and admins; editors change only the words, images and placement. */
const SELLING_FIELDS = ["kind", "priceCents", "pwyw", "compareAtCents", "quantity", "bumpBlockId", "shippingCents", "slug", "serviceNote"] as const;
/** Patch fields only products take. */
export const PRODUCT_FIELDS = [...SELLING_FIELDS, "description", "question"] as const;
export const touchesProduct = (patch: BlockPatch) => PRODUCT_FIELDS.some((k) => patch[k] !== undefined);

/**
 * Applies a patch's product fields to a product's data (in place). Editors (and callers that don't say who they are)
 * may change only the title, description, question, images and placement; anything else is refused before anything
 * changes. The whole product is checked again, and its words only when they change.
 */
export async function applyProductPatch(db: Db, pageId: string, blockId: string, data: BlockData, patch: BlockPatch, role: Role | undefined, checked = new Set<string>()) {
  if (isTakenDown(data)) throw invalid(TAKEN_DOWN_LOCKED);
  if (!(role && canAdmin(role)) && SELLING_FIELDS.some((k) => patch[k] !== undefined)) throw new ServiceError("unauthorized", OWNERS_ONLY);
  const p = readProduct(data);
  if (patch.title !== undefined) p.title = patch.title;
  if (patch.description !== undefined) p.description = patch.description;
  if (patch.question !== undefined) p.question = patch.question || null;
  if (patch.kind !== undefined) p.kind = patch.kind;
  // A price and pay what you want replace each other; a price of null makes it free.
  if (patch.priceCents !== undefined) {
    p.priceCents = patch.priceCents;
    if (patch.pwyw === undefined) p.pwyw = null;
  }
  if (patch.pwyw !== undefined) {
    p.pwyw = patch.pwyw;
    if (patch.priceCents === undefined && patch.pwyw) p.priceCents = null;
  }
  if (patch.compareAtCents !== undefined) p.compareAtCents = patch.compareAtCents;
  if (patch.quantity !== undefined) p.quantity = patch.quantity;
  if (patch.bumpBlockId !== undefined) p.bumpBlockId = patch.bumpBlockId;
  if (patch.shippingCents !== undefined) p.shippingCents = patch.shippingCents;
  if (patch.serviceNote !== undefined) p.serviceNote = patch.serviceNote || null;
  checkProduct(p);
  if (patch.bumpBlockId || patch.slug !== undefined) {
    const { slugs, live } = await pageProducts(db, pageId, blockId);
    if (patch.bumpBlockId) checkBump(patch.bumpBlockId, live);
    if (patch.slug !== undefined && slugs.has(patch.slug)) throw invalid(SLUG_TAKEN);
  }
  if (patch.slug !== undefined) p.slug = patch.slug;
  if (patch.title !== undefined || patch.description !== undefined || patch.question !== undefined || patch.serviceNote !== undefined) {
    // When an edit is applied again after a clash (pages.ts), the same words aren't sent to the AI twice.
    const words = listingWords(p);
    const said = JSON.stringify(words);
    if (!checked.has(said)) {
      await assertListingAllowed(pageId, ...words);
      checked.add(said);
    }
  }
  if (patch.serviceNote !== undefined) await checkNoteLinks(p.serviceNote);
  // Everything a patch doesn't set is kept as it was.
  const kept = Object.fromEntries(["images", "files", "removedFiles", "startsAt", "endsAt", "spotlight", "retired", "takenDown"].filter((k) => data[k] !== undefined).map((k) => [k, data[k]]));
  const next = toData(p, kept);
  for (const k of Object.keys(data)) delete data[k];
  Object.assign(data, next);
}

// --- Orders and files ------------------------------------------------------------------------------

/** Why a removed product is kept (retired) instead of deleted: someone bought it, or only an unpaid checkout points at it. */
export type { KeptFor };

/**
 * Who a product is kept for when it's removed: "buyers" when an order for it (or with it as the bump) got past
 * checkout (paid, refunded, disputed or lost) or an order holds any version of one of its files; "checkout" when its
 * only orders are checkouts nobody paid (Stripe's page still open, or the payment failed); null when nobody ever
 * ordered it, so it can be deleted. Before migration 0008 nobody has.
 */
export async function keptFor(db: Db, blockId: string, files: ProductFile[]): Promise<KeptFor | null> {
  const statuses = await storeRead(
    async () => (await db.selectDistinct({ status: orders.status }).from(orders).where(or(eq(orders.blockId, blockId), eq(orders.bumpBlockId, blockId)))).map((r) => r.status),
    [] as string[],
  );
  if (statuses.some((s) => s !== "open" && s !== "failed")) return "buyers";
  if ((await heldKeys(db, files.flatMap((f) => [f.key, ...f.previousKeys]))).size > 0) return "buyers";
  return statuses.length ? "checkout" : null;
}

/**
 * True while a buyer may be paying for the product on Stripe's page (an open checkout for it, or with it as the order
 * bump, inside CHECKOUT_HOLD_MS): they get the files the product had when they started. Before migration 0008, false.
 */
export async function checkoutOpen(db: Db, blockId: string, now = Date.now()): Promise<boolean> {
  const open = and(or(eq(orders.blockId, blockId), eq(orders.bumpBlockId, blockId)), eq(orders.status, "open"), gt(orders.createdAt, now - CHECKOUT_HOLD_MS));
  return storeRead(async () => !!(await db.select({ id: orders.id }).from(orders).where(open).limit(1).get()), false);
}

/** Every version of a product's files in FILES: its files, and the ones kept after being taken off it. */
export const allFiles = (data: BlockData) => [...readFiles(data), ...readFiles(data, "removedFiles")];

/** The keys some order still holds (its buyer keeps them). Before migration 0008 none are. */
async function heldKeys(db: Db, keys: string[]): Promise<Set<string>> {
  const held = new Set<string>();
  // D1 takes at most 100 bound values per statement.
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    for (const r of await storeRead(() => db.selectDistinct({ key: orderFiles.fileKey }).from(orderFiles).where(inArray(orderFiles.fileKey, chunk)), [])) held.add(r.key);
  }
  return held;
}

/** Deletes files' versions from FILES, except the ones an order holds. */
export async function deleteUnheldFiles(db: Db, filesBucket: R2Bucket, files: ProductFile[]) {
  const keys = files.flatMap((f) => [f.key, ...f.previousKeys]);
  if (!keys.length) return;
  const held = await heldKeys(db, keys);
  const gone = keys.filter((k) => !held.has(k));
  if (gone.length) await filesBucket.delete(gone);
}

/** The file's name as buyers see it: no folders or control characters, at most 200 characters. */
export function fileDisplayName(raw: string): string {
  const name = (raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name.length <= 200) return name;
  const ext = extensionOf(name);
  return `${name.slice(0, 199 - ext.length)}.${ext}`;
}

/** The name part of a file's key: letters, digits and dashes, then the extension. */
function keyName(name: string): string {
  const ext = extensionOf(name);
  const base = (ext ? name.slice(0, -(ext.length + 1)) : name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `${base || "file"}.${ext}`;
}

const startsWith = (head: Uint8Array, ...bytes: number[]) => bytes.every((b, i) => head[i] === b);
/** Windows (MZ), Linux (ELF) and Mac (Mach-O, universal) programs, and scripts ("#!"), by their first bytes. */
export function looksLikeProgram(head: Uint8Array): boolean {
  return (
    startsWith(head, 0x4d, 0x5a) ||
    startsWith(head, 0x7f, 0x45, 0x4c, 0x46) ||
    startsWith(head, 0x23, 0x21) ||
    [
      [0xfe, 0xed, 0xfa, 0xce],
      [0xfe, 0xed, 0xfa, 0xcf],
      [0xce, 0xfa, 0xed, 0xfe],
      [0xcf, 0xfa, 0xed, 0xfe],
      [0xca, 0xfe, 0xba, 0xbe],
      [0xbe, 0xba, 0xfe, 0xca],
    ].some((magic) => startsWith(head, ...magic))
  );
}

/** Reads until there are at least `n` bytes (or the body ends); returns what was read. */
async function readHead(reader: ReadableStreamDefaultReader<Uint8Array>, n: number): Promise<Uint8Array> {
  let head = new Uint8Array(0);
  while (head.byteLength < n) {
    const { done, value } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(head.byteLength + value.byteLength);
    joined.set(head);
    joined.set(value, head.byteLength);
    head = joined;
  }
  return head;
}

/**
 * Streams an upload into FILES without holding it in memory. Its first bytes are checked for programs before
 * anything is stored, and the bucket only keeps the file if exactly `size` bytes arrive.
 */
async function streamFile(bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, size: number, contentType: string): Promise<"stored" | "program" | "broken"> {
  const reader = body.getReader();
  try {
    const head = await readHead(reader, 4);
    if (looksLikeProgram(head)) {
      await reader.cancel().catch(() => undefined);
      return "program";
    }
    const { readable, writable } = new FixedLengthStream(size);
    const writer = writable.getWriter();
    // FixedLengthStream refuses more or fewer bytes than `size`, which fails the put.
    const pump = async () => {
      try {
        if (head.byteLength) await writer.write(head);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writer.write(value);
        }
        await writer.close();
      } catch (e) {
        await writer.abort(e).catch(() => undefined);
        throw e;
      }
    };
    const [stored, pumped] = await Promise.allSettled([bucket.put(key, readable, { httpMetadata: { contentType } }), pump()]);
    if (stored.status === "fulfilled" && pumped.status === "fulfilled") return "stored";
    console.warn("Product upload didn't finish", key, String(stored.status === "rejected" ? stored.reason : (pumped as PromiseRejectedResult).reason));
  } catch (e) {
    console.warn("Product upload didn't finish", key, String(e));
  }
  await reader.cancel().catch(() => undefined);
  await bucket.delete(key).catch(() => undefined);
  return "broken";
}

type FileCaller = { pageId: string; role: Role | undefined; blockId: string };

/** The product to change files on: selling is on, the caller is the owner or an admin, and it isn't a tip. */
async function productForFiles(env: Pick<Env, "STORE_ENABLED">, db: Db, c: FileCaller) {
  if (!storeEnabled(env)) throw new ServiceError("not_found", "Not found.");
  if (!c.role || !canAdmin(c.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can change a product's files.");
  const row = await db.query.blocks.findFirst({ where: and(eq(blocks.id, c.blockId), eq(blocks.pageId, c.pageId)) });
  const data = row ? (JSON.parse(row.dataJson) as BlockData) : null;
  if (!row || !data || (row.type === "product" && isRetired(data))) throw new ServiceError("not_found", "That block doesn't exist on your page.");
  if (row.type !== "product") throw invalid("Only products have files.");
  if (isTakenDown(data)) throw invalid(TAKEN_DOWN_LOCKED);
  return { data, seen: row.dataJson };
}

/** Writes a product's data only if it's still what was read (`seen`); false when someone changed it meanwhile. */
async function writeIfUnchanged(db: Db, c: FileCaller, seen: string, data: BlockData): Promise<boolean> {
  const [written] = await db.batch([db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(and(eq(blocks.id, c.blockId), eq(blocks.dataJson, seen))), touch(db, c.pageId)]);
  return written.meta.changes > 0;
}

const touch = (db: Db, pageId: string) => db.update(pages).set({ updatedAt: Date.now() }).where(eq(pages.id, pageId));

/**
 * Adds a file to a product, or (with `replace`, a file's id) a new version of one: new buyers get the new version,
 * and people who bought the old one keep it. The body is streamed straight into the private FILES bucket at
 * products/<pageId>/<blockId>/<random>-<name>. 50 uploads a page a day.
 */
export async function addProductFile(
  env: Env,
  u: FileCaller & { name: string; type: string; size: number; body: ReadableStream<Uint8Array> | null; replace?: string },
): Promise<PageView> {
  const db = getDb(env.DB);
  let { data, seen } = await productForFiles(env, db, u);
  const p = readProduct(data);
  if (p.kind === "tip") throw invalid("Tips don't have files.");
  const name = fileDisplayName(u.name);
  if (!name) throw invalid("The file needs a name.");
  const kind = FILE_TYPES[extensionOf(name)];
  const declared = u.type.split(";")[0]!.trim().toLowerCase();
  if (!kind || !kind.types.includes(declared)) throw invalid(FILE_KINDS);
  const type = kind.types[0]!;
  if (!Number.isInteger(u.size) || u.size <= 0 || !u.body) throw invalid("The file is empty.");
  if (u.size > MAX_FILE_BYTES) throw new ServiceError("too_large", "Files can be at most 100 MB.");
  const paid = isPaid(p);
  if (paid || fileNeedsSeller({ size: u.size, type })) {
    const { canSell } = await storeRead(() => sellerStatus(env, u.pageId), NOT_CONNECTED);
    if (!canSell) throw invalid(paid ? NEEDS_SELLER_PAID : NEEDS_SELLER_FILE);
  }
  const fits = (files: ProductFile[]) => {
    if (u.replace !== undefined && !files.some((f) => f.id === u.replace)) throw new ServiceError("not_found", "That file isn't on this product.");
    if (u.replace === undefined && files.length >= MAX_FILES) throw new ServiceError("limit_reached", `A product holds up to ${MAX_FILES} files.`);
  };
  fits(p.files);
  await assertTextAllowed(u.pageId, name);

  const taken = await takePageUsage(db, "product-files", u.pageId, CAPS.productUploadsPerPage, CAPS.productUploadsPerUser);
  if ("full" in taken)
    throw new ServiceError(
      "rate_limited",
      taken.full === "page" ? `That's ${CAPS.productUploadsPerPage} uploads today. Try again tomorrow.` : `That's ${CAPS.productUploadsPerUser} uploads today across the owner's pages. Try again tomorrow.`,
    );
  const giveBack = () => Promise.all(taken.keys.map((k) => refundUsage(db, k)));
  const key = `products/${u.pageId}/${u.blockId}/${newId()}-${keyName(name)}`;
  const stored = await streamFile(env.FILES, key, u.body, u.size, type);
  if (stored !== "stored") {
    await giveBack();
    throw invalid(stored === "program" ? PROGRAM : "The upload didn't arrive whole. Try again.");
  }
  const id = newId();
  try {
    // The file goes on the product as it was read, unless it changed while the file arrived (an edit, another
    // upload, a removal): then on what's there now, once more, and never on a tip.
    for (let attempt = 1; ; attempt++) {
      const files = readFiles(data);
      if (readProduct(data).kind === "tip") throw invalid("Tips don't have files.");
      fits(files);
      data.files =
        u.replace === undefined
          ? [...files, { id, key, name, size: u.size, type, previousKeys: [] }]
          : files.map((f) => (f.id === u.replace ? { ...f, key, name, size: u.size, type, previousKeys: [...f.previousKeys, f.key] } : f));
      if (await writeIfUnchanged(db, u, seen, data)) return getPageById(db, u.pageId);
      if (attempt === 2) throw new ServiceError("conflict", PRODUCT_CHANGED);
      ({ data, seen } = await productForFiles(env, db, u));
    }
  } catch (e) {
    // It didn't land: nothing of it is kept, and the day's upload is given back.
    await env.FILES.delete(key);
    await giveBack();
    throw e;
  }
}

/**
 * Takes a file off a product. Its versions are deleted from FILES unless someone's order holds them, or a buyer is on
 * Stripe's page for the product right now: then it's kept in removedFiles for them, and deleted (if no order holds it)
 * with the next file the seller removes once no checkout is open, or with the product. Left over: a file removed in the
 * second between a buyer's tap and their order landing, with no other checkout open, is gone before they pay.
 */
export async function removeProductFile(env: Env, u: FileCaller & { fileId: string }): Promise<PageView> {
  const db = getDb(env.DB);
  let { data, seen } = await productForFiles(env, db, u);
  let gone: ProductFile[] = [];
  // Only if the product didn't change since it was read; otherwise from what's there now, once more. The bucket is
  // emptied only after the file is off the product, so an edit landing meanwhile can't bring it back.
  for (let attempt = 1; ; attempt++) {
    const files = readFiles(data);
    const file = files.find((f) => f.id === u.fileId);
    if (!file) {
      if (attempt === 1) throw new ServiceError("not_found", "That file isn't on this product.");
      return getPageById(db, u.pageId); // Removed meanwhile by someone else.
    }
    const kept = readFiles(data, "removedFiles");
    data.files = files.filter((f) => f.id !== u.fileId);
    if (await checkoutOpen(db, u.blockId)) {
      data.removedFiles = [...kept, file];
      gone = [];
    } else {
      // Nobody is checking out: this file goes, with any kept for a checkout that's over now (paid ones' orders hold theirs).
      delete data.removedFiles;
      gone = [file, ...kept];
    }
    if (await writeIfUnchanged(db, u, seen, data)) break;
    if (attempt === 2) throw new ServiceError("conflict", PRODUCT_CHANGED);
    ({ data, seen } = await productForFiles(env, db, u));
  }
  await deleteUnheldFiles(db, env.FILES, gone);
  return getPageById(db, u.pageId);
}
