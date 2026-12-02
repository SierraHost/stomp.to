/**
 * True when a state-changing browser request came from our own pages. Browsers send Sec-Fetch-Site on
 * every request; Origin is the fallback for older ones. Requests with neither are refused.
 */
export function isSameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  return req.headers.get("origin") === new URL(req.url).origin;
}

/**
 * The site's public address from SITE_URL ("https://stomp.to"), without a trailing slash: what emails sent outside a
 * request link to. Null when it isn't set or isn't an http(s) address.
 */
export function siteUrl(env: { SITE_URL?: string }): string | null {
  const raw = env.SITE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The address pages are reached at, for links saved with a page (a new contact card's website): SITE_URL, else the
 * address of the request being handled. Set on every request and cron run, like the media base (services/mediaBase.ts);
 * null in a cron run without SITE_URL.
 */
let publicOrigin: string | null = null;

/** Called on every request (with its origin) and cron run (without one). */
export function setPublicOrigin(env: { SITE_URL?: string }, requestOrigin: string | null) {
  publicOrigin = siteUrl(env) ?? requestOrigin;
}

/** The host of an origin, as people type a page's address: "stomp.to" for https://stomp.to (so "stomp.to/maya"). */
export const hostOf = (origin: string) => new URL(origin).host;

/** Where a page is reached: "https://stomp.to/maya", or "/maya" when no address is known. */
export const pageUrlOf = (handle: string) => `${publicOrigin ?? ""}/${handle}`;
