/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { isReservedHandle } from "../shared/moderation";
import { getDb } from "./db/client";
import { markDomainRequest } from "./domainRequest";
import type { Env } from "./env";
import { hostOf } from "./origin";
import { renderDocument } from "./render/chrome";
import { pagesSitemapXml } from "./render/discovery";
import type { HostMatch } from "./services/domains";
import { domainsConfig } from "./services/hostnames";
import { getPageById } from "./services/pages";

/**
 * A page on its own domain (services/domains.ts). Only the page itself lives there: its address (/), its machine files
 * (llms.txt, profile.json, mcp, the QR codes, contact.vcf), the private page's and locked links' code forms, click
 * counting and photos, each mapped onto the page's own paths (/ → /<handle>) and handed to the app marked as a domain
 * request (domainRequest.ts). The page's other screens (media kit, products, checkout, thanks, messages, swaps) and
 * every site route go to the main host, where Turnstile, Stripe and sign-in work; the editor API answers 421; anything
 * else is not found. A domain request never reaches the OAuth provider, so no session cookie is ever set on it.
 */

export type DomainRoute =
  | { kind: "serve"; path: string }
  | { kind: "home" }
  | { kind: "main"; path: string }
  | { kind: "robots" }
  | { kind: "sitemap" }
  | { kind: "wrongHost" }
  | { kind: "none" };

/** The page's machine files and code forms, served on its domain for any method (the app answers what it doesn't take). */
const PAGE_FILES = new Set(["/llms.txt", "/profile.json", "/mcp", "/qr.svg", "/qr.gif", "/contact.vcf", "/unlock-page"]);
/** The page's own screens that live on the main host: a GET or HEAD goes there. */
const MAIN_SCREENS = new Set(["/kit", "/kit.pdf", "/message", "/swap", "/thanks", "/subscribe", "/remind"]);

/**
 * Where a path on a page's domain goes, after dropping a leading /<handle> (exactly /<handle> is "home": the page's
 * address on its domain is /).
 */
export function routeOnDomain(method: string, pathname: string, handle: string): DomainRoute {
  const read = method === "GET" || method === "HEAD";
  const first = pathname.split("/")[1] ?? "";
  let path = pathname;
  if (safeLower(first) === handle) {
    path = pathname.slice(first.length + 1);
    if (path === "" || path === "/") return { kind: "home" };
  }
  if (path === "/") return { kind: "serve", path: `/${handle}` };
  if (path === "/robots.txt") return read ? { kind: "robots" } : { kind: "none" };
  if (path === "/sitemap.xml") return read ? { kind: "sitemap" } : { kind: "none" };
  if (path === "/t/c" || path.startsWith("/media/")) return { kind: "serve", path };
  if (path === "/api" || path.startsWith("/api/")) return { kind: "wrongHost" };
  if (PAGE_FILES.has(path) || /^\/unlock\/[^/]+$/.test(path)) return { kind: "serve", path: `/${handle}${path}` };
  if (MAIN_SCREENS.has(path) || /^\/p\/[^/]+(\/buy)?$/.test(path)) return read ? { kind: "main", path: `/${handle}${path}` } : { kind: "none" };
  const top = safeLower(path.split("/")[1] ?? "");
  if (top && !top.startsWith(".") && isReservedHandle(top)) return read ? { kind: "main", path } : { kind: "none" };
  return { kind: "none" };
}

function safeLower(segment: string): string {
  try {
    return decodeURIComponent(segment).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

type App = { fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> };

/** A small page of its own for a domain's notices, linking to the main site (the domain's / may be what's missing). */
function DomainNotice({ title, body, site }: { title: string; body: string; site: string }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{title}</title>
        <style>{raw(`body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b0b10;color:#f5f5f7;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px}h1{font-size:28px;margin:0 0 8px;letter-spacing:-.02em;overflow-wrap:anywhere}p{opacity:.75;margin:0 0 28px}a{display:inline-block;background:#c6ff3d;color:#0b0b10;font-weight:700;text-decoration:none;padding:14px 24px;border-radius:999px}`)}</style>
      </head>
      <body>
        <div>
          <h1>{title}</h1>
          <p>{body}</p>
          <a href={`${site}/`}>Go to {hostOf(site)}</a>
        </div>
      </body>
    </html>
  );
}

const noticeOn = (site: string, title: string, body: string, status: number) =>
  new Response(renderDocument({}, null, <DomainNotice title={title} body={body} site={site} />), {
    status,
    headers: { "content-type": "text/html; charset=UTF-8", "cache-control": "no-store" },
  });

/**
 * What a host that's neither the site's nor a page's live or pending domain gets while custom domains are on: a plain
 * not-found page linking to the site.
 */
export const unknownHost = (site: string) => noticeOn(site, "Page not found", "There's nothing at this address.", 404);

/** Answers a request that came to a page's own domain (`match`, from services/domains.ts pageForHost). */
export async function serveOnDomain(request: Request, env: Env, ctx: ExecutionContext, app: App, match: HostMatch): Promise<Response> {
  const site = domainsConfig(env)!.site;
  const url = new URL(request.url);
  if (url.protocol === "http:") {
    url.protocol = "https:";
    return Response.redirect(url.href, 301);
  }
  if (!match.live) return noticeOn(site, "This address is almost ready", "Check back in a few minutes.", 503);
  const route = routeOnDomain(request.method, url.pathname, match.handle);
  switch (route.kind) {
    case "home":
      return new Response(null, { status: 301, headers: { location: `/${url.search}` } });
    case "main":
      return new Response(null, { status: 302, headers: { location: `${site}${route.path}${url.search}` } });
    case "wrongHost":
      return Response.json({ error: "wrong_host", message: `Open the editor at ${site}/edit.`, url: `${site}/edit` }, { status: 421 });
    case "none":
      return noticeOn(site, "Page not found", "There's nothing at this address.", 404);
    case "robots":
      return new Response(`User-agent: *\nAllow: /\nSitemap: https://${match.hostname}/sitemap.xml\n`, { headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "public, max-age=3600" } });
    case "sitemap": {
      const page = await getPageById(getDb(env.DB), match.pageId);
      // The domain's one page, unless it's private: as the main sitemap leaves private pages out.
      const body = pagesSitemapXml(`https://${match.hostname}`, page.settings.private ? [] : [{ handle: "", updatedAt: page.updatedAt }]);
      return new Response(body, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
    }
    case "serve": {
      const mapped = new URL(url);
      mapped.pathname = route.path;
      const inner = markDomainRequest(new Request(mapped, request), { hostname: match.hostname, pageId: match.pageId, handle: match.handle });
      return app.fetch(inner, env, ctx);
    }
  }
}
