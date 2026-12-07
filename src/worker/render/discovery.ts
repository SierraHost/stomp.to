import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CONNECTION_INFO, CONNECTION_KINDS } from "../../shared/connections";
import { THEME_PRESETS } from "../../shared/themes";
import { WEBHOOK_EVENTS, WEBHOOK_RETRY_DAYS } from "../../shared/webhooks";
import type { Env } from "../env";
import type { SiteDiscovery, SiteOptions, SitePageEntry } from "../options";
import { mcpIcons } from "../mcp/icons";
import { buildOwnerMcpServer } from "../mcp/owner";
import { buildPublicMcpServer } from "../mcp/public";
import { feeClause, type SellingTerms } from "../services/fees";
import type { PageView } from "../services/pages";
import { NO_SETTINGS } from "../services/settings";
import { APP_VERSION } from "../version";

/**
 * The name the owner server goes by in the official MCP Registry's style: the site's host in reverse DNS, then
 * "/editor" (to.stomp/editor on stomp.to).
 */
export const registryName = (origin: string) => `${new URL(origin).hostname.split(".").reverse().join(".")}/editor`;

export type ToolInfo = { name: string; title?: string; description?: string; annotations?: Record<string, unknown> };

/** Lists a server's tools by talking to it over an in-memory transport, so the manifest always matches the code. */
async function toolsOf(server: McpServer): Promise<ToolInfo[]> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "stomp-manifest", version: "1.0.0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => ({ name: t.name, title: t.title, description: t.description, ...(t.annotations && { annotations: t.annotations }) }));
  } finally {
    await client.close();
    await server.close();
  }
}

const EXAMPLE_PAGE: PageView = {
  id: "example",
  handle: "{handle}",
  displayName: "the page owner",
  bio: "",
  avatarUrl: null,
  theme: THEME_PRESETS.clean,
  showBadge: true,
  allowSubscribe: true,
  allowMessages: true,
  socials: [],
  blocks: [],
  settings: NO_SETTINGS,
  updatedAt: 0,
};

const noop = async () => {};

export async function ownerTools(env: Env, origin: string) {
  return toolsOf(buildOwnerMcpServer(env, "manifest", origin));
}

export async function visitorTools(origin: string) {
  return toolsOf(buildPublicMcpServer(EXAMPLE_PAGE, origin, { subscribe: noop, sendMessage: noop, remind: noop }));
}

/**
 * /.well-known/mcp/server-card.json: what stomp.to's MCP servers are, where they live, and their tools. The site's
 * options (options.ts) may give its own description (pitch.serverCard) and version (discovery.version).
 */
export async function serverCard(env: Env, origin: string, site: Pick<SiteOptions, "discovery" | "pitch"> = {}) {
  return {
    name: registryName(origin),
    title: "stomp.to",
    description: site.pitch?.serverCard ?? "Link-in-bio pages built for AI. Manage your page from your AI, and let visitors' AI read it.",
    version: site.discovery?.version ?? APP_VERSION,
    websiteUrl: origin,
    icons: mcpIcons(origin),
    documentation: `${origin}/llms.txt`,
    remotes: [
      {
        type: "streamable-http",
        url: `${origin}/mcp`,
        authentication: { type: "oauth2", protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp` },
      },
    ],
    tools: await ownerTools(env, origin),
    visitorServers: {
      description:
        "Every stomp.to page is also its own public MCP server. No sign-in. subscribe and send_message only appear when the owner allows them, remind_me when the page has an upcoming release, and buy when the page sells something.",
      urlTemplate: `${origin}/{handle}/mcp`,
      authentication: { type: "none" },
      tools: await visitorTools(origin),
    },
  };
}

/** The core's home page, the only page /sitemap.xml and llms.txt list when the site names none. */
const HOME: SitePageEntry = { path: "/", name: "Home" };

/** The site's own pages at `now` (options.ts discovery.pages), or just the home page. */
export const sitePages = (discovery: SiteDiscovery = {}, now = new Date()): SitePageEntry[] => discovery.pages?.(now) ?? [HOME];

/** What selling costs, for the opening line: "costs 4% a sale, or 0% with Pro at $15 a month", or "has no fee". */
export function sellingCost(t: SellingTerms): string {
  if (t.feePercent <= 0) return "has no fee";
  return `costs ${t.feePercent}% a sale${t.pro ? `, or 0% with Pro at $${t.pro.monthlyUsd} a month` : ""}`;
}

/** How llms.txt opens unless the site words it (options.ts pitch.llmsIntro): what it is, what selling costs. */
const coreIntro = (selling: SellingTerms | null) => `Link-in-bio pages built for AI${selling ? `. Selling from a page ${sellingCost(selling)}` : ""}`;

/** "stomp.to keeps 4% of each sale" as the start of a sentence. */
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "Mailchimp, Kit, … or Google Sheets": every newsletter connection but the webhook, from shared/connections.ts. */
const NEWSLETTER_NAMES = (() => {
  const names = CONNECTION_KINDS.filter((k) => k !== "webhook").map((k) => CONNECTION_INFO[k].name);
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
})();

/**
 * /llms.txt for the whole site: what stomp.to is and how an agent uses it. `selling` is what selling costs here
 * (services/fees.ts), or null while the store is off (STORE_ENABLED). The site's options (options.ts) add its pages,
 * its pricing page and lines for the More section (`discovery`), and may word the opening and the price (`pitch`).
 */
export function siteLlmsTxt(origin: string, selling: SellingTerms | null, site: Pick<SiteOptions, "discovery" | "pitch"> = {}, now = new Date(), customDomains = false): string {
  const discovery = site.discovery ?? {};
  const pitch = site.pitch ?? {};
  const pages = sitePages(discovery, now);
  const fee = selling && feeClause(selling, "each sale");
  return [
    "# stomp.to",
    "",
    `> ${(pitch.llmsIntro ?? coreIntro)(selling)}. Owners manage their page from their own AI assistant over MCP, and every public page is also an MCP server that any AI agent can read.`,
    "",
    "## Pages",
    "",
    `- A page lives at ${origin}/{handle}, for example a creator's links, socials, videos and music.`,
    `- Per page, for agents: ${origin}/{handle}/llms.txt (Markdown), ${origin}/{handle}/profile.json (JSON) and ${origin}/{handle}/mcp (MCP, no auth).`,
    ...(customDomains ? ["- A page can also have its own domain (like www.example.com); its llms.txt, profile.json and mcp then live at that domain."] : []),
    "- Hidden links are never exposed anywhere.",
    `- A page can be a free digital business card: a contact card in the Full card look (photo, name, title, company, logo, call, text, email, website, map and Save contact as a vCard), a contact QR code, and, if the owner turns it on, Swap contacts, where a visitor sends their own details back to the owner at ${origin}/{handle}/swap.`,
    "",
    "## Visitor MCP server (one per page, no auth)",
    "",
    `- URL: ${origin}/{handle}/mcp (streamable HTTP)`,
    "- get_profile: name, bio, avatar, social profiles, and the contact card: address, phone, email and weekly times such as service times",
    "- list_links: every visible link, section header and embed, in page order",
    '- find_link: best matches for a request such as "newsletter", "merch" or "YouTube"',
    "- subscribe: sign the user up for the owner's updates; the user confirms by email (only if the owner allows it)",
    "- send_message: send the owner a message from the user, relayed by email (only if the owner allows it)",
    "- remind_me: one email to the user when an upcoming release on the page comes out (only on pages with one)",
    ...(selling ? ["- buy: a product's price and its page, where the user picks any options and pays on Stripe themselves (only on pages that sell something; an AI never pays)"] : []),
    "",
    "## Owner MCP server (OAuth)",
    "",
    `- URL: ${origin}/mcp (streamable HTTP, OAuth 2.1 with dynamic client registration)`,
    `- Protected resource metadata: ${origin}/.well-known/oauth-protected-resource/mcp`,
    "- initialize and tools/list work without a token, so you can see the tools first. Tool calls need sign-in: a signed-out call gets a 401 challenge that starts it.",
    "- Lets a signed-in owner's AI create and edit their page: profile (including a profile photo from a link; photos made with AI are in the editor), links (with images, as big cards, or as swipeable cards in a row), music buttons (including upcoming releases that count down and email fans on release day), headers, FAQs, photo galleries, a contact card visitors save to their phone (with weekly times such as service times), church giving links with gift options, a church page or a business card page built in one step, products from a Shopify store, embeds, rows of Instagram and TikTok posts, feeds of the newest blog posts, podcast episodes or YouTube videos (from a channel, with or without Shorts, or a playlist), book buttons, a media kit for brands, schedules, the spotlight, social icons, theme, order, stats, subscribers, messages, contacts (the people the owner met: list, add, update and remove) and import from Linktree. For someone who runs several pages, it lists them all with their views, clicks, subscribers and last change, and switches between them.",
    ...(selling
      ? [
          "- Selling tools (US sellers and buyers): add_product adds a download, a call or service, a physical product or a tip jar (product fields are edited with update_block); list_sales lists orders with the last 30 days' totals; resend_purchase sends a buyer their purchase email again; export_dispute_evidence gives the evidence for a dispute. No tool refunds, connects Stripe or moves money.",
        ]
      : []),
    `- Add it to Claude, ChatGPT, Cursor or any MCP client as a custom connector: ${origin}/mcp`,
    "",
    "## REST API",
    "",
    `- REST API: ${origin}/api/v1 (Bearer API key from Settings → API keys, or OAuth). Reference: ${origin}/api/docs. OpenAPI: ${origin}/api/v1/openapi.json`,
    "- For people's own scripts and apps: pages, blocks, profile and design, social icons, subscribers, messages, contacts, sales, stats and webhook endpoints, through the same checks as the editor. Calls are limited per minute and per day; writes take an Idempotency-Key. No call refunds a sale or changes payouts.",
    "- Every app a person lets in (AI apps over MCP, and apps on the API through OAuth) is listed in the editor, Settings → Connected apps. Disconnecting one stops it at once and removes the webhooks it added.",
    "",
    "## Newsletter connections",
    "",
    `- A page's owner and admins can send its new confirmed subscribers to ${NEWSLETTER_NAMES}, or a signed webhook. They set them up in the editor.`,
    "- A Mailchimp connection can also send contact swaps, the contacts the owner scans or adds, and people who send a message, each with its own tag. Only subscribers go in as subscribed; the others go in as transactional contacts, or as pending when the owner chooses Mailchimp's opt-in email. It can send everyone so far in one go, and one connection can cover several pages the person runs.",
    "",
    "## Webhooks",
    "",
    `- A page's owner and admins can send its events, signed, to their own https addresses (their server, Zapier or Make): ${WEBHOOK_EVENTS.join(", ")}. They set them up in the editor, Settings → Webhooks.`,
    `- Each is a JSON POST of { id, event, createdAt, page, data }, with X-Stomp-Timestamp and X-Stomp-Signature (sha256= and an HMAC-SHA256 of the timestamp, a dot and the body, keyed with the webhook's secret). Failed deliveries are tried again for ${WEBHOOK_RETRY_DAYS} days.`,
    "",
    ...(selling
      ? [
          "## Selling",
          "",
          "- Owners sell downloads, calls and services, physical products and tip jars from their page. Each product has its own page at " + `${origin}/{handle}/p/{product}.`,
          "- Buyers pay on Stripe's own checkout (no account needed), and the money goes straight to the seller's own Stripe account. stomp.to never holds it.",
          `- ${pitch.price ? `${pitch.price}; ${fee}` : sentence(fee!)}. Stripe's processing fee is separate.${discovery.pricingPath ? ` Pricing: ${origin}${discovery.pricingPath}` : ""}`,
          "- US sellers and US buyers only. The seller is the seller of record and handles refunds and sales tax.",
          `- Buyers get their purchases again at ${origin}/purchases with a one-time code sent to their email.`,
          "",
        ]
      : []),
    "## About stomp.to",
    "",
    ...pages.map((p) => `- [${p.name}](${origin}${p.path})`),
    "",
    "## More",
    "",
    `- Server card with every tool: ${origin}/.well-known/mcp/server-card.json`,
    `- Sitemaps: ${origin}/sitemap.xml (stomp.to's pages) and ${origin}/pages_sitemap.xml (pages people made)`,
    ...(discovery.more?.(origin, now) ?? []),
    "",
  ].join("\n");
}

const xmlEscape = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

/** Google reads at most 50,000 URLs per sitemap file. */
export const SITEMAP_LIMIT = 50_000;

function urlset(urls: { loc: string; lastmod?: string }[]): string {
  const lines = urls.map((u) => ["  <url>", `    <loc>${xmlEscape(u.loc)}</loc>`, ...(u.lastmod ? [`    <lastmod>${u.lastmod}</lastmod>`] : []), "  </url>"].join("\n"));
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...lines, "</urlset>", ""].join("\n");
}

/** /sitemap.xml: the site's own pages (options.ts discovery.pages), or just the home page. */
export function contentSitemapXml(origin: string, discovery: SiteDiscovery = {}, now = new Date()): string {
  return urlset(sitePages(discovery, now).map((p) => ({ loc: origin + p.path, lastmod: p.updated })));
}

/** /pages_sitemap.xml: every public page people have made that has something on it. */
export function pagesSitemapXml(origin: string, pages: { handle: string; updatedAt: number }[]): string {
  return urlset(pages.map((p) => ({ loc: `${origin}/${p.handle}`, lastmod: new Date(p.updatedAt).toISOString().slice(0, 10) })));
}

export const SITEMAPS = ["/sitemap.xml", "/pages_sitemap.xml"] as const;

export function robotsTxt(origin: string): string {
  return [
    "# stomp.to welcomes search engines and AI crawlers.",
    "User-agent: *",
    "Allow: /",
    "Disallow: /api/",
    "Disallow: /edit",
    "Disallow: /stats",
    "Disallow: /connect",
    "Disallow: /login",
    "Disallow: /oauth/",
    "Disallow: /auth/",
    "Disallow: /s/",
    "Disallow: /digest/",
    "",
    ...SITEMAPS.map((p) => `Sitemap: ${origin}${p}`),
    "",
  ].join("\n");
}
