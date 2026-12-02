import { env, createScheduledController } from "cloudflare:test";
import worker from "../../src/worker/index";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { blocks } from "../../src/worker/db/schema";
import { setContentChecker } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { buildShop, pickHandle, refreshDueShops, refreshShop, setShopFetcher, type ShopData } from "../../src/worker/services/shops";
import { db, makeUser, uniqueHandle } from "../helpers";
import { product, PRODUCTS, SHOP, shopFetcher } from "../fixtures/shop";

const SAFE_CHECKER = {
  text: async (_p: string, text: string) => (text.includes("unsafe-test") ? ("unsafe" as const) : text.includes("unchecked-test") ? ("unchecked" as const) : ("safe" as const)),
  image: async (_p: string, _t: string, body: ArrayBuffer) => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? ("unsafe" as const) : ("safe" as const)),
};
afterEach(() => {
  setShopFetcher(shopFetcher());
  setContentChecker(SAFE_CHECKER);
});

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("shopfix"));
// A big store: the list shows only the newest 3, so mug-1 and mug-2 are read one by one.
const BIG = { listLimit: 3 };

describe("shop blocks after review", () => {
  it("knows an older pick is sold out (single reads use the .js answer, which has stock)", async () => {
    const page = await freshPage();
    const products = PRODUCTS.map((p) => (p.handle === "mug-1" ? { ...p, variants: [{ price: "11.00", compare_at_price: null, available: false }] } : p));
    setShopFetcher(shopFetcher(products, BIG));
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] });
    expect(data.items.find((i) => i.handle === "mug-1")).toMatchObject({ available: false, price: 1100 });
    expect(data.items.find((i) => i.handle === "mug-2")).toMatchObject({ available: true, price: 10500, compareAt: 15000 });
    expect(data.items.find((i) => i.handle === "mug-2")!.imageKey).toMatch(/^thumbs\//);
  });

  it("stops reading single products at the first 429, keeps the rest as they were and counts a miss", async () => {
    const page = await freshPage();
    setShopFetcher(shopFetcher(PRODUCTS, BIG));
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] });
    const asked: string[] = [];
    const busy = shopFetcher(PRODUCTS, { ...BIG, busy: ["mug-1", "mug-2"] });
    setShopFetcher(async (input, init) => {
      asked.push(new URL(String(input)).pathname);
      return busy(input, init);
    });
    const fresh = await refreshShop(env.MEDIA, page.id, data);
    expect(fresh.data.items.map((i) => i.handle)).toEqual(["mug-1", "mug-2"]);
    expect(asked.filter((p) => p.startsWith("/products/")).length).toBe(1);
    expect(fresh.data.failures).toBe(1);
  });

  it("drops picks the store deleted from the picks too", async () => {
    const page = await freshPage();
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] });
    setShopFetcher(shopFetcher(PRODUCTS.filter((p) => p.handle !== "mug-1"), BIG));
    expect((await refreshShop(env.MEDIA, page.id, data)).data.picks).toEqual(["mug-2"]);
  });

  it("needs the store's name and currency to add it, and keeps them current", async () => {
    const page = await freshPage();
    setShopFetcher(shopFetcher(PRODUCTS, { metaDown: true }));
    await expect(buildShop(env.MEDIA, page.id, { url: SHOP, picks: [] })).rejects.toThrow("That store is busy right now");
    setShopFetcher(shopFetcher());
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-2"] });
    setShopFetcher(shopFetcher(PRODUCTS, { currency: "GBP", name: "Example Shop UK" }));
    const fresh = await refreshShop(env.MEDIA, page.id, data);
    expect(fresh.data).toMatchObject({ currency: "GBP", name: "Example Shop UK" });
  });

  it("checks the store's name like any text, and falls back to its address", async () => {
    const page = await freshPage();
    setShopFetcher(shopFetcher(PRODUCTS, { name: "unsafe-test shop" }));
    expect((await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-2"] })).name).toBe("shop.example.com");
  });

  it("checks new titles in one go, and doesn't check a refused photo again", async () => {
    const page = await freshPage();
    let texts = 0;
    let images = 0;
    setContentChecker({
      text: async (...a) => {
        texts++;
        return SAFE_CHECKER.text(...a);
      },
      image: async (...a) => {
        images++;
        return "unsafe";
      },
    });
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2", "mug-7", "mug-8"] });
    // One call for the store's name, one for all four titles.
    expect(texts).toBe(2);
    expect(images).toBe(4);
    expect(data.items.every((i) => !i.imageKey)).toBe(true);
    await refreshShop(env.MEDIA, page.id, data);
    expect(images).toBe(4);
  });

  it("doesn't undo an owner's edit made while the hourly refresh was reading the store", async () => {
    const page = await freshPage();
    const added = await svc.addBlock(db(), page.id, { type: "shop", ...(await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1"] })), fetchedAt: 0 });
    const id = added.blocks.find((b) => b.type === "shop")!.id;
    let edited = false;
    setShopFetcher(
      shopFetcher(
        PRODUCTS.map((p) => (p.handle === "mug-1" ? { ...p, images: [{ src: "https://cdn.shopify.com/s/files/mug-1-new.png" }] } : p)),
        {
          onList: async () => {
            if (edited) return;
            edited = true;
            await svc.updateBlock(db(), page.id, id, { rowTitle: "Owner's title" });
          },
        },
      ),
    );
    const before = (await env.MEDIA.list({ prefix: `thumbs/${page.id}/` })).objects.length;
    await refreshDueShops(env);
    const row = await db().query.blocks.findFirst({ where: eq(blocks.id, id) });
    expect((JSON.parse(row!.dataJson) as ShopData).title).toBe("Owner's title");
    // The photo the refresh copied for nothing was deleted again.
    expect((await env.MEDIA.list({ prefix: `thumbs/${page.id}/` })).objects.length).toBe(before);
  });

  it("never crashes on odd product links", () => {
    expect(pickHandle("50%-off")).toBe("50%-off");
    expect(pickHandle(`${SHOP}/products/Mug-2?variant=1`)).toBe("mug-2");
  });

  it("keeps the hourly jobs going when one shop block is broken", async () => {
    const page = await freshPage();
    await db().insert(blocks).values({ id: `broken${Date.now()}`, pageId: page.id, type: "shop", position: 99, dataJson: "{not json" });
    await worker.scheduled!(createScheduledController({ cron: "7 * * * *" }), env);
  });

  it("runs every hourly job even when one of them fails", async () => {
    const page = await freshPage();
    const id = `badfeed${Date.now()}`;
    await db().insert(blocks).values({ id, pageId: page.id, type: "feed", position: 98, dataJson: "{not json" });
    try {
      await worker.scheduled!(createScheduledController({ cron: "7 * * * *" }), env);
    } finally {
      await db().delete(blocks).where(eq(blocks.id, id));
    }
  });

  it("uses a product made for the tests", () => {
    expect(product(9).handle).toBe("mug-9");
  });
});
