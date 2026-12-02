import { detectAppStore } from "./apps";
import { isSocialPost, toEmbed } from "./embeds";
import { isBookLink, looksLikeIsbn } from "./books";
import { churchLink } from "./church";
import { isYouTubeChannel, looksLikeFeed, youtubePlaylistId } from "./feeds";
import { detectMusicService } from "./music";
import { detectPlatform } from "./platforms";
import { bareHost, normalizeUrl } from "./urls";

/** What a pasted link can become in the Add catalog. */
export type AddKind = "import" | "app" | "embed" | "music" | "posts" | "feed" | "book" | "social" | "link";
export type PasteSuggestion = { url: string; primary: AddKind; also: AddKind[] };

const YOUTUBE_HOSTS = new Set(["youtube.com", "youtu.be", "m.youtube.com"]);
const LINKTREE_HOSTS = new Set(["linktr.ee", "linktree.com"]);

/**
 * Picks the best block for a pasted link, plus the other types that fit. Null when the text isn't a link,
 * so bare words and sentences stay a search. Rules run in order; the first match wins.
 */
export function suggestForPaste(text: string): PasteSuggestion | null {
  const value = text.trim();
  if (looksLikeIsbn(value)) return { url: value.replace(/[\s-]/g, ""), primary: "book", also: [] };
  if (!value || /\s/.test(value)) return null;
  const url = normalizeUrl(value);
  if (!url) return null;
  if (url.startsWith("mailto:")) return { url, primary: "link", also: [] };

  const host = bareHost(new URL(url));
  const embed = toEmbed(url);
  if (LINKTREE_HOSTS.has(host)) return { url, primary: "import", also: ["link"] };
  if (detectAppStore(url)) return { url, primary: "app", also: ["link"] };
  if (isBookLink(url)) return { url, primary: "book", also: ["link"] };
  if (YOUTUBE_HOSTS.has(host) && embed) return { url, primary: "embed", also: ["music", "link"] };

  const music = detectMusicService(url);
  if (music && music.id !== "youtube") return { url, primary: "music", also: embed ? ["embed", "link"] : ["link"] };
  if (isSocialPost(url)) return { url, primary: "posts", also: ["embed"] };
  // A playlist (a church's sermons, a series) becomes a block of its newest videos.
  if (youtubePlaylistId(url)) return { url, primary: "feed", also: ["link"] };
  // A channel can be an icon, or a block of its newest videos that updates by itself.
  if (isYouTubeChannel(url)) return { url, primary: "social", also: ["feed", "link"] };
  if (looksLikeFeed(url)) return { url, primary: "feed", also: ["link"] };
  // Giving, groups, events and the like from church platforms: a link button with a plain title.
  const church = churchLink(url);
  // A church's sermons page can also be a block of its newest sermons.
  if (church) return { url, primary: "link", also: church.kind === "sermons" ? ["feed"] : [] };

  const platform = detectPlatform(url);
  if (platform.id !== "website" && platform.id !== "email") {
    // A profile is one path part (instagram.com/name, youtube.com/@name); deeper paths are pages on that site.
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts.length <= 1 ? { url, primary: "social", also: ["link"] } : { url, primary: "link", also: ["social"] };
  }
  // A website may be a blog or newsletter: offer its newest posts too.
  return { url, primary: "link", also: ["feed"] };
}
