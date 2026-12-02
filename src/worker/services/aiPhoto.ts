import { aiPhotoPrompt, type AiPhotoStyle } from "../../shared/aiPhoto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { pages } from "../db/schema";
import { ServiceError } from "../errors";
import type { AiLike } from "./ai";
import { assertTextAllowed } from "./guard";
import { mediaUrl, storeImage } from "./media";
import { CAPS, refundUsage, takePageUsage, takeUsage, usageToday } from "./usage";

/** FLUX.2 [klein] 4B makes new pictures and edits existing ones with the same call. */
export const IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";

const typeOf = (bytes: Uint8Array): string | null => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "image/webp";
  return null;
};

/** AI photos left today: the page's, unless its owner's pages together have fewer left. */
export async function aiPhotosLeft(db: Db, pageId: string): Promise<number> {
  const owner = await db.select({ userId: pages.userId }).from(pages).where(eq(pages.id, pageId)).get();
  const forOwner = owner ? CAPS.aiPhotosPerUser - (await usageToday(db, `ai:photo:owner:${owner.userId}`)) : Infinity;
  return Math.max(0, Math.min(CAPS.aiPhotosPerPage - (await usageToday(db, `ai:photo:${pageId}`)), forOwner));
}

/**
 * Makes a profile photo with AI: restyles the current photo, or draws a new one from a description.
 * The result goes through the PG-13 photo check like any upload and is stored as a candidate under the
 * page's avatars; it becomes the profile photo only when the owner picks it (useAvatarCandidate).
 */
export async function makeAiPhoto(
  ai: AiLike | null,
  db: Db,
  media: R2Bucket,
  page: { id: string; avatarKey: string | null },
  input: { style: AiPhotoStyle; description?: string },
): Promise<{ key: string; url: string; left: number }> {
  if (!ai) throw new ServiceError("ai_unavailable", "AI photos aren't available right now.");
  const description = input.description?.trim() || undefined;
  if (!description && !page.avatarKey) throw new ServiceError("invalid_input", "Add a photo to restyle, or describe the picture you want.");
  await assertTextAllowed(page.id, description);

  const source = description ? null : await media.get(page.avatarKey!);
  if (!description && !source) throw new ServiceError("invalid_input", "Add a photo to restyle, or describe the picture you want.");

  const taken = await takePageUsage(db, "ai:photo", page.id, CAPS.aiPhotosPerPage, CAPS.aiPhotosPerUser);
  if ("full" in taken)
    throw new ServiceError(
      "rate_limited",
      taken.full === "page" ? `You can make ${CAPS.aiPhotosPerPage} AI photos a day. Try again tomorrow.` : `Your pages have made ${CAPS.aiPhotosPerUser} AI photos today. Try again tomorrow.`,
    );
  const giveBack = () => Promise.all(taken.keys.map((k) => refundUsage(db, k)));
  if (!(await takeUsage(db, "ai:photo", CAPS.aiPhotosTotal))) {
    await giveBack();
    throw new ServiceError("ai_unavailable", "AI photos are busy today. Try again tomorrow.");
  }

  let bytes: Uint8Array;
  try {
    const form = new FormData();
    form.append("prompt", aiPhotoPrompt(input.style, description));
    form.append("width", "512");
    form.append("height", "512");
    if (source) form.append("input_image_0", new Blob([await source.arrayBuffer()], { type: source.httpMetadata?.contentType ?? "image/jpeg" }), "photo");
    const packed = new Response(form);
    const out = (await ai.run(IMAGE_MODEL, { multipart: { body: packed.body, contentType: packed.headers.get("content-type") } })) as { image?: unknown };
    if (typeof out?.image !== "string" || !out.image) throw new Error("no image");
    bytes = Uint8Array.from(atob(out.image), (c) => c.charCodeAt(0));
  } catch {
    await giveBack();
    await refundUsage(db, "ai:photo");
    throw new ServiceError("ai_failed", "The AI couldn't make a photo just now. Try again.");
  }
  const type = typeOf(bytes);
  if (!type) throw new ServiceError("ai_failed", "The AI couldn't make a photo just now. Try again.");
  const key = await storeImage(media, "avatars", page.id, type, bytes.buffer as ArrayBuffer);
  return { key, url: mediaUrl(key), left: await aiPhotosLeft(db, page.id) };
}
