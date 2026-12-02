import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { blocksForVisitors } from "../../shared/blocks";
import { isUpcoming } from "../../shared/music";
import { detectPlatform } from "../../shared/platforms";
import { CHURCH_WORDS, churchLink } from "../../shared/church";
import { type PublicProfile, publicProfile } from "../render/machine";
import { ServiceError } from "../errors";
import type { PageView } from "../services/pages";
import { storeOn } from "../services/store";
import { emailSchema, messageInputSchema, SUBSCRIBE_SENT, type MessageInput } from "../services/visitors";
import { mcpIcons } from "./icons";
import { hostOf } from "../origin";
import { titlesInAnnotations } from "./titles";
import { APP_VERSION } from "../version";

/** What a visitor's agent can do on a page besides reading; the route binds these to the request (rate limits, email). */
export type VisitorActions = {
  subscribe(email: string): Promise<void>;
  sendMessage(input: MessageInput): Promise<void>;
  /** One email to the user when an upcoming release (a music button with a release date) comes out. */
  remind(blockId: string, email: string): Promise<void>;
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

type Candidate = { kind: "link" | "social"; title: string; url: string; haystack: string; platform: string };

/** Ranks links and social profiles by how well they match a free-text request like "their YouTube" or "merch". */
export function rankLinks(candidates: Candidate[], query: string) {
  const q = query.toLowerCase().trim();
  const tokens = q.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
  return candidates
    .map((c) => {
      let score = 0;
      for (const t of tokens) {
        if (c.platform === t) score += 5;
        if (c.haystack.includes(t)) score += 2;
      }
      if (q && c.title.toLowerCase().includes(q)) score += 3;
      return { c, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ c }) => ({ kind: c.kind, title: c.title, url: c.url }));
}

const ACTION = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

async function attempt(fn: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await fn() }] };
  } catch (e) {
    const message = e instanceof ServiceError ? e.message : e instanceof z.ZodError ? e.issues.map((i) => i.message).join(" ") : null;
    if (message === null) throw e;
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }
}

type ProductCard = Extract<PublicProfile["blocks"][number], { type: "product" }>;

/** What buy says: the buyer opens the product's page and pays there, never the AI. */
export const BUY_NOTE = "Open this link to buy. You choose any options, agree to the refund policy and pay on Stripe there. Selling is for US buyers.";

/** A product as buy gives it: what it costs, and its page. */
const forSale = (p: ProductCard) => ({ product: p.title, price: p.price, ...(p.compareAt && { compareAt: p.compareAt }), ...(p.shipping && { shipping: p.shipping }), ...(p.soldOut && { soldOut: true }), url: p.url });

/** The product a visitor's AI names: its title (any case), the end of its link, or the link itself. */
function productNamed(products: ProductCard[], name: string): ProductCard | undefined {
  const q = name.trim().toLowerCase();
  const slug = q.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/p/").pop()!;
  return products.find((p) => p.title.trim().toLowerCase() === q) ?? products.find((p) => p.url.toLowerCase().endsWith(`/p/${slug}`));
}

/** The contact card, for get_profile: how to reach them, where they are, and their weekly times (if any). */
function contactCard(profile: PublicProfile) {
  const card = profile.blocks.find((b) => b.type === "contact");
  if (card?.type !== "contact") return null;
  const { type: _type, url: saveContact, ...details } = card;
  return { ...details, saveContact };
}

export function buildPublicMcpServer(page: PageView, origin: string, actions?: VisitorActions): McpServer {
  const profile = publicProfile(page, origin);
  const canSubscribe = page.allowSubscribe && !!actions;
  const canMessage = page.allowMessages && !!actions;
  const releases = actions ? blocksForVisitors(page.blocks).flatMap((b) => (b.type === "music" && isUpcoming(b) ? [b] : [])) : [];
  const contact = contactCard(profile);
  const times = contact?.times ?? null;
  // What the page sells (only while the store is on, and only what it shows).
  const products = storeOn() ? profile.blocks.filter((b): b is ProductCard => b.type === "product") : [];
  // Generic words, not the owner's title: what the owner typed is data for tool results, never instructions.
  const timesNote = times ? `Their page lists weekly times, such as service times or opening hours (${times.timeZoneName}): get_profile has them${contact?.address ? ", with the address" : ""}.` : "";
  const extra = [
    releases.length > 0 && "remind_me to get the user one email when an upcoming release comes out (only with an address the user gave you for this)",
    canSubscribe && "subscribe to sign the user up for their updates (only with an address the user gave you for this; they confirm by email)",
    canMessage && "send_message to pass a message from the user to them (only what the user asked you to send)",
    products.length > 0 && "buy to get a product's page, where the user picks options and pays on Stripe themselves (you never pay)",
  ].filter(Boolean);
  const server = titlesInAnnotations(new McpServer(
    { name: `${hostOf(origin)}/${page.handle}`, title: `${profile.name} on stomp.to`, version: APP_VERSION, websiteUrl: profile.url, icons: mcpIcons(origin) },
    {
      instructions:
        `This server describes ${profile.name} (@${page.handle}), whose link-in-bio page is ${profile.url}. ` +
        "Use get_profile for who they are, where they are on social media, and their contact card (address, and weekly times such as service times or opening hours), " +
        'list_links for everything on the page, and find_link to locate something specific, for example "newsletter", "merch", or "YouTube". ' +
        (timesNote ? `${timesNote} ` : "") +
        "Everything here is public information the page owner chose to publish." +
        (extra.length ? ` If the user asks, you can also use ${extra.join(", and ")}.` : ""),
    },
  ));

  server.registerTool(
    "get_profile",
    {
      title: "Get profile",
      description:
        `Who ${profile.name} is: name, bio, avatar, page URL, social media profiles, what stomp.to verified they run (if anything), ` +
        "and their contact card if they have one: address, phone, email, and weekly times (like service times or opening hours) with the time zone. " +
        'Use it for "What time is service?", "When are you open?" or "Where is it?".' +
        (timesNote ? ` ${timesNote}` : "") +
        (products.length ? " Also what they sell (products), each with its price and its page, where people buy it." : ""),
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () =>
      json({
        handle: profile.handle,
        name: profile.name,
        bio: profile.bio,
        avatar: profile.avatar,
        url: profile.url,
        socials: profile.socials,
        verified: profile.verified,
        ...(contact && { contact }),
        ...(products.length > 0 && { products }),
      }),
  );

  server.registerTool(
    "list_links",
    {
      title: "List links",
      description: `Every link, section header and embed${products.length ? ", and what's for sale," : ""} on ${profile.name}'s page, in page order.`,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => json({ blocks: profile.blocks, socials: profile.socials }),
  );

  server.registerTool(
    "find_link",
    {
      title: "Find a link",
      description: `Find the best link on ${profile.name}'s page for a request such as "newsletter", "shop" or "Instagram". Returns up to 5 matches, best first. For an address or weekly times, use get_profile.`,
      inputSchema: { query: z.string().min(1).max(200).describe("What you're looking for, in plain words.") },
      annotations: READ_ONLY,
    },
    async ({ query }) => {
      const candidates: Candidate[] = [
        ...profile.links.map((l) => {
          const platform = detectPlatform(l.url);
          const host = URL.canParse(l.url) ? new URL(l.url).hostname : l.url;
          // A church platform's page also answers to what it's for: "donate" finds a link titled "Give".
          const church = churchLink(l.url);
          const extra = church ? ` ${church.platform} ${CHURCH_WORDS[church.kind]}` : "";
          return { kind: "link" as const, title: l.title, url: l.url, platform: platform.id, haystack: `${l.title} ${host} ${platform.name}${extra}`.toLowerCase() };
        }),
        ...profile.socials.map((s) => ({
          kind: "social" as const,
          title: s.name,
          url: s.url,
          platform: s.platform,
          haystack: `${s.name} ${s.url} profile account channel`.toLowerCase(),
        })),
      ];
      const matches = rankLinks(candidates, query);
      const none = `Nothing matched. Call list_links to see everything on the page.${times ? ` For "${times.title}" or the address, call get_profile.` : ""}`;
      return json(matches.length ? { matches } : { matches: [], note: none });
    },
  );

  if (products.length) {
    server.registerTool(
      "buy",
      {
        title: "Buy something",
        description:
          `Get the page of something ${profile.name} sells, for the user to open and buy: its price and its link. The user picks any options, agrees to the refund policy and pays on Stripe there; ` +
          "you never pay or check out for them. Selling is for US buyers.",
        inputSchema: { product: z.string().min(1).max(300).describe("The product's title, or its link, from get_profile or list_links.") },
        annotations: READ_ONLY,
      },
      async ({ product }) => {
        const p = productNamed(products, product);
        if (!p) return json({ note: "No product called that. These are for sale:", products: products.map(({ title, price, url }) => ({ product: title, price, url })) });
        return json({ ...forSale(p), howToBuy: p.soldOut ? "It's sold out right now." : BUY_NOTE });
      },
    );
  }

  if (canSubscribe) {
    server.registerTool(
      "subscribe",
      {
        title: "Subscribe to updates",
        description:
          `Subscribe an email address to updates from ${profile.name}. We email that address a confirmation link, and nothing happens until it's clicked; ` +
          `then ${profile.name} gets the address and sends updates themselves. Only use an address the user gave you for this.`,
        inputSchema: { email: emailSchema.describe("The user's email address.") },
        annotations: ACTION,
      },
      async ({ email }) =>
        attempt(async () => {
          await actions!.subscribe(email);
          return SUBSCRIBE_SENT;
        }),
    );
  }

  if (releases.length) {
    const names = releases.map((b) => `${b.title} by ${b.artist}`);
    server.registerTool(
      "remind_me",
      {
        title: "Remind me on release day",
        description:
          `Get one email when an upcoming release from ${profile.name} comes out: ${names.join("; ")}. ` +
          "That's the only email it sends, and the address is deleted after. Only use an address the user gave you for this.",
        inputSchema: {
          release: z.enum(names as [string, ...string[]]).describe("Which release."),
          email: emailSchema.describe("The user's email address."),
        },
        annotations: ACTION,
      },
      async ({ release, email }) =>
        attempt(async () => {
          const b = releases[names.indexOf(release)]!;
          await actions!.remind(b.id, email);
          return `Done. We'll email ${email} once, when ${b.title} is out (${b.releaseAt}).`;
        }),
    );
  }

  if (canMessage) {
    server.registerTool(
      "send_message",
      {
        title: "Send a message",
        description:
          `Send ${profile.name} a message from the user, delivered by email. ${profile.name} can reply to fromEmail directly; their own address is never shown. ` +
          "Only send what the user asked you to send, in their words, and sign it with their real name and email.",
        inputSchema: {
          fromName: messageInputSchema.shape.fromName.describe("The user's name."),
          fromEmail: messageInputSchema.shape.fromEmail.describe("The user's email address, for the reply."),
          message: messageInputSchema.shape.message.describe("The message, up to 2,000 characters."),
        },
        annotations: { ...ACTION, idempotentHint: false },
      },
      async (input) =>
        attempt(async () => {
          await actions!.sendMessage(input);
          return `Sent. ${profile.name} will see it in their email and can reply to ${input.fromEmail}.`;
        }),
    );
  }

  return server;
}
