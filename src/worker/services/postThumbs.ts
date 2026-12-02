import { fetchImage, storeImage } from "./media";

/**
 * Thumbnails for the grid layout of a row of posts, found without an API key: TikTok's public oEmbed
 * gives one, and Instagram serves a small preview for public posts. Both are best effort: a post we
 * can't get a picture for shows as a plain tile that still opens the post.
 */
export type ThumbFetcher = (postUrl: string) => Promise<{ type: string; body: ArrayBuffer } | null>;

const TIMEOUT_MS = 5000;

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&#x2F;/gi, "/").replace(/&quot;/g, '"');

/** The share image a page gives link previewers (og:image). */
async function shareImage(url: string, signal: AbortSignal): Promise<string | null> {
  const page = await fetch(url, { headers: { "user-agent": "facebookexternalhit/1.1" }, signal });
  if (!page.ok) return null;
  const html = (await page.text()).slice(0, 600_000);
  const og = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1];
  return og ? decode(og) : null;
}

async function thumbnailUrl(postUrl: string): Promise<string | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  if (/tiktok\.com/i.test(postUrl)) {
    // TikTok's oEmbed used to include thumbnail_url; use it when present, else the video page's share image.
    const res = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(postUrl)}`, { signal });
    const json = res.ok ? ((await res.json()) as { thumbnail_url?: unknown }) : {};
    return typeof json.thumbnail_url === "string" ? json.thumbnail_url : shareImage(postUrl, signal);
  }
  const code = postUrl.match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reels?|tv)\/([\w-]+)/i)?.[1];
  if (!code) return null;
  const media = await fetch(`https://www.instagram.com/p/${code}/media/?size=m`, { redirect: "manual", signal });
  const location = media.headers.get("location");
  if (media.status >= 300 && media.status < 400 && location?.startsWith("https://")) return location;
  // Fall back to the post page's share image.
  return shareImage(`https://www.instagram.com/p/${code}/`, signal);
}

let fetcher: ThumbFetcher = async (postUrl) => {
  try {
    const url = await thumbnailUrl(postUrl);
    return url ? await fetchImage(url) : null;
  } catch {
    return null;
  }
};

/** Tests swap in a fake so nothing goes to the network. */
export function setPostThumbFetcher(next: ThumbFetcher) {
  fetcher = next;
}

/**
 * Keeps a row's thumbnails (post link → R2 key) in step with its links: drops the ones for links that
 * are gone and, in the grid layout, fetches the missing ones (checked like any photo). Returns the new
 * map and the keys to delete.
 */
export async function syncPostThumbs(
  media: R2Bucket,
  pageId: string,
  urls: string[],
  layout: string,
  current: Record<string, string>,
): Promise<{ thumbs: Record<string, string>; removed: string[] }> {
  const thumbs: Record<string, string> = {};
  for (const u of urls) if (current[u]) thumbs[u] = current[u];
  const removed = Object.entries(current)
    .filter(([u]) => !urls.includes(u))
    .map(([, k]) => k);
  if (layout === "grid") {
    await Promise.all(
      urls
        .filter((u) => !thumbs[u])
        .map(async (u) => {
          const image = await fetcher(u);
          if (!image) return;
          try {
            thumbs[u] = await storeImage(media, "thumbs", pageId, image.type, image.body);
          } catch {
            // Refused by the photo check, or not an image: the tile stays plain.
          }
        }),
    );
  }
  return { thumbs, removed };
}
