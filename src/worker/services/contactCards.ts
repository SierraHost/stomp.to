import { z } from "zod";
import type { ContactCard } from "../../shared/contact";
import { phoneProblem, toE164 } from "../../shared/phone";
import { type BlockInput, type BlockPatch, CONTACT_LAYOUTS, type ContactLayout } from "../../shared/schema";
import { readTimes, type WeeklyTimes } from "../../shared/times";
import { ServiceError } from "../errors";
import type { Env } from "../env";
import { assertTextAllowed } from "./guard";
import { fetchMedia, keyFromMediaUrl } from "./media";
import { assertLinkAllowed } from "./safety";

/**
 * Contact cards ("Save contact"). A page has at most one. What's stored is the card itself plus the key of
 * a small JPEG copy of the profile photo (contact apps don't reliably read WebP); the vCard is built per
 * download (shared/contact.ts). A card can also show in full on the page (layout "card"), carry a company logo
 * (logoKey, any photo type; never put in the vCard) and let visitors send their details back (swap). Cards saved
 * before those existed have none of them: the Save contact button, no logo, no swap.
 */

export type ContactInput = Extract<BlockInput, { type: "contact" }>;

const REACH = "Add a phone number, email, website, address or weekly times.";
const emailSchema = z.string().toLowerCase().pipe(z.email());
const str = (v: unknown) => (typeof v === "string" ? v : "");

function phoneOf(raw: string | null | undefined, dialCode: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const e164 = toE164(dialCode || "+1", raw);
  if (!e164) throw new ServiceError("invalid_input", phoneProblem(raw));
  return e164;
}

function emailOf(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  const parsed = emailSchema.safeParse(raw.trim());
  if (!parsed.success) throw new ServiceError("invalid_input", "Enter a valid email address.");
  return parsed.data;
}

/** A website the owner typed: checked against malware, phishing and adult-site lists like every link. */
async function websiteOf(raw: string | null | undefined): Promise<string | null> {
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) throw new ServiceError("invalid_input", "Enter your website's address, like maya.studio.");
  await assertLinkAllowed(raw);
  return raw;
}

/** A card needs something to save or show: a way to reach the owner, where to find them, or when. */
function assertReachable(card: ContactCard) {
  if (!card.phone && !card.email && !card.website && !card.address && !card.times) throw new ServiceError("invalid_input", REACH);
}

/** The words in a card's times (its title and labels), for the same text checks as every other field. */
const timesText = (times: WeeklyTimes | null) => (times ? [times.title, ...times.entries.map((e) => e.label)] : []);

/** The card as stored, from a block's data. */
export function readContact(data: Record<string, unknown>): ContactCard {
  return {
    name: str(data.name),
    phone: str(data.phone) || null,
    email: str(data.email) || null,
    company: str(data.company),
    jobTitle: str(data.jobTitle),
    website: str(data.website) || null,
    address: str(data.address),
    times: readTimes(data.times),
  };
}

/** A new card, checked and filled in: the page's name, and its own link unless the owner chose no website. */
export async function newContact(pageId: string, input: ContactInput, page: { displayName: string; pageUrl: string }): Promise<ContactCard> {
  const card: ContactCard = {
    name: input.name?.trim() || page.displayName.trim() || "Contact",
    phone: phoneOf(input.phone, input.dialCode),
    email: emailOf(input.email),
    company: input.company?.trim() ?? "",
    jobTitle: input.jobTitle?.trim() ?? "",
    website: input.website === undefined ? page.pageUrl : input.website || null,
    address: input.address?.trim() ?? "",
    times: input.times ?? null,
  };
  assertReachable(card);
  // The website's lookup and the AI check on the words run together.
  const [website] = await Promise.all([
    input.website === undefined ? card.website : websiteOf(input.website),
    assertTextAllowed(pageId, card.name, card.company, card.jobTitle, card.address, ...timesText(card.times)),
  ]);
  card.website = website;
  return card;
}

/** How a stored card shows: the Full card only when saved as one, and swap only when turned on. */
export function contactLook(data: Record<string, unknown>): { layout: ContactLayout; swap: boolean } {
  return { layout: data.layout === "card" ? "card" : "button", swap: data.swap === true };
}

/** The look a new card is stored with: nothing for the defaults (the button, no swap), so old and new cards read alike. */
export const newContactLook = (input: Pick<ContactInput, "layout" | "swap">): Record<string, unknown> => ({
  ...(input.layout === "card" && { layout: "card" }),
  ...(input.swap === true && { swap: true }),
});

/** Contact cards have the button and the Full card; a link's "swipe" isn't one of them. */
const contactLayoutSchema = z.enum(CONTACT_LAYOUTS, { error: "A contact card shows as a button or as a full card." });

const CONTACT_FIELDS = ["phone", "dialCode", "email", "company", "jobTitle", "website", "address", "times", "swap"] as const;

/** True when a patch changes anything only contact cards have. */
export const touchesContact = (patch: BlockPatch) => CONTACT_FIELDS.some((f) => patch[f] !== undefined);

/** What a field holds now, when it changed; nothing when it didn't, since what's on the card already passed the checks. */
const changed = (now: string, was: string) => (now !== was ? now : undefined);

/**
 * Applies an edit to a card's stored data (the name comes in as `title`). Cheap checks (phone, email) come first, and
 * the slower ones (the website's lookup, the AI check on the words) run only on what the edit changes, in one go.
 */
export async function applyContactPatch(pageId: string, data: Record<string, unknown>, patch: BlockPatch): Promise<void> {
  const layout = patch.layout === undefined ? undefined : contactLayoutSchema.parse(patch.layout);
  const before = readContact(data);
  const card = readContact(data);
  if (patch.title !== undefined) card.name = patch.title.trim();
  if (patch.phone !== undefined) card.phone = phoneOf(patch.phone, patch.dialCode);
  if (patch.email !== undefined) card.email = emailOf(patch.email);
  if (patch.company !== undefined) card.company = patch.company.trim();
  if (patch.jobTitle !== undefined) card.jobTitle = patch.jobTitle.trim();
  if (patch.address !== undefined) card.address = patch.address.trim();
  if (patch.times !== undefined) card.times = patch.times;
  const newWebsite = patch.website !== undefined && patch.website !== before.website;
  if (newWebsite) card.website = patch.website || null;
  assertReachable(card);
  const timesChanged = JSON.stringify(card.times) !== JSON.stringify(before.times);
  // The website's lookup and the AI check on the words run together.
  const [website] = await Promise.all([
    newWebsite ? websiteOf(patch.website) : card.website,
    assertTextAllowed(
      pageId,
      changed(card.name, before.name),
      changed(card.company, before.company),
      changed(card.jobTitle, before.jobTitle),
      changed(card.address, before.address),
      ...(timesChanged ? timesText(card.times) : []),
    ),
  ]);
  card.website = website;
  Object.assign(data, card);
  if (layout === "card") data.layout = "card";
  else if (layout === "button") delete data.layout;
  if (patch.swap === true) data.swap = true;
  else if (patch.swap === false) delete data.swap;
}

function base64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * The card's photo for the contact file. With a media domain (MEDIA_URL) it's read back through it, so a photo
 * Cloudflare's CSAM Scanning Tool has blocked is never put in a contact file; locally it comes from R2.
 */
export async function contactPhotoBase64(env: Pick<Env, "MEDIA">, photoUrl: string | null): Promise<string | null> {
  if (!photoUrl) return null;
  if (/^https:\/\//.test(photoUrl)) {
    const res = await fetchMedia(photoUrl).catch(() => null);
    if (!res?.ok || !(res.headers.get("content-type") ?? "").startsWith("image/jpeg")) return null;
    return base64(await res.arrayBuffer());
  }
  const key = keyFromMediaUrl(photoUrl);
  const file = key ? await env.MEDIA.get(key) : null;
  return file ? base64(await file.arrayBuffer()) : null;
}
