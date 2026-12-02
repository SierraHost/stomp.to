/** @jsxImportSource hono/jsx */
import { type Child, createContext, useContext } from "hono/jsx";
import type { SiteChrome, SiteLinks, SitePitch } from "../options";
import { prettyHtml } from "./pretty";
import { renderWithHumanCheck } from "./turnstile";

/**
 * What the page being rendered knows about the site serving it: its chrome, links and pitch (options.ts), its contact
 * address and the host people reach it at. routes/respond.tsx fills it in from the request; a page rendered without it
 * gets the core's own look and words, and leaves out every link and address it would take from here.
 */
export type RenderSite = {
  chrome?: SiteChrome;
  links?: SiteLinks;
  /** How the site describes itself (options.ts): the sharing image's alt text, the line for an unclaimed handle. */
  pitch?: SitePitch;
  /** The public contact address (CONTACT_EMAIL), or null when there's none. */
  contact?: string | null;
  /** The host the request came to ("stomp.to"), for addresses written out the way people type them: stomp.to/handle. */
  host?: string;
};

const SiteContext = createContext<RenderSite>({});

/** What the page being rendered knows about the site. */
export const useSite = () => useContext(SiteContext);

/** The chrome of the page being rendered: none (the core's own look) unless the site gives one. */
export const useChrome = (): SiteChrome => useSite().chrome ?? {};

/**
 * A whole page as it goes out: rendered with the site's chrome (header, footer, CSS, feeds) and links, its visitor
 * forms given their Turnstile box (render/turnstile.tsx), and indented so view-source is readable (render/pretty.ts).
 */
export function renderDocument(site: RenderSite | undefined, turnstileKey: string | null, node: unknown): string {
  const withSite = <SiteContext.Provider value={site ?? {}}>{node as Child}</SiteContext.Provider>;
  return prettyHtml("<!doctype html>" + renderWithHumanCheck(turnstileKey, withSite));
}
