import { timesSummary, type WeeklyTimes, zoneName } from "./times";

/**
 * Contact cards: the "Save contact" block. Visitors get a vCard 3.0 file, the format iPhone and Android
 * contacts both read. Everything the owner types is escaped, so no field can break the file.
 */

export type ContactCard = {
  name: string;
  /** E.164, like +15035550123. */
  phone: string | null;
  email: string | null;
  company: string;
  jobTitle: string;
  website: string | null;
  /** A city or a full address, on one line. */
  address: string;
  /** Service times or opening hours, shown on the card (shared/times.ts). */
  times: WeeklyTimes | null;
};

/** Instagram's, Facebook's and TikTok's built-in browsers, which often can't open contact files. */
export const IN_APP_UA = /Instagram|FBAN|FBAV|musical_ly|BytedanceWebview|TikTok/i;

/** "+15035550123" → "(503) 555-0123"; other countries keep the international form. */
export function phoneLabel(e164: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : e164;
}

/** vCard text escaping (RFC 6350 §3.4): backslash, comma, semicolon and line breaks. */
export function escapeVcard(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\r\n|\r|\n/g, "\\n");
}

const encoder = new TextEncoder();

/** Folds a line at 75 bytes (continuation lines start with a space), never inside a character. */
function fold(line: string): string {
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    // The first line holds 75 bytes; continuations hold 74 after their leading space.
    if (size + bytes > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += bytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

/**
 * The photo saved with the contact: the card's own JPEG, else the profile photo, unless the owner took the photo off.
 * A profile photo that isn't a JPEG is left out (contact apps don't all read WebP or PNG); the editor's Include my
 * photo makes the card a JPEG copy of it instead.
 */
export function savedPhotoUrl(card: { photoUrl: string | null; photoOff: boolean }, avatarUrl: string | null): string | null {
  if (card.photoUrl) return card.photoUrl;
  return !card.photoOff && avatarUrl && /\.jpe?g$/i.test(avatarUrl) ? avatarUrl : null;
}

/** "Maya Lin" → family "Lin", given "Maya"; one word is a given name. */
function nameParts(name: string): { family: string; given: string } {
  const trimmed = name.trim();
  const cut = trimmed.lastIndexOf(" ");
  return cut < 0 ? { family: "", given: trimmed } : { family: trimmed.slice(cut + 1), given: trimmed.slice(0, cut) };
}

/**
 * The card as a vCard 3.0 file. `extra` is for contacts the owner keeps (services/contacts.ts): their note, and their
 * tag as a category. Cards on pages never pass it, so their files don't change.
 */
export function vcard(card: ContactCard, photoJpegBase64?: string | null, extra: { note?: string | null; categories?: string | null } = {}): string {
  const { family, given } = nameParts(card.name);
  const lines = ["BEGIN:VCARD", "VERSION:3.0", `FN:${escapeVcard(card.name.trim())}`, `N:${escapeVcard(family)};${escapeVcard(given)};;;`];
  if (card.company.trim()) lines.push(`ORG:${escapeVcard(card.company.trim())}`);
  if (card.jobTitle.trim()) lines.push(`TITLE:${escapeVcard(card.jobTitle.trim())}`);
  if (card.phone) lines.push(`TEL;TYPE=CELL:${card.phone}`);
  if (card.email) lines.push(`EMAIL;TYPE=INTERNET:${escapeVcard(card.email)}`);
  if (card.website) lines.push(`URL:${escapeVcard(card.website)}`);
  if (card.address.trim()) lines.push(`ADR;TYPE=WORK:;;${escapeVcard(card.address.trim())};;;;`);
  // Contact apps have no field for weekly times, so they go in the notes: "Service times: Sundays 9:00 AM (Central Time)".
  if (card.times) lines.push(`NOTE:${escapeVcard(`${card.times.title}: ${timesSummary(card.times)} (${zoneName(card.times.timeZone)})`)}`);
  if (extra.note?.trim()) lines.push(`NOTE:${escapeVcard(extra.note.trim())}`);
  if (extra.categories?.trim()) lines.push(`CATEGORIES:${escapeVcard(extra.categories.trim())}`);
  if (photoJpegBase64) lines.push(`PHOTO;ENCODING=b;TYPE=JPEG:${photoJpegBase64}`);
  lines.push("END:VCARD");
  return lines.map(fold).join("\r\n") + "\r\n";
}
