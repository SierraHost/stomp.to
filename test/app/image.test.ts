import { describe, expect, it } from "vitest";
import { encodeCanvas, MAX_PHOTO_UPLOAD_BYTES, PHOTO_ACCEPT, photoForUpload } from "../../src/app/image";

describe("iPhone photos (HEIC)", () => {
  it("lets every photo picker offer HEIC files, so they aren't greyed out on a computer", () => {
    for (const t of ["image/heic", "image/heif", ".heic", ".heif", "image/jpeg", "image/png"]) expect(PHOTO_ACCEPT.split(",")).toContain(t);
  });
});

describe("when the device can't shrink a photo", () => {
  const cantRead = async () => {
    throw new Error("That picture can't be read here.");
  };

  it("uses the photo the device made when it can", async () => {
    const small = new Blob(["small"], { type: "image/webp" });
    expect(await photoForUpload(new File(["big"], "IMG_0001.jpg"), async () => small)).toBe(small);
  });

  it("sends the original for the server to shrink (a HEIC in Chrome, an odd format)", async () => {
    const heic = new File(["x".repeat(1000)], "IMG_0001.HEIC", { type: "image/heic" });
    expect(await photoForUpload(heic, cantRead)).toBe(heic);
  });

  it("says so plainly when the original is over the server's 20 MB too", async () => {
    const huge = new File([new Uint8Array(MAX_PHOTO_UPLOAD_BYTES + 1)], "huge.tif");
    await expect(photoForUpload(huge, cantRead)).rejects.toThrow("Photos can be at most 20 MB.");
  });
});

/** A canvas's toBlob as a browser does it: any type it can't write comes back as a PNG (the HTML spec's rule). */
const browser = (writes: string[]) => async (type: string) => new Blob(["x"], { type: writes.includes(type) ? type : "image/png" });
const chrome = browser(["image/webp", "image/jpeg", "image/png"]);
const safari = browser(["image/jpeg", "image/png"]);

describe("saving a shrunk picture", () => {
  it("uses WebP where the browser can write it", async () => {
    expect((await encodeCanvas(chrome, "photo")).type).toBe("image/webp");
    expect((await encodeCanvas(chrome, "transparent")).type).toBe("image/webp");
  });

  it("falls back to JPEG for photos in browsers that can't write WebP (Safari), instead of a huge PNG", async () => {
    expect((await encodeCanvas(safari, "photo")).type).toBe("image/jpeg");
  });

  it("keeps transparency as a PNG when WebP isn't there", async () => {
    expect((await encodeCanvas(safari, "transparent")).type).toBe("image/png");
  });

  it("saves profile photos and share images as JPEG everywhere, so Stripe's checkout and link previews can show them", async () => {
    expect((await encodeCanvas(chrome, "jpeg")).type).toBe("image/jpeg");
    expect((await encodeCanvas(safari, "jpeg")).type).toBe("image/jpeg");
  });

  it("says so in plain words when the browser can't write the picture at all", async () => {
    await expect(encodeCanvas(async () => null, "photo")).rejects.toThrow("Couldn't read that picture. Try a JPEG or PNG.");
  });
});
