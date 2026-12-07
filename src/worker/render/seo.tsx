/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { useChrome, useSite } from "./chrome";

export const SITE_NAME = "stomp.to";
/**
 * Social preview image, 1200×630, in public/ (scripts/images/og.html). The alt text reads out what the picture says; a
 * site that serves its own /og.png gives its words in pitch.imageAlt (options.ts).
 */
export const OG_IMAGE = { path: "/og.png", width: 1200, height: 630, alt: "Your link in bio, built for AI. Edit it from your AI, and any AI can read it." } as const;

export type Faq = { q: string; a: string };

export type SeoProps = {
  origin: string;
  path: string;
  title: string;
  description: string;
  type?: "website" | "profile" | "article";
  image?: { url: string; width?: number; height?: number; alt: string };
  noindex?: boolean;
  themeColor?: string;
  /** schema.org nodes for this page; they're combined into one @graph. */
  graph?: Record<string, unknown>[];
  /**
   * stomp.to's own pages: also link favicon.ico, the 192 px PNG and the web manifest. Google Search wants a favicon
   * sized in multiples of 48 px, and AI apps show connector icons from Google's copy. Members' pages (profile.tsx)
   * keep only the SVG and Apple icons.
   */
  siteIcons?: boolean;
  /** RSS feeds to advertise besides the site's own (options.ts chrome.feeds): the blog's pages pass /blog.xml. */
  feeds?: { href: string; title: string }[];
  /** The page's address when it isn't origin + path: a page's own domain. Its canonical link and og:url. */
  canonical?: string;
};

const ROBOTS_INDEX = "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1";

/** JSON for a <script type="application/ld+json">, safe to inline in HTML. */
export const jsonLdScript = (data: unknown) => JSON.stringify(data, null, 2).replace(/</g, "\\u003c");

/** Everything a page's <head> needs for search engines, AI crawlers and link previews. */
export function SeoHead(p: SeoProps) {
  const url = p.canonical ?? `${p.origin}${p.path}`;
  const image = p.image ?? { url: `${p.origin}${OG_IMAGE.path}`, width: OG_IMAGE.width, height: OG_IMAGE.height, alt: useSite().pitch?.imageAlt ?? OG_IMAGE.alt };
  return (
    <>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      <title>{p.title}</title>
      <meta name="description" content={p.description} />
      <link rel="canonical" href={url} />
      <meta name="robots" content={p.noindex ? "noindex, follow" : ROBOTS_INDEX} />
      <meta name="theme-color" content={p.themeColor ?? "#f4f4f0"} />
      <meta property="og:site_name" content={SITE_NAME} />
      <meta property="og:locale" content="en_US" />
      <meta property="og:type" content={p.type ?? "website"} />
      <meta property="og:title" content={p.title} />
      <meta property="og:description" content={p.description} />
      <meta property="og:url" content={url} />
      <meta property="og:image" content={image.url} />
      {image.width && <meta property="og:image:width" content={String(image.width)} />}
      {image.height && <meta property="og:image:height" content={String(image.height)} />}
      <meta property="og:image:alt" content={image.alt} />
      <meta name="twitter:card" content={image.width && image.width >= 600 ? "summary_large_image" : "summary"} />
      <meta name="twitter:title" content={p.title} />
      <meta name="twitter:description" content={p.description} />
      <meta name="twitter:image" content={image.url} />
      <meta name="twitter:image:alt" content={image.alt} />
      {p.siteIcons && <link rel="icon" href="/favicon.ico" sizes="48x48" />}
      <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      {p.siteIcons && <link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192" />}
      <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      {p.siteIcons && <link rel="manifest" href="/site.webmanifest" />}
      <link rel="alternate" type="text/plain" href={`${p.origin}/llms.txt`} title="stomp.to for AI agents (llms.txt)" />
      {useChrome().feeds?.map((f) => <link rel="alternate" type={f.type} href={`${p.origin}${f.href}`} title={f.title} />)}
      {p.feeds?.map((f) => <link rel="alternate" type="application/rss+xml" href={`${p.origin}${f.href}`} title={f.title} />)}
      {p.graph && p.graph.length > 0 && <script type="application/ld+json">{raw(jsonLdScript({ "@context": "https://schema.org", "@graph": p.graph }))}</script>}
    </>
  );
}
