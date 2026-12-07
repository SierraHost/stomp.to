import { describe, expect, it } from "vitest";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

async function withPage() {
  const cookie = await signIn();
  const handle = uniqueHandle();
  const res = await call("/api/page", { method: "POST", cookie, json: { handle } });
  expect(res.status).toBe(200);
  return { cookie, handle, page: (await res.json()) as PageView };
}

describe("editor API", () => {
  it("requires a session", async () => {
    expect((await call("/api/page/blocks", { method: "POST", json: { type: "header", text: "x" } })).status).toBe(401);
  });

  it("says how many connections the page can have", async () => {
    const { cookie } = await withPage();
    const res = await call("/api/page/connections", { cookie });
    expect(await res.json()).toMatchObject({ connections: [], limit: 5 });
  });

  it("checks handle availability", async () => {
    const { cookie, handle } = await withPage();
    const taken = await call(`/api/handle-available?h=${handle.toUpperCase()}`, { cookie });
    expect(await taken.json()).toEqual({ available: false, reason: "That handle is already taken." });
    const free = await call(`/api/handle-available?h=${uniqueHandle()}`, { cookie });
    expect(await free.json()).toEqual({ available: true });
    const bad = await call("/api/handle-available?h=ab", { cookie });
    expect((await bad.json()) as { available: boolean }).toMatchObject({ available: false });
  });

  it("builds a page end to end", async () => {
    const { cookie } = await withPage();
    let res = await call("/api/page/profile", { method: "PATCH", cookie, json: { displayName: "Dave K", bio: "Making things" } });
    expect(((await res.json()) as PageView).displayName).toBe("Dave K");

    await call("/api/page/blocks", { method: "POST", cookie, json: { type: "link", title: "Shop", url: "shop.example.com" } });
    res = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "link", title: "Blog", url: "https://blog.example.com" } });
    let page = (await res.json()) as PageView;
    expect(page.blocks.map((b) => (b.type === "link" ? b.title : ""))).toEqual(["Blog", "Shop"]);

    res = await call("/api/page/blocks/order", { method: "PUT", cookie, json: { ids: page.blocks.map((b) => b.id).reverse() } });
    page = (await res.json()) as PageView;
    expect(page.blocks.map((b) => (b.type === "link" ? b.title : ""))).toEqual(["Shop", "Blog"]);

    res = await call(`/api/page/blocks/${page.blocks[0]!.id}`, { method: "PATCH", cookie, json: { visible: false } });
    expect(((await res.json()) as PageView).blocks[0]!.visible).toBe(false);

    res = await call("/api/page/socials", { method: "POST", cookie, json: { url: "instagram.com/davek" } });
    page = (await res.json()) as PageView;
    expect(page.socials[0]).toMatchObject({ platform: "instagram", url: "https://instagram.com/davek" });

    res = await call("/api/page/theme", { method: "PUT", cookie, json: { preset: "sunset", button: { shape: "square" } } });
    page = (await res.json()) as PageView;
    expect(page.theme.preset).toBe("sunset");
    expect(page.theme.button.shape).toBe("square");
    expect(page.theme.bg.kind).toBe("gradient");

    res = await call("/api/page/badge", { method: "PUT", cookie, json: { show: false } });
    expect(((await res.json()) as PageView).showBadge).toBe(false);

    res = await call(`/api/page/blocks/${page.blocks[1]!.id}`, { method: "DELETE", cookie });
    expect(((await res.json()) as PageView).blocks).toHaveLength(1);
  });

  it("returns 400 invalid_input for bad bodies", async () => {
    const { cookie } = await withPage();
    const res = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "link", title: "x", url: "javascript:alert(1)" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_input" });
  });

  it("returns 404 no_page before a handle is claimed", async () => {
    const cookie = await signIn();
    const res = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "header", text: "x" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "no_page" });
  });

  it("uploads and serves an avatar", async () => {
    const { cookie } = await withPage();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const res = await call("/api/page/avatar", { method: "POST", cookie, headers: { "content-type": "image/png" }, body: png });
    expect(res.status).toBe(200);
    const page = (await res.json()) as PageView;
    expect(page.avatarUrl).toMatch(/^\/media\/avatars\/.+\.png$/);
    const media = await call(page.avatarUrl!);
    expect(media.status).toBe(200);
    expect(media.headers.get("content-type")).toBe("image/png");
    expect(media.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await media.arrayBuffer())).toEqual(png);
  });

  it("puts an image on a link, shows it as a card, and takes it off", async () => {
    const { cookie } = await withPage();
    const added = (await (await call("/api/page/blocks", { method: "POST", cookie, json: { type: "link", title: "Podcast", url: "example.com" } })).json()) as PageView;
    const id = added.blocks[0]!.id;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6]);
    const up = await call(`/api/page/blocks/${id}/image`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: png });
    expect(up.status).toBe(200);
    const link = ((await up.json()) as PageView).blocks[0]!;
    expect(link.type === "link" && link.imageUrl).toMatch(/^\/media\/thumbs\/.+\.png$/);
    expect((await call((link as { imageUrl: string }).imageUrl)).status).toBe(200);
    const card = await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie, json: { layout: "card" } });
    expect(((await card.json()) as PageView).blocks[0]).toMatchObject({ layout: "card" });
    const big = await call(`/api/page/blocks/${id}/image`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: new Uint8Array(20 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
    const off = await call(`/api/page/blocks/${id}/image`, { method: "DELETE", cookie });
    expect(((await off.json()) as PageView).blocks[0]).toMatchObject({ imageUrl: null, layout: "button" });
  });

  it("adds an FAQ, and a gallery with uploaded photos", async () => {
    const { cookie } = await withPage();
    const faq = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "faq", title: "FAQ", items: [{ q: "Shipping?", a: "Worldwide." }] } });
    expect(((await faq.json()) as PageView).blocks[0]).toMatchObject({ type: "faq", items: [{ q: "Shipping?", a: "Worldwide." }] });
    const created = (await (await call("/api/page/blocks", { method: "POST", cookie, json: { type: "gallery", title: "Studio" } })).json()) as PageView;
    const id = created.blocks[0]!.id;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 8]);
    await call(`/api/page/blocks/${id}/gallery?alt=${encodeURIComponent("The kiln")}`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: png });
    const two = (await (await call(`/api/page/blocks/${id}/gallery`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: png })).json()) as PageView;
    const gallery = two.blocks[0] as { images: { id: string; url: string; alt: string }[] };
    expect(gallery.images.map((i) => i.alt)).toEqual(["The kiln", ""]);
    expect((await call(gallery.images[0]!.url)).status).toBe(200);
    const kept = await call(`/api/page/blocks/${id}`, { method: "PATCH", cookie, json: { images: [{ id: gallery.images[1]!.id, alt: "Glaze" }] } });
    expect(((await kept.json()) as PageView).blocks[0]).toMatchObject({ images: [{ id: gallery.images[1]!.id, alt: "Glaze" }] });
    expect((await call(gallery.images[0]!.url)).status).toBe(404);
  });

  it("rejects large or non-image avatars", async () => {
    const { cookie } = await withPage();
    const big = await call("/api/page/avatar", { method: "POST", cookie, headers: { "content-type": "image/png" }, body: new Uint8Array(20 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
    const svg = await call("/api/page/avatar", { method: "POST", cookie, headers: { "content-type": "image/svg+xml" }, body: "<svg/>" });
    expect(svg.status).toBe(400);
  });
});

describe("import endpoint", () => {
  it("rejects sources that aren't Linktree", async () => {
    const { cookie } = await withPage();
    const res = await call("/api/page/import", { method: "POST", cookie, json: { source: "https://beacons.ai/someone" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "unsupported_source" });
  });
});

describe("upload limits and CSRF", () => {
  it("rejects an oversized avatar streamed without a content-length", async () => {
    const { cookie } = await withPage();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 21; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const res = await call("/api/page/avatar", { method: "POST", cookie, headers: { "content-type": "image/png" }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("refuses cross-site form-encoded writes", async () => {
    const { cookie } = await withPage();
    const res = await call("/api/page/blocks", {
      method: "POST",
      cookie,
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: JSON.stringify({ type: "header", text: "pwned" }),
    });
    expect(res.status).toBe(403);
  });
});
