import { assertImageAllowed } from "./guard";
import { type ImageSize, imageSize } from "./imageSize";
import { newId } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";

/** The most a stored photo may be. Bigger ones are made smaller first (fitForStorage). */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

/** The biggest photo anyone may send: Cloudflare Images takes up to 20 MB. */
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const PHOTO_TOO_BIG = "Photos can be at most 20 MB.";

// Links to stored files live in mediaBase.ts, which the editor can import without the rest of this file.
export { keyFromMediaUrl, mediaUrl, setMediaBase } from "./mediaBase";

let mediaFetcher: typeof fetch | undefined;
/** Tests swap out reads from the media domain (MEDIA_URL). */
export function setMediaFetcher(f: typeof fetch | undefined) {
  mediaFetcher = f;
}
/** Reads a file back through the media domain (MEDIA_URL), so through Cloudflare's cache, where the CSAM Scanning Tool works. */
export const fetchMedia = (url: string) => (mediaFetcher ?? fetch)(url);

/** A full link for feeds, AI answers and share cards: media links already are, "/media/…" gets the site origin. */
export const withOrigin = (url: string, origin: string) => (/^https?:\/\//i.test(url) ? url : `${origin}${url}`);

/**
 * Keys are never reused, so browsers keep files for a year. Cloudflare's edge rechecks R2 every hour, so a
 * deleted photo stops being served within the hour.
 */
export const MEDIA_CACHE_CONTROL = "public, max-age=31536000, s-maxage=3600, immutable";
export const mediaMetadata = (contentType: string): R2HTTPMetadata => ({ contentType, cacheControl: MEDIA_CACHE_CONTROL });
const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** What we take in: what we store, plus iPhone photos (HEIC/HEIF), which are always turned into JPEG or WebP. */
const PHOTO_TYPES = new Set([...Object.keys(EXTENSIONS), "image/heic", "image/heif"]);
const NOT_A_PHOTO = "Upload a PNG, JPEG, WebP, GIF or HEIC photo.";

/** The brands a HEIF still image declares in its "ftyp" box (iPhone photos are "heic"). */
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);

/** A photo's type from its first bytes, for files sent without one (a .heic on Windows) or with a wrong one. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && text(1, 4) === "PNG") return "image/png";
  if (text(0, 3) === "GIF") return "image/gif";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  if (text(4, 8) === "ftyp") return HEIF_BRANDS.has(text(8, 12)) ? "image/heic" : null;
  return null;
}

/** The declared type when it's a photo type, else what the bytes say. */
function photoType(contentType: string, body: ArrayBuffer): string | null {
  const declared = contentType.split(";")[0]!.trim().toLowerCase();
  if (PHOTO_TYPES.has(declared)) return declared === "image/heif" ? "image/heic" : declared;
  // Only a file that says nothing useful about itself is judged by its bytes: one sent as something else (text/html,
  // say) is refused, as before.
  if (declared && declared !== "application/octet-stream" && declared !== "binary/octet-stream") return null;
  return sniffImageType(new Uint8Array(body, 0, Math.min(16, body.byteLength)));
}

let images: ImagesBinding | undefined;
let testImages: ImagesBinding | undefined;
/** Called on every request and cron run, like setMediaBase. */
export function setImages(env: Pick<Env, "IMAGES">) {
  images = env.IMAGES;
}
/** Tests stand in for Cloudflare Images where the local one can't go (HEIC). */
export function setTestImages(binding: ImagesBinding | undefined) {
  testImages = binding;
}

type ImageFolder = "avatars" | "thumbs" | "gallery" | "covers";

/** How big a photo made on the server gets: profile photos show at most at 400 pixels, link images at 800. */
const LONG_SIDE: Record<ImageFolder, number> = { avatars: 800, thumbs: 1200, gallery: 2000, covers: 2000 };

/**
 * Gets a photo ready to store. Photos the device already made small (nearly all of them) go in as they are, at no
 * cost. A photo over 2 MB, or an iPhone (HEIC) photo, is made small by Cloudflare Images first: a JPEG for profile
 * photos (Stripe's checkout and link previews show them), WebP for the rest (it keeps transparency).
 */
export async function fitForStorage(folder: ImageFolder, contentType: string, body: ArrayBuffer): Promise<{ type: string; body: ArrayBuffer }> {
  if (body.byteLength === 0) throw new ServiceError("invalid_input", "The image is empty.");
  const type = photoType(contentType, body);
  if (!type) throw new ServiceError("invalid_input", NOT_A_PHOTO);
  if (EXTENSIONS[type] && body.byteLength <= MAX_AVATAR_BYTES) return { type, body };
  if (body.byteLength > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
  const binding = testImages ?? images;
  if (!binding) throw new ServiceError("too_large", "Images can be at most 2 MB.");
  const format = folder === "avatars" ? "image/jpeg" : "image/webp";
  // A second, smaller try for the rare photo that's still over 2 MB at full size.
  for (const [side, quality] of [
    [LONG_SIDE[folder], 85],
    [Math.round(LONG_SIDE[folder] * 0.6), 70],
  ] as const) {
    let made: ArrayBuffer;
    try {
      const out = await binding
        .input(new Blob([body]).stream())
        .transform({ width: side, height: side, fit: "scale-down" })
        .output({ format, quality, anim: false });
      made = await new Response(out.image()).arrayBuffer();
    } catch (e) {
      console.error(`Cloudflare Images couldn't read a ${type} photo (${body.byteLength} bytes): ${e instanceof Error ? e.message : String(e)}`);
      throw new ServiceError("invalid_input", "We couldn't read that photo. Try another one.");
    }
    if (made.byteLength > 0 && made.byteLength <= MAX_AVATAR_BYTES) return { type: format, body: made };
  }
  throw new ServiceError("too_large", "That photo is still over 2 MB after shrinking. Try another one.");
}

/** Reads a body but stops (throwing too_large) as soon as it passes `max` bytes, so huge uploads never sit in memory. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number, tooLarge = "Images can be at most 2 MB."): Promise<ArrayBuffer> {
  if (!body) return new ArrayBuffer(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new ServiceError("too_large", tooLarge);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/** Stores an uploaded image (profile photo or link image) under folder/pageId/ and returns its R2 key. */
export async function storeImage(media: R2Bucket, folder: ImageFolder, pageId: string, contentType: string, upload: ArrayBuffer): Promise<string> {
  return (await storeSizedImage(media, folder, pageId, contentType, upload)).key;
}

/**
 * storeImage, also saying the stored file's width and height (null when its header can't be read), so pages can keep
 * the photo's space before it loads. The size is read from the file as stored, after any shrinking.
 */
export async function storeSizedImage(media: R2Bucket, folder: ImageFolder, pageId: string, contentType: string, upload: ArrayBuffer): Promise<{ key: string; size: ImageSize | null }> {
  const { type, body } = await fitForStorage(folder, contentType, upload);
  const ext = EXTENSIONS[type]!;
  await assertImageAllowed(pageId, type, body);
  const key = `${folder}/${pageId}/${newId()}.${ext}`;
  await media.put(key, body, { httpMetadata: mediaMetadata(type) });
  return { key, size: imageSize(body) };
}

/** How long a download may take, from asking to the last byte. A slower one counts as failed. */
export const DOWNLOAD_TIMEOUT_MS = 15_000;

/** Thrown by withTimeout when the time is up. */
export class TimedOut extends Error {}

/**
 * Runs `work` for at most `ms`. Past it, the signal given to the work is aborted (so a fetch stops) and this throws
 * TimedOut, even if the work ignores the signal.
 */
export async function withTimeout<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // TimedOut first, so it wins the race over the error the abort causes.
      reject(new TimedOut());
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads an image from a public https link (PNG, JPEG, WebP, GIF or HEIC, up to 20 MB), for the AI editor and
 * imports. storeImage makes it small enough to keep. A download that takes longer than `timeoutMs` fails like one
 * that couldn't connect.
 */
export async function fetchImage(url: string, fetcher: typeof fetch = fetch, headers: Record<string, string> = {}, timeoutMs = DOWNLOAD_TIMEOUT_MS): Promise<{ type: string; body: ArrayBuffer }> {
  if (!/^https:\/\//i.test(url)) throw new ServiceError("invalid_input", "Use an https:// link to the image.");
  const failed = () => new ServiceError("invalid_input", "We couldn't download that image.");
  const { res, body } = await withTimeout(timeoutMs, async (signal) => {
    let res: Response;
    try {
      res = await fetcher(url, { headers, signal });
    } catch {
      throw failed();
    }
    if (!res.ok) throw failed();
    if (Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    return { res, body: await readCapped(res.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG) };
  }).catch((e: unknown) => {
    throw e instanceof TimedOut ? failed() : e;
  });
  const type = photoType(res.headers.get("content-type") ?? "", body);
  if (!type) throw new ServiceError("invalid_input", "That link isn't a PNG, JPEG, WebP, GIF or HEIC image.");
  return { type, body };
}

export const storeAvatar = (env: Env, pageId: string, contentType: string, body: ArrayBuffer) => storeImage(env.MEDIA, "avatars", pageId, contentType, body);

/** Folders under /media/ that anyone may read: page photos, music covers, gallery and link images, and how-to videos (the media domain, MEDIA_URL, serves the whole bucket). */
const PUBLIC_FOLDERS = ["avatars/", "covers/", "gallery/", "thumbs/", "videos/", "motion/"];

/** Short looping videos (backgrounds, video profile photos): MP4 only, up to 8 MB. */
export const MAX_VIDEO_BYTES = 8 * 1024 * 1024;

export async function storeVideo(media: R2Bucket, pageId: string, contentType: string, body: ArrayBuffer): Promise<string> {
  if (contentType.split(";")[0]!.trim().toLowerCase() !== "video/mp4") throw new ServiceError("invalid_input", "Upload an MP4 video.");
  if (body.byteLength > MAX_VIDEO_BYTES) throw new ServiceError("too_large", "Videos can be at most 8 MB. Try a shorter clip.");
  if (body.byteLength === 0) throw new ServiceError("invalid_input", "The video is empty.");
  const key = `motion/${pageId}/${newId()}.mp4`;
  await media.put(key, body, { httpMetadata: mediaMetadata("video/mp4") });
  return key;
}

/**
 * Reads one HTTP byte range ("bytes=0-1", "bytes=10-", "bytes=-5") against a file of `size` bytes.
 * Returns null for anything malformed or multi-part (the caller then sends the whole file, as the spec
 * allows) and "unsatisfiable" for a range that starts past the end.
 */
export function parseRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  if (start >= size) return "unsatisfiable";
  if (end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Serves a public file from R2. Videos need byte ranges: Safari asks for "bytes=0-1" first and won't play
 * a video unless it gets a 206 back (Workers static assets answer ranges with a 200, so videos live here).
 */
export async function serveMedia(env: Env, key: string, range?: string | null): Promise<Response> {
  if (!PUBLIC_FOLDERS.some((f) => key.startsWith(f)) || key.includes("..")) return new Response("Not found", { status: 404 });
  const headers = (obj: R2Object) => ({
    "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
    "cache-control": MEDIA_CACHE_CONTROL,
    etag: obj.httpEtag,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
  });
  if (range) {
    const head = await env.MEDIA.head(key);
    if (!head) return new Response("Not found", { status: 404 });
    const r = parseRange(range, head.size);
    if (r === "unsatisfiable") return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}`, "accept-ranges": "bytes" } });
    if (r) {
      const part = await env.MEDIA.get(key, { range: { offset: r.start, length: r.end - r.start + 1 } });
      if (!part) return new Response("Not found", { status: 404 });
      return new Response(part.body, {
        status: 206,
        headers: { ...headers(part), "content-range": `bytes ${r.start}-${r.end}/${head.size}`, "content-length": String(r.end - r.start + 1) },
      });
    }
  }
  const obj = await env.MEDIA.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  return new Response(obj.body, { headers: { ...headers(obj), "content-length": String(obj.size) } });
}
