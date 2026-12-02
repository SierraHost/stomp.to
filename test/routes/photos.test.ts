import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { PageView } from "../../src/app/api";
import { fetchImage, MAX_AVATAR_BYTES, setTestImages, sniffImageType } from "../../src/worker/services/media";
import { call, signIn, uniqueHandle } from "../helpers";

/** A PNG of random pixels: noise doesn't compress, so `width × height × 3` bytes is about its size. */
async function noisePng(width: number, height: number): Promise<Uint8Array> {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let i = 0; i < raw.length; i += 65536) crypto.getRandomValues(raw.subarray(i, Math.min(i + 65536, raw.length)));
  for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0; // filter: none
  const zipped = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zipped), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The start of an iPhone photo: a HEIF "ftyp" box with the "heic" brand. */
const HEIC = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheicmif1heic"), 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

/** Stands in for Cloudflare Images where the local one can't go (HEIC): records each call, answers with a tiny JPEG. */
function fakeImages() {
  const calls: { transform: unknown[]; output: unknown }[] = [];
  const binding = {
    info: async () => ({ format: "image/heic", fileSize: 0, width: 4032, height: 3024 }),
    input: () => {
      const call = { transform: [] as unknown[], output: undefined as unknown };
      calls.push(call);
      const chain = {
        transform: (t: unknown) => (call.transform.push(t), chain),
        draw: () => chain,
        output: async (o: { format: string }) => ((call.output = o), { contentType: () => o.format, image: () => new Blob([JPEG]).stream(), response: () => new Response(JPEG) }),
      };
      return chain;
    },
  };
  return { binding: binding as unknown as ImagesBinding, calls };
}

async function page() {
  const cookie = await signIn(`${uniqueHandle("pic")}@example.com`);
  await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pics") } });
  return cookie;
}

const upload = (cookie: string, path: string, type: string, body: Uint8Array) => call(path, { method: "POST", cookie, headers: { "content-type": type }, body: new Blob([new Uint8Array(body)]) });

afterEach(() => setTestImages(undefined));

describe("photos the device couldn't shrink are shrunk on the server", () => {
  it("stores a photo that's already small as it is, without using Cloudflare Images", async () => {
    const fake = fakeImages();
    setTestImages(fake.binding);
    const res = await upload(await page(), "/api/page/avatar", "image/jpeg", JPEG);
    expect(res.status).toBe(200);
    expect(((await res.json()) as PageView).avatarUrl).toMatch(/\.jpg$/);
    expect(fake.calls).toHaveLength(0);
  });

  it("makes a photo over 2 MB small with Cloudflare Images: a JPEG profile photo, a WebP gallery photo", async () => {
    const big = await noisePng(1100, 800);
    expect(big.byteLength).toBeGreaterThan(MAX_AVATAR_BYTES);
    const cookie = await page();
    const res = await upload(cookie, "/api/page/avatar", "image/png", big);
    expect(res.status).toBe(200);
    const avatar = ((await res.json()) as PageView).avatarUrl!;
    expect(avatar).toMatch(/\.jpg$/);
    const stored = await call(avatar);
    expect(stored.headers.get("content-type")).toBe("image/jpeg");
    expect((await stored.arrayBuffer()).byteLength).toBeLessThanOrEqual(MAX_AVATAR_BYTES);

    const block = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "gallery", title: "Kitchen" } });
    const id = ((await block.json()) as PageView).blocks.find((b) => b.type === "gallery")!.id;
    const added = await upload(cookie, `/api/page/blocks/${id}/gallery`, "image/png", big);
    expect(added.status).toBe(200);
    const gallery = ((await added.json()) as PageView).blocks.find((b) => b.id === id) as { images: { url: string; w?: number; h?: number }[] };
    expect(gallery.images[0]!.url).toMatch(/\.webp$/);
    // Its size is read from the WebP Cloudflare Images made, so the page can keep its space before it loads.
    expect(gallery.images[0]).toMatchObject({ w: 1100, h: 800 });
  });

  it("turns an iPhone (HEIC) photo into a JPEG, by its type or, with no type, by its first bytes", async () => {
    const fake = fakeImages();
    setTestImages(fake.binding);
    const cookie = await page();
    for (const type of ["image/heic", "application/octet-stream"]) {
      const res = await upload(cookie, "/api/page/avatar", type, HEIC);
      expect(res.status).toBe(200);
      expect(((await res.json()) as PageView).avatarUrl).toMatch(/\.jpg$/);
    }
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toMatchObject({ transform: [{ width: 800, height: 800, fit: "scale-down" }], output: { format: "image/jpeg" } });
  });

  it("refuses photos over 20 MB, and files that aren't photos, in plain words", async () => {
    const cookie = await page();
    const huge = await upload(cookie, "/api/page/avatar", "image/jpeg", new Uint8Array(20 * 1024 * 1024 + 1));
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ message: "Photos can be at most 20 MB." });
    const text = await upload(cookie, "/api/page/avatar", "text/plain", new TextEncoder().encode("hello"));
    expect(text.status).toBe(400);
    expect(await text.json()).toMatchObject({ message: "Upload a PNG, JPEG, WebP, GIF or HEIC photo." });
  });

  it("says so when a photo can't be read at all", async () => {
    const res = await upload(await page(), "/api/page/avatar", "image/png", new Uint8Array(3 * 1024 * 1024));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: "We couldn't read that photo. Try another one." });
  });
});

describe("photos the AI adds from links", () => {
  const respond = (body: BodyInit, type: string) => async () => new Response(body, { headers: { "content-type": type } });

  it("takes HEIC and photos up to 20 MB", async () => {
    expect((await fetchImage("https://cdn.example/IMG_1.HEIC", respond(HEIC, "image/heic"))).type).toBe("image/heic");
    expect((await fetchImage("https://cdn.example/big.png", respond(new Uint8Array(3 * 1024 * 1024), "image/png"))).body.byteLength).toBe(3 * 1024 * 1024);
    await expect(fetchImage("https://cdn.example/huge.png", respond(new Uint8Array(20 * 1024 * 1024 + 1), "image/png"))).rejects.toMatchObject({ code: "too_large" });
  });

  it("gives up on a download that doesn't finish in time, as on one that couldn't connect", async () => {
    const failed = { code: "invalid_input", message: "We couldn't download that image." };
    // No answer at all; the fetch is told to stop.
    let stopped = false;
    const silent = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => {
          stopped = true;
          reject(new Error("stopped"));
        }),
      );
    await expect(fetchImage("https://cdn.example/slow.png", silent, {}, 50)).rejects.toMatchObject(failed);
    expect(stopped).toBe(true);
    // Headers, then a body that never ends; and a fetch that ignores being told to stop.
    const dribble = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(JPEG) }), { headers: { "content-type": "image/jpeg" } });
    await expect(fetchImage("https://cdn.example/dribble.jpg", dribble, {}, 50)).rejects.toMatchObject(failed);
    await expect(fetchImage("https://cdn.example/deaf.jpg", () => new Promise<Response>(() => {}), {}, 50)).rejects.toMatchObject(failed);
    // In time, all is as before.
    expect((await fetchImage("https://cdn.example/ok.jpg", respond(JPEG, "image/jpeg"), {}, 1000)).type).toBe("image/jpeg");
  });

  it("knows a photo by its first bytes when the link says nothing useful", () => {
    expect(sniffImageType(HEIC)).toBe("image/heic");
    expect(sniffImageType(JPEG)).toBe("image/jpeg");
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImageType(new TextEncoder().encode("hello world!"))).toBeNull();
  });
});

// The local stand-in for Cloudflare Images is real: it's what shrinks the 2 MB+ PNG above.
it("runs with an Images binding", () => expect(env.IMAGES).toBeDefined());

describe("several gallery photos in one upload", () => {
  const PNG = (tag: string) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new TextEncoder().encode(tag)]);
  const send = (cookie: string, id: string, photos: { body: Uint8Array; type: string }[]) => {
    const form = new FormData();
    photos.forEach((p, i) => form.append("photo", new Blob([new Uint8Array(p.body)], { type: p.type }), `photo-${i}`));
    return call(`/api/page/blocks/${id}/gallery/photos`, { method: "POST", cookie, body: form });
  };
  async function galleryPage() {
    const cookie = await page();
    const block = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "gallery", title: "Kitchen" } });
    return { cookie, id: ((await block.json()) as PageView).blocks.find((b) => b.type === "gallery")!.id };
  }
  const images = (view: PageView, id: string) => (view.blocks.find((b) => b.id === id) as { images: { url: string }[] }).images;

  it("adds them in the order sent, and a photo with no type is known by its bytes", async () => {
    const { cookie, id } = await galleryPage();
    const res = await send(cookie, id, [
      { body: PNG("one"), type: "image/png" },
      { body: JPEG, type: "" },
      { body: PNG("three"), type: "image/png" },
    ]);
    expect(res.status).toBe(200);
    const urls = images((await res.json()) as PageView, id).map((i) => i.url);
    expect(urls.map((u) => u.split(".").pop())).toEqual(["png", "jpg", "png"]);
    expect(await (await call(urls[0]!)).text()).toContain("one");
    expect(await (await call(urls[2]!)).text()).toContain("three");
  });

  it("stops at the first photo that can't go in, keeping the ones before it, with that photo's error", async () => {
    const { cookie, id } = await galleryPage();
    const res = await send(cookie, id, [
      { body: PNG("kept"), type: "image/png" },
      { body: new TextEncoder().encode("UNSAFE"), type: "image/png" },
      { body: PNG("dropped"), type: "image/png" },
    ]);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "content_blocked" });
    const kept = images((await (await call("/api/page", { cookie })).json()) as PageView, id);
    expect(kept).toHaveLength(1);
    expect(await (await call(kept[0]!.url)).text()).toContain("kept");
  });

  it("takes one to four photos, as form fields named photo", async () => {
    const { cookie, id } = await galleryPage();
    const five = Array.from({ length: 5 }, (_, i) => ({ body: PNG(String(i)), type: "image/png" }));
    for (const photos of [[], five]) {
      const res = await send(cookie, id, photos);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ message: 'Send 1 to 4 photos as "photo" form fields.' });
    }
    const huge = await send(cookie, id, [{ body: new Uint8Array(20 * 1024 * 1024 + 70 * 1024), type: "image/png" }]);
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ message: "Photos can be at most 20 MB." });
  });
});
