import { ServiceError } from "../errors";

/**
 * Link safety, checked whenever a link or social icon is added or changed (editor, MCP, import, AI drafts).
 * Uses Cloudflare's free 1.1.1.1 for Families resolvers over DNS-over-HTTPS, so no API key is needed:
 * the "security" resolver answers 0.0.0.0 for malware and phishing domains, the "family" resolver also
 * for adult sites. Both are refused: malware and phishing for safety, adult sites because stomp.to is PG-13.
 */

export type LinkVerdict = "ok" | "malicious" | "adult";
export type HostResolver = (host: string) => Promise<LinkVerdict>;

const DOH = { security: "https://security.cloudflare-dns.com/dns-query", family: "https://family.cloudflare-dns.com/dns-query" };

/** File types that run code when opened: a common way to spread malware from link pages. */
const EXECUTABLE = /\.(exe|msi|scr|bat|cmd|pif|vbs|vbe|jse|wsf|jar|apk|xapk|dmg|pkg|ps1|hta|cpl|reg|lnk)$/i;

async function blockedBy(resolver: string, host: string): Promise<boolean> {
  const res = await fetch(`${resolver}?name=${encodeURIComponent(host)}&type=A`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw new Error(`DoH ${res.status}`);
  const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
  return (body.Answer ?? []).some((a) => a.type === 1 && a.data === "0.0.0.0");
}

/** One list's answer; a lookup that fails or times out counts as not blocked: a DNS hiccup shouldn't block a creator. */
const listed = (resolver: string, host: string) =>
  blockedBy(resolver, host).catch((e) => {
    console.warn("Link safety lookup failed", host, String(e));
    return false;
  });

/** The real resolver. Both lists are asked at once, so a link waits for one lookup, not two. */
export const dohResolver: HostResolver = async (host) => {
  const [malicious, adult] = await Promise.all([listed(DOH.security, host), listed(DOH.family, host)]);
  return malicious ? "malicious" : adult ? "adult" : "ok";
};

let resolver: HostResolver = dohResolver;
const cache = new Map<string, { verdict: LinkVerdict; at: number }>();
const CACHE_MS = 60 * 60 * 1000;

/** Swaps the resolver (tests use a fake so they never touch the network). Clears the cache. */
export function setHostResolver(next: HostResolver) {
  resolver = next;
  cache.clear();
}

export async function checkLink(rawUrl: string): Promise<LinkVerdict> {
  if (rawUrl.startsWith("mailto:")) return "ok";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "ok";
  }
  if (EXECUTABLE.test(url.pathname)) return "malicious";
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.verdict;
  const verdict = await resolver(host);
  if (cache.size > 5000) cache.clear();
  cache.set(host, { verdict, at: Date.now() });
  return verdict;
}

export const MALICIOUS_LINK = "That link points to a site flagged for malware or phishing, so it can't go on a stomp.to page.";

export const ADULT_LINK = "stomp.to keeps pages PG-13, so links to adult sites aren't allowed.";

/** Throws for malicious links and for adult sites. */
export async function assertLinkAllowed(url: string): Promise<void> {
  const verdict = await checkLink(url);
  if (verdict === "malicious") throw new ServiceError("content_blocked", MALICIOUS_LINK);
  if (verdict === "adult") throw new ServiceError("content_blocked", ADULT_LINK);
}
