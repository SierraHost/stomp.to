import { and, asc, eq } from "drizzle-orm";
import { type Db, getDb } from "../db/client";
import { blocks } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { assertTextAllowed } from "./guard";
import { fetchImage, mediaUrl, storeImage } from "./media";
import { assertLinkAllowed } from "./safety";
import { takeUsage } from "./usage";

/**
 * Shopify products on a page. Every Shopify store publishes its catalog at /products.json and its name and
 * currency at /meta.json, so a seller only pastes their store's address. Checkout stays on their store.
 */

export type ShopProduct = {
  handle: string;
  title: string;
  /** Cents, of the cheapest variant that's in stock (or of any variant when none is). */
  price: number;
  /** Cents, only when it's higher than the price (a real sale). */
  compareAt: number | null;
  available: boolean;
  image: string | null;
  publishedAt: number;
};
export type Store = { origin: string; name: string; currency: string; products: ShopProduct[] };

const TIMEOUT_MS = 8000;
/** products.json carries each product's full description, so 250 products can run to several megabytes. */
const MAX_BYTES = 12 * 1024 * 1024;
/** Shopify's most per request. One list covers most small stores' whole catalog. */
const LIST_LIMIT = 250;
const USER_AGENT = "Mozilla/5.0 (compatible; stomp.to shop reader; +https://stomp.to)";
export const NOT_SHARED = "This store doesn't share its products. Check the address, or link to the store instead.";

type Fetcher = typeof fetch;
let shopFetcher: Fetcher | undefined;
/** Tests swap the network out. */
export function setShopFetcher(f: Fetcher | undefined) {
  shopFetcher = f;
}

/** "Kith.com/collections/x" → "https://kith.com". */
export function storeOrigin(raw: string): string {
  const typed = raw.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (!url.hostname.includes(".") || /\s/.test(typed)) throw new Error("no host");
    return `https://${url.hostname.toLowerCase()}`;
  } catch {
    throw new ServiceError("invalid_input", "Paste your store's address, like mystore.com.");
  }
}

/** status 0 means the store didn't answer, or answered with something that isn't JSON. */
type Read = { status: number; json: unknown };
const BUSY = "That store is busy right now. Try again in a minute.";

async function readJson(url: string): Promise<Read> {
  let res: Response;
  try {
    res = await (shopFetcher ?? fetch)(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return { status: 0, json: null };
  }
  if (!res.ok || !res.body) return { status: res.status, json: null };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return { status: 0, json: null };
    }
    chunks.push(value);
  }
  try {
    return { status: res.status, json: JSON.parse(new TextDecoder().decode(concat(chunks, size))) };
  } catch {
    return { status: 0, json: null };
  }
}

/** Shopify limits how fast its product lists can be read; a 429 is "try later", not "no such thing". */
const isBusy = (r: Read) => r.status === 429;

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const cents = (v: unknown) => {
  const n = typeof v === "string" || typeof v === "number" ? Math.round(Number(v) * 100) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

type RawProduct = { title?: unknown; handle?: unknown; published_at?: unknown; images?: { src?: unknown }[]; variants?: { price?: unknown; compare_at_price?: unknown; available?: unknown }[] };

/** One product from Shopify's JSON, or null when it's missing what a card needs. */
export function toShopProduct(p: RawProduct): ShopProduct | null {
  if (typeof p.handle !== "string" || !p.handle || typeof p.title !== "string") return null;
  const variants = (Array.isArray(p.variants) ? p.variants : []).map((v) => ({ price: cents(v.price), compareAt: cents(v.compare_at_price), available: v.available !== false })).filter((v) => v.price !== null);
  if (!variants.length) return null;
  const inStock = variants.filter((v) => v.available);
  const cheapest = (inStock.length ? inStock : variants).reduce((a, b) => (b.price! < a.price! ? b : a));
  const image = Array.isArray(p.images) && typeof p.images[0]?.src === "string" && p.images[0].src.startsWith("https://") ? p.images[0].src : null;
  return {
    handle: p.handle,
    title: p.title.trim(),
    price: cheapest.price!,
    compareAt: cheapest.compareAt !== null && cheapest.compareAt > cheapest.price! ? cheapest.compareAt : null,
    available: inStock.length > 0,
    image,
    publishedAt: typeof p.published_at === "string" ? Date.parse(p.published_at) || 0 : 0,
  };
}

/** The store's name, currency and newest products (up to `limit`). Its name and currency are required: a
 * store saved without them would show the wrong currency forever. */
export async function readStore(url: string, limit = LIST_LIMIT): Promise<Store> {
  const origin = storeOrigin(url);
  await assertLinkAllowed(origin);
  const [list, meta] = await Promise.all([readJson(`${origin}/products.json?limit=${limit}`), readJson(`${origin}/meta.json`)]);
  if (isBusy(list)) throw new ServiceError("rate_limited", BUSY);
  const raw = list.json && typeof list.json === "object" && Array.isArray((list.json as { products?: unknown }).products) ? (list.json as { products: RawProduct[] }).products : null;
  if (!raw) throw new ServiceError("invalid_input", NOT_SHARED);
  if (meta.status !== 200 || !meta.json || typeof meta.json !== "object") throw new ServiceError("rate_limited", BUSY);
  const m = meta.json as { name?: unknown; currency?: unknown };
  const products = raw.map(toShopProduct).filter((p): p is ShopProduct => p !== null).sort((a, b) => b.publishedAt - a.publishedAt);
  return {
    origin,
    name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : hostOf(origin),
    currency: typeof m.currency === "string" && /^[A-Z]{3}$/.test(m.currency) ? m.currency : "USD",
    products,
  };
}

const hostOf = (origin: string) => new URL(origin).hostname.replace(/^www\./, "");

type AjaxProduct = { title?: unknown; handle?: unknown; published_at?: unknown; images?: unknown[]; variants?: { price?: unknown; compare_at_price?: unknown; available?: unknown }[] };

/**
 * One product from Shopify's /products/<handle>.js answer. Unlike the .json one it says which variants are in
 * stock; its prices are already in cents and its image links start with "//".
 */
function fromAjax(p: AjaxProduct): ShopProduct | null {
  const image = Array.isArray(p.images) && typeof p.images[0] === "string" ? (p.images[0].startsWith("//") ? `https:${p.images[0]}` : p.images[0]) : null;
  return toShopProduct({
    title: p.title,
    handle: p.handle,
    published_at: p.published_at,
    images: image ? [{ src: image }] : [],
    variants: (Array.isArray(p.variants) ? p.variants : []).map((v) => ({
      price: typeof v.price === "number" ? v.price / 100 : null,
      compare_at_price: typeof v.compare_at_price === "number" ? v.compare_at_price / 100 : null,
      available: v.available,
    })),
  });
}

/**
 * Picked products the store's list didn't include (big catalogs), read one at a time from /products/<h>.js.
 * Shopify answers quick bursts of these with 429s, so the first 429 stops the round: the rest wait for the
 * next hour. Each answer is the product, "gone" when the store says it doesn't exist, or "unknown".
 */
export async function readProducts(origin: string, handles: string[]): Promise<(ShopProduct | "gone" | "unknown")[]> {
  const out: (ShopProduct | "gone" | "unknown")[] = [];
  let busy = false;
  for (const h of handles) {
    if (busy) {
      out.push("unknown");
      continue;
    }
    const read = await readJson(`${origin}/products/${encodeURIComponent(h)}.js`);
    if (read.status === 404) out.push("gone");
    else if (isBusy(read)) {
      busy = true;
      out.push("unknown");
    } else {
      const product = read.json && typeof read.json === "object" ? fromAjax(read.json as AjaxProduct) : null;
      out.push(product ?? "unknown");
    }
  }
  return out;
}

/** Up to this many picked products; with none picked, the newest few show. */
export const MAX_PICKS = 12;
const NEWEST = 6;
export type ShopLayout = "grid" | "carousel";

/**
 * A product as stored on the block: its photo copied into our media (imageKey), its source kept to spot
 * changes, and a photo the photo check refused (refusedImage) so it isn't checked again every hour.
 */
export type ShopItem = Omit<ShopProduct, "image" | "publishedAt"> & { url: string; image: string | null; imageKey?: string; refusedImage?: string };
export type ShopData = {
  origin: string;
  name: string;
  currency: string;
  picks: string[];
  title: string;
  layout: ShopLayout;
  items: ShopItem[];
  /** Titles the text check refused, by handle, so the same title isn't checked again. */
  refusedTitles?: Record<string, string>;
  fetchedAt: number;
  failures: number;
};
export type ShopItemView = { handle: string; title: string; url: string; price: string; compareAt: string | null; soldOut: boolean; imageUrl: string | null };

/** A product handle from a handle or a product link ("…/products/mug-2?variant=1" → "mug-2"). */
export function pickHandle(raw: string): string {
  const typed = raw.trim();
  const fromLink = /\/products\/([^/?#]+)/.exec(typed);
  const handle = fromLink ? fromLink[1]! : typed;
  try {
    return decodeURIComponent(handle).toLowerCase();
  } catch {
    return handle.toLowerCase();
  }
}

const textOk = async (pageId: string, ...texts: string[]) => {
  try {
    await assertTextAllowed(pageId, ...texts);
    return true;
  } catch {
    return false;
  }
};

/** The store's name, checked like any text; the store's address stands in when it isn't allowed. */
async function storeName(pageId: string, store: Store, old?: string): Promise<string> {
  if (store.name === old) return store.name;
  return (await textOk(pageId, store.name)) ? store.name : hostOf(store.origin);
}

/** Shopify resizes on its CDN: a 600-pixel copy is plenty for a card and stays well under 2 MB. */
function smallImage(src: string): string {
  const url = new URL(src);
  url.searchParams.set("width", "600");
  return url.toString();
}

/** Photos copied per page per day, so a store that keeps changing its photos can't use up the photo checks. */
const PHOTOS_PER_PAGE_PER_DAY = 60;

/**
 * Checks titles (all new ones in one call; one by one only if that call refuses) and copies photos, reusing
 * ones already copied and skipping ones already refused. Returns the items, the photos no longer used, and
 * the titles refused.
 */
async function settle(
  ctx: { media: R2Bucket; db?: Db; pageId: string },
  origin: string,
  products: ShopProduct[],
  old: ShopItem[],
  refused: Record<string, string> = {},
): Promise<{ items: ShopItem[]; removed: string[]; refusedTitles: Record<string, string> }> {
  const byHandle = new Map(old.map((i) => [i.handle, i]));
  const refusedTitles: Record<string, string> = {};
  const fresh = products.filter((p) => byHandle.get(p.handle)?.title !== p.title && refused[p.handle] !== p.title);
  const allOk = fresh.length === 0 || (await textOk(ctx.pageId, ...fresh.map((p) => p.title)));
  const titleOk = new Map<string, boolean>();
  for (const p of fresh) titleOk.set(p.handle, allOk || (await textOk(ctx.pageId, p.title)));
  const settled = await Promise.all(
    products.map(async (p): Promise<ShopItem | null> => {
      const known = byHandle.get(p.handle);
      if (refused[p.handle] === p.title || titleOk.get(p.handle) === false) {
        refusedTitles[p.handle] = p.title;
        return null;
      }
      const item: ShopItem = { handle: p.handle, title: p.title, price: p.price, compareAt: p.compareAt, available: p.available, url: `${origin}/products/${p.handle}`, image: p.image };
      if (known?.imageKey && known.image === p.image) item.imageKey = known.imageKey;
      else if (p.image && known?.refusedImage === p.image) item.refusedImage = p.image;
      else if (p.image && (!ctx.db || (await takeUsage(ctx.db, `shop-photos:${ctx.pageId}`, PHOTOS_PER_PAGE_PER_DAY)))) {
        try {
          const image = await fetchImage(smallImage(p.image), (u, init) => (shopFetcher ?? fetch)(String(u), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }));
          item.imageKey = await storeImage(ctx.media, "thumbs", ctx.pageId, image.type, image.body);
        } catch (e) {
          if (e instanceof ServiceError && e.code === "content_blocked") item.refusedImage = p.image;
          else if (known?.imageKey) {
            // The new photo didn't come through; keep showing the old one until it does.
            item.imageKey = known.imageKey;
            item.image = known.image;
          }
        }
      } else if (known?.imageKey) {
        item.imageKey = known.imageKey;
        item.image = known.image;
      }
      return item;
    }),
  );
  const items = settled.filter((i): i is ShopItem => i !== null);
  const kept = new Set(items.map((i) => i.imageKey).filter(Boolean));
  const removed = old.map((i) => i.imageKey).filter((k): k is string => !!k && !kept.has(k));
  return { items, removed, refusedTitles };
}

type Chosen = { products: ShopProduct[]; gone: string[]; unanswered: number };

/**
 * The products a block shows: its picks in order, or the newest. A pick the store didn't answer for keeps
 * what the block had (`old`); a new pick it didn't answer for means "try again".
 */
async function chosen(store: Store, picks: string[], old: ShopItem[] = []): Promise<Chosen> {
  if (!picks.length) return { products: store.products.slice(0, NEWEST), gone: [], unanswered: 0 };
  const listed = new Map(store.products.map((p) => [p.handle, p]));
  // Only picks older than the list reaches cost a request of their own.
  const missing = picks.filter((h) => !listed.has(h));
  const extra = missing.length ? await readProducts(store.origin, missing) : [];
  const out: Chosen = { products: [], gone: [], unanswered: 0 };
  for (const h of picks) {
    const r = listed.get(h) ?? extra[missing.indexOf(h)]!;
    if (r === "gone") {
      out.gone.push(h);
      continue;
    }
    if (r !== "unknown") {
      out.products.push(r);
      continue;
    }
    const had = old.find((o) => o.handle === h);
    if (!had) throw new ServiceError("rate_limited", BUSY);
    out.unanswered++;
    out.products.push({ handle: had.handle, title: had.title, price: had.price, compareAt: had.compareAt, available: had.available, image: had.image, publishedAt: 0 });
  }
  return out;
}

/** Reads a store for a new block: checks it, reads the picked (or newest) products, and copies their photos. */
export async function buildShop(media: R2Bucket, pageId: string, input: { url: string; picks: string[]; title?: string; layout?: ShopLayout }, db?: Db): Promise<ShopData> {
  const picks = [...new Set(input.picks.map(pickHandle).filter(Boolean))];
  if (picks.length > MAX_PICKS) throw new ServiceError("invalid_input", `Pick up to ${MAX_PICKS} products.`);
  const store = await readStore(input.url);
  const { products, gone } = await chosen(store, picks);
  if (!products.length) throw new ServiceError("invalid_input", picks.length ? "We couldn't find those products in the store. Pick them again from the list." : "That store has no products to show yet.");
  await assertTextAllowed(pageId, input.title);
  const name = await storeName(pageId, store);
  const { items, refusedTitles } = await settle({ media, db, pageId }, store.origin, products, []);
  return {
    origin: store.origin,
    name,
    currency: store.currency,
    picks: picks.filter((h) => !gone.includes(h)),
    title: input.title?.trim() ?? "",
    layout: input.layout ?? "grid",
    items,
    ...(Object.keys(refusedTitles).length && { refusedTitles }),
    fetchedAt: Date.now(),
    failures: 0,
  };
}

/** New picks for a block: read now, so the page changes at once. */
export async function repickShop(media: R2Bucket, pageId: string, data: ShopData, picks: string[], db?: Db): Promise<{ data: ShopData; removed: string[] }> {
  const handles = [...new Set(picks.map(pickHandle).filter(Boolean))];
  if (handles.length > MAX_PICKS) throw new ServiceError("invalid_input", `Pick up to ${MAX_PICKS} products.`);
  const store = await readStore(data.origin);
  const { products, gone } = await chosen(store, handles, data.items);
  if (!products.length) throw new ServiceError("invalid_input", "We couldn't find those products in the store. Pick them again from the list.");
  const { items, removed, refusedTitles } = await settle({ media, db, pageId }, data.origin, products, data.items, data.refusedTitles);
  return { data: { ...data, name: await storeName(pageId, store, data.name), currency: store.currency, picks: handles.filter((h) => !gone.includes(h)), items, refusedTitles, fetchedAt: Date.now(), failures: 0 }, removed };
}

/**
 * Reads a block's store again: prices, stock, photos, and the store's name and currency. A store that doesn't
 * answer keeps its products and counts the failure; so does one that answers for only some picks.
 */
export async function refreshShop(media: R2Bucket, pageId: string, data: ShopData, db?: Db): Promise<{ data: ShopData; removed: string[] }> {
  try {
    const store = await readStore(data.origin);
    const { products, gone, unanswered } = await chosen(store, data.picks, data.items);
    const { items, removed, refusedTitles } = await settle({ media, db, pageId }, data.origin, products, data.items, data.refusedTitles);
    const name = await storeName(pageId, store, data.name);
    return {
      data: { ...data, name, currency: store.currency, picks: data.picks.filter((h) => !gone.includes(h)), items, refusedTitles, fetchedAt: Date.now(), failures: unanswered ? (data.failures ?? 0) + 1 : 0 },
      removed,
    };
  } catch {
    return { data: { ...data, fetchedAt: Date.now(), failures: (data.failures ?? 0) + 1 }, removed: [] };
  }
}

export const shopImageKeys = (data: Partial<ShopData>) => (Array.isArray(data.items) ? data.items.map((i) => i.imageKey).filter((k): k is string => !!k) : []);

/** Prices as visitors read them: "$105.00", "Free". */
export function shopItemViews(data: Partial<ShopData>): ShopItemView[] {
  let money: Intl.NumberFormat;
  try {
    money = new Intl.NumberFormat("en-US", { style: "currency", currency: data.currency || "USD" });
  } catch {
    money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  }
  const show = (cents: number) => (cents === 0 ? "Free" : money.format(cents / 100));
  return (Array.isArray(data.items) ? data.items : []).map((i) => ({
    handle: i.handle,
    title: i.title,
    url: i.url,
    price: show(i.price),
    compareAt: i.compareAt && i.compareAt > i.price ? show(i.compareAt) : null,
    soldOut: !i.available,
    imageUrl: i.imageKey ? mediaUrl(i.imageKey) : null,
  }));
}

const STALE_MS = 50 * 60 * 1000;
const BATCH = 60;

/** The hourly job: shop blocks that haven't been read for an hour (longer after failures). */
export async function refreshDueShops(env: Env): Promise<{ checked: number }> {
  const db = getDb(env.DB);
  const rows = await db.query.blocks.findMany({ where: eq(blocks.type, "shop"), orderBy: asc(blocks.id) });
  const now = Date.now();
  const due = rows
    .flatMap((r) => {
      try {
        return [{ r, d: JSON.parse(r.dataJson) as ShopData }];
      } catch {
        return [];
      }
    })
    .filter(({ d }) => now - (d.fetchedAt ?? 0) > STALE_MS * Math.min(24, 2 ** Math.min(d.failures ?? 0, 5)))
    .sort((a, b) => (a.d.fetchedAt ?? 0) - (b.d.fetchedAt ?? 0))
    .slice(0, BATCH);
  for (let i = 0; i < due.length; i += 6) {
    await Promise.all(
      due.slice(i, i + 6).map(async ({ r, d }) => {
        const { data, removed } = await refreshShop(env.MEDIA, r.pageId, d, db);
        // Only if nobody edited the block while the store was being read; otherwise their edit wins and the
        // photos this refresh copied are thrown away (the next hour reads the store again).
        const written = await db
          .update(blocks)
          .set({ dataJson: JSON.stringify(data) })
          .where(and(eq(blocks.id, r.id), eq(blocks.pageId, r.pageId), eq(blocks.dataJson, r.dataJson)));
        if (written.meta.changes) {
          if (removed.length) await env.MEDIA.delete(removed);
        } else {
          const had = new Set(shopImageKeys(d));
          const copied = shopImageKeys(data).filter((k) => !had.has(k));
          if (copied.length) await env.MEDIA.delete(copied);
        }
      }),
    );
  }
  return { checked: due.length };
}
