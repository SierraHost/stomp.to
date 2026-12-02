import { env } from "cloudflare:test";
import { describe, expect, it, onTestFinished } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { ServiceError } from "../../src/worker/errors";
import { importFromLinktree, linktreeHandle, parseLinktreeHtml } from "../../src/worker/services/importer";
import * as svc from "../../src/worker/services/pages";
import { THEME_PRESETS } from "../../src/shared/themes";
import { setMediaBase } from "../../src/worker/services/media";
import fixture from "../fixtures/linktree.html?raw";
import styled from "../fixtures/linktree-styled.html?raw";
import { countRoundTrips, countTextChecks } from "../fixtures/checker";
import { makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

const fakeFetch: typeof fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === "https://linktr.ee/mayamakes") return new Response(fixture, { headers: { "content-type": "text/html" } });
  if (url === "https://linktr.ee/coachkate") return new Response(styled, { headers: { "content-type": "text/html" } });
  if (url.startsWith("https://ugc.production.linktr.ee/")) return new Response(PNG, { headers: { "content-type": "image/png" } });
  return new Response("not found", { status: 404 });
};

describe("parseLinktreeHtml", () => {
  it("reads profile, links in page order with groups as headers, embeds and socials", () => {
    const parsed = parseLinktreeHtml(fixture);
    expect(parsed.displayName).toBe("Maya Lopez");
    expect(parsed.bio).toBe("Ceramics & slow living");
    expect(parsed.avatarUrl).toBe("https://ugc.production.linktr.ee/avatar123");
    expect(parsed.blocks).toEqual([
      { type: "link", title: "Shop my pottery", url: "https://shop.maya.example/" },
      { type: "header", text: "Workshops" },
      { type: "link", title: "Spring class", url: "https://classes.example/spring" },
      { type: "embed", url: "https://youtu.be/dQw4w9WgXcQ?si=abc" },
      { type: "link", title: "store.example", url: "https://store.example/mug" },
    ]);
    expect(parsed.socials).toEqual(["https://instagram.com/mayamakes", "https://www.tiktok.com/@mayamakes"]);
  });

  it("reads link images, featured cards and the theme", () => {
    const parsed = parseLinktreeHtml(styled);
    expect(parsed.blocks).toEqual([
      { type: "link", title: "The Podcast", url: "https://youtube.com/playlist?list=PL123", image: "https://ugc.production.linktr.ee/thumb-podcast.png", layout: "card" },
      { type: "link", title: "Work with me", url: "https://coachkate.example/work", image: "https://ugc.production.linktr.ee/thumb-work.jpeg" },
      { type: "link", title: "My journal (Amazon)", url: "https://a.co/d/abc", image: "https://ugc.production.linktr.ee/thumb-book.jpeg" },
      // A featured link without an image stays a normal button; non-https images are skipped.
      { type: "link", title: "Free resources", url: "https://coachkate.example/free" },
      { type: "link", title: "Broken image", url: "https://coachkate.example/broken" },
    ]);
    expect(parsed.theme).toEqual({
      preset: "midnight",
      bg: { kind: "solid", colors: ["#484848"] },
      text: "#ffffff",
      button: { style: "shadow", shape: "pill", color: "#ffffff", text: "#70171e" },
      font: "hepta-slab",
    });
    expect(parseLinktreeHtml(fixture).theme).toBeNull();
  });

  it("throws import_failed when the page has no data", () => {
    expect(() => parseLinktreeHtml("<html></html>")).toThrow(ServiceError);
  });
});

describe("linktreeHandle", () => {
  it.each([
    ["https://linktr.ee/mayamakes", "mayamakes"],
    ["linktr.ee/mayamakes/", "mayamakes"],
    ["@mayamakes", "mayamakes"],
    ["mayamakes", "mayamakes"],
    ["https://www.linktr.ee/maya.makes?utm=1", "maya.makes"],
  ])("%s → %s", (input, handle) => expect(linktreeHandle(input)).toBe(handle));

  it("rejects other sites", () => {
    expect(() => linktreeHandle("https://beacons.ai/maya")).toThrow(/Linktree/);
  });
});

describe("importFromLinktree", () => {
  it("appends content, fills the default profile and copies the avatar", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
    await svc.addBlock(getDb(env.DB), page.id, { type: "header", text: "Existing" });
    const { page: after, imported } = await importFromLinktree(env, page.id, "linktr.ee/mayamakes", { replace: false, fetcher: fakeFetch });
    // The fixture's passcode link and its javascript: link stay behind, and the import says so.
    expect(imported).toEqual({
      blocks: 5,
      socials: 2,
      notes: ["1 locked, age-restricted or sensitive link was left out.", "1 Linktree item stomp.to can't show (like a form or a product) was left out."],
    });
    expect(after.displayName).toBe("Maya Lopez");
    expect(after.blocks).toHaveLength(6);
    expect(after.blocks[0]).toMatchObject({ type: "header", text: "Existing" });
    expect(after.socials.map((s) => s.platform)).toEqual(["instagram", "tiktok"]);
    expect(after.avatarUrl).toMatch(/^\/media\/avatars\//);
  });

  it("replace=true clears blocks and socials first", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
    await svc.addBlock(getDb(env.DB), page.id, { type: "header", text: "Existing" });
    await svc.addSocial(getDb(env.DB), page.id, "https://x.com/old");
    const { page: after } = await importFromLinktree(env, page.id, "mayamakes", { replace: true, fetcher: fakeFetch });
    expect(after.blocks).toHaveLength(5);
    expect(after.socials.map((s) => s.platform)).toEqual(["instagram", "tiktok"]);
  });

  it("copies link images and the theme onto a fresh page", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
    const { page: after } = await importFromLinktree(env, page.id, "linktr.ee/coachkate", { replace: false, fetcher: fakeFetch });
    const [podcast, work, book] = after.blocks as { imageUrl: string | null; layout: string }[];
    expect(podcast).toMatchObject({ layout: "card", imageUrl: expect.stringMatching(new RegExp(`^/media/thumbs/${page.id}/`)) });
    expect(work!.imageUrl).toMatch(/^\/media\/thumbs\//);
    expect(book!.imageUrl).toMatch(/^\/media\/thumbs\//);
    expect(await env.MEDIA.head(podcast!.imageUrl!.replace("/media/", ""))).not.toBeNull();
    expect(after.theme.button).toEqual({ style: "shadow", shape: "pill", color: "#ffffff", text: "#70171e" });
  });

  it("keeps imported link images and cleans up replaced ones when links point at the media domain (production)", async () => {
    setMediaBase({ MEDIA_URL: "https://media.example.com" });
    try {
      const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
      const first = await importFromLinktree(env, page.id, "coachkate", { replace: false, fetcher: fakeFetch });
      const url = (first.page.blocks[0] as { imageUrl: string }).imageUrl;
      expect(url).toMatch(/^https:\/\/media\.example\.com\/thumbs\//);
      const key = url.slice("https://media.example.com/".length);
      expect(await env.MEDIA.head(key)).not.toBeNull();
      await importFromLinktree(env, page.id, "coachkate", { replace: true, fetcher: fakeFetch });
      expect(await env.MEDIA.head(key)).toBeNull();
    } finally {
      setMediaBase({ DEV_MODE: "1" });
    }
  });

  it("leaves a theme the owner changed alone unless replacing, and deletes replaced link images", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
    await svc.setTheme(getDb(env.DB), page.id, THEME_PRESETS.ocean);
    const first = await importFromLinktree(env, page.id, "coachkate", { replace: false, fetcher: fakeFetch });
    expect(first.page.theme.preset).toBe("ocean");
    const oldKey = (first.page.blocks[0] as { imageUrl: string }).imageUrl.replace("/media/", "");
    const second = await importFromLinktree(env, page.id, "coachkate", { replace: true, fetcher: fakeFetch });
    expect(second.page.theme.button.style).toBe("shadow");
    expect(await env.MEDIA.head(oldKey)).toBeNull();
  });

  it("keeps a customized name and reports missing pages", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("imp"));
    await svc.updateProfile(getDb(env.DB), page.id, { displayName: "My Name" });
    const { page: after } = await importFromLinktree(env, page.id, "mayamakes", { replace: false, fetcher: fakeFetch });
    expect(after.displayName).toBe("My Name");
    await expect(importFromLinktree(env, page.id, "nobody", { replace: false, fetcher: fakeFetch })).rejects.toMatchObject({ code: "import_failed" });
  });
});

/** A Linktree page as Linktree serves it: its data in __NEXT_DATA__ (pageProps). */
const linktreePage = (pageProps: Record<string, unknown>) =>
  `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script></body></html>`;

const NO_GATE = { gate: { activeOrder: [], sensitiveContent: { domain: "" }, age: null, passcode: null, password: null, nft: null } };
/** Linktree's real shapes: ids are strings, but a grouped link's parent.id is a number. */
const lt = (id: number, type: string, title: string, url: string, position: number, extra: Record<string, unknown> = {}) => ({
  id: String(id),
  type,
  title,
  url,
  position,
  parent: null,
  rules: NO_GATE,
  modifiers: {},
  ...extra,
});

const NOVA = {
  account: {
    username: "novalane",
    pageTitle: "Nova Lane",
    description: "Singer‎ songwriter",
    profilePictureUrl: "https://ugc.production.linktr.ee/nova-avatar",
    // The full theme. pageProps.theme below is Linktree's older format, which has no button style.
    theme: {
      luminance: "LIGHT",
      background: { colors: ["#14134D", "#040428", "#EB9CFF", "#0C0A3A"], type: "GRADIENT" },
      buttonStyle: { type: "GLASS", backgroundStyle: { color: "#ffffff" }, cornerStyle: { type: "ROUNDED_FULL" }, textStyle: { color: "#FFFFFF" } },
      typeface: { color: "#FFFFFF", family: "old standard tt" },
    },
  },
  theme: { key: "custom", mode: "light", colors: { body: "#fff", linkBackground: "#fff", linkText: "#000" } },
  links: [
    lt(100, "HEADER", "Tour", "", 0),
    lt(101, "CLASSIC", "Tickets", "https://tickets.example/nova", 1),
    lt(200, "GROUP", "Music", "", 2),
    lt(201, "SPOTIFY_ALBUM", "New album", "https://open.spotify.com/album/0TodY9XIuBX1k3DUhigXuG", 0, { parent: { id: 200, context: { layoutOption: "stack" } } }),
    lt(202, "CLASSIC", "Merch", "https://shop.example/nova", 1, { parent: { id: 200 } }),
    lt(300, "CLASSIC", "21+ bar night", "https://bar.example/nova", 3, { rules: { gate: { ...NO_GATE.gate, age: { minimum: 21 } } } }),
    lt(301, "CLASSIC", "Spoilers", "https://spoilers.example/", 4, { rules: { gate: { ...NO_GATE.gate, sensitiveContent: { domain: "graphic" } } } }),
    lt(302, "CLASSIC", "Album drop", "https://drop.example/", 5, { scheduleStart: Date.parse("2099-01-01T00:00:00Z"), scheduleEnd: null }),
    lt(303, "CLASSIC", "Old show", "https://old.example/", 6, { scheduleEnd: Date.parse("2020-01-01T00:00:00Z") }),
    lt(304, "FORM", "Join the mailing list", "", 7),
    lt(305, "EMAIL", "Email me", "mailto:nova@example.com", 8),
  ],
  socialLinks: [
    { type: "INSTAGRAM", url: "https://instagram.com/novalane", position: 0 },
    { type: "WEBSITE", url: "https://nova.example", position: 1 },
  ],
};

describe("complex Linktree pages", () => {
  const parsed = () => parseLinktreeHtml(linktreePage(NOVA));

  it("keeps links inside sections (a grouped link's parent id is a number) and Linktree's own headers", () => {
    expect(parsed().blocks).toEqual([
      { type: "header", text: "Tour" },
      { type: "link", title: "Tickets", url: "https://tickets.example/nova" },
      { type: "header", text: "Music" },
      { type: "embed", url: "https://open.spotify.com/album/0TodY9XIuBX1k3DUhigXuG" },
      { type: "link", title: "Merch", url: "https://shop.example/nova" },
      { type: "link", title: "Album drop", url: "https://drop.example/", startsAt: "2099-01-01T00:00:00.000Z" },
      { type: "link", title: "Email me", url: "mailto:nova@example.com" },
    ]);
  });

  it("leaves out 18+ and sensitive links, ended ones and things stomp.to can't show, and counts them", () => {
    expect(parsed().leftOut).toEqual({ restricted: 2, ended: 1, unsupported: 1 });
  });

  it("uses the full theme when pageProps has Linktree's older one, keeps gradients, and keeps glass buttons readable", () => {
    expect(parsed().theme).toEqual({
      preset: "clean",
      bg: { kind: "gradient", colors: ["#14134d", "#040428", "#eb9cff"] },
      text: "#ffffff",
      button: { style: "outline", shape: "pill", color: "#ffffff", text: "#ffffff" },
      font: "serif",
    });
  });

  it("never leaves button text unreadable on its button", () => {
    const theme = parseLinktreeHtml(
      linktreePage({ ...NOVA, account: { ...NOVA.account, theme: { ...NOVA.account.theme, buttonStyle: { type: "FILL", backgroundStyle: { color: "#ffffff" }, textStyle: { color: "#fafafa" } } } } }),
    ).theme!;
    expect(theme.button).toMatchObject({ style: "fill", color: "#ffffff", text: "#0a0a0a" });
  });

  it("drops invisible direction marks from text", () => {
    expect(parsed().bio).toBe("Singer songwriter");
  });

  it("won't import Linktree's own page when given just its domain", () => {
    expect(() => linktreeHandle("linktr.ee")).toThrow(ServiceError);
    expect(() => linktreeHandle("https://linktr.ee/")).toThrow(ServiceError);
  });

  const fetchPage = (html: string): typeof fetch => async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://linktr.ee/")) return new Response(html, { headers: { "content-type": "text/html" } });
    if (url.startsWith("https://ugc.production.linktr.ee/")) return new Response(PNG, { headers: { "content-type": "image/png" } });
    return new Response("not found", { status: 404 });
  };

  it("says what it left out, in plain words", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("nova"));
    const { imported } = await importFromLinktree(env, page.id, "novalane", { replace: false, fetcher: fetchPage(linktreePage(NOVA)) });
    expect(imported).toEqual({
      blocks: 7,
      socials: 2,
      notes: ["2 locked, age-restricted or sensitive links were left out.", "1 link that had ended was left out.", "1 Linktree item stomp.to can't show (like a form or a product) was left out."],
    });
  });

  it("says when links didn't fit on the page", async () => {
    const many = { ...NOVA, links: Array.from({ length: 105 }, (_, i) => lt(1000 + i, "CLASSIC", `Link ${i}`, `https://many.example/${i}`, i)) };
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("many"));
    const { imported } = await importFromLinktree(env, page.id, "many", { replace: false, fetcher: fetchPage(linktreePage(many)) });
    expect(imported.blocks).toBe(100);
    expect(imported.notes).toContain("5 links didn't fit: a page holds 100 blocks.");
  });

  it("doesn't double up when the same Linktree is imported twice", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("twice"));
    const fetcher = fetchPage(linktreePage(NOVA));
    await importFromLinktree(env, page.id, "novalane", { replace: false, fetcher });
    const { page: after, imported } = await importFromLinktree(env, page.id, "novalane", { replace: false, fetcher });
    expect(after.blocks).toHaveLength(7);
    expect(after.socials).toHaveLength(2);
    expect(imported).toMatchObject({ blocks: 0, socials: 0 });
  });

  it("still imports the links when the bio is refused, leaving the bio out", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("bio"));
    const html = linktreePage({ ...NOVA, account: { ...NOVA.account, description: "unsafe-test bio" } });
    const { page: after } = await importFromLinktree(env, page.id, "novalane", { replace: false, fetcher: fetchPage(html) });
    expect(after.blocks).toHaveLength(7);
    expect(after.bio).toBe("");
    expect(after.displayName).toBe("Nova Lane");
  });
});

describe("outline buttons on a Linktree page", () => {
  it("keep their text readable on the page's background", () => {
    const dark = { luminance: "LIGHT", background: { colors: ["#14134D", "#040428"], type: "GRADIENT" }, typeface: { color: "#000000" } };
    const outline = { ...dark, buttonStyle: { type: "OUTLINE", backgroundStyle: { color: "#ccbeb4" }, textStyle: { color: "#000000" } } };
    expect(parseLinktreeHtml(linktreePage({ ...NOVA, account: { ...NOVA.account, theme: outline } })).theme!.button.text).toBe("#ffffff");
  });
});

describe("Linktree carousel sections", () => {
  it("become swipeable cards; stacked sections stay as they were", () => {
    const img = "https://ugc.production.linktr.ee/thumb.jpg";
    const html = linktreePage({
      ...NOVA,
      links: [
        lt(10, "GROUP", "Free guides", "", 0, { context: { layoutOption: "carousel" } }),
        lt(11, "CLASSIC", "Guide one", "https://a.example/1", 0, { parent: { id: 10, context: { layoutOption: "carousel" } }, thumbnail: img }),
        lt(12, "CLASSIC", "Guide two", "https://a.example/2", 1, { parent: { id: 10, context: { layoutOption: "carousel" } }, thumbnail: img }),
        lt(13, "CLASSIC", "No picture", "https://a.example/3", 2, { parent: { id: 10, context: { layoutOption: "carousel" } } }),
        lt(20, "GROUP", "More", "", 1, { context: { layoutOption: "stack" } }),
        lt(21, "CLASSIC", "Stacked", "https://a.example/4", 0, { parent: { id: 20, context: { layoutOption: "stack" } }, thumbnail: img }),
      ],
    });
    const blocks = parseLinktreeHtml(html).blocks as { title?: string; layout?: string }[];
    const layoutOf = (t: string) => blocks.find((b) => b.title === t)?.layout;
    expect([layoutOf("Guide one"), layoutOf("Guide two"), layoutOf("No picture"), layoutOf("Stacked")]).toEqual(["swipe", "swipe", undefined, undefined]);
  });
});

describe("Linktree link animations", () => {
  const withAnimation = (animation: string) =>
    linktreePage({ ...NOVA, links: [lt(900, "CLASSIC", "Shop", "https://shop.example/a", 0, { modifiers: { animation } })] });

  it.each([
    ["BUZZ", "wobble"],
    ["WOBBLE", "wobble"],
    ["POP", "bounce"],
    ["SWIPE", "glow"],
  ])("%s becomes %s", (from, to) => {
    expect(parseLinktreeHtml(withAnimation(from)).blocks[0]).toMatchObject({ type: "link", animation: to });
  });

  it("keeps the animation on the imported link", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("anim"));
    const html = withAnimation("BUZZ");
    const fetcher: typeof fetch = async () => new Response(html, { headers: { "content-type": "text/html" } });
    const { page: after } = await importFromLinktree(env, page.id, "anim", { replace: false, fetcher });
    expect(after.blocks.find((b) => b.type === "link")).toMatchObject({ title: "Shop", animation: "wobble" });
  });
});

describe("a quick import", () => {
  /** A fetch that never answers, until it's stopped. */
  const never = (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
  /** A link image that sends its headers and then never finishes. */
  const dribble = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([0x89, 0x50, 0x4e, 0x47])) }), { headers: { "content-type": "image/png" } });

  it("gives up on a Linktree page that doesn't answer in time, in the usual words", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("slow"));
    const started = Date.now();
    await expect(importFromLinktree(env, page.id, "mayamakes", { replace: false, fetcher: never, timeoutMs: 50 })).rejects.toMatchObject({
      code: "import_failed",
      message: "We couldn't reach Linktree. Try again in a minute.",
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("imports a link without its image when the image doesn't arrive in time", async () => {
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("slowimg"));
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://linktr.ee/coachkate") return new Response(styled, { headers: { "content-type": "text/html" } });
      if (url.endsWith("thumb-podcast.png")) return never(input, init);
      if (url.endsWith("thumb-work.jpeg")) return dribble();
      return fakeFetch(input, init);
    };
    const { page: after, imported } = await importFromLinktree(env, page.id, "coachkate", { replace: false, fetcher, timeoutMs: 50 });
    const [podcast, work, book] = after.blocks as { title: string; imageUrl: string | null }[];
    expect([podcast, work].map((b) => [b!.title, b!.imageUrl])).toEqual([
      ["The Podcast", null],
      ["Work with me", null],
    ]);
    expect(book!.imageUrl).toMatch(/^\/media\/thumbs\//);
    expect(imported.notes).toContain("2 link images couldn't be copied.");
  });

  it("copies link images several at a time, without waiting for the slowest of each group", async () => {
    const links = Array.from({ length: 12 }, (_, i) => lt(500 + i, "CLASSIC", `Link ${i}`, `https://many.example/${i}`, i, { thumbnail: `https://ugc.production.linktr.ee/img${i}.png` }));
    const html = linktreePage({ ...NOVA, account: { ...NOVA.account, profilePictureUrl: null }, links });
    let now = 0;
    let most = 0;
    const fetcher: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://linktr.ee/")) return new Response(html, { headers: { "content-type": "text/html" } });
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 20));
      now--;
      return new Response(PNG, { headers: { "content-type": "image/png" } });
    };
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("many"));
    const { page: after } = await importFromLinktree(env, page.id, "many", { replace: false, fetcher });
    expect(after.blocks.filter((b) => b.type === "link" && b.imageUrl)).toHaveLength(12);
    expect(most).toBe(8);
  });

  it("checks the name and bio once, copies the photo alongside, and saves it all with one write", async () => {
    const checks = countTextChecks();
    onTestFinished(checks.restore);
    const name = `Maya ${uniqueHandle("n")}`;
    const html = linktreePage({ ...NOVA, account: { ...NOVA.account, pageTitle: name, description: "" } });
    const fetcher: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://linktr.ee/")) return new Response(html, { headers: { "content-type": "text/html" } });
      return new Response(PNG, { headers: { "content-type": "image/png" } });
    };
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("once"));
    // A card with its own photo: a new profile photo takes it off, as setAvatar does.
    const card = (await svc.addBlock(getDb(env.DB), page.id, { type: "contact", email: "m@example.com" })).blocks.find((b) => b.type === "contact")!;
    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const copy = ((await svc.setBlockImage(getDb(env.DB), env.MEDIA, page.id, card.id, "image/jpeg", JPEG.buffer)).blocks.find((b) => b.type === "contact") as { photoUrl: string }).photoUrl.slice("/media/".length);
    const counted = countRoundTrips(env.DB);
    const { page: after } = await importFromLinktree({ ...env, DB: counted.d1 }, page.id, "novalane", { replace: false, fetcher });
    // Read ours (settings beside it), read what the import needs, then write and read the page back (settings beside).
    expect(counted.trips).toBeLessThanOrEqual(5);
    expect(checks.texts.filter((t) => t.includes(name))).toHaveLength(1);
    expect(after).toMatchObject({ displayName: name, bio: "", avatarUrl: expect.stringMatching(/^\/media\/avatars\//) });
    expect(after.theme.bg.kind).toBe("gradient");
    expect(after.blocks.find((b) => b.type === "contact")).toMatchObject({ photoUrl: null });
    expect(await env.MEDIA.head(copy)).toBeNull();
    expect(await svc.getPageById(getDb(env.DB), page.id)).toEqual(after);
  });

  it("checks a refused name only once when there's no bio to leave out", async () => {
    const checks = countTextChecks();
    onTestFinished(checks.restore);
    const html = linktreePage({ ...NOVA, account: { ...NOVA.account, pageTitle: "unsafe-test name", description: "" } });
    const page = await svc.createPage(getDb(env.DB), await makeUser(), uniqueHandle("refused"));
    const fetcher: typeof fetch = async (input) =>
      String(input instanceof Request ? input.url : input).startsWith("https://linktr.ee/") ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response(PNG, { headers: { "content-type": "image/png" } });
    const { page: after } = await importFromLinktree(env, page.id, "novalane", { replace: false, fetcher });
    expect(checks.texts.filter((t) => t.includes("unsafe-test"))).toHaveLength(1);
    expect(after.displayName).toBe(page.displayName);
    expect(after.blocks).toHaveLength(7);
  });
});
