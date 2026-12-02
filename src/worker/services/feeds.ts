import { and, asc, eq } from "drizzle-orm";
import { FEED_COUNTS, type FeedKind, feedKindOf, youtubePlaylistId } from "../../shared/feeds";
import { getDb } from "../db/client";
import { blocks } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { assertTextAllowed } from "./guard";
import { fetchImage, readCapped, storeImage } from "./media";
import { assertLinkAllowed } from "./safety";

/**
 * Feed blocks: the newest items of an RSS or Atom feed, or of a YouTube channel (through YouTube's
 * public feed, no API key). Fetched with a timeout and a size cap, parsed with a small reader of our
 * own (no XML library in Workers), and refreshed every hour by the cron. Item titles are checked like
 * any text; feed images are copied to R2 and checked like any photo, only when an item is new.
 */
export type FeedItem = { title: string; url: string; date: number | null; imageKey?: string; videoId?: string };
/** hideShorts: a YouTube channel's feed leaves out its Shorts (playlists list only what's in them). */
export type FeedData = { kind: FeedKind; source: string; feedUrl: string; name: string; title: string; count: number; items: FeedItem[]; fetchedAt: number; failures: number; hideShorts?: boolean };

const TIMEOUT_MS = 8000;
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "Mozilla/5.0 (compatible; stomp.to feed reader; +https://stomp.to)";
const NOT_A_FEED = "We couldn't find a feed there. Paste the feed's address (it often ends in /feed or /rss), or your blog's home page.";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
/** Tests swap in a fake so nothing goes to the network. */
export function setFeedFetcher(next: Fetcher) {
  fetcher = next;
}

/** Reads at most `max` bytes of a body, for pages where only the start matters. */
async function readPrefix(body: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text;
}

async function getText(url: string, accept: string, opts: { prefix?: number } = {}): Promise<{ url: string; text: string }> {
  let res: Response;
  try {
    res = await fetcher(url, { headers: { accept, "user-agent": USER_AGENT, cookie: "SOCS=CAI" }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ServiceError("invalid_input", "That site didn't answer. Check the address and try again.");
  }
  if (!res.ok) throw new ServiceError("invalid_input", `That site answered with an error (${res.status}). Check the address.`);
  if (opts.prefix) return { url: res.url || url, text: await readPrefix(res.body, opts.prefix) };
  let body: ArrayBuffer;
  try {
    body = await readCapped(res.body, MAX_FEED_BYTES);
  } catch {
    throw new ServiceError("invalid_input", "That feed is too big to read (over 2 MB).");
  }
  return { url: res.url || url, text: new TextDecoder().decode(body) };
}

// --- A small feed reader -------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
const unwrap = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
const plain = (s: string) => decodeEntities(unwrap(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const esc = (name: string) => name.replace(/[:.]/g, "\\$&");

function tagText(block: string, name: string): string {
  const m = block.match(new RegExp(`<${esc(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`, "i"));
  return m ? m[1]! : "";
}
function tagAttr(block: string, name: string, attr: string, where?: (tag: string) => boolean): string {
  for (const m of block.matchAll(new RegExp(`<${esc(name)}\\s[^>]*>`, "gi"))) {
    if (where && !where(m[0])) continue;
    const v = m[0].match(new RegExp(`\\s${attr}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1];
    if (v) return decodeEntities(v);
  }
  return "";
}

const isHttp = (u: string) => /^https?:\/\//i.test(u);
const absolute = (u: string, base: string) => {
  try {
    return new URL(u, base).toString();
  } catch {
    return "";
  }
};

/** oldestFirst: the file lists its items oldest first (we sort them, but a capped feed then misses the newest). */
export type ParsedFeed = { name: string; items: { title: string; url: string; date: number | null; image: string; videoId?: string }[]; oldestFirst?: boolean };

/** Reads RSS 2.0, RSS 1.0 and Atom (YouTube's channel feeds are Atom). */
export function parseFeed(xml: string, base: string): ParsedFeed | null {
  const atom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  if (!atom && !/<rss[\s>]|<rdf:RDF[\s>]|<channel[\s>]/i.test(xml)) return null;
  const blocksOf = (tag: string) => [...xml.matchAll(new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`, "gi"))].map((m) => m[0]);
  const entries = atom ? blocksOf("entry") : blocksOf("item");
  const head = xml.slice(0, xml.search(atom ? /<entry[\s>]/i : /<item[\s>]/i) >>> 0 || xml.length);
  const name = plain(tagText(head, "title")).slice(0, 120);
  const pageLink = (block: string) => (atom ? tagAttr(block, "link", "href", (t) => !/rel\s*=\s*["'](?!alternate)/i.test(t)) : plain(tagText(block, "link")));
  // Items without a link of their own (Subsplash podcasts) open their audio or video, else the show's page.
  const showPage = pageLink(head);
  const items = entries.map((e) => {
    const title = plain(tagText(e, "title")).slice(0, 200);
    const link =
      pageLink(e) ||
      (!atom && !/isPermaLink\s*=\s*["']false/i.test(e) && isHttp(plain(tagText(e, "guid"))) ? plain(tagText(e, "guid")) : "") ||
      tagAttr(e, "enclosure", "url", (t) => /type\s*=\s*["'](audio|video)\//i.test(t)) ||
      showPage;
    const dateText = plain(tagText(e, "pubDate") || tagText(e, "published") || tagText(e, "updated") || tagText(e, "dc:date"));
    const date = dateText ? Date.parse(dateText) : NaN;
    const body = unwrap(tagText(e, "content:encoded") || tagText(e, "description") || tagText(e, "content") || tagText(e, "summary"));
    const image =
      tagAttr(e, "media:thumbnail", "url") ||
      tagAttr(e, "media:content", "url", (t) => /medium\s*=\s*["']image|type\s*=\s*["']image\//i.test(t)) ||
      tagAttr(e, "enclosure", "url", (t) => /type\s*=\s*["']image\//i.test(t)) ||
      tagAttr(e, "itunes:image", "href") ||
      decodeEntities(body.match(/<img[^>]+src\s*=\s*["']([^"']+)["']/i)?.[1] ?? "");
    const videoId = plain(tagText(e, "yt:videoId")) || undefined;
    // An empty link would resolve to the feed file itself, which is never what a visitor wants.
    return { title, url: link ? absolute(link, base) : "", date: Number.isFinite(date) ? date : null, image: image ? absolute(image, base) : "", ...(videoId && { videoId }) };
  });
  // Newest first, whatever order the feed uses (Planning Center lists the oldest first); undated items go last.
  const newest = (a: { date: number | null }, b: { date: number | null }) => (a.date === b.date ? 0 : a.date === null ? 1 : b.date === null ? -1 : b.date - a.date);
  const kept = items.filter((i) => i.title && isHttp(i.url));
  const dates = kept.map((i) => i.date).filter((d): d is number => d !== null);
  let up = 0;
  let down = 0;
  for (let i = 1; i < dates.length; i++) dates[i]! > dates[i - 1]! ? up++ : dates[i]! < dates[i - 1]! && down++;
  return { name, items: kept.sort(newest), ...(up >= 2 && up > down && { oldestFirst: true }) };
}

// --- Finding the feed ----------------------------------------------------------------------------

/** YouTube channel or playlist → its public feed. Channel ids are in /channel/ links; @names need the page. */
async function youtubeFeedUrl(source: string): Promise<string> {
  const playlist = youtubePlaylistId(source);
  if (playlist) return `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlist}`;
  const direct = source.match(/\/channel\/(UC[\w-]{22})/)?.[1];
  // Channel pages are large; the id is in the first part (the canonical link and the page metadata).
  const page = direct ? "" : (await getText(source, "text/html", { prefix: 1_500_000 })).text;
  const id = direct ?? page.match(/youtube\.com\/channel\/(UC[\w-]{22})|(?:"externalId"|"channelId")\s*:\s*"(UC[\w-]{22})"/)?.slice(1).find(Boolean);
  if (!id) throw new ServiceError("invalid_input", "We couldn't find that YouTube channel. Paste its address, like youtube.com/@yourname.");
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
}

/** A feed address, or a site that names its feed in a <link rel="alternate"> tag. */
async function findFeed(source: string): Promise<{ feedUrl: string; feed: ParsedFeed }> {
  const first = await getText(source, "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8");
  const direct = parseFeed(first.text, first.url);
  if (direct) return { feedUrl: first.url, feed: direct };
  const alt = [...first.text.matchAll(/<link\s[^>]*>/gi)]
    .map((m) => m[0])
    .find((t) => /rel\s*=\s*["']alternate/i.test(t) && /type\s*=\s*["']application\/(rss|atom)\+xml/i.test(t));
  const href = alt?.match(/href\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!href) throw new ServiceError("invalid_input", NOT_A_FEED);
  const feedUrl = absolute(decodeEntities(href), first.url);
  const second = await getText(feedUrl, "application/rss+xml, application/atom+xml, application/xml, text/xml");
  const feed = parseFeed(second.text, second.url);
  if (!feed) throw new ServiceError("invalid_input", NOT_A_FEED);
  return { feedUrl: second.url, feed };
}

const FEED_ACCEPT = "application/atom+xml, application/rss+xml, application/xml, text/xml";

/** A channel feed's channel id (UC…), which only channel feeds have. */
export const channelIdOf = (feedUrl: string) => feedUrl.match(/[?&]channel_id=(UC[\w-]{22})/)?.[1] ?? null;

/**
 * The ids of a channel's newest Shorts. YouTube keeps a channel's Shorts in a playlist named after the
 * channel ("UUSH" + the id without "UC"); a channel with no Shorts has none (404). The channel feed and
 * this one both list the newest 15, so every Short among the newest uploads is in it.
 */
async function shortIds(channelId: string): Promise<Set<string>> {
  const url = `https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${channelId.slice(2)}`;
  let res: Response;
  try {
    res = await fetcher(url, { headers: { accept: FEED_ACCEPT, "user-agent": USER_AGENT, cookie: "SOCS=CAI" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ServiceError("invalid_input", "YouTube didn't answer. Try again in a minute.");
  }
  if (res.status === 404) return new Set();
  if (!res.ok) throw new ServiceError("invalid_input", "YouTube didn't send that channel's Shorts. Try again in a minute.");
  const feed = parseFeed(await res.text(), res.url || url);
  return new Set((feed?.items ?? []).map((i) => i.videoId).filter((v): v is string => !!v));
}

/** A feed's newest items; with hideShorts, a channel's Shorts are left out (and returned, to drop old ones too). */
async function readFeed(kind: FeedKind, feedUrl: string, hideShorts = false): Promise<ParsedFeed & { shorts: Set<string> }> {
  const { text, url } = await getText(feedUrl, FEED_ACCEPT);
  const feed = parseFeed(text, url);
  if (!feed) throw new ServiceError("invalid_input", kind === "youtube" ? "YouTube didn't send those videos. Try again in a minute." : NOT_A_FEED);
  const channel = kind === "youtube" && hideShorts ? channelIdOf(feedUrl) : null;
  if (!channel) return { ...feed, shorts: new Set() };
  const shorts = await shortIds(channel);
  return { ...feed, items: feed.items.filter((i) => !i.videoId || !shorts.has(i.videoId)), shorts };
}

const ONLY_SHORTS = "That channel has no public videos other than Shorts yet.";
/** YouTube's playlist feeds hold a playlist's first 15 videos, so one that adds new videos at the bottom never shows them. */
const OLDEST_FIRST_PLAYLIST =
  'That playlist adds new videos at the bottom, and YouTube only shares a playlist\'s first 15 videos, so new ones would never show. In YouTube Studio, open the playlist\'s settings, turn on "Add new videos to top of playlist", then try again.';
const isPlaylistFeed = (feedUrl: string) => /[?&]playlist_id=/.test(feedUrl);

// --- Building and refreshing ---------------------------------------------------------------------

const textOk = async (pageId: string, text: string) => {
  try {
    await assertTextAllowed(pageId, text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Turns the newest parsed items into stored ones: keeps what's unchanged, checks titles of new items,
 * and (for RSS) copies a new item's image to R2 through the photo check. Returns the keys to delete.
 */
async function settleItems(media: R2Bucket, pageId: string, kind: FeedKind, count: number, parsed: ParsedFeed, old: FeedItem[]): Promise<{ items: FeedItem[]; removed: string[] }> {
  // Items that share a link (episodes that all open the show's page) are told apart by title.
  const keyOf = (i: { url: string; title: string }) => `${i.url} ${i.title}`;
  const byUrl = new Map(old.map((i) => [keyOf(i), i]));
  // New items are checked (and their images copied) side by side; a couple spare ones fill in for refusals.
  const candidates = parsed.items.slice(0, count + 2);
  const settled = await Promise.all(
    candidates.map(async (p): Promise<FeedItem | null> => {
      const known = byUrl.get(keyOf(p));
      if (known) return { ...known, date: p.date ?? known.date };
      if (!(await textOk(pageId, p.title))) return null;
      const item: FeedItem = { title: p.title, url: p.url, date: p.date, ...(p.videoId && { videoId: p.videoId }) };
      if (kind === "rss" && p.image.startsWith("https://")) {
        try {
          const image = await fetchImage(p.image, (u, init) => fetcher(String(u), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }));
          item.imageKey = await storeImage(media, "thumbs", pageId, image.type, image.body);
        } catch {
          // No image, or one the photo check refused: the card shows without it.
        }
      }
      return item;
    }),
  );
  const items = settled.filter((i): i is FeedItem => i !== null).slice(0, count);
  // Spare items that weren't needed don't keep their copied images.
  const spare = settled.filter((i): i is FeedItem => i !== null).slice(count).map((i) => i.imageKey).filter((k): k is string => !!k && !old.some((o) => o.imageKey === k));
  if (spare.length) await media.delete(spare);
  const kept = new Set(items.map((i) => i.imageKey).filter(Boolean));
  const removed = old.map((i) => i.imageKey).filter((k): k is string => !!k && !kept.has(k));
  return { items, removed };
}

const clampCount = (kind: FeedKind, count: number | undefined) => {
  const allowed = FEED_COUNTS[kind] as readonly number[];
  return count && allowed.includes(count) ? count : allowed[allowed.length - 1]!;
};

/** Reads a feed or channel for a new block: finds the feed, checks it, and stores its newest items. */
export async function buildFeed(media: R2Bucket, pageId: string, input: { url: string; count?: number; title?: string; hideShorts?: boolean }): Promise<FeedData> {
  const kind = feedKindOf(input.url);
  const count = clampCount(kind, input.count);
  let feedUrl: string;
  let feed: ParsedFeed;
  let hideShorts = false;
  if (kind === "youtube") {
    feedUrl = await youtubeFeedUrl(input.url);
    hideShorts = !!input.hideShorts && channelIdOf(feedUrl) !== null;
    feed = await readFeed(kind, feedUrl, hideShorts);
    if (isPlaylistFeed(feedUrl) && feed.oldestFirst) throw new ServiceError("invalid_input", OLDEST_FIRST_PLAYLIST);
  } else {
    await assertLinkAllowed(input.url);
    ({ feedUrl, feed } = await findFeed(input.url));
    if (feedUrl !== input.url) await assertLinkAllowed(feedUrl);
  }
  if (feed.items.length === 0) throw new ServiceError("invalid_input", kind === "youtube" ? (hideShorts ? ONLY_SHORTS : "That has no public videos yet.") : "That feed has no posts yet.");
  await assertTextAllowed(pageId, input.title, feed.name);
  const { items } = await settleItems(media, pageId, kind, count, feed, []);
  return { kind, source: input.url, feedUrl, name: feed.name, title: input.title?.trim() ?? "", count, items, fetchedAt: Date.now(), failures: 0, ...(hideShorts && { hideShorts }) };
}

/**
 * Fetches a feed block again. Failures keep the items it had and are counted; with `strict` (an owner's
 * change in the editor) they're thrown instead, so the owner sees why. Hidden Shorts leave the old items too.
 */
export async function refreshFeed(media: R2Bucket, pageId: string, data: FeedData, opts: { strict?: boolean } = {}): Promise<{ data: FeedData; removed: string[] }> {
  try {
    const feed = await readFeed(data.kind, data.feedUrl, !!data.hideShorts);
    const old = data.items.filter((i) => !i.videoId || !feed.shorts.has(i.videoId));
    const { items, removed } = await settleItems(media, pageId, data.kind, clampCount(data.kind, data.count), feed, old);
    if (!items.length && opts.strict) throw new ServiceError("invalid_input", data.hideShorts ? ONLY_SHORTS : "That feed has no posts right now.");
    const dropped = data.items.filter((i) => !old.includes(i)).map((i) => i.imageKey).filter((k): k is string => !!k);
    return { data: { ...data, items: items.length ? items : old, fetchedAt: Date.now(), failures: 0 }, removed: items.length ? removed : dropped };
  } catch (e) {
    if (opts.strict) throw e;
    return { data: { ...data, fetchedAt: Date.now(), failures: (data.failures ?? 0) + 1 }, removed: [] };
  }
}

export const feedImageKeys = (data: Partial<FeedData>) => (Array.isArray(data.items) ? data.items.map((i) => i.imageKey).filter((k): k is string => !!k) : []);

/** Feeds checked at most this often; ones that keep failing are checked less. */
const STALE_MS = 50 * 60 * 1000;
const BATCH = 60;

/** The hourly cron: refreshes feed blocks that are due, oldest first, a few at a time. */
export async function refreshDueFeeds(env: Env): Promise<{ checked: number }> {
  const db = getDb(env.DB);
  const rows = await db.query.blocks.findMany({ where: eq(blocks.type, "feed"), orderBy: asc(blocks.id) });
  const now = Date.now();
  const due = rows
    .map((r) => ({ r, d: JSON.parse(r.dataJson) as FeedData }))
    .filter(({ d }) => now - (d.fetchedAt ?? 0) > STALE_MS * Math.min(24, 2 ** Math.min(d.failures ?? 0, 5)))
    .sort((a, b) => (a.d.fetchedAt ?? 0) - (b.d.fetchedAt ?? 0))
    .slice(0, BATCH);
  for (let i = 0; i < due.length; i += 6) {
    await Promise.all(
      due.slice(i, i + 6).map(async ({ r, d }) => {
        const { data, removed } = await refreshFeed(env.MEDIA, r.pageId, d);
        await db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(and(eq(blocks.id, r.id), eq(blocks.pageId, r.pageId)));
        if (removed.length) await env.MEDIA.delete(removed);
      }),
    );
  }
  return { checked: due.length };
}

