import type { ImageSize } from "../../shared/themes";

/**
 * A photo's width and height in pixels, read from the first bytes of the file (no decoding). Pages use it to keep
 * a photo's space on screen before the file arrives, so nothing jumps while it loads.
 */
export type { ImageSize };

/** The most a JPEG can be on a side; a photo said to be bigger is a misread. */
const MAX_SIDE = 65535;

const ok = (w: number, h: number): ImageSize | null => (w >= 1 && h >= 1 && w <= MAX_SIDE && h <= MAX_SIDE ? { w, h } : null);

/**
 * The size a browser shows a PNG, JPEG, GIF or WebP at, or null when the bytes aren't one of those or are cut short.
 * The format comes from the bytes, not the declared type. A JPEG turned on its side by its EXIF orientation (phones
 * do that) comes back turned, as browsers show it.
 */
export function imageSize(file: ArrayBuffer | Uint8Array): ImageSize | null {
  const b = file instanceof Uint8Array ? file : new Uint8Array(file);
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 4) === "PNG" && ascii(b, 12, 16) === "IHDR") return ok(u32be(b, 16), u32be(b, 20));
  if (b.length >= 10 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return ok(b[6]! | (b[7]! << 8), b[8]! | (b[9]! << 8));
  if (b.length >= 16 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return webpSize(b);
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) return jpegSize(b);
  return null;
}

function ascii(b: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]!);
  return s;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;

/** WebP: the first chunk says the size: VP8X (extended, the canvas), VP8L (lossless) or "VP8 " (lossy). */
function webpSize(b: Uint8Array): ImageSize | null {
  const chunk = ascii(b, 12, 16);
  if (chunk === "VP8X" && b.length >= 30) return ok(1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)));
  if (chunk === "VP8L" && b.length >= 25 && b[20] === 0x2f) {
    // 14 bits of width minus one, then 14 bits of height minus one, least significant bit first.
    return ok(1 + (b[21]! | ((b[22]! & 0x3f) << 8)), 1 + ((b[22]! >> 6) | (b[23]! << 2) | ((b[24]! & 0x0f) << 10)));
  }
  if (chunk === "VP8 " && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    // The key frame's 14-bit width and height (the top two bits of each are scaling, which browsers ignore).
    return ok((b[26]! | (b[27]! << 8)) & 0x3fff, (b[28]! | (b[29]! << 8)) & 0x3fff);
  }
  return null;
}

/** Start-of-frame markers carry the size: every SOFn but DHT (C4), JPG (C8) and DAC (CC). */
const isStartOfFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/**
 * JPEG: walks the segments after SOI (APP0 JFIF, APP1 EXIF, tables, ...) to the start-of-frame, which holds the size.
 * EXIF orientations 5 to 8 turn the photo a quarter turn, so its width and height trade places.
 */
function jpegSize(b: Uint8Array): ImageSize | null {
  let i = 2;
  let turned = false;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1]!;
    // Any number of 0xFF fill bytes may come before a marker.
    while (marker === 0xff && i + 2 < b.length) marker = b[++i + 1]!;
    i += 2;
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // The end, or the image data, before any size: nothing to read.
    if (marker === 0xd9 || marker === 0xda || i + 2 > b.length) return null;
    const length = u16be(b, i);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (i + 7 > b.length) return null;
      const h = u16be(b, i + 3);
      const w = u16be(b, i + 5);
      return turned ? ok(h, w) : ok(w, h);
    }
    if (marker === 0xe1) {
      const orientation = exifOrientation(b, i + 2, Math.min(b.length, i + length));
      if (orientation !== null) turned = orientation >= 5 && orientation <= 8;
    }
    i += length;
  }
  return null;
}

/** The Orientation tag (0x0112) in the first image directory of an APP1 "Exif" segment, or null. */
function exifOrientation(b: Uint8Array, start: number, end: number): number | null {
  if (end - start < 14 || ascii(b, start, start + 6) !== "Exif\0\0") return null;
  const tiff = start + 6;
  const order = ascii(b, tiff, tiff + 2);
  if (order !== "II" && order !== "MM") return null;
  const little = order === "II";
  const u16 = (at: number) => (little ? b[at]! | (b[at + 1]! << 8) : (b[at]! << 8) | b[at + 1]!);
  const u32 = (at: number) => (little ? (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0 : u32be(b, at));
  if (u16(tiff + 2) !== 42) return null;
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return null;
  const entries = u16(ifd);
  for (let n = 0; n < entries; n++) {
    const entry = ifd + 2 + n * 12;
    if (entry + 12 > end) return null;
    // A SHORT (type 3) whose value sits in the entry's first two value bytes.
    if (u16(entry) === 0x0112) return u16(entry + 2) === 3 ? u16(entry + 8) : null;
  }
  return null;
}
