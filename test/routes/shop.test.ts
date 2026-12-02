import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { buildShop } from "../../src/worker/services/shops";
import { SHOP } from "../fixtures/shop";
import { call, makeUser, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" };

async function pageWithShop(picks: string[]) {
  const page = await svc.createPage(db(), await makeUser(), uniqueHandle("shoppg"));
  const data = await buildShop(env.MEDIA, page.id, { url: SHOP, picks, title: "From the shop" });
  return svc.addBlock(db(), page.id, { type: "shop", ...data });
}

describe("shop products on the page", () => {
  it("shows each product with its price, sale price, stock and our copy of its photo", async () => {
    const page = await pageWithShop(["mug-2", "mug-3"]);
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("From the shop");
    expect(html).toContain("Sale mug");
    expect(html).toContain("$105.00");
    expect(html).toContain("<s>$150.00</s>");
    expect(html).toContain("Sold out");
    expect(html).toContain(`href="${SHOP}/products/mug-2"`);
    expect(html).toMatch(/<img[^>]+src="\/media\/thumbs\/[^"]+"/);
    expect(html).not.toContain("cdn.shopify.com");
  });

  it("shows nothing for a shop block with no products left", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("shoppg"));
    await svc.addBlock(db(), page.id, { type: "shop", origin: SHOP, name: "Example Shop", currency: "USD", picks: ["gone"], title: "Empty shelf", layout: "grid", items: [], fetchedAt: Date.now(), failures: 0 });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain("Empty shelf");
  });

  it("lists the products in profile.json and llms.txt", async () => {
    const page = await pageWithShop(["mug-2", "mug-3"]);
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as { blocks: { type: string }[] };
    expect(json.blocks.find((b) => b.type === "shop")).toMatchObject({
      type: "shop",
      store: SHOP,
      name: "Example Shop",
      products: [
        { title: "Sale mug", url: `${SHOP}/products/mug-2`, price: "$105.00", compareAt: "$150.00" },
        { title: "Gone mug", url: `${SHOP}/products/mug-3`, price: "$20.00", soldOut: true },
      ],
    });
    const llms = await (await call(`/${page.handle}/llms.txt`)).text();
    expect(llms).toContain("### From the shop");
    expect(llms).toContain(`- [Sale mug](${SHOP}/products/mug-2): $105.00 (was $150.00)`);
    expect(llms).toContain(`- [Gone mug](${SHOP}/products/mug-3): $20.00, sold out`);
  });
});
