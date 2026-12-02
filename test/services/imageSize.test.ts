import { describe, expect, it } from "vitest";
import { imageSize } from "../../src/worker/services/imageSize";
import {
  GIF_4x7, JPEG_5x3, JPEG_EXIF_LE_TURNED_3x5, JPEG_EXIF_TURNED_3x5, JPEG_PROGRESSIVE_5x3, PNG_3x2, WEBP_EXTENDED_11x13, WEBP_LOSSLESS_9x6, WEBP_LOSSY_7x5,
} from "../fixtures/images";

/** A copy of a JPEG with its EXIF orientation set to `value` (the tag's entry is found by its bytes, big-endian). */
function withOrientation(jpeg: Uint8Array, value: number): Uint8Array {
  const copy = jpeg.slice();
  const at = copy.findIndex((_, i) => copy[i] === 0x01 && copy[i + 1] === 0x12 && copy[i + 2] === 0x00 && copy[i + 3] === 0x03);
  copy[at + 9] = value;
  return copy;
}

describe("imageSize reads a photo's width and height from its first bytes", () => {
  it("reads PNG, GIF and every kind of WebP", () => {
    expect(imageSize(PNG_3x2)).toEqual({ w: 3, h: 2 });
    expect(imageSize(GIF_4x7)).toEqual({ w: 4, h: 7 });
    expect(imageSize(WEBP_LOSSY_7x5)).toEqual({ w: 7, h: 5 });
    expect(imageSize(WEBP_LOSSLESS_9x6)).toEqual({ w: 9, h: 6 });
    expect(imageSize(WEBP_EXTENDED_11x13)).toEqual({ w: 11, h: 13 });
  });

  it("reads baseline and progressive JPEGs, past the JFIF and EXIF blocks before the frame", () => {
    expect(imageSize(JPEG_5x3)).toEqual({ w: 5, h: 3 });
    expect(imageSize(JPEG_PROGRESSIVE_5x3)).toEqual({ w: 5, h: 3 });
    expect(imageSize(JPEG_5x3.buffer as ArrayBuffer)).toEqual({ w: 5, h: 3 });
  });

  it("turns a JPEG its EXIF orientation turns on its side, as browsers show it", () => {
    expect(imageSize(JPEG_EXIF_TURNED_3x5)).toEqual({ w: 3, h: 5 });
    expect(imageSize(JPEG_EXIF_LE_TURNED_3x5)).toEqual({ w: 3, h: 5 });
    // Upright, upside down and mirrored photos keep their width and height.
    for (const upright of [1, 2, 3, 4]) expect(imageSize(withOrientation(JPEG_EXIF_TURNED_3x5, upright))).toEqual({ w: 5, h: 3 });
    for (const turned of [5, 6, 7, 8]) expect(imageSize(withOrientation(JPEG_EXIF_TURNED_3x5, turned))).toEqual({ w: 3, h: 5 });
  });

  it("skips fill bytes before a JPEG marker", () => {
    // SOI, then 0xFF fill bytes before the JFIF block's marker.
    const filled = new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xff, ...JPEG_5x3.subarray(3)]);
    expect(imageSize(filled)).toEqual({ w: 5, h: 3 });
  });

  it("says nothing (null) for files it can't read, cut-short headers and impossible sizes", () => {
    expect(imageSize(new Uint8Array([137, 80, 78, 71]))).toBeNull();
    expect(imageSize(new TextEncoder().encode("<html>not a photo</html>"))).toBeNull();
    expect(imageSize(new Uint8Array())).toBeNull();
    expect(imageSize(PNG_3x2.subarray(0, 20))).toBeNull();
    expect(imageSize(JPEG_5x3.subarray(0, 100))).toBeNull();
    expect(imageSize(WEBP_LOSSY_7x5.subarray(0, 24))).toBeNull();
    expect(imageSize(GIF_4x7.subarray(0, 8))).toBeNull();
    // A JPEG whose image data starts before any frame header.
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 2, 3, 4, 5, 6]))).toBeNull();
    // A PNG claiming a zero width.
    const zero = PNG_3x2.slice();
    zero.set([0, 0, 0, 0], 16);
    expect(imageSize(zero)).toBeNull();
  });
});
