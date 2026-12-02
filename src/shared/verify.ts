import { detectPlatform } from "./platforms";

/**
 * The verified badge: a page shows it after its owner proves they also run one profile or website, by
 * putting a one-time code in that profile's bio or a meta tag on the site. Instagram isn't here: it
 * refuses to show profiles to servers that aren't signed in, so we can't read its bios.
 */
export const VERIFY_PLATFORMS = ["tiktok", "youtube", "x", "threads"] as const;
export type VerifyKind = (typeof VERIFY_PLATFORMS)[number] | "website";

export const VERIFY_NAMES: Record<VerifyKind, string> = { website: "website", tiktok: "TikTok", youtube: "YouTube", x: "X", threads: "Threads" };

/** What was proven, and when (ms). */
export type Verified = { kind: VerifyKind; url: string; at: number };

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
/** A one-time code like "stomp-k7mq2x": easy to type, and nothing else on a page looks like it. */
export function newVerifyCode(): string {
  return `stomp-${[...crypto.getRandomValues(new Uint8Array(6))].map((n) => ALPHABET[n % ALPHABET.length]).join("")}`;
}

/**
 * The page we read to check a profile, from the social icon's link: tiktok.com/@maya, youtube.com/@maya/about,
 * x.com/maya, threads.net/@maya. Null when the link isn't a profile we can read.
 */
export function profileCheckUrl(raw: string): { kind: (typeof VERIFY_PLATFORMS)[number]; url: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const id = detectPlatform(raw).id;
  const parts = u.pathname.split("/").filter(Boolean);
  if (id === "tiktok" && parts[0]?.startsWith("@") && parts[0].length > 1) return { kind: "tiktok", url: `https://www.tiktok.com/${parts[0].toLowerCase()}` };
  if (id === "threads" && parts[0]?.startsWith("@") && parts[0].length > 1) return { kind: "threads", url: `https://www.threads.net/${parts[0].toLowerCase()}` };
  if (id === "x" && parts[0] && /^\w{1,15}$/.test(parts[0]) && !["home", "i", "intent", "search", "share"].includes(parts[0].toLowerCase())) {
    return { kind: "x", url: `https://x.com/${parts[0].toLowerCase()}` };
  }
  if (id === "youtube") {
    if (parts[0]?.startsWith("@") && parts[0].length > 1) return { kind: "youtube", url: `https://www.youtube.com/${parts[0]}/about` };
    if (["channel", "c", "user"].includes(parts[0] ?? "") && parts[1]) return { kind: "youtube", url: `https://www.youtube.com/${parts[0]}/${parts[1]}/about` };
  }
  return null;
}

/** "@maya on TikTok", "maya.studio". */
export function verifiedLabel(v: Pick<Verified, "kind" | "url">): string {
  try {
    const u = new URL(v.url);
    if (v.kind === "website") return u.hostname.replace(/^www\./, "");
    const name = u.pathname.split("/").filter(Boolean).at(v.kind === "youtube" && u.pathname.split("/").filter(Boolean).length > 2 ? 1 : 0) ?? "";
    return `${name.startsWith("@") || v.kind === "youtube" ? name : `@${name}`} on ${VERIFY_NAMES[v.kind]}`;
  } catch {
    return VERIFY_NAMES[v.kind];
  }
}

/**
 * The badge a page shows right now: a verified profile counts while it's still one of the page's social
 * icons (so the badge always names something visitors can see); a verified website always counts.
 */
export function shownVerification(verified: Verified | null, socials: { url: string }[]): Verified | null {
  if (!verified) return null;
  if (verified.kind === "website") return verified;
  return socials.some((s) => profileCheckUrl(s.url)?.url === verified.url) ? verified : null;
}
