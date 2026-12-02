import { describe, expect, it } from "vitest";
import { suggestForPaste } from "../../src/shared/paste";

describe("paste suggestions", () => {
  it.each([
    ["linktr.ee/maya", "import", ["link"]],
    ["https://apps.apple.com/us/app/notion/id1232780281", "app", ["link"]],
    ["play.google.com/store/apps/details?id=notion.id", "app", ["link"]],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "embed", ["music", "link"]],
    ["youtu.be/dQw4w9WgXcQ", "embed", ["music", "link"]],
    ["https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC", "music", ["embed", "link"]],
    ["https://music.apple.com/us/album/x/1440857781", "music", ["link"]],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "music", ["embed", "link"]],
    ["https://www.instagram.com/p/C9abcDEFgh1/", "posts", ["embed"]],
    ["https://www.tiktok.com/@maya.makes/video/7301234567890123456", "posts", ["embed"]],
    ["instagram.com/maya.makes", "social", ["link"]],
    ["youtube.com/@mayamakes", "social", ["feed", "link"]],
    ["https://www.youtube.com/channel/UCBR8-60-B28hp2BmDPdntcQ", "social", ["feed", "link"]],
    ["https://www.youtube.com/playlist?list=PLabc123def456", "feed", ["link"]],
    ["https://podcasts.subsplash.com/abc123", "link", ["feed"]],
    ["https://grace.churchcenter.com/giving", "link", []],
    ["maya.substack.com", "feed", ["link"]],
    ["https://maya.blog/feed/", "feed", ["link"]],
    ["tiktok.com/@maya.makes", "social", ["link"]],
    ["etsy.com/shop/maya", "link", ["social"]],
    ["maya.shop/classes", "link", ["feed"]],
    ["https://www.amazon.com/Project-Hail-Mary-Novel/dp/0593135202/ref=sr_1_1", "book", ["link"]],
    ["https://bookshop.org/p/books/project-hail-mary-andy-weir/15196467?ean=9780593135204", "book", ["link"]],
    ["https://books.apple.com/us/book/project-hail-mary/id1517220155", "book", ["link"]],
    ["978-0-593-13520-4", "book", []],
    ["https://www.amazon.com/dp/B08FHBV4ZX", "link", ["social"]],
    ["hi@maya.shop", "link", []],
  ])("%s → %s", (text, primary, also) => expect(suggestForPaste(text)).toMatchObject({ primary, also }));

  it("returns the normalized link", () => {
    expect(suggestForPaste("  maya.shop  ")?.url).toBe("https://maya.shop/");
  });

  it.each(["", "maya", "my shop link", "javascript:alert(1)", "two words.com"])("%j is not a link", (text) => {
    expect(suggestForPaste(text)).toBeNull();
  });
});
