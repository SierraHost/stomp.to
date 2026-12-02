/** @jsxImportSource hono/jsx */
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { type RenderSite, renderDocument } from "../render/chrome";
import { NoticePage } from "../render/site";
import { contactEmail } from "../services/mail";
import { turnstileSiteKey } from "../services/turnstile";

/** How the core's public routes and a site's routes (options.ts) answer with a page. */

export type C = Context<AppEnv>;
export type Status = 200 | 400 | 403 | 404 | 410 | 422 | 429 | 503;

export const originOf = (c: C) => new URL(c.req.url).origin;

/** What a page rendered for this request knows about the site: chrome, links and pitch, contact address and host. */
export const renderSite = (c: C): RenderSite => ({
  chrome: c.var.site?.chrome,
  links: c.var.site?.links,
  pitch: c.var.site?.pitch,
  contact: contactEmail(c.env),
  host: new URL(c.req.url).host,
});

/** A server-rendered page, with the site's chrome, indented so view-source is readable, its visitor forms given Turnstile. */
export const html = (c: C, node: unknown, status: Status = 200) => c.html(renderDocument(renderSite(c), turnstileSiteKey(c.env), node), status);

export const xml = (c: C, body: string) => {
  c.header("content-type", "application/xml; charset=utf-8");
  c.header("cache-control", "public, max-age=3600");
  return c.body(body);
};

/** A one-message page ("Page not found", "Report sent"); `tag` is the small label above the title. */
export const notice = (c: C, title: string, body: string, status: Status = 200, tag?: string) =>
  html(c, <NoticePage origin={originOf(c)} title={title} body={body} status={tag} />, status);
