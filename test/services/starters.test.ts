import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ChurchStarterRequest } from "../../src/shared/starters";
import { ServiceError } from "../../src/worker/errors";
import { setFeedFetcher } from "../../src/worker/services/feeds";
import { TEXT_REFUSED } from "../../src/worker/services/guard";
import { addBlock, appendContent, type BlockView, createPage, getPageById, type NewBlock } from "../../src/worker/services/pages";
import { ADULT_LINK, MALICIOUS_LINK } from "../../src/worker/services/safety";
import { startChurchPage } from "../../src/worker/services/starters";
import { CAPS, takeLock, takeUsage, usageToday } from "../../src/worker/services/usage";
import { blocks } from "../../src/worker/db/schema";
import { timesSummary } from "../../src/shared/times";
import { countRoundTrips, countTextChecks } from "../fixtures/checker";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const CHANNEL = "UCabcdefghijklmnopqrstuv";

const podcast = `<?xml version="1.0"?><rss version="2.0"><channel><title>Grace Church Sermons</title><link>https://grace.test/sermons</link>
${[22, 15, 8, 1].map((d, i) => `<item><title>Week ${4 - i}</title><link>https://grace.test/sermons/${4 - i}</link><pubDate>Sun, ${String(d).padStart(2, "0")} Nov 2026 10:00:00 GMT</pubDate></item>`).join("\n")}
</channel></rss>`;

/** A podcast whose episodes have cover images (copied to R2 when the block is made). */
const illustrated = `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Grace Church Sermons</title><link>https://grace.test/sermons</link>
${[22, 15, 8].map((d, i) => `<item><title>Week ${3 - i}</title><link>https://grace.test/sermons/${3 - i}</link><pubDate>Sun, ${String(d).padStart(2, "0")} Nov 2026 10:00:00 GMT</pubDate><media:thumbnail url="https://grace.test/art/${3 - i}.png"/></item>`).join("\n")}
</channel></rss>`;
const servedArt = () => ({
  "https://grace.test/sermons.rss": { body: illustrated, type: "application/rss+xml" },
  ...Object.fromEntries([1, 2, 3].map((n) => [`https://grace.test/art/${n}.png`, { body: PNG, type: "image/png" }])),
});

/** Every file stored for a page under a folder (thumbs/ for feed images, covers/ for app icons). */
const files = async (folder: string, pageId: string) => (await env.MEDIA.list({ prefix: `${folder}/${pageId}/` })).objects.map((o) => o.key);

const uploads = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><title>Grace Church</title>
<entry><yt:videoId>short01</yt:videoId><title>60 seconds on grace</title><link rel="alternate" href="https://www.youtube.com/shorts/short01"/><published>2026-11-23T10:00:00+00:00</published></entry>
<entry><yt:videoId>sermon22</yt:videoId><title>Sunday service, Nov 22</title><link rel="alternate" href="https://www.youtube.com/watch?v=sermon22"/><published>2026-11-22T10:00:00+00:00</published></entry>
</feed>`;
const shorts = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><title>Shorts</title>
<entry><yt:videoId>short01</yt:videoId><title>60 seconds on grace</title><link rel="alternate" href="https://www.youtube.com/shorts/short01"/><published>2026-11-23T10:00:00+00:00</published></entry>
</feed>`;

/** Serves fixed feed pages (and images); anything else is a 404. Returns what was asked for. */
function serve(pages: Record<string, { body: BodyInit; type: string }>) {
  const asked: string[] = [];
  setFeedFetcher(async (url) => {
    asked.push(url);
    const page = pages[url];
    return page ? new Response(page.body, { headers: { "content-type": page.type } }) : new Response("nope", { status: 404 });
  });
  return asked;
}
afterEach(() => setFeedFetcher(async () => new Response("no network in tests", { status: 503 })));

/** The App Store, for one app. */
const appFetcher: typeof fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://itunes.apple.com/lookup?id=1234567890")) return Response.json({ results: [{ trackName: "Grace Church", artworkUrl512: "https://is1-ssl.mzstatic.test/icon.png" }] });
  if (url.includes("mzstatic.test")) return new Response(PNG, { headers: { "content-type": "image/png" } });
  return new Response("not found", { status: 404 });
};

async function church() {
  const userId = await makeUser();
  const page = await createPage(db(), userId, uniqueHandle("church"));
  return { userId, pageId: page.id, handle: page.handle };
}
const start = (c: { userId: string; pageId: string }, input: ChurchStarterRequest) => startChurchPage(env, db(), c.userId, c.pageId, input, { appFetcher });

/** A block in a word or two, to compare page order. "*" marks the spotlight. */
const shape = (b: BlockView) =>
  b.type === "link" ? `${b.title}${b.spotlight ? "*" : ""}` : b.type === "feed" ? `feed:${b.kind}:${b.count}:${b.title}` : b.type;

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return { code: e.code, message: e.message };
    throw e;
  }
  return null;
};

describe("church starter page", () => {
  it("adds a block for each fact given, in page order, with Give in the spotlight", async () => {
    const c = await church();
    serve({ "https://grace.test/sermons.rss": { body: podcast, type: "application/rss+xml" } });
    const { page, added, skipped } = await start(c, {
      address: "100 Main St, Springfield, IL",
      phone: "(217) 555-0100",
      email: "hello@grace.test",
      giveUrl: "grace.test/give",
      planVisitUrl: "https://grace.test/visit",
      liveUrl: "https://grace.test/live",
      sermonsUrl: "https://grace.test/sermons.rss",
      eventsUrl: "https://grace.test/events",
      groupsUrl: "https://grace.test/groups",
      prayerUrl: "https://grace.test/prayer",
      appUrl: "https://apps.apple.com/us/app/grace-church/id1234567890",
      faqs: [
        { question: "What should I wear?", answer: "Whatever you like." },
        { question: "Where do I park?", answer: "" },
        { question: "", answer: "" },
      ],
    });
    expect(page.blocks.map(shape)).toEqual(["Give*", "contact", "Plan a visit", "Watch live", "feed:rss:3:Sermons", "Events", "Groups", "Prayer requests", "app", "faq"]);
    expect(added).toEqual([
      "Give (in the spotlight)",
      "Contact card",
      "Plan a visit",
      "Watch live",
      "Sermons (Grace Church Sermons)",
      "Events",
      "Groups",
      "Prayer requests",
      "App: Grace Church",
      "FAQ (1 question)",
    ]);
    // Only pairs with an answer go on the page; the empty one isn't mentioned at all.
    expect(skipped).toEqual([{ what: 'FAQ: "Where do I park?"', reason: "It needs both a question and an answer.", part: "faq" }]);

    const [give, contact, , , feed, , , , app, faq] = page.blocks;
    expect(give).toMatchObject({ type: "link", url: "https://grace.test/give" });
    expect(contact?.type === "contact" && contact.card).toMatchObject({ address: "100 Main St, Springfield, IL", phone: "+12175550100", email: "hello@grace.test" });
    // With no website given, the card links the page itself (the contact card's own default).
    expect(contact?.type === "contact" && contact.card.website).toContain(`/${c.handle}`);
    expect(feed?.type === "feed" && feed.items.map((i) => i.title)).toEqual(["Week 4", "Week 3", "Week 2"]);
    expect(app).toMatchObject({ type: "app", title: "Grace Church", appStore: "https://apps.apple.com/app/id1234567890" });
    expect(faq?.type === "faq" && faq.items).toEqual([{ q: "What should I wear?", a: "Whatever you like." }]);
  });

  it("leaves out everything not given, including the contact card", async () => {
    const c = await church();
    const { page, added, skipped } = await start(c, { giveUrl: "https://grace.test/give", groupsUrl: " ", address: "", faqs: [] });
    expect(page.blocks.map(shape)).toEqual(["Give*"]);
    expect(added).toEqual(["Give (in the spotlight)"]);
    expect(skipped).toEqual([]);
  });

  it("gives Give the spotlight only when no block has it", async () => {
    const c = await church();
    await addBlock(db(), c.pageId, { type: "header", text: "Welcome" });
    const first = await start(c, { giveUrl: "https://grace.test/give" });
    expect(first.page.blocks.map(shape)).toEqual(["Give*", "header"]);
    expect(first.added).toEqual(["Give (in the spotlight)"]);
    // A second run finds that Give in the spotlight and leaves it there.
    const second = await start(c, { giveUrl: "https://grace.test/give-again" });
    expect(second.page.blocks.map(shape)).toEqual(["Give", "Give*", "header"]);
    expect(second.added).toEqual(['Give (the spotlight stays on "Give")']);
  });

  it("reads a phone number with its country code", async () => {
    const uk = await start(await church(), { phone: "020 7946 0000", dialCode: "+44" });
    expect(uk.page.blocks[0]?.type === "contact" && uk.page.blocks[0].card.phone).toBe("+442079460000");
    // Without one it's a US number, as on the contact card.
    const us = await start(await church(), { phone: "(217) 555-0100" });
    expect(us.page.blocks[0]?.type === "contact" && us.page.blocks[0].card.phone).toBe("+12175550100");
  });

  it("shows a YouTube channel's newest sermon without Shorts, and a playlist's newest video", async () => {
    serve({
      "https://youtube.com/@gracechurch": { body: `<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head></html>`, type: "text/html" },
      [`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`]: { body: uploads, type: "application/atom+xml" },
      [`https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${CHANNEL.slice(2)}`]: { body: shorts, type: "application/atom+xml" },
      "https://www.youtube.com/feeds/videos.xml?playlist_id=PLsermons12345": { body: uploads, type: "application/atom+xml" },
    });
    const channel = await start(await church(), { sermonsUrl: "youtube.com/@gracechurch" });
    expect(channel.page.blocks[0]).toMatchObject({ type: "feed", kind: "youtube", count: 1, title: "Latest sermon", channel: true, hideShorts: true });
    expect(channel.page.blocks[0]?.type === "feed" && channel.page.blocks[0].items.map((i) => i.videoId)).toEqual(["sermon22"]);
    expect(channel.added).toEqual(["Latest sermon (Grace Church)"]);

    const playlist = await start(await church(), { sermonsUrl: "https://www.youtube.com/playlist?list=PLsermons12345" });
    expect(playlist.page.blocks[0]).toMatchObject({ type: "feed", kind: "youtube", count: 1, title: "Latest sermon", channel: false, hideShorts: false });
  });

  it("skips what fails, with the reason, and still adds the rest", async () => {
    const c = await church();
    const { page, added, skipped } = await start(c, {
      giveUrl: "https://give.malware.test/",
      phone: "12",
      email: "hello@grace.test",
      planVisitUrl: "not a link",
      sermonsUrl: "https://grace.test/podcast",
      eventsUrl: "https://grace.test/events",
      prayerUrl: "https://pray.adult.test/",
      appUrl: "https://grace.test/app",
    });
    expect(page.blocks.map(shape)).toEqual(["Events"]);
    expect(added).toEqual(["Events"]);
    expect(skipped).toEqual([
      { what: "Give", reason: MALICIOUS_LINK, part: "give" },
      { what: "Contact card", reason: "That doesn't look like a phone number. Include the area code.", part: "contact" },
      { what: "Plan a visit", reason: "Enter a web address (https://…) or an email address.", part: "planVisit" },
      { what: "Sermons", reason: "That site answered with an error (503). Check the address.", part: "sermons" },
      { what: "Prayer requests", reason: ADULT_LINK, part: "prayer" },
      { what: "App", reason: "Paste a link to the app on the App Store or Google Play.", part: "app" },
    ]);
  });

  it("checks text like every other block", async () => {
    const c = await church();
    const { page, skipped } = await start(c, {
      address: "1 unsafe-test Way",
      eventsUrl: "https://grace.test/events",
      faqs: [{ question: "Is there something for kids?", answer: "unsafe-test" }],
    });
    expect(page.blocks.map(shape)).toEqual(["Events"]);
    expect(skipped).toEqual([
      { what: "Contact card", reason: TEXT_REFUSED, part: "contact" },
      { what: "FAQ", reason: TEXT_REFUSED, part: "faq" },
    ]);
  });

  it("checks the words of all its blocks in one AI check, and reads the page once at the end", async () => {
    const c = await church();
    const checks = countTextChecks();
    const counted = countRoundTrips(env.DB);
    try {
      const { added } = await startChurchPage(env, counted.db, c.userId, c.pageId, {
        address: "100 Main St",
        giveUrl: "https://grace.test/give",
        planVisitUrl: "https://grace.test/visit",
        eventsUrl: "https://grace.test/events",
        groupsUrl: "https://grace.test/groups",
        prayerUrl: "https://grace.test/prayer",
        faqs: [{ question: "What should I wear?", answer: "Whatever you like." }],
      });
      expect(added).toHaveLength(7);
      // The contact card checks its own words (with its website); everything else goes in one check.
      expect(checks.texts.sort()).toEqual(["Give\nPlan a visit\nEvents\nGroups\nPrayer requests\nFAQ\nWhat should I wear?\nWhatever you like.", `${c.handle}\n100 Main St`]);
      // Each block is still written on its own, so a failure partway can say what went on, but nothing is read per
      // block: one trip each, plus the page read before and after, the lock and the daily count.
      expect(counted.trips).toBeLessThanOrEqual(7 + 10);
    } finally {
      checks.restore();
    }
  });

  it("puts its blocks above the ones already there, and leaves the spotlight where the owner put it", async () => {
    const c = await church();
    await addBlock(db(), c.pageId, { type: "header", text: "Welcome" });
    await addBlock(db(), c.pageId, { type: "link", title: "Old give", url: "https://grace.test/old", spotlight: true }, "bottom");
    // Only one contact card per page: the one already there stays.
    await addBlock(db(), c.pageId, { type: "contact", email: "office@grace.test" }, "bottom");
    const { page, added, skipped } = await start(c, { giveUrl: "https://grace.test/give", address: "100 Main St", eventsUrl: "https://grace.test/events" });
    expect(page.blocks.map(shape)).toEqual(["Give", "Events", "header", "Old give*", "contact"]);
    expect(added).toEqual(['Give (the spotlight stays on "Old give")', "Events"]);
    expect(skipped).toEqual([{ what: "Contact card", reason: "Your page already has a contact card.", part: "contact" }]);
  });

  it("stops at the block limit", async () => {
    const c = await church();
    const filler = (n: number): NewBlock[] => Array.from({ length: n }, (_, i) => ({ type: "header", text: `Section ${i + 1}` }));
    await appendContent(db(), c.pageId, { blocks: filler(98), socials: [] }, false);
    const { page, added, skipped } = await start(c, { giveUrl: "https://grace.test/give", planVisitUrl: "https://grace.test/visit", liveUrl: "https://grace.test/live", eventsUrl: "https://grace.test/events" });
    expect(page.blocks).toHaveLength(100);
    expect(page.blocks.slice(0, 3).map(shape)).toEqual(["Give*", "Plan a visit", "header"]);
    expect(added).toEqual(["Give (in the spotlight)", "Plan a visit"]);
    expect(skipped).toEqual([
      { what: "Watch live", reason: "A page can have at most 100 blocks.", part: "live" },
      { what: "Events", reason: "A page can have at most 100 blocks.", part: "events" },
    ]);
    expect(await failure(start(c, { eventsUrl: "https://grace.test/events" }))).toMatchObject({ code: "limit_reached" });
  });

  it("needs at least one fact that makes a block", async () => {
    const c = await church();
    expect(await failure(start(c, {}))).toEqual({ code: "invalid_input", message: "Fill in at least one thing: an address, service times, a phone number, a link, or a question with its answer." });
    expect(await failure(start(c, { faqs: [{ question: "What should I wear?", answer: "" }] }))).toEqual({
      code: "invalid_input",
      message: 'Nothing was added. FAQ: "What should I wear?": It needs both a question and an answer.',
    });
    expect(await failure(start(c, { giveUrl: "https://give.malware.test/" }))).toEqual({ code: "invalid_input", message: `Nothing was added. Give: ${MALICIOUS_LINK}` });
    // Runs that add nothing don't count toward the daily cap.
    expect(await usageToday(db(), `starter:${c.userId}`)).toBe(0);
    expect((await getPageById(db(), c.pageId)).blocks).toEqual([]);
  });

  it("has a daily cap per person", async () => {
    const c = await church();
    for (let i = 0; i < CAPS.startersPerUser; i++) await takeUsage(db(), `starter:${c.userId}`, CAPS.startersPerUser);
    expect(await failure(start(c, { eventsUrl: "https://grace.test/events" }))).toMatchObject({ code: "rate_limited" });
  });

  it("puts weekly service times on the contact card", async () => {
    const times = { title: "Service times", timeZone: "America/Chicago", entries: [{ day: 0, start: "11:00", label: "Español" }, { day: 0, start: "09:00", end: "10:15" }] };
    const withAddress = await start(await church(), { address: "100 Main St", times });
    const card = withAddress.page.blocks[0];
    // Stored like any card's times: sorted, in the zone given.
    expect(card).toMatchObject({ type: "contact", card: { address: "100 Main St", times: { title: "Service times", timeZone: "America/Chicago", entries: [{ day: 0, start: "09:00", end: "10:15" }, { day: 0, start: "11:00", label: "Español" }] } } });
    const stored = timesSummary({ entries: [{ day: 0, start: "09:00", end: "10:15" }, { day: 0, start: "11:00", label: "Español" }] });
    expect(withAddress.added).toEqual([`Contact card (Service times: ${stored})`]);

    // Times alone are enough for a card; the title defaults to "Service times".
    const alone = await start(await church(), { times: { timeZone: "America/New_York", entries: [{ day: 3, start: "19:00", label: "Bible study" }] } });
    expect(alone.page.blocks[0]).toMatchObject({ type: "contact", card: { address: "", times: { title: "Service times", timeZone: "America/New_York" } } });

    // No entries means no times, so they don't make a card on their own.
    expect(await failure(start(await church(), { times: { timeZone: "America/Chicago", entries: [] } }))).toMatchObject({ code: "invalid_input", message: expect.stringContaining("Fill in at least one thing") });
  });

  it("leaves out just the contact card when the times are wrong", async () => {
    const { page, skipped } = await start(await church(), {
      address: "100 Main St",
      times: { timeZone: "Central", entries: [{ day: 0, start: "10:30" }] },
      eventsUrl: "https://grace.test/events",
    });
    expect(page.blocks.map(shape)).toEqual(["Events"]);
    expect(skipped).toEqual([{ what: "Contact card", reason: "Use a place-based time zone, like America/New_York.", part: "contact" }]);
    const late = await start(await church(), { times: { timeZone: "America/Chicago", entries: [{ day: 0, start: "25:00" }] }, eventsUrl: "https://grace.test/events" });
    expect(late.skipped).toEqual([{ what: "Contact card", reason: 'Use 24-hour times, like "09:30" or "18:00".', part: "contact" }]);
  });

  it("deletes a feed's images and an app's icon when they can't be added after all", async () => {
    const c = await church();
    await appendContent(db(), c.pageId, { blocks: Array.from({ length: 99 }, (_, i): NewBlock => ({ type: "header", text: `Section ${i + 1}` })), socials: [] }, false);
    const asked = serve(servedArt());
    const { added, skipped } = await start(c, { giveUrl: "https://grace.test/give", sermonsUrl: "https://grace.test/sermons.rss", appUrl: "https://apps.apple.com/us/app/grace-church/id1234567890" });
    expect(added).toEqual(["Give (in the spotlight)"]);
    expect(skipped.map((x) => x.part)).toEqual(["sermons", "app"]);
    // The images were read and stored while the blocks were made, then deleted when the page was full.
    expect(asked).toContain("https://grace.test/art/3.png");
    expect(await files("thumbs", c.pageId)).toEqual([]);
    expect(await files("covers", c.pageId)).toEqual([]);
  });

  it("stops cleanly when something breaks partway: no stray files, the cap stays spent, and it says what was added", async () => {
    const c = await church();
    serve(servedArt());
    // The database fails on the second new block.
    let inserts = 0;
    const real = db();
    const flaky = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "insert")
          return (table: unknown) => {
            if (table === blocks && ++inserts === 2) throw new Error("D1 went away");
            return target.insert(table as typeof blocks);
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const input = { giveUrl: "https://grace.test/give", eventsUrl: "https://grace.test/events", sermonsUrl: "https://grace.test/sermons.rss", appUrl: "https://apps.apple.com/us/app/grace-church/id1234567890" };
    expect(await failure(startChurchPage(env, flaky, c.userId, c.pageId, input, { appFetcher }))).toEqual({
      code: "stopped",
      message: "Something went wrong partway through, after adding Give (in the spotlight). Check your page before trying again: running it again adds those a second time.",
    });
    expect((await getPageById(db(), c.pageId)).blocks.map(shape)).toEqual(["Give*"]);
    expect(await files("thumbs", c.pageId)).toEqual([]);
    expect(await files("covers", c.pageId)).toEqual([]);
    expect(await usageToday(db(), `starter:${c.userId}`)).toBe(1);
    // The page isn't left locked.
    expect((await start(c, { groupsUrl: "https://grace.test/groups" })).added).toEqual(["Groups"]);
  });

  it("runs once at a time per page", async () => {
    const c = await church();
    const release = await takeLock(db(), `starter-lock:${c.pageId}`, 60_000);
    expect(await failure(start(c, { giveUrl: "https://grace.test/give" }))).toEqual({
      code: "rate_limited",
      message: "This page is already being built. Wait for that to finish, then check the page before trying again.",
    });
    await release!();

    // Two runs at once (two tabs, or an AI app retrying): one builds the page, the other is turned away.
    const input = { giveUrl: "https://grace.test/give", address: "100 Main St", eventsUrl: "https://grace.test/events" };
    const runs = await Promise.allSettled([start(c, input), start(c, input)]);
    expect(runs.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = runs.find((r) => r.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toMatchObject({ code: "rate_limited" });
    expect((await getPageById(db(), c.pageId)).blocks.map(shape)).toEqual(["Give*", "contact", "Events"]);
    // Only the run that built counts toward the cap.
    expect(await usageToday(db(), `starter:${c.userId}`)).toBe(1);
  });

  it("frees a lock whose holder died, once it runs out", async () => {
    const key = `starter-lock:${crypto.randomUUID()}`;
    expect(await takeLock(db(), key, -1)).not.toBeNull();
    expect(await takeLock(db(), key, 60_000)).not.toBeNull();
    expect(await takeLock(db(), key, 60_000)).toBeNull();
  });
});
