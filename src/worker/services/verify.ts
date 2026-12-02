import { newVerifyCode, profileCheckUrl, type Verified, type VerifyKind, VERIFY_NAMES } from "../../shared/verify";
import type { Db } from "../db/client";
import { ServiceError } from "../errors";
import type { PageView } from "./pages";
import { assertLinkAllowed } from "./safety";
import { readSettings, writeSettings } from "./settings";
import { takeUsage } from "./usage";

/**
 * The verified badge (see shared/verify.ts). The owner picks a profile or website, gets a code, puts it in
 * that bio or as a meta tag on the site, and we read the page to find it. Only this service writes the
 * badge, so nothing a page owner edits can fake it.
 */

export type VerifyPending = { kind: VerifyKind; url: string; code: string; startedAt: number };
export type VerifyOption = { kind: VerifyKind; url: string };

const TIMEOUT_MS = 10_000;
/** Profile pages are big (YouTube's about page is about 1.5 MB); the bio is always in the first 2 MB. */
const MAX_BYTES = 2_000_000;
/** We say who we are; every site we read serves its public profile to this. */
const USER_AGENT = "Mozilla/5.0 (compatible; stomp.to-verify/1.0; +https://stomp.to/guidelines)";
const CHECKS_PER_DAY = 30;

let verifyFetcher: typeof fetch | undefined;
/** Tests swap the network out. */
export function setVerifyFetcher(f: typeof fetch | undefined) {
  verifyFetcher = f;
}

/** The page's social icons we can read bios from. */
export function verifyOptions(page: Pick<PageView, "socials">): VerifyOption[] {
  const seen = new Set<string>();
  return page.socials.flatMap((s) => {
    const p = profileCheckUrl(s.url);
    if (!p || seen.has(p.url)) return [];
    seen.add(p.url);
    return [p];
  });
}

/** A website to verify: its home page, over https. */
function websiteUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    throw new ServiceError("invalid_input", "Enter your website's address, like maya.studio.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ServiceError("invalid_input", "Enter your website's address, like maya.studio.");
  if (!u.hostname.includes(".") || /(^|\.)stomp\.to$/i.test(u.hostname)) throw new ServiceError("invalid_input", "Enter your own website's address, like maya.studio.");
  return `https://${u.hostname.toLowerCase()}/`;
}

export async function verifyState(db: Db, page: Pick<PageView, "id" | "socials">): Promise<{ verified: Verified | null; pending: VerifyPending | null; options: VerifyOption[] }> {
  const { stored } = await readSettings(db, page.id);
  return { verified: stored.verified ?? null, pending: stored.verifyPending ?? null, options: verifyOptions(page) };
}

/** Starts (or restarts) a check: a fresh code for one of the page's profiles, or a website. */
export async function startVerification(db: Db, page: Pick<PageView, "id" | "socials">, target: { kind: VerifyKind; url: string }): Promise<VerifyPending> {
  let url: string;
  if (target.kind === "website") {
    url = websiteUrl(target.url);
    await assertLinkAllowed(url);
  } else {
    const option = verifyOptions(page).find((o) => o.kind === target.kind && o.url === target.url);
    if (!option) throw new ServiceError("invalid_input", `Add your ${VERIFY_NAMES[target.kind]} profile as a social icon first.`);
    url = option.url;
  }
  const { stored, ready } = await readSettings(db, page.id);
  if (!ready) throw new ServiceError("not_ready", "The verified badge is almost ready. Try again in a little while.");
  // Same target again keeps the code, so a code already pasted into a bio still works.
  const same = stored.verifyPending?.kind === target.kind && stored.verifyPending.url === url;
  const pending: VerifyPending = same ? stored.verifyPending! : { kind: target.kind, url, code: newVerifyCode(), startedAt: Date.now() };
  await writeSettings(db, page.id, { ...stored, verifyPending: pending });
  return pending;
}

/** Reads at most MAX_BYTES of the page. */
async function readPage(url: string): Promise<string | null> {
  let res: Response;
  try {
    res = await (verifyFetcher ?? fetch)(url, {
      headers: { "user-agent": USER_AGENT, accept: "text/html", "accept-language": "en-US,en;q=0.9" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok || !res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text;
}

const metaContent = (html: string, attr: "name" | "property", key: string) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (new RegExp(`\\b${attr}\\s*=\\s*["']${key}["']`, "i").test(tag)) return tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
  }
  return null;
};

/**
 * The text that only the profile's owner can change: the bio (or, for a website, our meta tag). Reading
 * just this, not the whole page, means a code someone else left in a comment or post doesn't count.
 */
export function ownedText(kind: VerifyKind, html: string): string | null {
  if (kind === "website") return metaContent(html, "name", "stomp-verify");
  if (kind === "tiktok") return html.match(/"signature":"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
  if (kind === "threads") return html.match(/"biography":"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
  return metaContent(html, "property", "og:description");
}

/** Looks for the code. On success the page gets its badge and the code is forgotten. */
export async function checkVerification(db: Db, page: Pick<PageView, "id">): Promise<{ verified: Verified } | { verified: null; reason: string }> {
  const { stored } = await readSettings(db, page.id);
  const pending = stored.verifyPending;
  if (!pending) throw new ServiceError("invalid_input", "Pick what to verify first.");
  if (!(await takeUsage(db, `verify:${page.id}`, CHECKS_PER_DAY))) throw new ServiceError("rate_limited", "That's a lot of checks for one day. Try again tomorrow.");
  const html = await readPage(pending.url);
  const where = pending.kind === "website" ? "your website" : `your ${VERIFY_NAMES[pending.kind]} bio`;
  if (html === null) return { verified: null, reason: `We couldn't open ${where}. Check it's public, then try again in a minute.` };
  const text = ownedText(pending.kind, html);
  if (!text?.toLowerCase().includes(pending.code)) {
    return {
      verified: null,
      reason:
        pending.kind === "website"
          ? `We didn't find the tag on ${new URL(pending.url).hostname}. Check it's in the page's <head>, published, and has the code ${pending.code}.`
          : `We didn't find ${pending.code} in ${where} yet. Save the bio, wait a minute, and check again.`,
    };
  }
  const verified: Verified = { kind: pending.kind, url: pending.url, at: Date.now() };
  const { verifyPending: _done, ...rest } = stored;
  await writeSettings(db, page.id, { ...rest, verified });
  return { verified };
}

/** Takes the badge off (and forgets any code in progress). */
export async function removeVerification(db: Db, pageId: string): Promise<void> {
  const { stored } = await readSettings(db, pageId);
  const { verified: _v, verifyPending: _p, ...rest } = stored;
  await writeSettings(db, pageId, rest);
}
