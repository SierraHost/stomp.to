import { bareHost } from "./urls";

export type EmbedProvider = "youtube" | "spotify" | "instagram" | "tiktok";
export type Embed = { provider: EmbedProvider; src: string; height: number | null };

export const EMBED_SOURCES = "YouTube, Spotify, Instagram or TikTok";

export const EMBED_NAMES: Record<EmbedProvider, string> = {
  youtube: "YouTube video",
  spotify: "Spotify player",
  instagram: "Instagram post",
  tiktok: "TikTok video",
};

export const POST_SOURCES = "Instagram post or reel, or TikTok video";
export const MAX_POSTS = 6;

/** Links that can go in a row of posts: Instagram posts and reels, and TikTok videos. */
export function isSocialPost(raw: string): boolean {
  const e = toEmbed(raw);
  return e?.provider === "instagram" || e?.provider === "tiktok";
}

/** Recognizes YouTube, Spotify, Instagram and TikTok URLs and returns an embed, or null. */
export function toEmbed(raw: string): Embed | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = bareHost(url);

  let videoId: string | null = null;
  if (host === "youtu.be") videoId = url.pathname.slice(1).split("/")[0] ?? null;
  if (host === "youtube.com" || host === "music.youtube.com") {
    if (url.pathname === "/watch") videoId = url.searchParams.get("v");
    else videoId = url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/)?.[1] ?? null;
  }
  if (videoId && /^[\w-]{6,20}$/.test(videoId)) {
    return { provider: "youtube", src: `https://www.youtube-nocookie.com/embed/${videoId}`, height: null };
  }

  if (host === "open.spotify.com") {
    const m = url.pathname.match(/^\/(?:intl-[a-z-]+\/)?(track|album|playlist|episode|show|artist)\/([A-Za-z0-9]+)/);
    if (m) {
      const [, kind, id] = m;
      const compact = kind === "track" || kind === "episode";
      return { provider: "spotify", src: `https://open.spotify.com/embed/${kind}/${id}`, height: compact ? 152 : 352 };
    }
  }

  // Posts and reels (also under a username: instagram.com/name/p/CODE). Instagram's own embed page, no script needed.
  if (host === "instagram.com" || host === "instagr.am") {
    const m = url.pathname.match(/^\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]{5,40})/);
    if (m) {
      const kind = m[1] === "p" ? "p" : "reel";
      return { provider: "instagram", src: `https://www.instagram.com/${kind}/${m[2]}/embed/`, height: kind === "p" ? 540 : 640 };
    }
  }

  // tiktok.com/@name/video/ID. Short links (vm.tiktok.com) don't say which video they are, so they don't count.
  if (host === "tiktok.com") {
    const id = url.pathname.match(/^\/@[\w.-]+\/(?:video|photo)\/(\d{8,25})/)?.[1] ?? url.pathname.match(/^\/(?:embed\/v2|player\/v1)\/(\d{8,25})/)?.[1];
    if (id) return { provider: "tiktok", src: `https://www.tiktok.com/player/v1/${id}`, height: null };
  }
  return null;
}
