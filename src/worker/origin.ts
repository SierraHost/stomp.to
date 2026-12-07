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
 * The address for links in an email sent while handling a request: SITE_URL when it's set, so an email never links to
 * whatever host the request came to; the request's own origin only when SITE_URL isn't set, or in local dev (DEV_MODE,
 * never set in production), where SITE_URL can be the live site but the link's token lives in the local database.
 */
export const linkOrigin = (env: { SITE_URL?: string; DEV_MODE?: string }, requestOrigin: string): string =>
  env.DEV_MODE === "1" ? requestOrigin : (siteUrl(env) ?? requestOrigin);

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

/** The address set for this request or cron run (SITE_URL, else the request's own), or null in a cron run without SITE_URL. */
export const currentOrigin = (): string | null => publicOrigin;

/** The host of an origin, as people type a page's address: "stomp.to" for https://stomp.to (so "stomp.to/maya"). */
export const hostOf = (origin: string) => new URL(origin).host;

/** Where a page is reached: "https://stomp.to/maya", or "/maya" when no address is known. */
export const pageUrlOf = (handle: string) => `${publicOrigin ?? ""}/${handle}`;
