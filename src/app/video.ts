/**
 * Shrinks a video in the browser before it uploads, so people can pick any clip (an iPhone MOV, a 4K MP4, a long
 * one) and stomp.to stores a small, muted H.264 MP4 of its first seconds. Nothing big ever leaves the device, and
 * no paid Cloudflare service is involved. Mediabunny (WebCodecs) does the work; it loads only when a video is picked.
 */

/** What the server stores at most (MAX_VIDEO_BYTES in services/media.ts). */
export const MAX_STORED_VIDEO_BYTES = 8 * 1024 * 1024;

/** The biggest clip anyone can pick. It never uploads; this just keeps a browser tab from choking. */
export const MAX_PICKED_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;

export type VideoUse = "profile" | "background";

/** Profile videos: a 480-pixel square (shown at most at 400). Backgrounds: up to 1280 pixels on the long side. */
export const VIDEO_USES: Record<VideoUse, { seconds: number; bitrate: number; square?: number; longSide?: number }> = {
  profile: { seconds: 10, bitrate: 1_000_000, square: 480 },
  background: { seconds: 15, bitrate: 2_500_000, longSide: 1280 },
};

export type VideoPlan = { width: number; height: number; fit: "cover"; end: number; bitrate: number };

const even = (n: number) => Math.max(2, Math.round(n) - (Math.round(n) % 2));

/** The size, length and bitrate a picked video is shrunk to. Small videos are never made bigger. */
export function videoPlan(use: VideoUse, source: { width: number; height: number; seconds: number }): VideoPlan {
  const rule = VIDEO_USES[use];
  const end = Math.min(source.seconds, rule.seconds);
  if (rule.square) return { width: rule.square, height: rule.square, fit: "cover", end, bitrate: rule.bitrate };
  const scale = Math.min(1, rule.longSide! / Math.max(source.width, source.height));
  return { width: even(source.width * scale), height: even(source.height * scale), fit: "cover", end, bitrate: rule.bitrate };
}

/** When the browser can't shrink videos: the picked file goes up as it is, if the server would take it. */
export function keepOriginal(use: VideoUse, file: { type: string; size: number }, seconds: number): boolean {
  return file.type === "video/mp4" && file.size <= MAX_STORED_VIDEO_BYTES && seconds <= VIDEO_USES[use].seconds + 0.5;
}

/**
 * Gets a picked video ready to upload: shrunk, plus its first frame as a JPEG (the still shown before it plays). When
 * the browser can't shrink videos, the original goes up as it is if the server would take it; otherwise a plain reason.
 */
export async function prepareVideo(file: File, use: VideoUse, onProgress?: (share: number) => void): Promise<{ video: Blob; frame: Blob }> {
  const { videoFrame } = await import("./image");
  if (file.size > MAX_PICKED_VIDEO_BYTES) throw new Error("That video is too big to open here. Try a shorter clip.");
  let video: Blob;
  try {
    video = (await shrinkVideo(file, use, onProgress)).video;
  } catch (e) {
    if (!(e instanceof CantShrink)) throw e;
    const seconds = await videoFrame(file).then((f) => f.seconds, () => Infinity);
    if (!keepOriginal(use, file, seconds)) throw new Error(`${e.message} Try an MP4 under 8 MB and ${VIDEO_USES[use].seconds} seconds.`);
    video = file;
  }
  const { frame } = await videoFrame(video, use === "profile" ? { square: 400 } : {});
  return { video, frame };
}

/** Thrown when this browser can't read or encode the video, so the caller can fall back or explain. */
export class CantShrink extends Error {}

/**
 * Shrinks a picked video: its first seconds, resized (cropped to a square for profile videos), muted, as an MP4.
 * `onProgress` gets 0 to 1. Throws CantShrink when the browser can't do it.
 */
export async function shrinkVideo(file: Blob, use: VideoUse, onProgress?: (share: number) => void): Promise<{ video: Blob; seconds: number }> {
  /*! Mediabunny, unchanged, under the Mozilla Public License 2.0. Source: https://github.com/Vanilagy/mediabunny */
  const mb = await import("mediabunny");
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack().catch(() => null);
    if (!track) throw new CantShrink("That file has no video we can read. Try an MP4 or a MOV.");
    const seconds = await input.computeDuration();
    const plan = videoPlan(use, { width: track.displayWidth, height: track.displayHeight, seconds });
    // A bare number isn't a bitrate to Mediabunny (a 4K test clip came out at 28 MB); { bitrate } is (4 MB).
    const quality = new mb.Quality({ bitrate: plan.bitrate });
    if (!(await mb.canEncodeVideo("avc", { width: plan.width, height: plan.height, quality }))) throw new CantShrink("This browser can't shrink videos.");
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }), target: new mb.BufferTarget() });
    const conversion = await mb.Conversion.init({
      input,
      output,
      video: { width: plan.width, height: plan.height, fit: plan.fit, codec: "avc", quality, forceTranscode: true },
      audio: { discard: true },
      trim: { start: 0, end: plan.end },
      showWarnings: false,
    });
    if (!conversion.isValid) throw new CantShrink("This browser can't shrink that video.");
    if (onProgress) conversion.onProgress = (share) => onProgress(Math.min(1, Math.max(0, share)));
    await conversion.execute();
    const buffer = output.target.buffer;
    if (!buffer) throw new CantShrink("Shrinking the video didn't work.");
    const video = new Blob([buffer], { type: "video/mp4" });
    if (video.size > MAX_STORED_VIDEO_BYTES) throw new CantShrink("That video is still too big after shrinking. Try a shorter clip.");
    return { video, seconds: plan.end };
  } catch (e) {
    if (e instanceof CantShrink) throw e;
    throw new CantShrink("This browser couldn't shrink that video.");
  } finally {
    input.dispose?.();
  }
}
