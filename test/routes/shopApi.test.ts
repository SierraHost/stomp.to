import { describe, expect, it } from "vitest";
import { SHOP } from "../fixtures/shop";
import { call, signIn, uniqueHandle } from "../helpers";

async function owner() {
  const cookie = await signIn();
  expect((await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("shopapi") } })).status).toBe(200);
  return cookie;
}

describe("shop API", () => {
  it("lists a store's products for the picker", async () => {
    const cookie = await owner();
    const res = await call(`/api/page/shop-products?url=${encodeURIComponent("shop.example.com")}`, { cookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; products: { handle: string; title: string; price: string; image: string | null }[] };
    expect(body.name).toBe("Example Shop");
    expect(body.products[0]).toMatchObject({ handle: "mug-8", title: "Mug 8", price: "$18.00" });
    expect((await call(`/api/page/shop-products?url=${encodeURIComponent("https://html.example.com")}`, { cookie })).status).toBe(400);
    expect((await call(`/api/page/shop-products?url=${encodeURIComponent(SHOP)}`)).status).toBe(401);
  });

  it("adds a shop block from a store address and picks", async () => {
    const cookie = await owner();
    const res = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "shop", url: SHOP, picks: ["mug-2", "mug-1"] } });
    expect(res.status).toBe(200);
    const page = (await res.json()) as { blocks: { type: string; items?: { title: string }[] }[] };
    expect(page.blocks[0]).toMatchObject({ type: "shop", items: [{ title: "Sale mug" }, { title: "Mug 1" }] });
  });
});
