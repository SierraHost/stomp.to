/** A fake Shopify store for tests: /products.json, /meta.json and product photos. */

export const SHOP = "https://shop.example.com";

export type FakeVariant = { price: string; compare_at_price: string | null; available: boolean };
export type FakeProduct = { id: number; title: string; handle: string; published_at: string; images: { src: string }[]; variants: FakeVariant[] };

export function product(n: number, over: Partial<FakeProduct> = {}): FakeProduct {
  return {
    id: n,
    title: `Mug ${n}`,
    handle: `mug-${n}`,
    published_at: new Date(Date.UTC(2026, 0, n)).toISOString(),
    images: [{ src: `https://cdn.shopify.com/s/files/mug-${n}.png?v=1` }],
    variants: [{ price: `${10 + n}.00`, compare_at_price: null, available: true }],
    ...over,
  };
}

/** Eight products, oldest first: one on sale, one sold out, one free, one with no photo. */
export const PRODUCTS: FakeProduct[] = [
  product(1),
  product(2, { title: "Sale mug", variants: [{ price: "105.00", compare_at_price: "150.00", available: true }] }),
  product(3, { title: "Gone mug", variants: [{ price: "20.00", compare_at_price: null, available: false }, { price: "22.00", compare_at_price: null, available: false }] }),
  product(4, { title: "Free sticker", variants: [{ price: "0.00", compare_at_price: null, available: true }] }),
  product(5, { title: "Two sizes", variants: [{ price: "30.00", compare_at_price: "25.00", available: false }, { price: "24.00", compare_at_price: null, available: true }] }),
  product(6, { images: [] }),
  product(7),
  product(8),
];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A fetcher for the fake store; pass a list to change what it sells, or "down" to make it fail. */
export type ShopFetcherOptions = {
  /** Handles whose single-product read answers 429. */
  busy?: string[];
  /** How many of the newest products /products.json lists (a big store's list doesn't reach its older ones). */
  listLimit?: number;
  /** /meta.json fails. */
  metaDown?: boolean;
  currency?: string;
  name?: string;
  /** Runs when /products.json is read (tests use it to change things mid-refresh). */
  onList?: () => Promise<void>;
};

/** A fetcher for the fake store; pass a list to change what it sells, "down" to make it fail, "busy" for 429s. */
export function shopFetcher(products: FakeProduct[] | "down" | "busy" = PRODUCTS, opts: ShopFetcherOptions = {}): typeof fetch {
  const { busy = [], listLimit = 250, metaDown = false, currency = "USD", name = "Example Shop", onList } = opts;
  return async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname === "cdn.shopify.com") return new Response(PNG, { headers: { "content-type": "image/png" } });
    if (url.origin === "https://html.example.com") return new Response("<!doctype html><title>Not a shop</title>", { headers: { "content-type": "text/html" } });
    if (url.origin !== SHOP || products === "down") return new Response("nope", { status: 503 });
    if (products === "busy") return Response.json({ errors: "Too many requests" }, { status: 429 });
    if (url.pathname === "/meta.json") return metaDown ? new Response("nope", { status: 503 }) : Response.json({ name, currency });
    if (url.pathname === "/products.json") {
      await onList?.();
      // The real list's variants have "available"; single-product .json reads don't (only .js has it).
      return Response.json({ products: [...products].reverse().slice(0, Math.min(listLimit, Number(url.searchParams.get("limit") ?? 30))) });
    }
    const one = /^\/products\/([^/]+)\.(js|json)$/.exec(url.pathname);
    if (one) {
      const handle = decodeURIComponent(one[1]!);
      if (busy.includes(handle)) return Response.json({ errors: "Too many requests" }, { status: 429 });
      const found = products.find((p) => p.handle === handle);
      if (!found) return new Response("Not found", { status: 404 });
      if (one[2] === "json") return Response.json({ product: { ...found, variants: found.variants.map(({ available: _a, ...v }) => v) } });
      const cents = (v: string | null) => (v === null ? null : Math.round(Number(v) * 100));
      return Response.json({
        title: found.title,
        handle: found.handle,
        published_at: found.published_at,
        available: found.variants.some((v) => v.available),
        images: found.images.map((i) => i.src.replace(/^https:/, "")),
        variants: found.variants.map((v) => ({ price: cents(v.price), compare_at_price: cents(v.compare_at_price), available: v.available })),
      });
    }
    return new Response("not found", { status: 404 });
  };
}
