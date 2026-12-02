import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { absoluteAvatar, publicProfile } from "../../src/worker/render/machine";
import { MEDIA_CACHE_CONTROL, mediaUrl, setMediaBase, storeImage, storeVideo, withOrigin } from "../../src/worker/services/media";
import { createPage, setAvatar } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// Tests run like local dev; each test that acts as production puts that back.
afterEach(() => setMediaBase({ DEV_MODE: "1" }));

describe("media links", () => {
  it("point at the media domain (MEDIA_URL) in production, and at the Worker's /media/ route locally or without one", () => {
    expect(mediaUrl("avatars/p/a.webp")).toBe("/media/avatars/p/a.webp");
    setMediaBase({ MEDIA_URL: "https://media.example.com" });
    expect(mediaUrl("avatars/p/a.webp")).toBe("https://media.example.com/avatars/p/a.webp");
    setMediaBase({});
    expect(mediaUrl("avatars/p/a.webp")).toBe("/media/avatars/p/a.webp");
  });

  it("are never prefixed twice when a full link is needed", () => {
    expect(withOrigin("https://media.example.com/a.webp", "https://links.example.com")).toBe("https://media.example.com/a.webp");
    expect(withOrigin("/media/a.webp", "https://links.example.com")).toBe("https://links.example.com/media/a.webp");
  });

  it("reach page views, share images and AI answers as full media domain links in production", async () => {
    setMediaBase({ MEDIA_URL: "https://media.example.com" });
    const page = await createPage(db(), await makeUser(), uniqueHandle("media"));
    await env.MEDIA.put(`avatars/${page.id}/me.png`, PNG);
    const view = await setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/me.png`);
    expect(view.avatarUrl).toBe(`https://media.example.com/avatars/${page.id}/me.png`);
    expect(absoluteAvatar(view, "https://links.example.com")).toBe(view.avatarUrl);
    expect(JSON.stringify(publicProfile(view, "https://links.example.com"))).not.toContain("https://links.example.comhttps");
  });

  it("uploads are kept a year by browsers and an hour by Cloudflare's edge", async () => {
    const image = await storeImage(env.MEDIA, "thumbs", "p1", "image/png", PNG.buffer);
    const video = await storeVideo(env.MEDIA, "p1", "video/mp4", new Uint8Array([0, 0, 0, 24]).buffer);
    for (const key of [image, video]) expect((await env.MEDIA.head(key))?.httpMetadata?.cacheControl).toBe(MEDIA_CACHE_CONTROL);
    expect(MEDIA_CACHE_CONTROL).toContain("s-maxage=3600");
  });
});
