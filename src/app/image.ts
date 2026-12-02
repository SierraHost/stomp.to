/**
 * How a shrunk picture is saved. "photo": WebP, or JPEG where the browser can't write WebP. "transparent" (logos,
 * link images): WebP, or PNG, so see-through parts stay see-through. "jpeg": always JPEG, for profile photos and share
 * images, which Stripe's checkout, emails and link previews show (Stripe's checkout refuses WebP).
 */
export type Encoding = "photo" | "transparent" | "jpeg";

const QUALITY = 0.86;

/**
 * Saves a canvas. Safari can't write WebP, and a canvas asked for a type it can't write hands back a PNG instead
 * (the HTML spec's rule): a 1600-pixel camera photo as a PNG is several megabytes, over the server's 2 MB limit. So
 * the type that came back is checked, and photos fall back to JPEG.
 */
export async function encodeCanvas(toBlob: (type: string, quality?: number) => Promise<Blob | null>, how: Encoding): Promise<Blob> {
  if (how !== "jpeg") {
    const webp = await toBlob("image/webp", QUALITY);
    if (webp?.type === "image/webp") return webp;
    if (how === "transparent") {
      const png = webp?.type === "image/png" ? webp : await toBlob("image/png");
      if (png) return png;
    }
  }
  const jpeg = await toBlob("image/jpeg", QUALITY);
  if (!jpeg) throw new Error("Couldn't read that picture. Try a JPEG or PNG.");
  return jpeg;
}

const canvasWriter = (canvas: HTMLCanvasElement) => (type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/**
 * What every photo picker offers. HEIC and HEIF (iPhone photos) are listed by type and by extension: without them a
 * computer's file picker greys out .heic files.
 */
export const PHOTO_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif";

/** The biggest photo the server takes and shrinks itself (MAX_IMAGE_INPUT_BYTES in services/media.ts). */
export const MAX_PHOTO_UPLOAD_BYTES = 20 * 1024 * 1024;

/**
 * The photo to upload: the small one this device made, or, when it can't (Chrome, Edge and Firefox can't open iPhone
 * HEIC photos; an old phone may run out of memory), the original, which the server shrinks with Cloudflare Images.
 */
export async function photoForUpload(file: File, shrink: (file: File) => Promise<Blob>): Promise<Blob> {
  try {
    return await shrink(file);
  } catch (e) {
    if (file.size > MAX_PHOTO_UPLOAD_BYTES) throw new Error("Photos can be at most 20 MB.");
    console.warn(`Sending the original photo for the server to shrink: ${e instanceof Error ? e.message : String(e)}`);
    return file;
  }
}

/** Opens a picked picture in the browser, or throws when this browser can't (the caller then sends the original). */
async function decode(file: Blob): Promise<{ img: HTMLImageElement; done: () => void }> {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
    return { img, done: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    throw new Error("That picture can't be read here. Try a JPEG or PNG.");
  }
}

/**
 * Scales a picture down so its longest side is at most `max` pixels (no cropping) and saves it small, so photos of
 * any size, straight from the phone's camera too, upload fast and stay well under the server's limit. GIFs lose their
 * animation.
 */
export async function fitImage(file: Blob, max = 800, how: Encoding = "photo"): Promise<Blob> {
  const { img, done } = await decode(file);
  try {
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d")!;
    // A JPEG has no see-through parts: those turn white, not black.
    if (how !== "transparent") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await encodeCanvas(canvasWriter(canvas), how);
  } finally {
    done();
  }
}

/** Center-crops a picture to a square of `side` pixels, saved as JPEG (profile photos). */
export async function squareImage(file: Blob, side = 400): Promise<Blob> {
  const { img, done } = await decode(file);
  try {
    const crop = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, side, side);
    ctx.drawImage(img, (img.naturalWidth - crop) / 2, (img.naturalHeight - crop) / 2, crop, crop, 0, 0, side, side);
    return await encodeCanvas(canvasWriter(canvas), "jpeg");
  } finally {
    done();
  }
}

/**
 * Reads a video's length and makes its first frame into a JPEG, to show before it plays and wherever a
 * still is needed. `square` center-crops to a square of that many pixels (for profile videos).
 */
export async function videoFrame(file: Blob, opts: { maxWidth?: number; square?: number } = {}): Promise<{ frame: Blob; seconds: number }> {
  const url = URL.createObjectURL(file);
  try {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.src = url;
    await new Promise<void>((resolve, reject) => {
      v.onloadeddata = () => resolve();
      v.onerror = () => reject(new Error("That video can't be read here. Try an MP4."));
    });
    v.currentTime = Math.min(0.1, v.duration / 2);
    await new Promise<void>((resolve) => (v.onseeked = () => resolve()));
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    if (opts.square) {
      const side = Math.min(v.videoWidth, v.videoHeight);
      canvas.width = canvas.height = opts.square;
      ctx.drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, opts.square, opts.square);
    } else {
      const scale = Math.min(1, (opts.maxWidth ?? 1200) / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    }
    const frame = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't read the video's first frame."))), "image/jpeg", 0.85));
    return { frame, seconds: v.duration };
  } finally {
    URL.revokeObjectURL(url);
  }
}
