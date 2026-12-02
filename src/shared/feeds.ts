/**
 * Feed blocks: the latest posts from a blog, podcast or newsletter (RSS or Atom), or the latest
 * uploads from a YouTube channel or playlist. The Worker refreshes them every hour.
 */
export const FEED_KINDS = ["rss", "youtube"] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

/** How many items show: YouTube shows one big player or a row of three; feeds show three or five. */
export const FEED_COUNTS = { youtube: [1, 3], rss: [3, 5] } as const;
export const FEED_SOURCES = "RSS or Atom feed, a blog or newsletter address, or a YouTube channel or playlist";

const CHANNEL = /^https?:\/\/(www\.|m\.)?youtube\.com\/(@[\w.%-]+|channel\/UC[\w-]{22}|c\/[\w.%-]+|user\/[\w.%-]+)(\/(videos|featured|streams|shorts)?)?\/?(\?.*)?$/i;

/** A YouTube channel page (youtube.com/@name, /channel/UC…, /c/name, /user/name). */
export const isYouTubeChannel = (url: string) => CHANNEL.test(url.trim());

/** Links that are plainly feeds (…/feed, …/rss, .xml), so a paste can suggest a feed block first. */
export const looksLikeFeed = (url: string) => /(\/feed\/?|\/rss\/?|\/atom\/?|\.rss|\.atom|\.xml)(\?.*)?$/i.test(url.trim()) || /^https?:\/\/(feeds\.|[^/]+\.substack\.com)/i.test(url.trim());

const PLAYLIST = /^https?:\/\/(www\.|m\.)?youtube\.com\/playlist\?(?:[^#]*&)?list=([\w-]{10,64})(?:[&#].*)?$/i;

/** A YouTube playlist's id, from youtube.com/playlist?list=…, or null. */
export const youtubePlaylistId = (url: string) => PLAYLIST.exec(url.trim())?.[2] ?? null;

/** A YouTube channel or playlist: both become a block of its newest videos. */
export const isYouTubeSource = (url: string) => isYouTubeChannel(url) || youtubePlaylistId(url) !== null;

export const feedKindOf = (url: string): FeedKind => (isYouTubeSource(url) ? "youtube" : "rss");
