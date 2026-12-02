import { describe, expect, it } from "vitest";
import { readStore, storeOrigin } from "../../src/worker/services/shops";
import { SHOP } from "../fixtures/shop";

describe("reading a Shopify store", () => {
  it("turns any store address into its https origin", () => {
    expect(storeOrigin("Kith.com/collections/x")).toBe("https://kith.com");
    expect(storeOrigin("http://maya.myshopify.com/products/a")).toBe("https://maya.myshopify.com");
    expect(() => storeOrigin("not a store")).toThrow("Paste your store's address");
  });

  it("reads the store's name, currency and products, newest first", async () => {
    const store = await readStore(`${SHOP}/collections/all`);
    expect(store).toMatchObject({ origin: SHOP, name: "Example Shop", currency: "USD" });
    expect(store.products.map((p) => p.handle)).toEqual(["mug-8", "mug-7", "mug-6", "mug-5", "mug-4", "mug-3", "mug-2", "mug-1"]);
    const by = Object.fromEntries(store.products.map((p) => [p.handle, p]));
    expect(by["mug-2"]).toMatchObject({ title: "Sale mug", price: 10500, compareAt: 15000, available: true, image: "https://cdn.shopify.com/s/files/mug-2.png?v=1" });
    expect(by["mug-3"]).toMatchObject({ price: 2000, available: false });
    expect(by["mug-4"]).toMatchObject({ price: 0, compareAt: null });
    // The lowest price wins; a compare-at below it isn't a sale.
    expect(by["mug-5"]).toMatchObject({ price: 2400, compareAt: null, available: true });
    expect(by["mug-6"]!.image).toBeNull();
  });

  it("says plainly when an address isn't a store that shares its products", async () => {
    await expect(readStore("https://html.example.com")).rejects.toThrow("This store doesn't share its products.");
    await expect(readStore("https://other.example.com")).rejects.toThrow("This store doesn't share its products.");
    await expect(readStore("https://x.malware.test")).rejects.toMatchObject({ code: "content_blocked" });
  });
});
