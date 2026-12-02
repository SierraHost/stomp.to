import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../../src/worker/errors";
import { buildFeed, parseFeed, refreshDueFeeds, refreshFeed, setFeedFetcher } from "../../src/worker/services/feeds";
import { addBlock, createPage, getPageById, removeBlock, updateBlock } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

const rss = (items: { title: string; link: string; image?: string; date?: string }[], name = "Maya's Blog") => `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title><![CDATA[${name}]]></title><link>https://maya.blog/</link><atom:link href="https://maya.blog/feed" rel="self"/>
${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.date ?? "Mon, 23 Nov 2026 10:00:00 GMT"}</pubDate>${i.image ? `<media:thumbnail url="${i.image}"/>` : ""}<description>&lt;p&gt;Hi&lt;/p&gt;</description></item>`).join("\n")}
</channel></rss>`;

const youtubeAtom = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
<title>Maya Makes</title>
<entry><yt:videoId>vid111</yt:videoId><title>Throwing a big bowl</title><link rel="alternate" href="https://www.youtube.com/watch?v=vid111"/><published>2026-11-22T10:00:00+00:00</published><media:group><media:thumbnail url="https://i1.ytimg.com/vi/vid111/hqdefault.jpg"/></media:group></entry>
<entry><yt:videoId>vid222</yt:videoId><title>Glazing day</title><link rel="alternate" href="https://www.youtube.com/watch?v=vid222"/><published>2026-11-20T10:00:00+00:00</published></entry>
</feed>`;

/** Serves fixed pages; anything else is a 404. Records what was asked for. */
function serve(pages: Record<string, string | { body: BodyInit; type: string }>) {
  const asked: string[] = [];
  setFeedFetcher(async (url) => {
    asked.push(url);
    const page = pages[url];
    if (page === undefined) return new Response("nope", { status: 404 });
    return typeof page === "string" ? new Response(page, { headers: { "content-type": "text/html" } }) : new Response(page.body, { headers: { "content-type": page.type } });
  });
  return asked;
}
afterEach(() => setFeedFetcher(async () => new Response("no network in tests", { status: 503 })));

const freshPage = async () => (await createPage(db(), await makeUser(), uniqueHandle("feed"))).id;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};

describe("parseFeed", () => {
  it("reads RSS titles, links, dates and images, and Atom/YouTube entries", () => {
    const feed = parseFeed(rss([{ title: "Tom &amp; Jerry&#39;s <b>kiln</b>", link: "https://maya.blog/kiln", image: "https://maya.blog/k.png" }]), "https://maya.blog/feed")!;
    expect(feed.name).toBe("Maya's Blog");
    expect(feed.items[0]).toEqual({ title: "Tom & Jerry's kiln", url: "https://maya.blog/kiln", date: Date.parse("2026-11-23T10:00:00Z"), image: "https://maya.blog/k.png" });
    const yt = parseFeed(youtubeAtom, "https://www.youtube.com/feeds/videos.xml?channel_id=x")!;
    expect(yt.items.map((i) => [i.title, i.url, i.videoId])).toEqual([
      ["Throwing a big bowl", "https://www.youtube.com/watch?v=vid111", "vid111"],
      ["Glazing day", "https://www.youtube.com/watch?v=vid222", "vid222"],
    ]);
    expect(parseFeed("<html><body>Hi</body></html>", "https://x.test/")).toBeNull();
  });

  it("puts the newest items first, whatever order the feed lists them in", () => {
    // Planning Center's sermon feeds list the oldest episode first.
    const feed = parseFeed(
      rss([
        { title: "Old", link: "https://maya.blog/old", date: "Sun, 03 Jul 2022 10:00:00 GMT" },
        { title: "Newest", link: "https://maya.blog/newest", date: "Sun, 22 Nov 2026 10:00:00 GMT" },
        { title: "Middle", link: "https://maya.blog/middle", date: "Sun, 15 Nov 2026 10:00:00 GMT" },
        { title: "Undated", link: "https://maya.blog/undated", date: "not a date" },
      ]),
      "https://maya.blog/feed",
    )!;
    expect(feed.items.map((i) => i.title)).toEqual(["Newest", "Middle", "Old", "Undated"]);
  });

  it("skips a guid that isn't a web link", () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Grace</title><link>https://gracechurch.example/sermons</link>
<item><title>Week 1</title><guid>8f2c-uuid-1</guid><enclosure url="https://cdn.example/w1.mp3" type="audio/mpeg"/></item></channel></rss>`;
    expect(parseFeed(xml, "https://feeds.example/grace.rss")!.items.map((i) => i.url)).toEqual(["https://cdn.example/w1.mp3"]);
  });

  it("links items without their own link to their audio, or the show's page, never the feed file", () => {
    // Subsplash podcast feeds give episodes no <link>; some give no guid link either.
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Grace Church Sermons</title><link>https://gracechurch.example/sermons</link>
<item><title>Week 2</title><guid isPermaLink="false">abc-2</guid><enclosure url="https://cdn.subsplash.com/audios/week2.mp3" type="audio/mpeg" length="1"/><pubDate>Sun, 22 Nov 2026 10:00:00 GMT</pubDate></item>
<item><title>Week 1</title><guid isPermaLink="false">abc-1</guid><pubDate>Sun, 15 Nov 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;
    const feed = parseFeed(xml, "https://feeds.subsplash.com/grace.rss")!;
    expect(feed.items.map((i) => [i.title, i.url])).toEqual([
      ["Week 2", "https://cdn.subsplash.com/audios/week2.mp3"],
      ["Week 1", "https://gracechurch.example/sermons"],
    ]);
    // A feed that names no page at all drops the item instead of pointing it at the feed file.
    const bare = parseFeed(xml.replace("<link>https://gracechurch.example/sermons</link>", ""), "https://feeds.subsplash.com/grace.rss")!;
    expect(bare.items.map((i) => i.url)).toEqual(["https://cdn.subsplash.com/audios/week2.mp3"]);
  });

  it("skips items without a web link", () => {
    const feed = parseFeed(rss([{ title: "Bad", link: "javascript:alert(1)" }, { title: "Good", link: "/relative" }]), "https://maya.blog/feed")!;
    expect(feed.items.map((i) => i.url)).toEqual(["https://maya.blog/relative"]);
  });
});

describe("feed blocks", () => {
  it("finds a site's feed, stores the newest items with their images, and shows them", async () => {
    const pageId = await freshPage();
    const asked = serve({
      "https://maya.blog/": `<html><head><link rel="alternate" type="application/rss+xml" title="Feed" href="/feed"></head></html>`,
      "https://maya.blog/feed": rss([
        { title: "One", link: "https://maya.blog/1", image: "https://maya.blog/1.png" },
        { title: "Two", link: "https://maya.blog/2" },
        { title: "Three", link: "https://maya.blog/3" },
        { title: "Four", link: "https://maya.blog/4" },
      ]),
      "https://maya.blog/1.png": { body: PNG, type: "image/png" },
    });
    const feed = await buildFeed(env.MEDIA, pageId, { url: "https://maya.blog/", count: 3, title: "From the blog" });
    expect(asked).toContain("https://maya.blog/feed");
    expect(feed).toMatchObject({ kind: "rss", feedUrl: "https://maya.blog/feed", name: "Maya's Blog", count: 3, title: "From the blog" });
    expect(feed.items.map((i) => i.title)).toEqual(["One", "Two", "Three"]);
    expect(feed.items[0]!.imageKey).toMatch(new RegExp(`^thumbs/${pageId}/`));
    const view = await addBlock(db(), pageId, { type: "feed", ...feed });
    const block = view.blocks[0]!;
    expect(block).toMatchObject({ type: "feed", kind: "rss", count: 3, failing: false });
    if (block.type !== "feed") throw new Error();
    expect(block.items[0]!.imageUrl).toBe(`/media/${feed.items[0]!.imageKey}`);
    await removeBlock(db(), pageId, block.id, env.MEDIA);
    expect(await env.MEDIA.head(feed.items[0]!.imageKey!)).toBeNull();
  });

  it("reads a YouTube channel through its public feed", async () => {
    const pageId = await freshPage();
    serve({
      "https://www.youtube.com/@mayamakes": `<html><head><link rel="canonical" href="https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv"></head></html>`,
      "https://www.youtube.com/feeds/videos.xml?channel_id=UCabcdefghijklmnopqrstuv": { body: youtubeAtom, type: "application/atom+xml" },
    });
    const feed = await buildFeed(env.MEDIA, pageId, { url: "https://www.youtube.com/@mayamakes", count: 1 });
    expect(feed).toMatchObject({ kind: "youtube", name: "Maya Makes", count: 1 });
    expect(feed.items).toEqual([{ title: "Throwing a big bowl", url: "https://www.youtube.com/watch?v=vid111", date: Date.parse("2026-11-22T10:00:00Z"), videoId: "vid111" }]);
  });

  it("reads a YouTube playlist, newest first", async () => {
    const pageId = await freshPage();
    // A sermons playlist lists videos in the church's own order, often oldest first.
    const playlist = youtubeAtom.replace("<title>Maya Makes</title>", "<title>Sunday sermons</title>").replace("2026-11-22", "2026-11-01");
    const asked = serve({ "https://www.youtube.com/feeds/videos.xml?playlist_id=PLabc123def456": { body: playlist, type: "application/atom+xml" } });
    const feed = await buildFeed(env.MEDIA, pageId, { url: "https://www.youtube.com/playlist?list=PLabc123def456&si=share", count: 3 });
    expect(asked).toEqual(["https://www.youtube.com/feeds/videos.xml?playlist_id=PLabc123def456"]);
    expect(feed).toMatchObject({ kind: "youtube", name: "Sunday sermons", count: 3 });
    expect(feed.items.map((i) => i.videoId)).toEqual(["vid222", "vid111"]);
    expect(feed.hideShorts).toBeUndefined();
  });

  it("refuses a playlist that adds new videos at the bottom, since YouTube shares only its first 15", async () => {
    const pageId = await freshPage();
    const entry = (n: number) => `<entry><yt:videoId>v${n}</yt:videoId><title>Sermon ${n}</title><link rel="alternate" href="https://www.youtube.com/watch?v=v${n}"/><published>2026-0${n}-01T10:00:00+00:00</published></entry>`;
    const oldestFirst = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><title>Sermons</title>${[1, 2, 3].map(entry).join("")}</feed>`;
    serve({ "https://www.youtube.com/feeds/videos.xml?playlist_id=PLoldestfirst1": { body: oldestFirst, type: "application/atom+xml" } });
    const err = await buildFeed(env.MEDIA, pageId, { url: "https://www.youtube.com/playlist?list=PLoldestfirst1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.message).toMatch(/Add new videos to top of playlist/);
    const newestFirst = oldestFirst.replace([1, 2, 3].map(entry).join(""), [3, 2, 1].map(entry).join(""));
    serve({ "https://www.youtube.com/feeds/videos.xml?playlist_id=PLoldestfirst1": { body: newestFirst, type: "application/atom+xml" } });
    expect((await buildFeed(env.MEDIA, pageId, { url: "https://www.youtube.com/playlist?list=PLoldestfirst1" })).items[0]!.title).toBe("Sermon 3");
  });

  it("Hide Shorts on a channel whose newest uploads are all Shorts says so, and drops Shorts it already shows", async () => {
    const pageId = await freshPage();
    const channel = "UCabcdefghijklmnopqrstuv";
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`;
    const shortsUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${channel.slice(2)}`;
    serve({ [feedUrl]: { body: youtubeAtom, type: "application/atom+xml" } });
    const feed = await buildFeed(env.MEDIA, pageId, { url: `https://www.youtube.com/channel/${channel}`, count: 3 });
    const block = (await addBlock(db(), pageId, { type: "feed", ...feed })).blocks[0]!;
    // Both videos are Shorts: turning Hide Shorts on explains why instead of saving.
    serve({ [feedUrl]: { body: youtubeAtom, type: "application/atom+xml" }, [shortsUrl]: { body: youtubeAtom, type: "application/atom+xml" } });
    expect(await code(updateBlock(db(), pageId, block.id, { hideShorts: true }, env.MEDIA))).toBe("invalid_input");
    expect((await getPageById(db(), pageId)).blocks[0]).toMatchObject({ hideShorts: false });
    // YouTube's Shorts list not answering: the toggle fails too, instead of saving with no effect.
    serve({ [feedUrl]: { body: youtubeAtom, type: "application/atom+xml" }, [shortsUrl]: { body: "busy", type: "text/plain" } });
    setFeedFetcher(async (url) => (url === shortsUrl ? new Response("busy", { status: 503 }) : new Response(youtubeAtom, { headers: { "content-type": "application/atom+xml" } })));
    expect(await code(updateBlock(db(), pageId, block.id, { hideShorts: true }, env.MEDIA))).toBe("invalid_input");
    // An hourly refresh of a block with Shorts hidden drops Shorts it showed before, even if nothing new is left.
    const shortOnly = youtubeAtom.replace(/<entry><yt:videoId>vid222[\s\S]*?<\/entry>/, "");
    serve({ [feedUrl]: { body: shortOnly, type: "application/atom+xml" }, [shortsUrl]: { body: shortOnly, type: "application/atom+xml" } });
    const { data } = await refreshFeed(env.MEDIA, pageId, { ...feed, hideShorts: true });
    expect(data.items.map((i) => i.videoId)).toEqual(["vid222"]);
  });

  it("leaves a channel's Shorts out when asked, and can switch it back", async () => {
    const pageId = await freshPage();
    const channel = "UCabcdefghijklmnopqrstuv";
    const shorts = youtubeAtom.replace(/<entry><yt:videoId>vid222[\s\S]*?<\/entry>/, "");
    serve({
      [`https://www.youtube.com/channel/${channel}`]: "",
      [`https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`]: { body: youtubeAtom, type: "application/atom+xml" },
      [`https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${channel.slice(2)}`]: { body: shorts, type: "application/atom+xml" },
    });
    const feed = await buildFeed(env.MEDIA, pageId, { url: `https://www.youtube.com/channel/${channel}`, count: 3, hideShorts: true });
    expect(feed.hideShorts).toBe(true);
    expect(feed.items.map((i) => i.videoId)).toEqual(["vid222"]);
    const page = await addBlock(db(), pageId, { type: "feed", ...feed });
    const block = page.blocks[0]!;
    expect(block).toMatchObject({ type: "feed", channel: true, hideShorts: true });
    const shown = await updateBlock(db(), pageId, block.id, { hideShorts: false }, env.MEDIA);
    expect(shown.blocks[0]).toMatchObject({ hideShorts: false });
    expect((shown.blocks[0] as { items: { title: string }[] }).items.map((i) => i.title)).toEqual(["Throwing a big bowl", "Glazing day"]);
    // A channel with no Shorts at all has no Shorts playlist (404): every video shows.
    serve({ [`https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`]: { body: youtubeAtom, type: "application/atom+xml" } });
    const none = await buildFeed(env.MEDIA, pageId, { url: `https://www.youtube.com/channel/${channel}`, count: 3, hideShorts: true });
    expect(none.items).toHaveLength(2);
    // Playlists and blogs can't take the option.
    const blog = await addBlock(db(), pageId, { type: "feed", ...(await (async () => {
      serve({ "https://maya.blog/feed": { body: rss([{ title: "Kiln", link: "https://maya.blog/kiln" }]), type: "application/rss+xml" } });
      return buildFeed(env.MEDIA, pageId, { url: "https://maya.blog/feed" });
    })()) });
    const blogBlock = blog.blocks.find((b) => b.type === "feed" && b.kind === "rss")!;
    expect(blogBlock).toMatchObject({ channel: false, hideShorts: false });
    expect(await code(updateBlock(db(), pageId, blogBlock.id, { hideShorts: true }, env.MEDIA))).toBe("invalid_input");
  });

  it("explains what went wrong with sites that aren't feeds, errors and blocked words", async () => {
    const pageId = await freshPage();
    serve({ "https://plain.test/": "<html><body>No feed here</body></html>", "https://bad.test/feed": rss([{ title: "unsafe-test", link: "https://bad.test/1" }], "unsafe-test") });
    expect(await code(buildFeed(env.MEDIA, pageId, { url: "https://plain.test/" }))).toBe("invalid_input");
    expect(await code(buildFeed(env.MEDIA, pageId, { url: "https://gone.test/feed" }))).toBe("invalid_input");
    expect(await code(buildFeed(env.MEDIA, pageId, { url: "https://bad.test/feed" }))).toBe("content_blocked");
    expect(await code(buildFeed(env.MEDIA, pageId, { url: "https://www.malware.test/feed" }))).toBe("content_blocked");
  });

  it("refreshes: new posts come in, old ones and their images go, failures are counted", async () => {
    const pageId = await freshPage();
    const pages: Record<string, string | { body: BodyInit; type: string }> = {
      "https://maya.blog/feed": rss([
        { title: "Two", link: "https://maya.blog/2", image: "https://maya.blog/2.png" },
        { title: "One", link: "https://maya.blog/1" },
      ]),
      "https://maya.blog/2.png": { body: PNG, type: "image/png" },
      "https://maya.blog/3.png": { body: PNG, type: "image/png" },
    };
    serve(pages);
    const first = await buildFeed(env.MEDIA, pageId, { url: "https://maya.blog/feed", count: 3 });
    const oldImage = first.items[0]!.imageKey!;
    pages["https://maya.blog/feed"] = rss([
      { title: "Three", link: "https://maya.blog/3", image: "https://maya.blog/3.png" },
      { title: "Two", link: "https://maya.blog/2", image: "https://maya.blog/2.png" },
      { title: "One", link: "https://maya.blog/1" },
    ]);
    const { data, removed } = await refreshFeed(env.MEDIA, pageId, { ...first, count: 3 });
    expect(data.items.map((i) => i.title)).toEqual(["Three", "Two", "One"]);
    expect(data.items[1]!.imageKey).toBe(oldImage);
    expect(removed).toEqual([]);
    // A post that leaves the feed takes its image with it.
    pages["https://maya.blog/feed"] = rss([
      { title: "Three", link: "https://maya.blog/3", image: "https://maya.blog/3.png" },
      { title: "One", link: "https://maya.blog/1" },
    ]);
    const fewer = await refreshFeed(env.MEDIA, pageId, data);
    expect(fewer.data.items.map((i) => i.title)).toEqual(["Three", "One"]);
    expect(fewer.removed).toEqual([oldImage]);
    serve({});
    const failed = await refreshFeed(env.MEDIA, pageId, data);
    expect(failed.data.items).toEqual(data.items);
    expect(failed.data.failures).toBe(1);
  });

  it("keeps episodes that share the show's page apart when refreshing", async () => {
    const pageId = await freshPage();
    const xml = (titles: string[]) =>
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Grace Church</title><link>https://gracechurch.example/sermons</link>${titles
        .map((t, i) => `<item><title>${t}</title><pubDate>Sun, ${22 - i * 7} Nov 2026 10:00:00 GMT</pubDate></item>`)
        .join("")}</channel></rss>`;
    serve({ "https://gracechurch.example/feed.rss": { body: xml(["Week 2", "Week 1"]), type: "application/rss+xml" } });
    const built = await buildFeed(env.MEDIA, pageId, { url: "https://gracechurch.example/feed.rss", count: 3 });
    expect(built.items.map((i) => [i.title, i.url])).toEqual([
      ["Week 2", "https://gracechurch.example/sermons"],
      ["Week 1", "https://gracechurch.example/sermons"],
    ]);
    serve({ "https://gracechurch.example/feed.rss": { body: xml(["Week 3", "Week 2", "Week 1"]), type: "application/rss+xml" } });
    const { data } = await refreshFeed(env.MEDIA, pageId, built);
    expect(data.items.map((i) => i.title)).toEqual(["Week 3", "Week 2", "Week 1"]);
  });

  it("the hourly job refreshes feeds that are due and leaves fresh ones alone", async () => {
    const pageId = await freshPage();
    serve({ "https://maya.blog/feed": rss([{ title: "One", link: "https://maya.blog/1" }]) });
    const feed = await buildFeed(env.MEDIA, pageId, { url: "https://maya.blog/feed", count: 3 });
    let page = await addBlock(db(), pageId, { type: "feed", ...feed, fetchedAt: Date.now() - 2 * 60 * 60 * 1000 });
    const asked = serve({ "https://maya.blog/feed": rss([{ title: "New", link: "https://maya.blog/new" }, { title: "One", link: "https://maya.blog/1" }]) });
    await refreshDueFeeds(env);
    expect(asked).toContain("https://maya.blog/feed");
    page = await getPageById(db(), pageId);
    const block = page.blocks[0]!;
    if (block.type !== "feed") throw new Error();
    expect(block.items.map((i) => i.title)).toEqual(["New", "One"]);
    asked.length = 0;
    await refreshDueFeeds(env);
    expect(asked).not.toContain("https://maya.blog/feed");
  });

  it("changing how many shows reads the feed again; other blocks can't take a count", async () => {
    const pageId = await freshPage();
    serve({ "https://maya.blog/feed": rss([1, 2, 3, 4, 5].map((n) => ({ title: `Post ${n}`, link: `https://maya.blog/${n}` }))) });
    const feed = await buildFeed(env.MEDIA, pageId, { url: "https://maya.blog/feed", count: 3 });
    const page = await addBlock(db(), pageId, { type: "feed", ...feed });
    const updated = await updateBlock(db(), pageId, page.blocks[0]!.id, { feedCount: 5 }, env.MEDIA);
    const block = updated.blocks[0]!;
    if (block.type !== "feed") throw new Error();
    expect(block.items).toHaveLength(5);
    expect(await code(updateBlock(db(), pageId, block.id, { feedCount: 1 }, env.MEDIA))).toBe("invalid_input");
    const other = await addBlock(db(), pageId, { type: "header", text: "Hi" });
    expect(await code(updateBlock(db(), pageId, other.blocks[0]!.id, { feedCount: 3 }))).toBe("invalid_input");
  });
});
