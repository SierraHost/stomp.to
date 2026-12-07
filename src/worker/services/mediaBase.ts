import type { Env } from "../env";

/**
 * Links to stored photos and videos. Kept apart from media.ts, which stores them, because the editor uses these
 * too (through render/css.ts): nothing here may import server-only code, or it ends up in the editor's bundle.
 *
 * With MEDIA_URL set (a custom domain on the R2 bucket, media.stomp.to on stomp.to), page photos and videos are served
 * from there, so they come straight from Cloudflare's cache, where the CSAM Scanning Tool checks every image. That makes
 * the whole bucket public: only put files in it that every visitor may see. Without it, and always in local dev and
 * tests, links use the Worker's /media/ route, which keeps serving old links too.
 */
let mediaBase = "/media";

/** Called on every request and cron run: links point at MEDIA_URL when it's set (and never in DEV_MODE). */
export function setMediaBase(env: Pick<Env, "DEV_MODE" | "MEDIA_URL">) {
  const custom = env.MEDIA_URL?.trim().replace(/\/+$/, "");
  mediaBase = env.DEV_MODE !== "1" && custom && /^https:\/\//i.test(custom) ? custom : "/media";
}

/** The link to a stored file: "https://media.stomp.to/avatars/…" with MEDIA_URL, "/media/avatars/…" without. */
export const mediaUrl = (key: string) => `${mediaBase}/${key}`;

/** The stored file behind a link from mediaUrl, or null for anything else. */
export const keyFromMediaUrl = (url: string) => (url.startsWith(`${mediaBase}/`) ? url.slice(mediaBase.length + 1) : null);

/** MEDIA_URL's host ("media.stomp.to"), whatever DEV_MODE says, or null when it isn't an https address. */
export function mediaBaseHost(env: Pick<Env, "MEDIA_URL">): string | null {
  const custom = env.MEDIA_URL?.trim();
  if (!custom || !/^https:\/\//i.test(custom)) return null;
  try {
    return new URL(custom).host.toLowerCase();
  } catch {
    return null;
  }
}
