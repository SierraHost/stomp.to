import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ServiceError } from "../../src/worker/errors";
import {
  addBlock, addSocial, createPage, getPageByHandle, removeBlock, removeBlockImage, removeSocial,
  reorderBlocks, reorderSocials, setBlockImage, setTheme, updateBlock, updateProfile, addGalleryImage,
} from "../../src/worker/services/pages";
import { THEME_PRESETS } from "../../src/shared/themes";
import { blockInputSchema, blockPatchSchema } from "../../src/shared/schema";
import { db, makeUser, uniqueHandle } from "../helpers";
import { accessiblePages, MAX_OWNED_PAGES, ownedPageCount } from "../../src/worker/services/members";
import { asc, eq } from "drizzle-orm";
import { contacts, pages } from "../../src/worker/db/schema";

async function freshPage() {
  const userId = await makeUser();
  const page = await createPage(db(), userId, uniqueHandle());
  return { userId, page };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};

describe("createPage", () => {
  it("creates a page findable case-insensitively, defaulting the name to the handle", async () => {
    const userId = await makeUser();
    const handle = uniqueHandle("dave");
    await createPage(db(), userId, `  @${handle.toUpperCase()} `);
    const page = await getPageByHandle(db(), handle.toUpperCase());
    expect(page?.handle).toBe(handle);
    expect(page?.displayName).toBe(handle);
    expect(page?.theme.preset).toBe("clean");
    expect((await accessiblePages(db(), userId)).map((p) => [p.pageId, p.role])).toEqual([[page?.id, "owner"]]);
  });

  it("rejects taken and invalid handles", async () => {
    const { page } = await freshPage();
    expect(await code(createPage(db(), await makeUser(), page.handle))).toBe("handle_taken");
    expect(await code(createPage(db(), await makeUser(), "edit"))).toBe("handle_invalid");
  });

  it(`gives one account up to ${MAX_OWNED_PAGES} pages, oldest first`, async () => {
    const { userId, page } = await freshPage();
    const second = await createPage(db(), userId, uniqueHandle());
    await env.DB.prepare("UPDATE pages SET created_at = ? WHERE id = ?").bind(Date.now() + 1000, second.id).run();
    expect((await accessiblePages(db(), userId)).map((p) => p.pageId)).toEqual([page.id, second.id]);
    for (let i = 2; i < MAX_OWNED_PAGES; i++) await createPage(db(), userId, uniqueHandle());
    expect(await ownedPageCount(db(), userId)).toBe(MAX_OWNED_PAGES);
    expect(await code(createPage(db(), userId, uniqueHandle()))).toBe("limit_reached");
  });

  it("gives one account as many pages as it's told: PLAN_LIMITS' number, from the editor and AI apps", async () => {
    const { userId } = await freshPage();
    await createPage(db(), userId, uniqueHandle(), 2);
    await expect(createPage(db(), userId, uniqueHandle(), 2)).rejects.toMatchObject({ code: "limit_reached", message: "An account can own up to 2 pages." });
  });
});

describe("blocks", () => {
  it("adds new blocks to the top by default and to the bottom on request", async () => {
    const { page } = await freshPage();
    await addBlock(db(), page.id, { type: "link", title: "A", url: "https://a.com/" });
    await addBlock(db(), page.id, { type: "link", title: "B", url: "https://b.com/" });
    const after = await addBlock(db(), page.id, { type: "header", text: "C" }, "bottom");
    expect(after.blocks.map((b) => (b.type === "header" ? b.text : b.type === "link" ? b.title : ""))).toEqual(["B", "A", "C"]);
  });

  it("reorders, and rejects an order that is not a permutation", async () => {
    const { page } = await freshPage();
    for (const t of ["1", "2", "3"]) await addBlock(db(), page.id, { type: "link", title: t, url: "https://x.com/" }, "bottom");
    const current = (await getPageByHandle(db(), page.handle))!;
    const reversed = current.blocks.map((b) => b.id).reverse();
    const after = await reorderBlocks(db(), page.id, reversed);
    expect(after.blocks.map((b) => b.id)).toEqual(reversed);
    expect(await code(reorderBlocks(db(), page.id, reversed.slice(1)))).toBe("invalid_order");
    expect(await code(reorderBlocks(db(), page.id, [...reversed.slice(1), "nope"]))).toBe("invalid_order");
  });

  it("updates fields that match the block type and hides blocks", async () => {
    const { page } = await freshPage();
    const withLink = await addBlock(db(), page.id, { type: "link", title: "Old", url: "https://a.com/" });
    const id = withLink.blocks[0]!.id;
    const after = await updateBlock(db(), page.id, id, { title: "New", visible: false });
    expect(after.blocks[0]).toMatchObject({ id, type: "link", title: "New", url: "https://a.com/", visible: false });
  });

  it("rejects an embed update to a non-embeddable url", async () => {
    const { page } = await freshPage();
    const p = await addBlock(db(), page.id, { type: "embed", url: "https://youtu.be/dQw4w9WgXcQ" });
    expect(await code(updateBlock(db(), page.id, p.blocks[0]!.id, { url: "https://example.com/" }))).toBe("invalid_input");
  });

  it("cannot touch another page's blocks", async () => {
    const a = await freshPage();
    const b = await freshPage();
    const withBlock = await addBlock(db(), a.page.id, { type: "link", title: "A", url: "https://a.com/" });
    const blockId = withBlock.blocks[0]!.id;
    expect(await code(removeBlock(db(), b.page.id, blockId))).toBe("not_found");
    expect(await code(updateBlock(db(), b.page.id, blockId, { title: "x" }))).toBe("not_found");
  });

  it("caps a page at 100 blocks", async () => {
    const { page } = await freshPage();
    const { blocks } = await import("../../src/worker/db/schema");
    const { newId } = await import("../../src/worker/db/client");
    // D1 allows at most 100 bound parameters per statement, so insert in chunks.
    for (let chunk = 0; chunk < 10; chunk++) {
      await db()
        .insert(blocks)
        .values(Array.from({ length: 10 }, (_, i) => ({ id: newId(), pageId: page.id, type: "header" as const, position: chunk * 10 + i, dataJson: '{"text":"x"}' })));
    }
    expect(await code(addBlock(db(), page.id, { type: "header", text: "one too many" }))).toBe("limit_reached");
  });
});

describe("socials", () => {
  it("keeps one social per platform, replacing the url", async () => {
    const { page } = await freshPage();
    await addSocial(db(), page.id, "https://instagram.com/a");
    const after = await addSocial(db(), page.id, "https://www.instagram.com/b");
    expect(after.socials).toHaveLength(1);
    expect(after.socials[0]).toMatchObject({ platform: "instagram", url: "https://www.instagram.com/b" });
  });

  it("allows several websites, appends in order, reorders and removes", async () => {
    const { page } = await freshPage();
    await addSocial(db(), page.id, "https://a.com/");
    await addSocial(db(), page.id, "https://b.com/");
    const p = await addSocial(db(), page.id, "https://tiktok.com/@x");
    expect(p.socials.map((s) => s.platform)).toEqual(["website", "website", "tiktok"]);
    const reordered = await reorderSocials(db(), page.id, p.socials.map((s) => s.id).reverse());
    expect(reordered.socials[0]!.platform).toBe("tiktok");
    const removed = await removeSocial(db(), page.id, reordered.socials[0]!.id);
    expect(removed.socials).toHaveLength(2);
  });
});

describe("profile and theme", () => {
  it("updates only provided fields", async () => {
    const { page } = await freshPage();
    await updateProfile(db(), page.id, { displayName: "Dave" });
    const after = await updateProfile(db(), page.id, { bio: "hi" });
    expect(after.displayName).toBe("Dave");
    expect(after.bio).toBe("hi");
  });

  it("stores a theme", async () => {
    const { page } = await freshPage();
    const after = await setTheme(db(), page.id, THEME_PRESETS.neon);
    expect(after.theme).toEqual(THEME_PRESETS.neon);
  });
});

describe("spotlight, schedules and music buttons", () => {
  const music = (title = "Song") => ({
    type: "music" as const,
    kind: "track" as const,
    title,
    artist: "Artist",
    coverKey: null,
    links: [{ service: "spotify", url: "https://open.spotify.com/track/abc" }],
  });

  it("keeps the spotlight on one link or music button at a time", async () => {
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "link", title: "A", url: "https://a.example.com/", spotlight: true });
    p = await addBlock(db(), page.id, { ...music(), spotlight: true });
    expect(p.blocks.filter((b) => b.spotlight).map((b) => b.type)).toEqual(["music"]);
    const link = p.blocks.find((b) => b.type === "link")!;
    p = await updateBlock(db(), page.id, link.id, { spotlight: true });
    expect(p.blocks.filter((b) => b.spotlight).map((b) => b.id)).toEqual([link.id]);
    p = await addBlock(db(), page.id, { type: "header", text: "Section" });
    const header = p.blocks.find((b) => b.type === "header")!;
    expect(await code(updateBlock(db(), page.id, header.id, { spotlight: true }))).toBe("invalid_input");
  });

  it("schedules a block, clears one date at a time, and refuses an end before the start", async () => {
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "link", title: "Sale", url: "https://shop.example.com/", startsAt: "2026-11-28T08:00:00.000Z", endsAt: "2026-11-30T08:00:00.000Z" });
    const id = p.blocks[0]!.id;
    expect(p.blocks[0]).toMatchObject({ startsAt: "2026-11-28T08:00:00.000Z", endsAt: "2026-11-30T08:00:00.000Z" });
    p = await updateBlock(db(), page.id, id, { startsAt: null });
    expect(p.blocks[0]).toMatchObject({ startsAt: null, endsAt: "2026-11-30T08:00:00.000Z" });
    expect(await code(updateBlock(db(), page.id, id, { startsAt: "2026-12-05T00:00:00.000Z" }))).toBe("invalid_input");
  });

  it("stores music buttons, edits their title and links, and deletes their cover with them", async () => {
    const { page } = await freshPage();
    const key = `covers/${page.id}/test.jpg`;
    await env.MEDIA.put(key, new Uint8Array([1, 2, 3]));
    let p = await addBlock(db(), page.id, { ...music("Old title"), coverKey: key });
    const b = p.blocks[0]!;
    expect(b).toMatchObject({ type: "music", title: "Old title", coverUrl: `/media/${key}` });
    p = await updateBlock(db(), page.id, b.id, {
      title: "New title",
      links: [
        { service: "tidal", url: "https://tidal.com/browse/track/1" },
        { service: "spotify", url: "https://open.spotify.com/track/abc" },
      ],
    });
    const after = p.blocks[0]!;
    expect(after.type === "music" && after.links.map((l) => l.service)).toEqual(["spotify", "tidal"]);
    expect(after.type === "music" && after.title).toBe("New title");
    expect(await code(updateBlock(db(), page.id, b.id, { links: [] }))).toBe("invalid_input");
    expect(await code(updateBlock(db(), page.id, b.id, { url: "https://open.spotify.com/track/other" }))).toBe("invalid_input");
    await removeBlock(db(), page.id, b.id, env.MEDIA);
    expect(await env.MEDIA.get(key)).toBeNull();
  });
});

describe("rows of posts", () => {
  it("stores a row, replaces its links and title, and refuses links on other blocks", async () => {
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "posts", layout: "carousel", title: "", urls: ["https://www.instagram.com/p/C9abcDEFgh1/"] });
    const row = p.blocks[0]!;
    expect(row).toMatchObject({ type: "posts", title: "", urls: ["https://www.instagram.com/p/C9abcDEFgh1/"] });
    p = await updateBlock(db(), page.id, row.id, { rowTitle: "Latest", urls: ["https://www.tiktok.com/@a/video/7301234567890123456", "https://www.instagram.com/p/C9abcDEFgh1/"] });
    expect(p.blocks[0]).toMatchObject({ title: "Latest", urls: ["https://www.tiktok.com/@a/video/7301234567890123456", "https://www.instagram.com/p/C9abcDEFgh1/"] });
    p = await updateBlock(db(), page.id, row.id, { rowTitle: "" });
    expect(p.blocks[0]).toMatchObject({ title: "" });
    p = await addBlock(db(), page.id, { type: "link", title: "L", url: "https://l.example.com/" });
    const link = p.blocks.find((b) => b.type === "link")!;
    expect(await code(updateBlock(db(), page.id, link.id, { urls: ["https://www.instagram.com/p/C9abcDEFgh1/"] }))).toBe("invalid_input");
  });
});

describe("link images and big cards", () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).buffer;
  const keyOf = (url: string | null) => url!.replace(/^\/media\//, "");

  it("puts an image on a link, replaces it, and deletes the old file", async () => {
    const { page } = await freshPage();
    const withLink = await addBlock(db(), page.id, { type: "link", title: "Podcast", url: "https://example.com/pod" });
    const id = withLink.blocks[0]!.id;
    const first = (await setBlockImage(db(), env.MEDIA, page.id, id, "image/png", png)).blocks[0]!;
    expect(first.type === "link" && first.imageUrl).toMatch(new RegExp(`^/media/thumbs/${page.id}/.+\\.png$`));
    expect(first.type === "link" && first.layout).toBe("button");
    const firstKey = keyOf(first.type === "link" ? first.imageUrl : null);
    expect(await env.MEDIA.head(firstKey)).not.toBeNull();
    const second = (await setBlockImage(db(), env.MEDIA, page.id, id, "image/png", png)).blocks[0]!;
    expect(second.type === "link" && second.imageUrl).not.toBe(first.type === "link" && first.imageUrl);
    expect(await env.MEDIA.head(firstKey)).toBeNull();
  });

  it("shows a link as a swipeable card only when it has an image, and drops it with the image", async () => {
    const { page } = await freshPage();
    const id = (await addBlock(db(), page.id, { type: "link", title: "Guide", url: "https://example.com/guide" })).blocks[0]!.id;
    expect(await code(updateBlock(db(), page.id, id, { layout: "swipe" }))).toBe("invalid_input");
    await setBlockImage(db(), env.MEDIA, page.id, id, "image/webp", png);
    const swipe = (await updateBlock(db(), page.id, id, { layout: "swipe" })).blocks[0]!;
    expect(swipe.type === "link" && swipe.layout).toBe("swipe");
    const back = (await updateBlock(db(), page.id, id, { layout: "card" })).blocks[0]!;
    expect(back.type === "link" && back.layout).toBe("card");
    await updateBlock(db(), page.id, id, { layout: "swipe" });
    const plain = (await removeBlockImage(db(), env.MEDIA, page.id, id)).blocks[0]!;
    expect(plain.type === "link" && plain.layout).toBe("button");
  });

  it("shows a link as a big card only when it has an image, and drops the card with the image", async () => {
    const { page } = await freshPage();
    const id = (await addBlock(db(), page.id, { type: "link", title: "Podcast", url: "https://example.com/pod" })).blocks[0]!.id;
    expect(await code(updateBlock(db(), page.id, id, { layout: "card" }))).toBe("invalid_input");
    await setBlockImage(db(), env.MEDIA, page.id, id, "image/webp", png);
    const card = (await updateBlock(db(), page.id, id, { layout: "card" })).blocks[0]!;
    expect(card.type === "link" && card.layout).toBe("card");
    const key = keyOf(card.type === "link" ? card.imageUrl : null);
    const plain = (await removeBlockImage(db(), env.MEDIA, page.id, id)).blocks[0]!;
    expect(plain.type === "link" && [plain.imageUrl, plain.layout]).toEqual([null, "button"]);
    expect(await env.MEDIA.head(key)).toBeNull();
  });

  it("only links take images, uploads must be images, and deleting a link deletes its image", async () => {
    const { page } = await freshPage();
    const header = (await addBlock(db(), page.id, { type: "header", text: "Shop" })).blocks[0]!.id;
    expect(await code(setBlockImage(db(), env.MEDIA, page.id, header, "image/png", png))).toBe("invalid_input");
    const id = (await addBlock(db(), page.id, { type: "link", title: "x", url: "https://example.com" })).blocks[0]!.id;
    expect(await code(setBlockImage(db(), env.MEDIA, page.id, id, "text/html", png))).toBe("invalid_input");
    const img = (await setBlockImage(db(), env.MEDIA, page.id, id, "image/jpeg", png)).blocks.find((b) => b.id === id)!;
    const key = keyOf(img.type === "link" ? img.imageUrl : null);
    await removeBlock(db(), page.id, id, env.MEDIA);
    expect(await env.MEDIA.head(key)).toBeNull();
  });
});

describe("FAQs and image galleries", () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]).buffer;

  it("stores an FAQ, replaces its questions and title, and refuses bad ones", async () => {
    const { page } = await freshPage();
    const items = [{ q: "Do you ship abroad?", a: "Yes, to the EU and UK." }, { q: "Can I return a mug?", a: "Within 30 days." }];
    const faq = (await addBlock(db(), page.id, { type: "faq", title: "Questions", items })).blocks[0]!;
    expect(faq).toMatchObject({ type: "faq", title: "Questions", items });
    const edited = (await updateBlock(db(), page.id, faq.id, { faqs: [items[1]!], rowTitle: "" })).blocks[0]!;
    expect(edited).toMatchObject({ type: "faq", title: "", items: [items[1]] });
    expect(blockPatchSchema.safeParse({ faqs: [] }).success).toBe(false);
    expect(blockPatchSchema.safeParse({ faqs: [{ q: "", a: "x" }] }).success).toBe(false);
    const link = (await addBlock(db(), page.id, { type: "link", title: "x", url: "https://example.com" })).blocks[0]!;
    expect(await code(updateBlock(db(), page.id, link.id, { faqs: items }))).toBe("invalid_input");
  });

  it("holds up to 100 questions", async () => {
    const { page } = await freshPage();
    const many = Array.from({ length: 100 }, (_, i) => ({ q: `Question ${i}?`, a: "Yes." }));
    expect((await addBlock(db(), page.id, { type: "faq", title: "", items: many })).blocks[0]).toMatchObject({ type: "faq" });
    expect(blockInputSchema.safeParse({ type: "faq", items: many }).success).toBe(true);
    expect(blockInputSchema.safeParse({ type: "faq", items: [...many, { q: "One more?", a: "No." }] }).success).toBe(false);
  });

  it("adds images to a gallery, reorders, retitles and removes them, deleting removed files", async () => {
    const { page } = await freshPage();
    const id = (await addBlock(db(), page.id, { type: "gallery", title: "Studio" })).blocks[0]!.id;
    await addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", png, "Mugs on a shelf");
    await addGalleryImage(db(), env.MEDIA, page.id, id, "image/webp", png);
    const g = (await addGalleryImage(db(), env.MEDIA, page.id, id, "image/jpeg", png)).blocks[0]!;
    if (g.type !== "gallery") throw new Error("not a gallery");
    expect(g.images).toHaveLength(3);
    expect(g.images[0]).toMatchObject({ alt: "Mugs on a shelf", url: expect.stringMatching(new RegExp(`^/media/gallery/${page.id}/`)) });
    const [a, b, c] = g.images;
    const after = (await updateBlock(db(), page.id, id, { images: [{ id: c!.id, alt: "Kiln" }, { id: a!.id, alt: a!.alt }] }, env.MEDIA)).blocks[0]!;
    expect(after.type === "gallery" && after.images.map((i) => [i.id, i.alt])).toEqual([[c!.id, "Kiln"], [a!.id, "Mugs on a shelf"]]);
    expect(await env.MEDIA.head(b!.url.replace("/media/", ""))).toBeNull();
    expect(await code(updateBlock(db(), page.id, id, { images: [{ id: "someone-elses.png", alt: "" }] }, env.MEDIA))).toBe("invalid_input");
    await removeBlock(db(), page.id, id, env.MEDIA);
    expect(await env.MEDIA.head(a!.url.replace("/media/", ""))).toBeNull();
  });

  it("only galleries take gallery images", async () => {
    const { page } = await freshPage();
    const id = (await addBlock(db(), page.id, { type: "header", text: "Shop" })).blocks[0]!.id;
    expect(await code(addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", png))).toBe("invalid_input");
  });
});

describe("link animations", () => {
  it("sets, changes and clears an animation on links and music buttons only", async () => {
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    const id = p.blocks[0]!.id;
    expect(p.blocks[0]!.animation).toBeNull();
    p = await updateBlock(db(), page.id, id, { animation: "pulse" });
    expect(p.blocks[0]!.animation).toBe("pulse");
    p = await updateBlock(db(), page.id, id, { animation: "glow" });
    expect(p.blocks[0]!.animation).toBe("glow");
    p = await updateBlock(db(), page.id, id, { animation: null });
    expect(p.blocks[0]!.animation).toBeNull();
    const header = (await addBlock(db(), page.id, { type: "header", text: "Shop" })).blocks[0]!.id;
    await expect(updateBlock(db(), page.id, header, { animation: "bounce" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(blockPatchSchema.safeParse({ animation: "spin" }).success).toBe(false);
  });
});

describe("code-locked links", () => {
  it("locks a link with a code, checks codes, and unlocks", async () => {
    const { unlockLink } = await import("../../src/worker/services/pages");
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "link", title: "Members", url: "https://members.example.com/" });
    const id = p.blocks[0]!.id;
    p = await updateBlock(db(), page.id, id, { lockCode: "Spring24" });
    expect(p.blocks[0]).toMatchObject({ type: "link", locked: true });
    expect(await unlockLink(db(), page.id, id, " spring24 ")).toBe("https://members.example.com/");
    expect(await unlockLink(db(), page.id, id, "nope")).toBeNull();
    p = await updateBlock(db(), page.id, id, { lockCode: null });
    expect(p.blocks[0]).toMatchObject({ locked: false });
    expect(await unlockLink(db(), page.id, id, "spring24")).toBeNull();
    const header = (await addBlock(db(), page.id, { type: "header", text: "Club" })).blocks[0]!.id;
    await expect(updateBlock(db(), page.id, header, { lockCode: "abc" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(blockPatchSchema.safeParse({ lockCode: "ab" }).success).toBe(false);
  });
});

describe("header layouts, cover and logo", () => {
  it("keeps the header and its photos when the theme changes, and swaps photos cleanly", async () => {
    const { setHeaderImage, setTheme } = await import("../../src/worker/services/pages");
    const { applyThemePatch } = await import("../../src/shared/themes");
    const { page } = await freshPage();
    const png = new Uint8Array([137, 80, 78, 71]).buffer;
    let p = await setTheme(db(), page.id, applyThemePatch(page.theme, { header: { layout: "banner", shape: "arch" } }));
    p = await setHeaderImage(db(), env.MEDIA, page.id, "coverKey", "image/png", png);
    const cover = p.theme.header!.coverKey!;
    expect(cover).toMatch(new RegExp(`^covers/${page.id}/`));
    p = await setTheme(db(), page.id, applyThemePatch(p.theme, { preset: "noir", header: { coverKey: "covers/other/x.png" } }));
    expect(p.theme.header).toEqual({ layout: "banner", shape: "arch", coverKey: cover });
    p = await setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", png);
    expect(p.theme.header!.logoKey).toBeTruthy();
    p = await setHeaderImage(db(), env.MEDIA, page.id, "coverKey", null, null);
    expect(p.theme.header!.coverKey).toBeUndefined();
    expect(await env.MEDIA.get(cover)).toBeNull();
  });
});

describe("photo and video backgrounds", () => {
  it("sets a photo, tunes it, swaps in a video (flagged for review) and removes it with its files", async () => {
    const { setBackdrop, setTheme } = await import("../../src/worker/services/pages");
    const { applyThemePatch } = await import("../../src/shared/themes");
    const { reports } = await import("../../src/worker/db/schema");
    const { eq } = await import("drizzle-orm");
    const { page } = await freshPage();
    const png = new Uint8Array([137, 80, 78, 71]).buffer;
    let p = await setBackdrop(db(), env.MEDIA, page.id, { image: { type: "image/png", body: png } });
    expect(p.theme.backdrop).toMatchObject({ kind: "image", blur: 0, dim: 25, focusX: 50, focusY: 50 });
    p = await setTheme(db(), page.id, applyThemePatch(p.theme, { backdrop: { blur: 8, dim: 40, focusX: 20 } }));
    p = await setTheme(db(), page.id, applyThemePatch(p.theme, { preset: "aurora" }));
    expect(p.theme.backdrop).toMatchObject({ blur: 8, dim: 40, focusX: 20 });
    const photo = p.theme.backdrop!.imageKey;
    p = await setBackdrop(db(), env.MEDIA, page.id, { image: { type: "image/png", body: png }, video: { type: "video/mp4", body: new Uint8Array([0, 0, 0, 24]).buffer } });
    expect(p.theme.backdrop).toMatchObject({ kind: "video", blur: 8, dim: 40 });
    expect(await env.MEDIA.get(photo)).toBeNull();
    const video = p.theme.backdrop!.videoKey!;
    expect(video).toMatch(new RegExp(`^motion/${page.id}/.+\\.mp4$`));
    expect((await db().select().from(reports).where(eq(reports.handle, `page:${page.id}`))).length).toBe(1);
    await expect(setBackdrop(db(), env.MEDIA, page.id, { image: { type: "image/png", body: png }, video: { type: "video/quicktime", body: png } })).rejects.toMatchObject({ code: "invalid_input" });
    p = await setBackdrop(db(), env.MEDIA, page.id, null);
    expect(p.theme.backdrop).toBeUndefined();
    expect(await env.MEDIA.get(video)).toBeNull();
  });
});

describe("post row layouts", () => {
  const ig = (code: string) => `https://www.instagram.com/p/${code}/`;
  it("fetches thumbnails for the grid, keeps them across layouts, and cleans up removed posts", async () => {
    const { page } = await freshPage();
    let p = await addBlock(db(), page.id, { type: "posts", title: "", layout: "grid", urls: [ig("AAA111"), ig("NoThumb22"), "https://www.tiktok.com/@me/video/1234567890"] }, "top", env.MEDIA);
    let row = p.blocks[0] as Extract<(typeof p.blocks)[number], { type: "posts" }>;
    expect(row.layout).toBe("grid");
    expect(row.thumbs[0]).toMatch(new RegExp(`^/media/thumbs/${page.id}/`));
    expect(row.thumbs[1]).toBeNull();
    expect(row.thumbs[2]).toBeTruthy();
    const first = row.thumbs[0]!.slice("/media/".length);
    p = await updateBlock(db(), page.id, row.id, { postsLayout: "single" }, env.MEDIA);
    row = p.blocks[0] as typeof row;
    expect(row.layout).toBe("single");
    expect(row.thumbs[0]).toBe(`/media/${first}`);
    p = await updateBlock(db(), page.id, row.id, { urls: [ig("BBB222")], postsLayout: "grid" }, env.MEDIA);
    row = p.blocks[0] as typeof row;
    expect(row.thumbs).toHaveLength(1);
    expect(await env.MEDIA.head(first)).toBeNull();
    const last = row.thumbs[0]!.slice("/media/".length);
    await removeBlock(db(), page.id, row.id, env.MEDIA);
    expect(await env.MEDIA.head(last)).toBeNull();
  });

  it("only rows of posts have a layout", async () => {
    const { page } = await freshPage();
    const p = await addBlock(db(), page.id, { type: "header", text: "Hi" });
    expect(await code(updateBlock(db(), page.id, p.blocks[0]!.id, { postsLayout: "grid" }))).toBe("invalid_input");
  });
});

describe("social icons saved before their platform was known", () => {
  it("show the platform's icon now (an App Store link saved as a website)", async () => {
    const { socials } = await import("../../src/worker/db/schema");
    const { newId } = await import("../../src/worker/db/client");
    const { createPage, getPageById } = await import("../../src/worker/services/pages");
    const page = await createPage(db(), await makeUser(), uniqueHandle("apps"));
    await db().insert(socials).values([
      { id: newId(), pageId: page.id, platform: "website", url: "https://apps.apple.com/us/app/x/id1565156956", position: 0 },
      { id: newId(), pageId: page.id, platform: "website", url: "https://example.com", position: 1 },
    ]);
    const after = await getPageById(db(), page.id);
    expect(after.socials.map((s) => s.platform)).toEqual(["appstore", "website"]);
  });
});

describe("contacts", () => {
  it("keeps contacts per page, from each source, and deletes them with the page", async () => {
    const { page } = await freshPage();
    const now = Date.UTC(2026, 10, 30, 15, 0, 0);
    const row = { pageId: page.id, name: "Jordan Lee", createdAt: now, updatedAt: now };
    await db().insert(contacts).values([
      { ...row, id: "ct-swap", source: "swap", email: "jordan@acme.example", tag: "SXSW" },
      { ...row, id: "ct-scan", source: "scan", sourceDetail: "https://blinq.me/jordanlee", website: "https://blinq.me/jordanlee" },
      { ...row, id: "ct-manual", source: "manual", phone: "+14075550100", company: "Acme Co", jobTitle: "Buyer", note: "Met at the booth" },
      { ...row, id: "ct-message", source: "message", email: "j@acme.example" },
      { ...row, id: "ct-mcp", source: "mcp", email: "jl@acme.example" },
    ]);
    const stored = await db().select().from(contacts).where(eq(contacts.pageId, page.id)).orderBy(asc(contacts.id));
    expect(stored.map((c) => c.source)).toEqual(["manual", "mcp", "message", "scan", "swap"]);
    expect(stored.find((c) => c.id === "ct-scan")).toMatchObject({ email: null, phone: null, company: null, jobTitle: null, note: null, tag: null, sourceDetail: "https://blinq.me/jordanlee" });
    await db().delete(pages).where(eq(pages.id, page.id));
    expect(await db().select().from(contacts).where(eq(contacts.pageId, page.id))).toEqual([]);
  });

  it("needs a name and a source", async () => {
    const { page } = await freshPage();
    await expect(env.DB.prepare("INSERT INTO contacts (id, page_id, source, created_at, updated_at) VALUES ('x', ?, 'swap', 1, 1)").bind(page.id).run()).rejects.toThrow(/NOT NULL/);
    await expect(env.DB.prepare("INSERT INTO contacts (id, page_id, name, created_at, updated_at) VALUES ('y', ?, 'A', 1, 1)").bind(page.id).run()).rejects.toThrow(/NOT NULL/);
  });
});
