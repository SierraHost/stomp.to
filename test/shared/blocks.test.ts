import { describe, expect, it } from "vitest";
import { blocksForVisitors, blocksOnPage, isLive, scheduleState } from "../../src/shared/blocks";
import { toEmbed } from "../../src/shared/embeds";
import { detectMusicService, sortMusicLinks } from "../../src/shared/music";
import { blockInputSchema, blockPatchSchema } from "../../src/shared/schema";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const block = (over: Partial<{ id: string; visible: boolean; startsAt: string | null; endsAt: string | null; spotlight: boolean }> = {}) => ({
  id: "b",
  visible: true,
  startsAt: null,
  endsAt: null,
  spotlight: false,
  ...over,
});

describe("schedules", () => {
  it("knows upcoming, live, ended and always", () => {
    expect(scheduleState(block(), NOW)).toBe("always");
    expect(scheduleState(block({ startsAt: "2026-11-29T00:00:00.000Z" }), NOW)).toBe("upcoming");
    expect(scheduleState(block({ startsAt: "2026-11-27T00:00:00.000Z", endsAt: "2026-11-29T00:00:00.000Z" }), NOW)).toBe("live");
    expect(scheduleState(block({ endsAt: "2026-11-28T12:00:00.000Z" }), NOW)).toBe("ended");
  });

  it("shows visitors only switched-on blocks inside their dates", () => {
    expect(isLive(block(), NOW)).toBe(true);
    expect(isLive(block({ visible: false }), NOW)).toBe(false);
    expect(isLive(block({ startsAt: "2026-12-01T00:00:00.000Z" }), NOW)).toBe(false);
    expect(isLive(block({ endsAt: "2026-11-01T00:00:00.000Z" }), NOW)).toBe(false);
  });

  it("moves the live spotlight block to the top, and skips one that isn't live", () => {
    const blocks = [block({ id: "a" }), block({ id: "b" }), block({ id: "c", spotlight: true })];
    expect(blocksForVisitors(blocks, NOW).map((b) => b.id)).toEqual(["c", "a", "b"]);
    const later = [block({ id: "a" }), block({ id: "c", spotlight: true, startsAt: "2026-12-01T00:00:00.000Z" })];
    expect(blocksForVisitors(later, NOW).map((b) => b.id)).toEqual(["a"]);
  });

  it("leaves products out of what search descriptions read, even a spotlighted one", () => {
    const blocks = [{ ...block({ id: "a" }), type: "link" }, { ...block({ id: "p", spotlight: true }), type: "product" }];
    expect(blocksForVisitors(blocks, NOW).map((b) => b.id)).toEqual(["a"]);
  });

  it("shows products on the page once they can be bought, live, and in the spotlight like any block", () => {
    const blocks = [
      { ...block({ id: "a" }), type: "link" },
      { ...block({ id: "p", spotlight: true }), type: "product", ready: true },
      { ...block({ id: "q" }), type: "product", ready: false },
      { ...block({ id: "r", visible: false }), type: "product", ready: true },
      { ...block({ id: "s", startsAt: "2026-12-01T00:00:00.000Z" }), type: "product", ready: true },
    ];
    expect(blocksOnPage(blocks, NOW).map((b) => b.id)).toEqual(["p", "a"]);
  });

  it("accepts dates with a time zone, stores UTC, and wants the end after the start", () => {
    const parsed = blockInputSchema.parse({ type: "link", title: "Sale", url: "shop.example.com", startsAt: "2026-11-28T09:00:00-08:00" });
    expect(parsed.startsAt).toBe("2026-11-28T17:00:00.000Z");
    expect(() => blockInputSchema.parse({ type: "link", title: "Sale", url: "shop.example.com", startsAt: "2026-11-28" })).toThrow();
    expect(() => blockPatchSchema.parse({ startsAt: "2026-11-29T00:00:00Z", endsAt: "2026-11-28T00:00:00Z" })).toThrow(/after the start/);
    expect(blockPatchSchema.parse({ startsAt: null }).startsAt).toBeNull();
  });
});

describe("Instagram and TikTok embeds", () => {
  it("embeds Instagram posts and reels, including under a username", () => {
    expect(toEmbed("https://www.instagram.com/p/C9abcDEFgh1/")).toMatchObject({ provider: "instagram", src: "https://www.instagram.com/p/C9abcDEFgh1/embed/" });
    expect(toEmbed("https://instagram.com/reel/C9abcDEFgh1/?igsh=xyz")).toMatchObject({ provider: "instagram", src: "https://www.instagram.com/reel/C9abcDEFgh1/embed/" });
    expect(toEmbed("https://www.instagram.com/maya.makes/p/C9abcDEFgh1/")?.provider).toBe("instagram");
    expect(toEmbed("https://www.instagram.com/maya.makes/")).toBeNull();
  });

  it("embeds TikTok videos from full links only", () => {
    expect(toEmbed("https://www.tiktok.com/@maya.makes/video/7301234567890123456")).toMatchObject({
      provider: "tiktok",
      src: "https://www.tiktok.com/player/v1/7301234567890123456",
    });
    expect(toEmbed("https://vm.tiktok.com/ZMabc123/")).toBeNull();
    expect(toEmbed("https://www.tiktok.com/@maya.makes")).toBeNull();
  });

  it("validates new embed blocks with the new providers", () => {
    expect(blockInputSchema.parse({ type: "embed", url: "instagram.com/p/C9abcDEFgh1" }).type).toBe("embed");
    expect(() => blockInputSchema.parse({ type: "embed", url: "https://example.com/video" })).toThrow(/Instagram or TikTok/);
  });
});

describe("music services", () => {
  it("recognizes streaming services and orders their links", () => {
    expect(detectMusicService("https://open.spotify.com/track/abc")?.id).toBe("spotify");
    expect(detectMusicService("https://music.apple.com/us/album/x/1?i=2")?.id).toBe("appleMusic");
    expect(detectMusicService("https://music.amazon.co.uk/albums/B0")?.id).toBe("amazonMusic");
    expect(detectMusicService("https://artist.bandcamp.com/track/song")?.id).toBe("bandcamp");
    expect(detectMusicService("https://example.com/song")).toBeNull();
    const sorted = sortMusicLinks([
      { service: "deezer", url: "d" },
      { service: "spotify", url: "s" },
      { service: "spotify", url: "s2" },
      { service: "appleMusic", url: "a" },
    ]);
    expect(sorted.map((l) => l.url)).toEqual(["s", "a", "d"]);
  });

  it("only starts music buttons from streaming links", () => {
    expect(blockInputSchema.parse({ type: "music", url: "open.spotify.com/track/abc" }).type).toBe("music");
    expect(() => blockInputSchema.parse({ type: "music", url: "https://example.com/song" })).toThrow(/Spotify, Apple Music/);
    expect(blockPatchSchema.parse({ links: [{ url: "https://tidal.com/browse/track/1" }] }).links).toEqual([{ service: "tidal", url: "https://tidal.com/browse/track/1" }]);
  });
});

describe("rows of posts", () => {
  it("takes 1 to 6 Instagram or TikTok post links and an optional title", () => {
    const row = blockInputSchema.parse({ type: "posts", urls: ["instagram.com/p/C9abcDEFgh1", "https://www.tiktok.com/@a/video/7301234567890123456"] });
    expect(row).toMatchObject({ type: "posts", title: "", urls: ["https://instagram.com/p/C9abcDEFgh1", "https://www.tiktok.com/@a/video/7301234567890123456"] });
    expect(() => blockInputSchema.parse({ type: "posts", urls: [] })).toThrow(/at least one/);
    expect(() => blockInputSchema.parse({ type: "posts", urls: Array(7).fill("https://www.instagram.com/p/C9abcDEFgh1/") })).toThrow(/up to 6/);
    expect(() => blockInputSchema.parse({ type: "posts", urls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"] })).toThrow(/Instagram post or reel/);
  });
});
