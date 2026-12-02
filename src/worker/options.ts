import type { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { ModerationRules } from "../shared/moderation";
import type { AppEnv } from "./env";
import type { SellingTerms } from "./services/fees";
import type { GuardPrompts } from "./services/guard";

/**
 * What a site adds to the core, passed to createApp (app.ts) and createWorker (worker.ts). Every field is optional:
 * with none, the core serves its own plain home page, a sitemap with just that page, its small default rules, and no
 * links to pages it doesn't have. The hosted stomp.to fills these in from cloud/, which imports the core; the core never
 * imports a site. What differs between deployments of the same code (the domain, mail senders, fees) is wrangler
 * config instead: env.ts lists it, and the root wrangler.jsonc documents it.
 */
export type SiteOptions = {
  /** Routes tried before the core's own public routes and the /:handle catch-all. A "/" route replaces the default home page. */
  routes?: Hono<AppEnv>;
  /** The look around the core's site pages (notices, forms, purchases, the default home page) and every page's <head>. */
  chrome?: SiteChrome;
  /** What /sitemap.xml and /llms.txt say about the site's own pages, and the version its MCP server card gives. */
  discovery?: SiteDiscovery;
  /** The site's own pages the core links to (terms, guidelines, help…). Each link is left out while it's unset. */
  links?: SiteLinks;
  /** How the site describes itself where the core speaks for it: price, comparisons, the sharing image's words. */
  pitch?: SitePitch;
  /**
   * Extra word lists, reserved handles and AI check prompts, added to the core's small defaults. The rules apply to the
   * requests and cron runs of the app or Worker built with them, and nowhere else (moderation.ts). The prompts are read
   * once per isolate, when the AI checker is first built (services/guard.ts), so one site runs in each Worker.
   */
  moderation?: { rules?: Partial<ModerationRules>; prompts?: Partial<GuardPrompts> };
};

/**
 * Pages the site has about itself, as paths ("/terms") or full links. The core links each one only while it's set:
 * unset, the link and the sentence around it are left out (and a getting-started email that would only point there
 * isn't sent). Every top-level path a site serves must be a reserved handle (shared/moderation.ts).
 */
export type SiteLinks = {
  /** Terms of service: the core's footer. */
  terms?: string;
  /** Privacy policy: the core's footer. */
  privacy?: string;
  /** The rules pages must follow: the core's footer and the report form. */
  guidelines?: string;
  /** Terms buyers agree to: next to the refund policy on every buy sheet. */
  buyerTerms?: string;
  /** Help for page owners: the editor's "Help and guides" (it reads this from GET /api/config). */
  help?: string;
  /** Example pages for kinds of people (musicians, churches…): a getting-started email. A path on the site, like the next two. */
  examples?: string;
  /** How selling works: a getting-started email (sent while the store is on). A path on the site. */
  selling?: string;
  /** How email sign-ups and messages work: a getting-started email. A path on the site. */
  signups?: string;
};

/**
 * The few places the core describes the site rather than a page: the MCP server card, llms.txt, the sign-in screen,
 * the page for a handle nobody has claimed, the sharing image's alt text and one getting-started email. The core's own
 * words say what the software does and nothing about price or other services, so they stay true on any deployment,
 * whatever it charges. A site that's free, or compares itself with others, says so here; each field replaces the
 * core's words in its one place.
 */
export type SitePitch = {
  /** The MCP server card's description: what the site is, in a sentence or two. */
  serverCard?: string;
  /**
   * How llms.txt opens, before the sentence on owners' and agents' MCP servers. `selling` is what selling costs here
   * (null while the store is off); `sellingCost` in render/discovery.ts words it the core's way.
   */
  llmsIntro?: (selling: SellingTerms | null) => string;
  /** What everything but selling costs, said before the fee in llms.txt's Selling section: "Every feature is free". */
  price?: string;
  /** A sentence on the sign-in screen, before "No password to remember." */
  signInNote?: string;
  /** The line under "example.com/name is available", on the page for a handle nobody has claimed. */
  claimNote?: string;
  /** The sharing image's alt text: what the site's own /og.png (served instead of the core's) says. */
  imageAlt?: string;
  /** The getting-started email that sends people to pick a theme (day 15), in place of the core's. */
  designEmail?: { subject: string; paragraphs: string[] };
};

/** A feed every page links from its <head>. */
export type SiteFeed = { href: string; type: string; title: string };

export type SiteChrome = {
  /** The bar at the top of site pages (the core's has the logo and Sign in). */
  header?: () => Child;
  /** The footer of site pages. */
  footer?: () => Child;
  /** CSS site pages need besides the core's (render/styles.ts), for what the header, footer and the site's pages use. */
  css?: string;
  /** Feeds advertised in the <head> of every page, people's pages included. */
  feeds?: SiteFeed[];
  /** A page about the site, offered beside the home link on notice pages ("See what stomp.to does"). */
  about?: { href: string; label: string };
};

/** One of the site's own pages, as /sitemap.xml and llms.txt list it. `updated` (YYYY-MM-DD) is the sitemap's lastmod. */
export type SitePageEntry = { path: string; updated?: string; name: string };

export type SiteDiscovery = {
  /** The site's own pages at `now`, home page first. Without it the core lists only its home page. */
  pages?: (now: Date) => SitePageEntry[];
  /** The pricing page's path, linked from llms.txt's Selling section. */
  pricingPath?: string;
  /** Extra lines at the end of llms.txt's More section (feeds, who runs the site, a contact). */
  more?: (origin: string, now: Date) => string[];
  /**
   * The version the MCP server card gives, when the site lists its server somewhere with a version of its own (an MCP
   * registry entry, say). Without it, the card gives the app's version from package.json.
   */
  version?: string;
};
