/** @jsxImportSource hono/jsx */
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { type RenderSite, renderDocument } from "../render/chrome";
import { NoticePage } from "../render/site";
import { contactEmail } from "../services/mail";
import { turnstileSiteKey } from "../services/turnstile";
import { domainRequestOf } from "../domainRequest";
import { siteUrl } from "../origin";

/** How the core's public routes and a site's routes (options.ts) answer with a page. */

export type C = Context<AppEnv>;
export type Status = 200 | 400 | 403 | 404 | 410 | 422 | 429 | 503;

/**
 * The site's address for this request's links and emails: the request's own origin, or the main site (SITE_URL) when the
 * request came through a page's own domain (domainRequest.ts), where only the page itself lives.
 */
export const originOf = (c: C) => (domainRequestOf(c.req.raw) ? (siteUrl(c.env) ?? new URL(c.req.url).origin) : new URL(c.req.url).origin);

/** A page's address on this request's host: "/" on that page's own domain, "/<handle>" anywhere else. */
export const homePathOf = (c: C, handle: string) => (domainRequestOf(c.req.raw)?.handle === handle ? "/" : `/${handle}`);

/** What a page rendered for this request knows about the site: chrome, links and pitch, contact address and host. */
export const renderSite = (c: C): RenderSite => ({
  chrome: c.var.site?.chrome,
  links: c.var.site?.links,
  pitch: c.var.site?.pitch,
  contact: contactEmail(c.env),
  host: new URL(originOf(c)).host,
});

/**
 * A server-rendered page, with the site's chrome, indented so view-source is readable, its visitor forms given Turnstile
 * (never on a page's own domain: Turnstile works only on the hosts its widget lists, so forms there post to the main
 * host, which asks for the check itself).
 */
export const html = (c: C, node: unknown, status: Status = 200) =>
  c.html(renderDocument(renderSite(c), domainRequestOf(c.req.raw) ? null : turnstileSiteKey(c.env), node), status);

export const xml = (c: C, body: string) => {
  c.header("content-type", "application/xml; charset=utf-8");
  c.header("cache-control", "public, max-age=3600");
  return c.body(body);
};

/** A one-message page ("Page not found", "Report sent"); `tag` is the small label above the title. */
export const notice = (c: C, title: string, body: string, status: Status = 200, tag?: string) =>
  html(c, <NoticePage origin={originOf(c)} title={title} body={body} status={tag} />, status);
