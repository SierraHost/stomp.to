import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { setContentChecker } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { countRoundTrips, fakeChecker } from "../fixtures/checker";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = (tag = "") => new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new TextEncoder().encode(tag)]).buffer;
/** Starts with "UNSAFE", which the test checker refuses (test/setup.ts). It's a PNG by its declared type. */
const UNSAFE = new TextEncoder().encode("UNSAFE photo").buffer;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]).buffer;

afterEach(() => setContentChecker(fakeChecker));

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("save"));
const keys = async (prefix: string) => (await env.MEDIA.list({ prefix })).objects.map((o) => o.key);
const galleryOf = (page: svc.PageView, id: string) => page.blocks.find((b) => b.id === id) as Extract<svc.BlockView, { type: "gallery" }>;
const cardOf = (page: svc.PageView) => page.blocks.find((b) => b.type === "contact") as Extract<svc.BlockView, { type: "contact" }>;

async function gallery(pageId: string) {
  return (await svc.addBlock(db(), pageId, { type: "gallery", title: "Studio" })).blocks.find((b) => b.type === "gallery")!.id;
}

describe("profile photo, header and background saves", () => {
  it("set the profile photo and video in one read and one write, taking the card's copy off", async () => {
    const page = await freshPage();
    const card = cardOf(await svc.addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    const copy = cardOf(await svc.setBlockImage(db(), env.MEDIA, page.id, card.id, "image/jpeg", JPEG)).photoUrl!.slice("/media/".length);
    await env.MEDIA.put(`avatars/${page.id}/old.png`, new Uint8Array(PNG()));
    await env.MEDIA.put(`avatars/${page.id}/new.png`, new Uint8Array(PNG()));
    await env.MEDIA.put(`motion/${page.id}/v.mp4`, new Uint8Array([0, 0, 0, 24]));
    const counted = countRoundTrips(env.DB);
    const after = await svc.setAvatar(counted.db, env.MEDIA, page.id, `avatars/${page.id}/new.png`, `motion/${page.id}/v.mp4`);
    // Read the page and card; save both and read the page back in one batch, its settings beside it.
    expect(counted.trips).toBeLessThanOrEqual(3);
    expect(after.avatarUrl).toBe(`/media/avatars/${page.id}/new.png`);
    expect(after.theme.header?.videoKey).toBe(`motion/${page.id}/v.mp4`);
    expect(cardOf(after).photoUrl).toBeNull();
    expect(await keys(`avatars/${page.id}/`)).toEqual([`avatars/${page.id}/new.png`]);
    expect(await env.MEDIA.head(copy)).toBeNull();
    // What was saved is what's read back.
    expect(await svc.getPageById(db(), page.id)).toEqual(after);

    // Taking the photo off removes the video and its file too.
    const cleared = await svc.setAvatar(db(), env.MEDIA, page.id, null);
    expect(cleared.avatarUrl).toBeNull();
    expect(cleared.theme.header?.videoKey).toBeUndefined();
    expect(await keys(`avatars/${page.id}/`)).toEqual([]);
    expect(await env.MEDIA.head(`motion/${page.id}/v.mp4`)).toBeNull();
  });

  it("set the cover and background with one read and one write, deleting the files they replace", async () => {
    const page = await freshPage();
    const counted = countRoundTrips(env.DB);
    const first = await svc.setHeaderImage(counted.db, env.MEDIA, page.id, "coverKey", "image/png", PNG());
    expect(counted.trips).toBeLessThanOrEqual(3);
    const cover = first.theme.header!.coverKey!;
    expect(await env.MEDIA.head(cover)).not.toBeNull();
    const second = await svc.setHeaderImage(db(), env.MEDIA, page.id, "coverKey", "image/png", PNG());
    expect(second.theme.header!.coverKey).not.toBe(cover);
    expect(await env.MEDIA.head(cover)).toBeNull();

    counted.reset();
    const video = await svc.setBackdrop(counted.db, env.MEDIA, page.id, { image: { type: "image/png", body: PNG() }, video: { type: "video/mp4", body: new Uint8Array([0, 0, 0, 24]).buffer } });
    // At most one more for the review queue (a video's other frames aren't checked), which may run after the answer.
    expect(counted.trips).toBeLessThanOrEqual(4);
    const { imageKey, videoKey } = video.theme.backdrop!;
    await svc.setBackdrop(db(), env.MEDIA, page.id, { image: { type: "image/png", body: PNG() } });
    // Both of the video background's files go together.
    expect(await env.MEDIA.head(imageKey)).toBeNull();
    expect(await env.MEDIA.head(videoKey!)).toBeNull();
    expect(await svc.getPageById(db(), page.id)).toMatchObject({ theme: { backdrop: { kind: "image" } } });
  });
});

describe("several gallery photos at once", () => {
  it("adds them in order with one write, checking them side by side", async () => {
    const page = await freshPage();
    const id = await gallery(page.id);
    // Each check waits until all three have started: checked one after another, this would never finish.
    let started = 0;
    let open!: () => void;
    const allStarted = new Promise<void>((resolve) => (open = resolve));
    setContentChecker({
      ...fakeChecker,
      image: async (...args) => {
        if (++started === 3) open();
        await allStarted;
        return fakeChecker.image(...args);
      },
    });
    const counted = countRoundTrips(env.DB);
    const after = await svc.addGalleryImages(counted.db, env.MEDIA, page.id, id, [
      { contentType: "image/png", body: PNG("a"), alt: "First" },
      { contentType: "image/png", body: PNG("b") },
      { contentType: "image/png", body: PNG("c"), alt: "Third" },
    ]);
    // The block, the block again just before writing, then the write with the page read back (settings beside it).
    expect(counted.trips).toBeLessThanOrEqual(4);
    expect(galleryOf(after, id).images.map((i) => i.alt)).toEqual(["First", "", "Third"]);
    expect(await keys(`gallery/${page.id}/`)).toHaveLength(3);
  });

  it("stops at the first photo that can't go in, as one at a time would: the ones before it stay", async () => {
    const page = await freshPage();
    const id = await gallery(page.id);
    await expect(
      svc.addGalleryImages(db(), env.MEDIA, page.id, id, [
        { contentType: "image/png", body: PNG("a"), alt: "Kept" },
        { contentType: "image/png", body: UNSAFE },
        { contentType: "image/png", body: PNG("c"), alt: "Not added" },
      ]),
    ).rejects.toMatchObject({ code: "content_blocked" });
    const after = await svc.getPageById(db(), page.id);
    expect(galleryOf(after, id).images.map((i) => i.alt)).toEqual(["Kept"]);
    // The third was checked and stored alongside, then deleted: only the kept photo's file is left.
    expect(await keys(`gallery/${page.id}/`)).toEqual([galleryOf(after, id).images[0]!.url.slice("/media/".length)]);

    // Words are checked first, as before.
    await expect(svc.addGalleryImages(db(), env.MEDIA, page.id, id, [{ contentType: "image/png", body: PNG(), alt: "unsafe-test" }])).rejects.toMatchObject({ code: "content_blocked" });
    expect(galleryOf(await svc.getPageById(db(), page.id), id).images).toHaveLength(1);
  });

  it("adds what fits when the gallery fills up, and refuses the rest in the same words", async () => {
    const page = await freshPage();
    const id = await gallery(page.id);
    const fill = (n: number) =>
      env.DB.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.images', json(?)) WHERE id = ?")
        .bind(JSON.stringify(Array.from({ length: n }, (_, i) => ({ key: `gallery/${page.id}/filler${i}.png`, alt: "" }))), id)
        .run();
    const photos = (...alts: string[]) => alts.map((alt, i) => ({ contentType: "image/png", body: PNG(alt + i), alt }));
    // A gallery holds 100. With room for two, three are sent: the first two go in, the third is refused unstored.
    await fill(98);
    await expect(svc.addGalleryImages(db(), env.MEDIA, page.id, id, photos("A", "B", "C"))).rejects.toMatchObject({ code: "limit_reached", message: "A gallery holds up to 100 images." });
    let images = galleryOf(await svc.getPageById(db(), page.id), id).images;
    expect(images).toHaveLength(100);
    expect(images.slice(-2).map((i) => i.alt)).toEqual(["A", "B"]);
    expect(await keys(`gallery/${page.id}/`)).toHaveLength(2);

    // With room for two, two are sent, and another photo lands while they're checked: one goes in, and the other's
    // file is deleted.
    await fill(98);
    for (const key of await keys(`gallery/${page.id}/`)) await env.MEDIA.delete(key);
    setContentChecker({ ...fakeChecker, image: async (...args) => ((await fill(99)), fakeChecker.image(...args)) });
    await expect(svc.addGalleryImages(db(), env.MEDIA, page.id, id, photos("D", "E"))).rejects.toMatchObject({ code: "limit_reached" });
    images = galleryOf(await svc.getPageById(db(), page.id), id).images;
    expect(images).toHaveLength(100);
    expect(images.at(-1)!.alt).toBe("D");
    expect(await keys(`gallery/${page.id}/`)).toEqual([images.at(-1)!.url.slice("/media/".length)]);
  });

  it("adds none and deletes every file when the gallery keeps changing underneath", async () => {
    const page = await freshPage();
    const id = await gallery(page.id);
    // Another change lands just before each of the two writes it tries.
    let left = 2;
    const busy = new Proxy(env.DB, {
      get: (t, k) =>
        k === "batch"
          ? async (statements: D1PreparedStatement[]) => {
              if (left-- > 0) await t.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.title', ?) WHERE id = ?").bind(`Changed ${left}`, id).run();
              return t.batch(statements);
            }
          : typeof Reflect.get(t, k) === "function"
            ? Reflect.get(t, k).bind(t)
            : Reflect.get(t, k),
    });
    await expect(
      svc.addGalleryImages(getDb(busy), env.MEDIA, page.id, id, [
        { contentType: "image/png", body: PNG("a") },
        { contentType: "image/png", body: PNG("b") },
      ]),
    ).rejects.toMatchObject({ code: "conflict", message: "This gallery just changed. Try again." });
    expect(galleryOf(await svc.getPageById(db(), page.id), id)).toMatchObject({ title: "Changed 0", images: [] });
    expect(await keys(`gallery/${page.id}/`)).toEqual([]);
  });
});
