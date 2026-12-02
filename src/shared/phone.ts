/**
 * Optional phone numbers on the sign-up box. Visitors pick a country code and type their number; we
 * keep it in E.164 with the exact consent text they ticked. stomp.to never sends texts itself.
 */
export const DIAL_CODES = [
  ["US", "+1"], ["CA", "+1"], ["GB", "+44"], ["AU", "+61"], ["NZ", "+64"], ["IE", "+353"], ["IN", "+91"], ["PH", "+63"],
  ["NG", "+234"], ["ZA", "+27"], ["DE", "+49"], ["FR", "+33"], ["ES", "+34"], ["IT", "+39"], ["NL", "+31"], ["SE", "+46"],
  ["MX", "+52"], ["BR", "+55"], ["AR", "+54"], ["CO", "+57"], ["JP", "+81"], ["KR", "+82"], ["SG", "+65"], ["AE", "+971"],
] as const;
export type DialCountry = (typeof DIAL_CODES)[number][0];

export const dialCodeFor = (country: string) => DIAL_CODES.find(([cc]) => cc === country.toUpperCase())?.[1] ?? "+1";

export const BAD_PHONE = "That doesn't look like a phone number. Include the area code.";
export const PHONE_EXTENSION = "Leave out the extension. Only the phone number itself can be saved.";

/**
 * A number as typed or pasted, in plain characters. Numbers copied from a phone's contacts or a web page carry
 * invisible marks (iPhone wraps them in direction marks), non-breaking hyphens, dashes, wide digits or "tel:".
 */
function plain(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Pd}−]/gu, "-")
    .replace(/\//g, " ")
    .trim()
    .replace(/^tel:/i, "")
    .trim();
}

/** Italy, San Marino and the Vatican: a number's leading 0 is dialled from abroad too, so it's never dropped. */
const KEEPS_ZERO = /^(?:39|378|379)/;

/** "ext 2", "x204", "#3" at the end; not the x of a word like "Fax". */
const EXTENSION = /(?:(?<![a-z])(?:ext\.?|extension|x)|#)\s*\d+$/i;

/** "+44" and "07700 900123" → "+447700900123"; a number typed with its own + wins. Null when it isn't a phone number. */
export function toE164(dialCode: string, raw: string): string | null {
  let typed = plain(raw);
  if (!typed) return null;
  if (/[^\d\s().+-]/.test(typed)) return null;
  // "+44 (0)7700 900123": the (0) is the trunk prefix, dialled only from inside the country.
  if (typed.startsWith("+") && !KEEPS_ZERO.test(typed.replace(/\D/g, ""))) typed = typed.replace(/\(\s*0\s*\)/, "");
  let digits = typed.replace(/\D/g, "");
  if (!typed.startsWith("+")) {
    const code = dialCode.replace(/\D/g, "");
    if (!/^\d{1,3}$/.test(code)) return null;
    // Drop the trunk 0 most countries write in front of local numbers; North American numbers don't have one.
    if (code !== "1" && !KEEPS_ZERO.test(code)) digits = digits.replace(/^0+/, "");
    else if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    digits = code + digits;
  }
  // US and Canadian numbers are ten digits after the 1, and neither the area code nor the three after it start with 0 or 1.
  if (digits.startsWith("1") && !/^1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

/** What to tell someone whose number toE164 couldn't read. */
export const phoneProblem = (raw: string) => (EXTENSION.test(plain(raw)) ? PHONE_EXTENSION : BAD_PHONE);

/** The consent visitors tick, word for word; it's stored with each number. */
export const smsConsentText = (owner: string) =>
  `I agree to get text messages from ${owner} at this number. Consent isn't a condition of any purchase. Message and data rates may apply. Reply STOP to stop.`;
