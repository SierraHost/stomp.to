import { describe, expect, it } from "vitest";
import { toEmbed } from "../../src/shared/embeds";
import { detectPlatform } from "../../src/shared/platforms";
import { normalizeUrl } from "../../src/shared/urls";

describe("normalizeUrl", () => {
  it("adds https to bare domains", () => {
    expect(normalizeUrl("instagram.com/x")).toBe("https://instagram.com/x");
    expect(normalizeUrl("  example.com ")).toBe("https://example.com/");
  });
  it("keeps http(s) and mailto", () => {
    expect(normalizeUrl("http://a.com/b?c=1")).toBe("http://a.com/b?c=1");
    expect(normalizeUrl("mailto:a@b.co")).toBe("mailto:a@b.co");
  });
  it("turns a bare email into mailto", () => {
    expect(normalizeUrl("me@example.com")).toBe("mailto:me@example.com");
  });
  it.each(["javascript:alert(1)", "data:text/html,hi", "JAVASCRIPT:alert(1)", "", "   ", "not a url", "ftp://a.com"])(
    "rejects %j",
    (u) => {
      expect(normalizeUrl(u)).toBeNull();
    },
  );
});

describe("detectPlatform", () => {
  it.each([
    ["https://www.instagram.com/x", "instagram"],
    ["https://instagram.com/x/", "instagram"],
    ["https://x.com/x", "x"],
    ["https://twitter.com/x", "x"],
    ["https://youtu.be/abc", "youtube"],
    ["https://www.youtube.com/@x", "youtube"],
    ["https://music.youtube.com/channel/1", "youtubemusic"],
    ["https://www.tiktok.com/@x", "tiktok"],
    ["https://open.spotify.com/artist/1", "spotify"],
    ["https://someone.substack.com", "substack"],
    ["https://www.linkedin.com/in/x", "linkedin"],
    ["https://mastodon.social/@x", "mastodon"],
    ["https://bsky.app/profile/x.bsky.social", "bluesky"],
    ["https://wa.me/123", "whatsapp"],
    ["https://apps.apple.com/us/app/hailey-happens-fitness/id1565156956", "appstore"],
    ["https://play.google.com/store/apps/details?id=com.example.app", "googleplay"],
    ["mailto:a@b.co", "email"],
    ["https://example.com", "website"],
    ["https://notinstagram.com/x", "website"],
  ])("%s → %s", (url, id) => {
    expect(detectPlatform(url).id).toBe(id);
  });
});

describe("toEmbed", () => {
  it("embeds YouTube watch and short links with the no-cookie domain", () => {
    expect(toEmbed("https://www.youtube.com/watch?v=dQw4w9WgXcQ")?.src).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
    expect(toEmbed("https://youtu.be/dQw4w9WgXcQ")?.src).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
  });
  it("embeds Spotify tracks, albums, playlists and episodes", () => {
    expect(toEmbed("https://open.spotify.com/track/abc123?si=x")?.src).toBe("https://open.spotify.com/embed/track/abc123");
  });
  it("returns null for anything else", () => {
    expect(toEmbed("https://example.com/video")).toBeNull();
  });
});
