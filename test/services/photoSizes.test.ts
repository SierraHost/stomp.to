import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applyThemePatch, mergeTheme, resolveTheme, THEME_PRESETS } from "../../src/shared/themes";
import { type BlockInput, blockInputSchema, type BlockInputRequest } from "../../src/shared/schema";
import * as svc from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { db, makeUser, uniqueHandle } from "../helpers";
import { JPEG_EXIF_TURNED_3x5, PNG_3x2, WEBP_LOSSY_7x5 } from "../fixtures/images";

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("size"));
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
/** Bytes that start like a PNG but have no header to read: stored as before, with no size. */
const unreadable = () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).buffer;
const gallery = (p: svc.PageView, id: string) => p.blocks.find((b) => b.id === id) as Extract<svc.BlockView, { type: "gallery" }>;

afterEach(() => setStoreEnabledForTests(false));

describe("photo sizes are kept when photos are uploaded", () => {
  it("keeps each gallery photo's width and height, through reordering and new descriptions", async () => {
    const page = await freshPage();
    const id = (await svc.addBlock(db(), page.id, { type: "gallery", title: "Studio" })).blocks[0]!.id;
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", buf(PNG_3x2), "Mugs");
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/jpeg", buf(JPEG_EXIF_TURNED_3x5));
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/webp", buf(WEBP_LOSSY_7x5));
    const p = await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", unreadable());
    const [png, jpeg, webp, old] = gallery(p, id).images;
    expect(png).toMatchObject({ alt: "Mugs", w: 3, h: 2 });
    // A phone photo turned by its EXIF orientation is kept as it shows.
    expect(jpeg).toMatchObject({ w: 3, h: 5 });
    expect(webp).toMatchObject({ w: 7, h: 5 });
    // A photo whose size can't be read has none, like photos uploaded before sizes were kept.
    expect(old).not.toHaveProperty("w");
    expect(old).not.toHaveProperty("h");

    const after = gallery(await svc.updateBlock(db(), page.id, id, { images: [{ id: webp!.id, alt: "Glaze" }, { id: png!.id, alt: "Mugs" }, { id: old!.id, alt: "" }] }, env.MEDIA), id);
    expect(after.images.map((i) => [i.alt, i.w, i.h])).toEqual([["Glaze", 7, 5], ["Mugs", 3, 2], ["", undefined, undefined]]);
    const stored = JSON.parse((await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(id).first<{ data_json: string }>())!.data_json);
    expect(stored.images[0]).toEqual({ key: expect.stringMatching(/^gallery\//), alt: "Glaze", w: 7, h: 5 });
    expect(stored.images[2]).toEqual({ key: expect.stringMatching(/^gallery\//), alt: "" });
  });

  it("reads galleries stored before sizes were kept, and ignores sizes that aren't whole pixels", async () => {
    const page = await freshPage();
    const id = (await svc.addBlock(db(), page.id, { type: "gallery", title: "" })).blocks[0]!.id;
    const images = [{ key: `gallery/${page.id}/a.png`, alt: "Old" }, { key: `gallery/${page.id}/b.png`, alt: "", w: "wide", h: -3 }, { key: `gallery/${page.id}/c.png`, alt: "", w: 1200, h: 800 }];
    await env.DB.prepare("UPDATE blocks SET data_json = ? WHERE id = ?").bind(JSON.stringify({ title: "", images }), id).run();
    const shown = gallery(await svc.getPageById(db(), page.id), id).images;
    expect(shown.map((i) => [i.alt, i.w, i.h])).toEqual([["Old", undefined, undefined], ["", undefined, undefined], ["", 1200, 800]]);
  });

  it("keeps a product's photo sizes the same way (products share the gallery's photos)", async () => {
    setStoreEnabledForTests(true);
    const page = await freshPage();
    const input = blockInputSchema.parse({ type: "product", kind: "download", title: "Sourdough guide", priceCents: 1200 } as BlockInputRequest) as Extract<BlockInput, { type: "product" }>;
    const id = (await svc.addBlock(db(), page.id, input, "bottom", env.MEDIA, "owner")).blocks.find((b) => b.type === "product")!.id;
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", buf(PNG_3x2), "Loaf");
    const p = await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/webp", buf(WEBP_LOSSY_7x5));
    const product = p.blocks.find((b) => b.id === id) as Extract<svc.BlockView, { type: "product" }>;
    expect(product.images.map((i) => [i.w, i.h])).toEqual([[3, 2], [7, 5]]);
    const edited = (await svc.updateBlock(db(), page.id, id, { images: [{ id: product.images[1]!.id, alt: "Crumb" }] }, env.MEDIA, "editor")).blocks.find((b) => b.id === id) as typeof product;
    expect(edited.images).toEqual([expect.objectContaining({ alt: "Crumb", w: 7, h: 5 })]);
  });

  it("keeps the logo's size in the header; a new logo without one, or no logo, drops it", async () => {
    const page = await freshPage();
    let p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", buf(PNG_3x2));
    expect(p.theme.header).toMatchObject({ logoKey: expect.stringMatching(/^covers\//), logoSize: { w: 3, h: 2 } });
    // Theme changes (and a new preset) keep it; a patch can't set it.
    p = await svc.setTheme(db(), page.id, applyThemePatch(p.theme, { preset: "noir", header: { layout: "classic", logoSize: { w: 999, h: 1 } } }));
    expect(p.theme.header!.logoSize).toEqual({ w: 3, h: 2 });
    // A cover photo is not a logo: its box is fixed.
    p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "coverKey", "image/webp", buf(WEBP_LOSSY_7x5));
    expect(p.theme.header!.logoSize).toEqual({ w: 3, h: 2 });
    p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", unreadable());
    expect(p.theme.header!.logoKey).toBeTruthy();
    expect(p.theme.header).not.toHaveProperty("logoSize");
    p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/jpeg", buf(JPEG_EXIF_TURNED_3x5));
    expect(p.theme.header!.logoSize).toEqual({ w: 3, h: 5 });
    p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", null, null);
    expect(p.theme.header).not.toHaveProperty("logoKey");
    expect(p.theme.header).not.toHaveProperty("logoSize");
  });

  it("reads themes stored with and without a logo size", () => {
    const header = { layout: "classic", shape: "circle", logoKey: "covers/p/logo.png" } as const;
    expect(resolveTheme({ ...THEME_PRESETS.clean, header }).header).toEqual(header);
    expect(resolveTheme({ ...THEME_PRESETS.clean, header: { ...header, logoSize: { w: 600, h: 200 } } }).header!.logoSize).toEqual({ w: 600, h: 200 });
    // A size without a logo isn't kept.
    expect(mergeTheme({ ...THEME_PRESETS.clean, header: { layout: "hero", shape: "circle", logoSize: { w: 1, h: 1 } } }, {}).header).toEqual({ layout: "hero", shape: "circle" });
  });
});
