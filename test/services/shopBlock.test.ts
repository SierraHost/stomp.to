import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { blockInputSchema } from "../../src/shared/schema";
import { buildShop, refreshShop, setShopFetcher, type ShopData } from "../../src/worker/services/shops";
import * as svc from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";
import { PRODUCTS, SHOP, shopFetcher } from "../fixtures/shop";

afterEach(() => setShopFetcher(shopFetcher()));

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("shop"));
const shopOf = (p: svc.PageView) => {
  const b = p.blocks.find((x) => x.type === "shop");
  if (!b || b.type !== "shop") throw new Error("no shop block");
  return b;
};

describe("shop blocks", () => {
  it("keeps picked products in order, takes product links as picks, and copies their photos", async () => {
    const page = await freshPage();
    const data = await buildShop(env.MEDIA, page.id, { url: "shop.example.com", picks: ["mug-2", `${SHOP}/products/mug-7?variant=1`, "mug-4"] });
    expect(data.items.map((i) => i.handle)).toEqual(["mug-2", "mug-7", "mug-4"]);
    expect(data.items[0]!.imageKey).toMatch(new RegExp(`^thumbs/${page.id}/`));
    expect(await env.MEDIA.head(data.items[0]!.imageKey!)).not.toBeNull();
    const view = shopOf(await svc.addBlock(db(), page.id, { type: "shop", ...data }));
    expect(view).toMatchObject({ name: "Example Shop", store: SHOP, layout: "grid" });
    expect(view.items[0]).toMatchObject({ title: "Sale mug", url: `${SHOP}/products/mug-2`, price: "$105.00", compareAt: "$150.00", soldOut: false });
    expect(view.items[2]).toMatchObject({ price: "Free", compareAt: null });
  });

  it("shows the six newest products when nothing is picked", async () => {
    const page = await freshPage();
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: [] });
    expect(data.items.map((i) => i.handle)).toEqual(["mug-8", "mug-7", "mug-6", "mug-5", "mug-4", "mug-3"]);
    expect(data.items.find((i) => i.handle === "mug-3")).toMatchObject({ available: false });
    expect(data.items.find((i) => i.handle === "mug-6")!.imageKey).toBeUndefined();
  });

  it("refuses picks the store doesn't have, and more than 12", async () => {
    const page = await freshPage();
    await expect(buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["nope"] })).rejects.toThrow("We couldn't find those products");
    expect(blockInputSchema.safeParse({ type: "shop", url: SHOP, picks: Array.from({ length: 13 }, (_, i) => `p${i}`) }).success).toBe(false);
  });

  it("drops products the store removed, and keeps everything when the store is down", async () => {
    const page = await freshPage();
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] });
    const gone = data.items.find((i) => i.handle === "mug-2")!.imageKey!;
    setShopFetcher(shopFetcher(PRODUCTS.filter((p) => p.handle !== "mug-2")));
    const fresh = await refreshShop(env.MEDIA, page.id, data);
    expect(fresh.data.items.map((i) => i.handle)).toEqual(["mug-1"]);
    expect(fresh.removed).toEqual([gone]);
    setShopFetcher(shopFetcher("down"));
    const down = await refreshShop(env.MEDIA, page.id, fresh.data);
    expect(down.data.items.map((i) => i.handle)).toEqual(["mug-1"]);
    expect(down.data.failures).toBe(1);
    expect(down.removed).toEqual([]);
  });

  it("changes picks, title and layout, and deletes every photo with the block", async () => {
    const page = await freshPage();
    const added = shopOf(await svc.addBlock(db(), page.id, { type: "shop", ...(await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] })) }));
    const edited = shopOf(await svc.updateBlock(db(), page.id, added.id, { shopPicks: ["mug-8"], rowTitle: "From the shop", postsLayout: "carousel" }, env.MEDIA));
    expect(edited.items.map((i) => i.title)).toEqual(["Mug 8"]);
    expect(edited).toMatchObject({ title: "From the shop", layout: "carousel" });
    await expect(svc.updateBlock(db(), page.id, added.id, { postsLayout: "single" }, env.MEDIA)).rejects.toMatchObject({ code: "invalid_input" });
    const listed = await env.MEDIA.list({ prefix: `thumbs/${page.id}/` });
    expect(listed.objects.length).toBe(1);
    await svc.removeBlock(db(), page.id, added.id, env.MEDIA);
    expect((await env.MEDIA.list({ prefix: `thumbs/${page.id}/` })).objects.length).toBe(0);
  });

  it("stores what it needs to refresh", async () => {
    const page = await freshPage();
    const data: ShopData = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1"], title: "Mugs", layout: "carousel" });
    expect(data).toMatchObject({ origin: SHOP, name: "Example Shop", currency: "USD", picks: ["mug-1"], title: "Mugs", layout: "carousel", failures: 0 });
  });

  it("keeps a product the store was too busy to answer for, and says when a store is busy", async () => {
    const page = await freshPage();
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2"] });
    // A big store: its list shows only the newest 3, so older picks are read one by one.
    setShopFetcher(shopFetcher(PRODUCTS.filter((p) => p.handle !== "mug-1"), { busy: ["mug-2"], listLimit: 3 }));
    const fresh = await refreshShop(env.MEDIA, page.id, data);
    // mug-1 is really gone (404); mug-2 only got "too many requests", so it stays as it was.
    expect(fresh.data.items.map((i) => i.handle)).toEqual(["mug-2"]);
    expect(fresh.removed).toEqual([data.items[0]!.imageKey]);
    setShopFetcher(shopFetcher("busy"));
    await expect(buildShop(env.MEDIA, page.id, { url: SHOP, picks: [] })).rejects.toThrow("That store is busy right now");
  });

  it("reads one product list per store, not one request per product", async () => {
    const page = await freshPage();
    const asked: string[] = [];
    const fake = shopFetcher();
    setShopFetcher(async (input, init) => {
      asked.push(new URL(String(input)).pathname);
      return fake(input, init);
    });
    const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks: ["mug-1", "mug-2", "mug-3", "mug-4"] });
    asked.length = 0;
    await refreshShop(env.MEDIA, page.id, data);
    expect(asked.filter((p) => p.endsWith(".json")).sort()).toEqual(["/meta.json", "/products.json"]);
  });
});
