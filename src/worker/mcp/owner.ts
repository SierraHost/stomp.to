import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { scheduleState } from "../../shared/blocks";
import { isUpcoming, MUSIC_SOURCES, musicServiceById } from "../../shared/music";
import { verifiedLabel } from "../../shared/verify";
import { platformById } from "../../shared/platforms";
import { churchLink, type Giving, givingOptions, MAX_GIFT, readGiving, withGiving } from "../../shared/church";
import { APP_SOURCES } from "../../shared/apps";
import { phoneLabel, savedPhotoUrl } from "../../shared/contact";
import { TIMES_LIMITS, timesSummary } from "../../shared/times";
import { blockInputSchema, blockPatchSchema, CONTACT_LAYOUTS, type ContactLayout, LIMITS, SEO_LIMITS, settingsPatchSchema, LINK_ANIMATIONS, LINK_LAYOUTS, type LinkAnimation, type LinkLayout, POST_LAYOUTS, urlSchema } from "../../shared/schema";
import { buildFeed } from "../services/feeds";
import { buildShop, MAX_PICKS } from "../services/shops";
import { connectionsWithProgress } from "../services/backfill";
import { accessiblePages, activePage, canAdmin, type Role, ROLE_NAMES } from "../services/members";
import { callBucket, limitsFor, type Plan } from "../services/plans";
import { listMyPages } from "../services/dashboard";
import { platformBilling } from "../billing";
import { emitPageChange } from "../services/webhooks";
import { MCP_PASSKEY_REQUIRED, pageRequiresPasskey, passkeyPageIds, passkeyStillSaved } from "../auth/passkeys";
import { resolveBook } from "../services/books";
import { isYouTubeSource } from "../../shared/feeds";
import { describeRule, MAX_RULES, RULE_KINDS } from "../../shared/personalize";
import { bookStoreName, withAffiliate } from "../../shared/books";
import { KIT_LIMITS, KIT_SECTIONS, type KitPatch, kitPatchSchema } from "../../shared/kit";
import { fetchImage, storeImage } from "../services/media";
import { applyThemePatch, AVATAR_SHAPES, BUTTON_SHAPES, BUTTON_STYLES, FONTS, HEADER_LAYOUTS, PRESET_IDS } from "../../shared/themes";
import { type Db, getDb } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import * as svc from "../services/pages";
import { importFromLinktree } from "../services/importer";
import { startCardPage, startChurchPage } from "../services/starters";
import type { CardStarterRequest } from "../../shared/cardStarter";
import type { ChurchStarterRequest } from "../../shared/starters";
import { resolveApp } from "../services/apps";
import { resolveMusic } from "../services/music";
import { newRelease } from "../services/releases";
import { latestSummary } from "../services/digest";
import { getStatsRange, MAX_RANGE_DAYS, rangeFromQuery } from "../services/stats";
import { listMessages, listSubscribers, setVisitorSettings } from "../services/visitors";
import { addContact, CONTACT_LIMITS, type ContactView, listContacts, readContactTag, removeContact, SOURCE_LABELS, updateContact } from "../services/contacts";
import { storeEnabled } from "../services/store";
import { productPath, removeWords } from "../../shared/selling";
import { type ProductPatchArgs, productPatch, productPatchShape, registerStoreTools, UPDATE_BLOCK_PRODUCTS } from "./store";
import { mcpIcons } from "./icons";
import { hostOf } from "../origin";
import { meteredTools } from "./metering";
import { pageChangesFrom } from "./pageChanges";
import { titlesInAnnotations } from "./titles";
import { APP_VERSION } from "../version";

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** A readable summary of the page that includes the ids the other tools need. */
function settingsLines(s: svc.PageView["settings"]): string[] {
  if (!s.ready) return [];
  const when = (r: NonNullable<typeof s.redirect>) => [r.startsAt && `from ${r.startsAt}`, r.endsAt && `until ${r.endsAt}`].filter(Boolean).join(" ");
  return [
    `Private (passcode): ${s.private ? "yes" : "no"}`,
    `Verified badge: ${s.verified ? `${verifiedLabel(s.verified)} (checked ${new Date(s.verified.at).toISOString().slice(0, 10)}; shown while it's linked on the page)` : "none (the owner sets it up in Settings → Verified badge)"}`,
    `Send everyone to one link: ${s.redirect ? `${s.redirect.url}${when(s.redirect) ? ` (${when(s.redirect)})` : ""}` : "off"}`,
    `Search and sharing: ${s.seo.title || s.seo.description ? `title "${s.seo.title || "(default)"}", description "${s.seo.description || "(default)"}"` : "defaults"}${s.seo.imageUrl ? ", custom share image" : ""}`,
    `Meta Pixel: ${s.tracking.metaPixel || "off"}; Google Analytics: ${s.tracking.ga4 || "off"} (both load only for visitors who accept the cookie banner)`,
    `UTM tags on outgoing links: ${s.utm ? `utm_source=${s.utm.source}&utm_medium=${s.utm.medium}&utm_campaign=${s.utm.campaign}` : "off"}`,
  ];
}

const giftNote = (g: Giving) =>
  [g.fund && `fund "${g.fund}"`, g.amount !== null && `suggested amount ${g.amount}`, g.recurring && `recurring${g.frequency ? ` (${g.frequency})` : ""}`].filter(Boolean).join(", ") || "no gift options set";

/** " · Planning Center giving link (fund "missions", recurring)" for a church platform's page, else "". */
function churchNote(url: string): string {
  const church = churchLink(url);
  if (!church) return "";
  const gift = readGiving(url);
  return ` · ${church.platform} ${church.kind === "give" ? "giving" : church.kind} link${gift ? ` (${giftNote(gift)})` : ""}`;
}

/** "2 images: [id] "alt" · [id]": a gallery's or product's photos, with the ids update_block images takes. */
const imageList = (images: { id: string; alt: string }[]) =>
  `${images.length} images${images.length ? `: ${images.map((img) => `[${img.id}]${img.alt ? ` "${img.alt}"` : ""}`).join(" · ")}` : ""}`;

export function pageSummary(page: svc.PageView, origin: string): string {
  const t = page.theme;
  const lines = [
    `Page: ${origin}/${page.handle}`,
    `Name: ${page.displayName || "(none)"}`,
    `Bio: ${page.bio || "(none)"}`,
    `Avatar: ${page.avatarUrl ? "set" : "none (upload one in the editor at /edit)"}`,
    `Theme: ${t.preset} · ${t.button.style} ${t.button.shape} buttons · ${t.font} font${t.headingFont ? ` · ${t.headingFont} headings` : ""}`,
    ...(t.backdrop ? [`Background: ${t.backdrop.kind === "video" ? "looping video" : "photo"} (blur ${t.backdrop.blur}, darkened ${t.backdrop.dim}%)`] : []),
    `Header: ${t.header?.layout ?? "classic"} layout, ${t.header?.shape ?? "circle"} photo${t.header?.coverKey ? " · cover photo set" : ""}${t.header?.logoKey ? " · logo instead of the name" : ""}`,
    `"Made with stomp.to" badge: ${page.showBadge ? "shown" : "hidden"}`,
    `Visitors can subscribe by email: ${page.allowSubscribe ? "yes" : "no"} · Visitors can send messages: ${page.allowMessages ? "yes" : "no"}`,
    ...settingsLines(page.settings),
    "",
    `Social icons (${page.socials.length}):`,
    ...(page.socials.length ? page.socials.map((s) => `  - [${s.id}] ${platformById(s.platform).name}: ${s.url}`) : ["  (none)"]),
    "",
    `Blocks, top to bottom (${page.blocks.length}):`,
    ...(page.blocks.length
      ? page.blocks.map((b, i) => {
          const notes = [
            ...(b.visible ? [] : ["hidden"]),
            ...(b.spotlight ? ["spotlight: shown first, highlighted"] : []),
            ...(b.animation ? [`animation: ${b.animation}`] : []),
            ...(b.type === "link" && b.locked ? ["locked with a code"] : []),
            ...(b.type === "link" && b.imageUrl ? [b.layout === "card" ? "big card with image" : b.layout === "swipe" ? "swipeable card with image" : "with image"] : []),
            ...(b.startsAt || b.endsAt ? [`scheduled${b.startsAt ? ` from ${b.startsAt}` : ""}${b.endsAt ? ` until ${b.endsAt}` : ""}, ${scheduleState(b)}`] : []),
          ];
          const tail = notes.length ? ` (${notes.join("; ")})` : "";
          if (b.type === "link") return `  ${i + 1}. [${b.id}] link "${b.title}" → ${b.url}${churchNote(b.url)}${b.rules.length ? ` · personalized: ${b.rules.map(describeRule).join("; ")}` : ""}${tail}`;
          if (b.type === "header") return `  ${i + 1}. [${b.id}] section header "${b.text}"${tail}`;
          if (b.type === "music") {
            const services = b.links.map((l) => `${musicServiceById(l.service)?.name ?? l.service}: ${l.url}`).join(" · ") || "no streaming links yet";
            const release = b.releaseAt
              ? isUpcoming(b)
                ? ` · upcoming: out ${b.releaseAt}, counting down and taking reminders`
                : ` · released ${b.releaseAt}${b.remindersSent ? `, ${b.remindersSent} reminder emails sent` : ""}`
              : "";
            return `  ${i + 1}. [${b.id}] music ${b.kind} "${b.title}" by ${b.artist}${b.coverUrl ? " (with cover art)" : ""} → ${services}${release}${tail}`;
          }
          if (b.type === "posts") return `  ${i + 1}. [${b.id}] row of ${b.urls.length} posts${b.title ? ` "${b.title}"` : ""}: ${b.urls.join(" · ")}${tail}`;
          if (b.type === "faq") return `  ${i + 1}. [${b.id}] FAQ${b.title ? ` "${b.title}"` : ""} with ${b.items.length} questions: ${b.items.map((q) => `"${q.q}"`).join(" · ")}${tail}`;
          if (b.type === "gallery") return `  ${i + 1}. [${b.id}] gallery${b.title ? ` "${b.title}"` : ""} with ${imageList(b.images)}${tail}`;
          if (b.type === "app") {
            const stores = [b.appStore && `App Store: ${b.appStore}`, b.googlePlay && `Google Play: ${b.googlePlay}`].filter(Boolean).join(" · ");
            return `  ${i + 1}. [${b.id}] app "${b.title}"${b.iconUrl ? " (with icon)" : ""} → ${stores}${tail}`;
          }
          if (b.type === "book") return `  ${i + 1}. [${b.id}] book "${b.title}"${b.author ? ` by ${b.author}` : ""} (ISBN ${b.isbn}) → ${b.stores.map((s) => bookStoreName(s.store)).join(", ")}${tail}`;
          if (b.type === "feed") {
            const what = b.kind === "youtube" ? `latest ${b.count === 1 ? "upload" : `${b.count} uploads`} from YouTube` : `latest ${b.count} posts from a feed`;
            return `  ${i + 1}. [${b.id}] ${what} "${b.title || b.name}" (${b.source}${b.failing ? ", not answering lately" : ""}): ${b.items.map((it) => `"${it.title}"`).join(" · ")}${tail}`;
          }
          if (b.type === "shop") {
            const products = b.items.map((it) => `${it.title} ${it.price}${it.soldOut ? " (sold out)" : ""}`).join(" · ");
            return `  ${i + 1}. [${b.id}] shop "${b.title || b.name}" (${b.store}): ${products || "no products right now"}${b.picks.length ? "" : " (newest products)"}${b.failing ? " (store not answering lately)" : ""}${tail}`;
          }
          if (b.type === "contact") {
            const c = b.card;
            const reach = [c.phone && phoneLabel(c.phone), c.email, c.website, c.address].filter(Boolean).join(" · ");
            const times = c.times ? ` · ${c.times.title}: ${timesSummary(c.times)} (${c.times.timeZone})` : "";
            const look = [b.layout === "card" && "Full card on the page", b.swap && "swap contacts on"].filter(Boolean).join(", ");
            return `  ${i + 1}. [${b.id}] contact card "${c.name}": ${reach}${c.jobTitle || c.company ? ` (${[c.jobTitle, c.company].filter(Boolean).join(", ")})` : ""}${savedPhotoUrl(b, page.avatarUrl) ? " (with photo)" : ""}${b.logoUrl ? " (with logo)" : ""}${times}${look ? ` · ${look}` : ""}${tail}`;
          }
          // Listed only while the store is on; no sales here, since editors use these tools too ("sold out" they see in the
          // editor too). Its page answers only once it's ready to sell.
          if (b.type === "product") {
            const link = `${origin}${productPath(page.handle, b.slug)}`;
            if (b.takenDown) return `  ${i + 1}. [${b.id}] product (${b.kind}) "${b.title}" (taken down for breaking stomp.to's rules: it can't be changed or sold; the owner can reply to stomp.to's email to appeal, or remove it)${tail}`;
            return `  ${i + 1}. [${b.id}] product (${b.kind}) "${b.title}" ${b.price}${b.ready ? "" : " (not ready to sell yet)"}${b.soldOut ? " (sold out)" : ""} with ${imageList(b.images)} → ${b.ready ? link : `${link} once it's ready`}${tail}`;
          }
          return `  ${i + 1}. [${b.id}] embed ${b.url}${tail}`;
        })
      : ["  (none)"]),
  ];
  return lines.join("\n");
}

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DESTRUCTIVE = { ...WRITE, destructiveHint: true } as const;

/** Tools about every page the person runs rather than the one they're working on: metered as about no page. */
const NO_PAGE_TOOLS = new Set(["list_pages"]);

/** "Free", "Pro", "Agency". */
const PLAN_NAMES: Record<Plan, string> = { free: "Free", pro: "Pro", agency: "Agency" };

export { MCP_PASSKEY_REQUIRED };

/**
 * The owner's MCP server. Every tool acts on the page owned by `userId` (from the OAuth token);
 * no tool accepts a page or user id, so a token can never reach someone else's page. `grant.passkeyId` is the passkey
 * the app was approved with: pages that require passkeys are refused without it, or once it's removed.
 */
export function buildOwnerMcpServer(env: Env, userId: string, origin: string, grant: { passkeyId?: string } = {}): McpServer {
  const db: Db = getDb(env.DB);
  // Page addresses in the tools' descriptions, as people type them on this site ("stomp.to/maya").
  const host = hostOf(origin);
  const server = titlesInAnnotations(new McpServer(
    { name: "stomp.to", title: "stomp.to page editor", version: APP_VERSION, websiteUrl: origin, icons: mcpIcons(origin) },
    {
      instructions:
        "Manage the user's stomp.to link-in-bio page. Call get_my_page first: it lists every block and social icon with the [id] " +
        "that update_block, remove_block, reorder_blocks and remove_social need. New links go to the top unless position is \"bottom\". " +
        "Blocks can be scheduled (startsAt/endsAt, with a time zone) and one link or music button can be the spotlight (shown first, highlighted). " +
        "If the user has no page yet, call claim_handle; it also makes another page for someone who has one. If they manage several pages, choose_page lists them and switches between them. " +
        "list_pages shows every page they run with its numbers; to change several pages, choose_page each in turn. " +
        "Blocks added with the add_ tools are changed later with update_block. Contact ids for update_contact and remove_contact come from list_contacts, " +
        "and order ids for resend_purchase and export_dispute_evidence come from list_sales. " +
        "Use only details the user gives: never make up contact details, times, links, prices or answers, and ask for what's missing. " +
        "When a time's time zone is unclear, ask the user. Contact cards and business cards are public, so add only what the owner wants public, " +
        "and turn on Swap contacts only when they ask. Confirm a price with the user before setting or changing it, and write product titles and descriptions " +
        "from what the user gives you. start_church_page adds its blocks each time it's called, so call it once.",
    },
  ));

  // People who manage several pages pick one with choose_page; it's remembered for their AI apps.
  const prefKey = `page-pref:${userId}`;
  const active = async () => activePage(db, userId, await env.OAUTH_KV.get(prefKey));
  // Every tool call counts toward a daily cap (services/plans.ts): the active page's own if it has Pro, else this
  // person's. Before any page (choosing or claiming one), and for tools about no one page, the person's. Wrapped
  // before any tool is registered.
  meteredTools(server, async (tool) => callBucket(env, { userId, pageId: NO_PAGE_TOOLS.has(tool) ? null : ((await active())?.pageId ?? null) }), env);
  // A tool that changed the page tells its webhooks (page.changed), as the same change in the editor does.
  pageChangesFrom(server, async ({ title }) => {
    const page = await active();
    if (page) await emitPageChange(env, page.pageId, { action: title, userId, via: "ai" });
  });
  /** False for pages that require passkeys, when this app was approved without one (or its passkey is gone). */
  let withPasskey: Promise<boolean> | undefined;
  const allowed = async (pageId: string) => !(await pageRequiresPasskey(db, pageId)) || (await (withPasskey ??= passkeyStillSaved(db, userId, grant.passkeyId)));
  /** The page to work on, unless it requires passkeys and this app may not reach it. */
  const reachable = async () => {
    const a = await active();
    if (a && !(await allowed(a.pageId))) throw new ServiceError("passkey_required", MCP_PASSKEY_REQUIRED);
    return a;
  };
  /** The page's id and the caller's role on it, without reading the page (for tools that read it once, at the end). */
  const myPageRef = async () => {
    const a = await reachable();
    if (!a) throw new ServiceError("no_page", "You don't have a stomp.to page yet. Call claim_handle with the handle you want.");
    return a;
  };
  /** The page, and the caller's role on it (products and sales go by it). */
  const myPageAs = async (): Promise<{ page: svc.PageView; role: Role }> => {
    const a = await myPageRef();
    return { page: await svc.getPageById(db, a.pageId), role: a.role };
  };
  const myPage = async () => (await myPageAs()).page;
  /** Settings, subscribers, messages, connections and sales are for the page's owner and admins. */
  const adminPageRef = async () => {
    const a = await myPageRef();
    if (!canAdmin(a.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can do that; you're an editor on this page.");
    return a;
  };
  const adminPageAs = async (): Promise<{ page: svc.PageView; role: Role }> => {
    const a = await adminPageRef();
    return { page: await svc.getPageById(db, a.pageId), role: a.role };
  };
  const adminPage = async () => (await adminPageAs()).page;
  // Products, sales and their tools exist only while STORE_ENABLED is on.
  const selling = storeEnabled(env);
  // Pages one account can own: the free plan's number (services/plans.ts), and Agency's client pages where it's sold.
  const maxOwned = limitsFor(env, "free").pagesOwned;
  const agencyOffer = platformBilling(env).agencyOffer();

  const run =
    <A,>(fn: (args: A) => Promise<string>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        return ok(await fn(args));
      } catch (e) {
        if (e instanceof ServiceError) return fail(e.message);
        if (e instanceof z.ZodError) return fail(e.issues.map((i) => i.message).join(" "));
        throw e;
      }
    };

  const done = (page: svc.PageView, what: string) => `${what}\n\n${pageSummary(page, origin)}`;
  const url = z.string().max(2048).describe("A web address (https://…), a bare domain, or an email address.");
  const position = z.enum(["top", "bottom"]).default("top").describe('Where to add it: "top" (default) or "bottom".');
  const when = (what: string) =>
    z.string().nullable().optional().describe(`${what}, ISO 8601 with a time zone, e.g. 2026-12-01T18:00:00-08:00. null clears it.`);
  const schedule = { startsAt: when("When it starts showing"), endsAt: when("When it stops showing") };
  const spotlight = z.boolean().optional().describe("Put it in the spotlight: shown first on the page, highlighted. Only one block has it; this takes it from any other.");
  type Schedule = { startsAt?: string | null; endsAt?: string | null };
  const giving = z
    .object({
      fund: z.string().max(LIMITS.title).optional().describe('Planning Center: the fund\'s name from its Church Center link (new-building in /giving/to/new-building). Pushpay: the fund\'s name or key. "" removes it.'),
      amount: z.number().positive().max(MAX_GIFT).nullable().optional().describe("A suggested amount, like 25 or 25.50. null removes it."),
      recurring: z.boolean().optional().describe("Open the giving page set to a recurring gift (Pushpay: monthly). false removes it."),
    })
    .optional()
    .describe(
      "Gift options, only for giving links on Planning Center (a churchcenter.com /giving link) and Pushpay (pushpay.com/g/…). They're written into the link, so the giving page opens with them filled in. Options left out stay as they are.",
    );
  /** The link with gift options written in, or an error for links that can't carry them. */
  const withGift = (link: string, gift: z.infer<typeof giving>) => {
    if (!gift) return link;
    if (!givingOptions(link)) throw new ServiceError("invalid_input", "Gift options only work on Planning Center (churchcenter.com/giving) and Pushpay (pushpay.com/g/…) giving links.");
    return withGiving(link, gift);
  };
  // Weekly times on a contact card (checked again, with friendlier messages, by shared/schema.ts).
  const weeklyTimes = z
    .object({
      title: z.string().max(TIMES_LIMITS.title).optional().describe('Shown above the times, like "Service times", "Mass times" or "Hours". Defaults to "Service times".'),
      timeZone: z.string().max(64).describe('The IANA time zone the times are in, named for a place, like "America/Chicago" or "Europe/London" (or "UTC"). Not an abbreviation like "EST" or an offset.'),
      entries: z
        .array(
          z.object({
            day: z.number().int().min(0).max(6).describe("0 = Sunday, 1 = Monday, 2 = Tuesday, 3 = Wednesday, 4 = Thursday, 5 = Friday, 6 = Saturday."),
            start: z.string().max(5).describe('24-hour "HH:MM", like "09:00" or "18:30".'),
            end: z.string().max(5).optional().describe('Optional 24-hour "HH:MM" end. An end before the start runs past midnight.'),
            label: z.string().max(TIMES_LIMITS.label).optional().describe('Optional, like "Traditional", "Contemporary", "En español" or "Youth".'),
          }),
        )
        .max(TIMES_LIMITS.entries)
        .describe(`One entry per time, up to ${TIMES_LIMITS.entries}: a day with two services has two entries. [] removes the times.`),
    })
    .describe("Weekly times shown on the card, such as service times or opening hours. Visitors see them on the page; search engines and AI assistants can read them.");
  type WeeklyTimesArg = z.infer<typeof weeklyTimes>;

  server.registerTool(
    "choose_page",
    {
      title: "Choose which page to manage",
      description:
        "For people who manage more than one stomp.to page (pages they own, and pages they were invited to help with): without a handle, lists them; with one, every other tool works on that page from now on.",
      inputSchema: { handle: z.string().max(64).optional().describe("The page's handle, like maya.makes.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    run(async ({ handle }: { handle?: string }) => {
      const list = await accessiblePages(db, userId);
      if (!list.length) return "You don't manage any stomp.to page yet. Call claim_handle to create yours.";
      const current = await active();
      // Pages this app can't reach: they require passkeys and it was approved without one.
      const closed = async (pageId: string) => !(await allowed(pageId));
      if (!handle) {
        const lines: string[] = [];
        for (const p of list) lines.push(`${p.pageId === current?.pageId ? "→ " : "  "}@${p.handle} (${p.displayName || p.handle}) · ${ROLE_NAMES[p.role]}${(await closed(p.pageId)) ? " · requires a passkey" : ""}`);
        return lines.join("\n");
      }
      const pick = list.find((p) => p.handle === handle.replace(/^@/, "").toLowerCase());
      if (!pick) throw new ServiceError("not_found", `You don't manage @${handle}. Pages you manage: ${list.map((p) => `@${p.handle}`).join(", ")}.`);
      await env.OAUTH_KV.put(prefKey, pick.pageId);
      return `Now working on @${pick.handle} as ${ROLE_NAMES[pick.role].toLowerCase()}.${(await closed(pick.pageId)) ? ` ${MCP_PASSKEY_REQUIRED}` : ""}`;
    }),
  );

  server.registerTool(
    "list_pages",
    {
      title: "List my pages",
      description:
        "Lists every stomp.to page the user owns or helps run: handle, name, owner, the user's role, plan, views and clicks over 7 and 30 days, subscribers, and the last change with who made it.",
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      // One read of the pages that require passkeys, and whether this app's passkey still counts, for every row.
      const locked = await passkeyPageIds(db, userId);
      const withKey = locked.size ? await (withPasskey ??= passkeyStillSaved(db, userId, grant.passkeyId)) : true;
      const rows = await listMyPages(env, userId, async (pageId) => locked.has(pageId) && !withKey);
      if (!rows.length) return "You don't manage any stomp.to page yet. Call claim_handle to create yours.";
      const current = (await active())?.pageId;
      return rows
        .map((r) => {
          const head = `${r.pageId === current ? "→ " : "  "}@${r.handle} (${r.name}) · owner ${r.owner} · ${ROLE_NAMES[r.role]}${r.staffFor ? " (agency staff)" : ""} · ${PLAN_NAMES[r.plan]}`;
          if (r.locked) return `${head} · requires a passkey`;
          const parts = [
            `7 days: ${(r.views7 ?? 0).toLocaleString("en-US")} views, ${(r.clicks7 ?? 0).toLocaleString("en-US")} clicks`,
            `30 days: ${(r.views30 ?? 0).toLocaleString("en-US")} views, ${(r.clicks30 ?? 0).toLocaleString("en-US")} clicks`,
            ...(r.subscribers === null ? [] : [`${r.subscribers.toLocaleString("en-US")} ${r.subscribers === 1 ? "subscriber" : "subscribers"}`]),
            r.lastChange ? `last change ${new Date(r.lastChange.at).toISOString().slice(0, 10)} by ${r.lastChange.email}: ${r.lastChange.action}` : "no changes logged lately",
          ];
          return `${head} · ${parts.join(" · ")}`;
        })
        .join("\n");
    }),
  );

  server.registerTool(
    "get_my_page",
    { title: "Get my page", description: "Show the user's page: profile, theme, social icons and every block with its id.", inputSchema: {}, annotations: READ },
    run(async () => pageSummary(await myPage(), origin)),
  );

  server.registerTool(
    "claim_handle",
    {
      title: "Claim a handle",
      description:
        `Create a page at ${host}/{handle}, owned by the user. Someone who already has pages gets another one (up to ${maxOwned} per account${agencyOffer ? `, or ${agencyOffer.maxClients} client pages with Agency` : ""}, ` +
        "for a client, a ministry or a second business), and every other tool then works on the new page. The user can switch back to their other pages.",
      inputSchema: { handle: z.string().min(1).max(64).describe("3–30 characters: lowercase letters, numbers, dots, underscores.") },
      annotations: WRITE,
    },
    run(async ({ handle }: { handle: string }) => {
      const had = (await accessiblePages(db, userId)).length > 0;
      const page = await svc.newPage(env, userId, handle);
      await env.OAUTH_KV.put(prefKey, page.id);
      return done(page, had ? `Page created. Every tool now works on @${page.handle}; choose_page switches back.` : "Page created.");
    }),
  );

  server.registerTool(
    "update_profile",
    {
      title: "Update profile",
      description:
        "Change the display name, bio, whether the small \"Made with stomp.to\" badge shows, and whether visitors (and their AI) can " +
        "subscribe by email or send the user messages. Also the page-wide settings: the search and sharing title and description, affiliate tags for book buttons, " +
        "sending every visitor to one link (redirect, optionally between dates), a passcode that makes the page private, UTM tags on outgoing links, " +
        "and a Meta Pixel or Google Analytics ID (loaded only for visitors who accept a cookie banner). " +
        "Also the profile photo, from an https image link. " +
        "Omit fields to keep them; null turns a setting off.",
      inputSchema: {
        displayName: z.string().max(LIMITS.displayName).optional(),
        bio: z.string().max(LIMITS.bio).optional(),
        avatarUrl: z.string().max(2048).optional().describe('An https link to a PNG, JPEG, WebP, GIF or HEIC photo (up to 20 MB; big ones are made smaller) to use as the profile photo. "" removes the photo.'),
        showBadge: z.boolean().optional(),
        allowSubscribe: z.boolean().optional().describe("Show the email sign-up on the page and allow visitors' AI to subscribe."),
        allowMessages: z.boolean().optional().describe("Allow visitors and their AI to send the user messages by email."),
        seoTitle: z.string().max(SEO_LIMITS.title).optional().describe('The title search engines and social apps show for the page ("" uses the default).'),
        seoDescription: z.string().max(SEO_LIMITS.description).optional().describe('The description search engines and social apps show ("" uses the default).'),
        redirect: z
          .object({ url, ...schedule })
          .nullable()
          .optional()
          .describe("Send every visitor straight to this link, for a launch or campaign, optionally only between startsAt and endsAt. Search engines still see the page. null turns it off."),
        passcode: z.string().min(4).max(64).nullable().optional().describe("Make the page private: visitors type this passcode once per device. A new one replaces the old; null makes the page public again. Passcodes can't be read back."),
        amazonTag: z.string().max(40).optional().describe('Amazon Associates tag (like name-20) added to book buttons\' Amazon links. "" removes it.'),
        bookshopId: z.string().max(10).optional().describe('Bookshop.org affiliate ID (a number) used for book buttons\' Bookshop.org links. "" removes it.'),
        metaPixelId: z.string().max(20).optional().describe('Meta Pixel ID (a number). Visitors see a cookie banner and the pixel loads only if they accept. "" turns it off.'),
        googleAnalyticsId: z.string().max(20).optional().describe('Google Analytics 4 measurement ID, like G-AB12CD34EF. Loads only for visitors who accept the cookie banner. "" turns it off.'),
        utm: z
          .object({ source: z.string().max(60), medium: z.string().max(60), campaign: z.string().max(60) })
          .nullable()
          .optional()
          .describe('Add UTM tags to outgoing links when visitors tap them (for example source "stomp.to", medium "link_in_bio", campaign the handle). Links that already have UTM tags keep theirs. null turns it off.'),
      },
      annotations: WRITE,
    },
    run(
      async ({
        displayName,
        bio,
        showBadge,
        allowSubscribe,
        allowMessages,
        seoTitle,
        seoDescription,
        redirect,
        passcode,
        utm,
        amazonTag,
        bookshopId,
        metaPixelId,
        googleAnalyticsId,
        avatarUrl,
      }: {
        displayName?: string;
        bio?: string;
        avatarUrl?: string;
        showBadge?: boolean;
        allowSubscribe?: boolean;
        allowMessages?: boolean;
        seoTitle?: string;
        seoDescription?: string;
        redirect?: ({ url: string } & Schedule) | null;
        passcode?: string | null;
        utm?: { source: string; medium: string; campaign: string } | null;
        amazonTag?: string;
        bookshopId?: string;
        metaPixelId?: string;
        googleAnalyticsId?: string;
      }) => {
        const touchesSettings = [allowSubscribe, allowMessages, seoTitle, seoDescription, redirect, passcode, utm, amazonTag, bookshopId, metaPixelId, googleAnalyticsId].some((v) => v !== undefined);
        // Only the page's id is needed until the answer, which reads the whole page once.
        const page = { id: (touchesSettings ? await adminPageRef() : await myPageRef()).pageId };
        // The name, bio and badge are one write. It runs (and marks the page changed) even with none of them.
        await svc.saveProfile(db, page.id, {
          ...(displayName !== undefined && { displayName: displayName.trim() }),
          ...(bio !== undefined && { bio: bio.trim() }),
          ...(showBadge !== undefined && { showBadge }),
        });
        if (avatarUrl !== undefined) {
          const image = avatarUrl ? await fetchImage(avatarUrl) : null;
          await svc.setAvatar(db, env.MEDIA, page.id, image ? await storeImage(env.MEDIA, "avatars", page.id, image.type, image.body) : null);
        }
        await setVisitorSettings(db, page.id, { allowSubscribe, allowMessages });
        const settings = settingsPatchSchema.parse({ seoTitle, seoDescription, redirect, passcode, utm, amazonTag, bookshopId, metaPixelId, gaMeasurementId: googleAnalyticsId });
        if (Object.values(settings).some((v) => v !== undefined)) await svc.updateSettings(db, page.id, settings);
        return done(await svc.getPageById(db, page.id), "Profile updated.");
      },
    ),
  );

  server.registerTool(
    "add_link",
    {
      title: "Add a link",
      description:
        "Add a link button to the page. Optionally schedule it (it shows only between startsAt and endsAt) or put it in the spotlight. " +
        "Church platform links are recognised (Planning Center's Church Center, Pushpay, Tithe.ly, Subsplash, Breeze, Realm, YouVersion): leave out the title and they get a plain one, like \"Give\", \"Join a group\" or \"Events\". " +
        "Planning Center and Pushpay giving links can also carry gift options (giving).",
      inputSchema: {
        title: z.string().max(LIMITS.title).optional().describe("The button's text. Needed, except for a recognised church platform link, which gets a plain default."),
        url,
        position,
        spotlight,
        giving,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { title?: string; url: string; position: svc.Position; spotlight?: boolean; giving?: z.infer<typeof giving> } & Schedule) => {
      const page = await myPage();
      const link = withGift(urlSchema.parse(args.url), args.giving);
      const title = args.title?.trim() || churchLink(link)?.title || "";
      const input = blockInputSchema.parse({ type: "link", title, url: link, spotlight: args.spotlight, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "link") throw new ServiceError("invalid_input");
      const updated = await svc.addBlock(db, page.id, input, args.position);
      return done(updated, `Added link "${input.title}".`);
    }),
  );

  server.registerTool(
    "add_header",
    {
      title: "Add a section header",
      description: "Add a text header that groups the links below it.",
      inputSchema: { text: z.string().min(1).max(LIMITS.title), position },
      annotations: WRITE,
    },
    run(async (args: { text: string; position: svc.Position }) => {
      const page = await myPage();
      return done(await svc.addBlock(db, page.id, { type: "header", text: args.text.trim() }, args.position), "Added header.");
    }),
  );

  server.registerTool(
    "add_embed",
    {
      title: "Embed a video or song",
      description:
        "Embed a YouTube video, a Spotify track, album, playlist, podcast or artist, an Instagram post or reel, or a TikTok video, so it plays on the page. " +
        "TikTok needs the full tiktok.com/@name/video/… link, not a short vm.tiktok.com one.",
      inputSchema: { url: url.describe("A YouTube, Spotify, Instagram or TikTok link."), position, ...schedule },
      annotations: WRITE,
    },
    run(async (args: { url: string; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const parsed = blockInputSchema.parse({ type: "embed", url: args.url, startsAt: args.startsAt, endsAt: args.endsAt });
      if (parsed.type !== "embed") throw new ServiceError("invalid_input");
      return done(await svc.addBlock(db, page.id, parsed, args.position), "Added embed.");
    }),
  );

  server.registerTool(
    "add_posts",
    {
      title: "Add a row of posts",
      description:
        "Add a row of up to 6 Instagram posts or reels and TikTok videos, in the order given, with an optional title such as \"Latest on Instagram\". " +
        "Layouts: carousel (a swipeable row, the default), grid (3 columns of thumbnails, like a profile; each opens the post) or single (the first post, big). " +
        "Use full links (instagram.com/p/…, instagram.com/reel/…, tiktok.com/@name/video/…). The row doesn't update by itself; its links can be replaced later.",
      inputSchema: {
        urls: z.array(z.string().max(2048)).min(1).max(6).describe("Instagram post or reel links and TikTok video links."),
        title: z.string().max(LIMITS.title).optional().describe("Shown above the row."),
        layout: z.enum(POST_LAYOUTS).optional().describe("carousel (default), grid or single."),
        position,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { urls: string[]; title?: string; layout?: string; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({ type: "posts", urls: args.urls, title: args.title, layout: args.layout, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "posts") throw new ServiceError("invalid_input");
      return done(await svc.addBlock(db, page.id, input, args.position, env.MEDIA), `Added a row of ${input.urls.length} posts.`);
    }),
  );

  server.registerTool(
    "get_media_kit",
    {
      title: "Read the media kit",
      description: `Read the media kit for brands: whether it's on, its headline, pitch, audience numbers, past partners, rates, contact and section order. It's public at ${host}/<handle>/kit, with a PDF at /kit.pdf.`,
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      const page = await adminPage();
      const k = page.settings.kit;
      if (!page.settings.ready) return "The media kit is almost ready. Try again in a little while.";
      const url = `${origin}/${page.handle}/kit`;
      return (
        [
          `Media kit: ${k.on ? `on, at ${url} (PDF: ${url}.pdf)` : "off"}`,
          `Headline: ${k.headline || "(none)"}`,
          `Pitch: ${k.about || "(uses the page bio)"}`,
          `Audience numbers: ${k.stats.length ? k.stats.map((s) => `${s.value} ${s.label}`).join(" · ") : "(none)"}${k.showPageStats ? " · plus stomp.to visits and taps for the last 30 days" : ""}`,
          `Past partners: ${k.partners.join(", ") || "(none)"}`,
          `Rates: ${k.rates.map((r) => `${r.item}: ${r.price}`).join(" · ") || "(none)"}`,
          `Contact: ${k.contact || (page.allowMessages ? "the page's message form" : "(none)")}`,
          `Order: ${k.order.join(", ")}`,
        ].join("\n")
      );
    }),
  );

  server.registerTool(
    "update_media_kit",
    {
      title: "Update the media kit",
      description:
        `Change the media kit for brands (${host}/<handle>/kit and its PDF). Omit fields to keep them; lists replace the old list. ` +
        "on: true publishes it and adds a \"Work with me\" link to the page.",
      inputSchema: {
        on: z.boolean().optional(),
        headline: z.string().max(KIT_LIMITS.headline).optional().describe('One line, like "Pottery creator and teacher in Portland".'),
        about: z.string().max(KIT_LIMITS.about).optional().describe('The pitch for brands; "" uses the page bio.'),
        stats: z.array(z.object({ label: z.string().max(KIT_LIMITS.statLabel), value: z.string().max(KIT_LIMITS.statValue) })).max(KIT_LIMITS.stats).optional().describe('Audience numbers, like {"value": "48K", "label": "Instagram followers"}.'),
        showPageStats: z.boolean().optional().describe("Also show stomp.to page visits and link taps for the last 30 days."),
        partners: z.array(z.string().max(KIT_LIMITS.partner)).max(KIT_LIMITS.partners).optional(),
        rates: z.array(z.object({ item: z.string().max(KIT_LIMITS.rateItem), price: z.string().max(KIT_LIMITS.ratePrice) })).max(KIT_LIMITS.rates).optional().describe('Like {"item": "Instagram reel", "price": "$800"}.'),
        contact: z.string().max(KIT_LIMITS.contact).optional().describe('An email address or https link; "" uses the page\'s message form.'),
        order: z.array(z.enum(KIT_SECTIONS)).optional().describe("All four sections in the order they show."),
      },
      annotations: WRITE,
    },
    run(async (args: KitPatch) => {
      const page = await adminPage();
      const updated = await svc.updateKit(db, page.id, kitPatchSchema.parse(args));
      return done(updated, updated.settings.kit.on ? `Media kit updated: ${origin}/${page.handle}/kit` : "Media kit updated (it's off: on: true publishes it).");
    }),
  );

  server.registerTool(
    "add_book",
    {
      title: "Add a book button",
      description:
        "Add a book: paste an Amazon (paperback or hardcover), Apple Books or Bookshop.org link, an ISBN, or the title. We add the cover, title and author, " +
        "and one Buy button that opens Amazon, Bookshop.org, Barnes & Noble, Apple Books (when known) and a library search. " +
        "The owner's affiliate tags (the profile's amazonTag and bookshopId settings) are added to the Amazon and Bookshop.org links.",
      inputSchema: { book: z.string().max(2048).describe("A store link, an ISBN, or the title (and author)."), position, spotlight, ...schedule },
      annotations: WRITE,
    },
    run(async (args: { book: string; position: svc.Position; spotlight?: boolean } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({ type: "book", url: args.book, spotlight: args.spotlight, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "book") throw new ServiceError("invalid_input");
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      const book = await resolveBook(env.MEDIA, page.id, input.url);
      const updated = await svc.addBlock(db, page.id, { type: "book", startsAt: input.startsAt, endsAt: input.endsAt, spotlight: input.spotlight, ...book }, args.position);
      return done(updated, `Added "${book.title}"${book.author ? ` by ${book.author}` : ""}${book.coverKey ? ", with its cover" : ""}.`);
    }),
  );

  server.registerTool(
    "add_feed",
    {
      title: "Add a feed or latest YouTube videos",
      description:
        "Add a block that shows the newest posts of a blog, podcast or newsletter (any RSS or Atom feed, or a site that links one, like Substack, Ghost or WordPress), " +
        "or the newest uploads of a YouTube channel (youtube.com/@name) or playlist (youtube.com/playlist?list=…, such as a church's sermons; it must add new videos at the top, or it's refused with how to fix it). Newest first; it updates by itself every hour. " +
        "count: YouTube 1 (one big player) or 3 (a row); feeds 3 or 5. hideShorts leaves a channel's Shorts out. The count, Shorts setting and title can be changed later.",
      inputSchema: {
        url: z.string().max(2048).describe("The feed, the site, or the YouTube channel or playlist link."),
        count: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional().describe("How many to show. Default: 1 for YouTube, 3 for feeds."),
        title: z.string().max(LIMITS.title).optional().describe('Shown above it, such as "From the blog".'),
        hideShorts: z.boolean().optional().describe("YouTube channels only: leave out Shorts, so only full videos and past livestreams show."),
        position,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { url: string; count?: 1 | 3 | 5; title?: string; hideShorts?: boolean; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({ type: "feed", url: args.url, count: args.count ?? (isYouTubeSource(args.url) ? 1 : 3), title: args.title, hideShorts: args.hideShorts, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "feed") throw new ServiceError("invalid_input");
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      const feed = await buildFeed(env.MEDIA, page.id, input);
      const updated = await svc.addBlock(db, page.id, { type: "feed", startsAt: input.startsAt, endsAt: input.endsAt, ...feed }, args.position);
      return done(updated, `Added ${feed.kind === "youtube" ? `the newest ${feed.count === 1 ? "upload" : `${feed.count} uploads`} from ${feed.name}` : `the newest ${feed.count} posts from ${feed.name || "the feed"}`}. It updates every hour.`);
    }),
  );

  server.registerTool(
    "add_faq",
    {
      title: "Add an FAQ",
      description:
        "Add a list of questions that visitors tap to see the answers, such as shipping, booking or pricing questions, with an optional title. " +
        `Up to ${LIMITS.faqItems} questions. Plain text only. The questions and title can be changed later.`,
      inputSchema: {
        items: z
          .array(z.object({ question: z.string().max(LIMITS.faqQuestion), answer: z.string().max(LIMITS.faqAnswer) }))
          .min(1)
          .max(LIMITS.faqItems)
          .describe("Questions and answers, in order."),
        title: z.string().max(LIMITS.title).optional().describe('Shown above the questions, such as "FAQ".'),
        position,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { items: { question: string; answer: string }[]; title?: string; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({
        type: "faq",
        title: args.title,
        items: args.items.map((i) => ({ q: i.question, a: i.answer })),
        startsAt: args.startsAt,
        endsAt: args.endsAt,
      });
      if (input.type !== "faq") throw new ServiceError("invalid_input");
      return done(await svc.addBlock(db, page.id, input, args.position), `Added an FAQ with ${input.items.length} questions.`);
    }),
  );

  server.registerTool(
    "add_gallery",
    {
      title: "Add a photo gallery",
      description:
        "Add a swipeable row of photos, downloaded from https image links (PNG, JPEG, WebP, GIF or HEIC, up to 20 MB each; big ones are made smaller), with optional alt text and a title. " +
        `Up to ${LIMITS.galleryImages} images. Photos can be added, reordered or removed later.`,
      inputSchema: {
        images: z
          .array(z.object({ url: z.string().max(2048), alt: z.string().max(LIMITS.altText).optional().describe("What the photo shows, for people using screen readers.") }))
          .min(1)
          .max(LIMITS.galleryImages),
        title: z.string().max(LIMITS.title).optional().describe("Shown above the photos."),
        position,
        ...schedule,
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(async (args: { images: { url: string; alt?: string }[]; title?: string; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({ type: "gallery", title: args.title, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "gallery") throw new ServiceError("invalid_input");
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      // Download everything first, so a bad link fails the call before anything is added.
      const downloaded = await Promise.all(args.images.map((i) => fetchImage(i.url)));
      const created = await svc.addBlock(db, page.id, input, args.position);
      const id = (args.position === "bottom" ? created.blocks.at(-1) : created.blocks[0])!.id;
      let updated = created;
      for (const [n, img] of downloaded.entries()) updated = await svc.addGalleryImage(db, env.MEDIA, page.id, id, img.type, img.body, args.images[n]!.alt ?? "");
      return done(updated, `Added a gallery with ${downloaded.length} images.`);
    }),
  );

  server.registerTool(
    "add_music",
    {
      title: "Add a music button",
      description:
        `Add a song or album as a button with its cover art. Pass one ${MUSIC_SOURCES} link: stomp.to reads the title, artist and cover, ` +
        "and finds the same release on Spotify, Apple Music and Deezer when the names match. Visitors tap it and pick their streaming app. " +
        "Other services (YouTube Music, TIDAL, Amazon Music, SoundCloud, Bandcamp…) can be added to the button later. " +
        "For music that isn't out yet, pass releaseAt with title and artist (and kind) instead of a link: the button counts down, fans can sign up for one reminder email, " +
        "and on release day stomp.to finds it on Spotify, Apple Music and Deezer and emails them. A pre-save link and cover art can be added later.",
      inputSchema: {
        url: url.optional().describe(`A ${MUSIC_SOURCES} link to a song or album. Leave it out for a release that isn't out yet.`),
        title: z.string().max(LIMITS.title).optional().describe("Upcoming releases: the song or album title."),
        artist: z.string().max(LIMITS.title).optional().describe("Upcoming releases: the artist's name."),
        kind: z.enum(["track", "album"]).optional().describe("Upcoming releases: a song (track) or an album. Default track."),
        releaseAt: when("When it comes out (the countdown ends and reminder emails go out within the hour)"),
        position,
        spotlight,
        ...schedule,
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(async (args: { url?: string; title?: string; artist?: string; kind?: "track" | "album"; releaseAt?: string | null; position: svc.Position; spotlight?: boolean } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({
        type: "music",
        url: args.url,
        title: args.title,
        artist: args.artist,
        kind: args.kind,
        releaseAt: args.releaseAt ?? undefined,
        spotlight: args.spotlight,
        startsAt: args.startsAt,
        endsAt: args.endsAt,
      });
      if (input.type !== "music") throw new ServiceError("invalid_input");
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      const music = input.url ? await resolveMusic(env, page.id, input.url) : newRelease(input);
      const updated = await svc.addBlock(db, page.id, { ...input, ...music }, args.position);
      const what = `${music.kind === "album" ? "album" : "song"} "${music.title}" by ${music.artist}`;
      if (input.releaseAt && isUpcoming({ releaseAt: input.releaseAt })) return done(updated, `Added upcoming ${what}, out ${input.releaseAt}. It counts down until then and takes reminders.`);
      const where = music.links.map((l) => musicServiceById(l.service)?.name ?? l.service).join(", ");
      return done(updated, `Added ${what} (${where}).`);
    }),
  );

  server.registerTool(
    "add_app",
    {
      title: "Add an app button",
      description:
        `Add an app as one button with its icon. Pass its ${APP_SOURCES} link (and the other store's link if it has one): stomp.to reads the name and icon. ` +
        "Visitors on iPhone go to the App Store, on Android to Google Play; computers see both.",
      inputSchema: {
        url: url.describe(`The app's ${APP_SOURCES} link.`),
        otherUrl: url.optional().describe("The same app's link on the other store, if it has one."),
        position,
        ...schedule,
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(async (args: { url: string; otherUrl?: string; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const input = blockInputSchema.parse({ type: "app", url: args.url, otherUrl: args.otherUrl, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "app") throw new ServiceError("invalid_input");
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      const app = await resolveApp(env, page.id, input.url, input.otherUrl);
      const updated = await svc.addBlock(db, page.id, { type: "app", startsAt: input.startsAt, endsAt: input.endsAt, ...app }, args.position);
      return done(updated, `Added the app "${app.title}" (${[app.appStore && "App Store", app.googlePlay && "Google Play"].filter(Boolean).join(" and ")}).`);
    }),
  );

  server.registerTool(
    "add_shop",
    {
      title: "Add Shopify products",
      description:
        "Show products from the owner's Shopify store on their page: photo, title, price, sale price and stock, refreshed every hour. Taps go to the product on their store, where people check out. " +
        `Pass the store's address and up to ${MAX_PICKS} products (product links or handles), or none to show the newest. The products, title and layout ("grid" or "carousel") can be changed later.`,
      inputSchema: {
        url: z.string().max(2048).describe("The store's address, like mystore.com or mystore.myshopify.com."),
        products: z.array(z.string().max(512)).max(MAX_PICKS).optional().describe("Product links or handles, in the order to show them. Leave out to show the newest products."),
        title: z.string().max(LIMITS.title).optional().describe('Shown above the products, such as "Shop".'),
        layout: z.enum(["grid", "carousel"]).optional(),
        position,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { url: string; products?: string[]; title?: string; layout?: "grid" | "carousel"; position: svc.Position } & Schedule) => {
      const page = await myPage();
      if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
      const input = blockInputSchema.parse({ type: "shop", url: args.url, picks: args.products ?? [], title: args.title, layout: args.layout, startsAt: args.startsAt, endsAt: args.endsAt });
      if (input.type !== "shop") throw new ServiceError("invalid_input");
      const shop = await buildShop(env.MEDIA, page.id, input, db);
      const updated = await svc.addBlock(db, page.id, { type: "shop", startsAt: input.startsAt, endsAt: input.endsAt, ...shop }, args.position);
      return done(updated, `Added ${shop.items.length} ${shop.items.length === 1 ? "product" : "products"} from ${shop.name}${shop.picks.length ? "" : " (the newest)"}. Prices and stock update every hour.`);
    }),
  );

  server.registerTool(
    "add_contact_card",
    {
      title: "Add a contact card",
      description:
        "Add a Save contact button: visitors tap it and their phone offers to add the owner to its contacts (a vCard). " +
        "One per page. Needs a phone number, email, website, address or weekly times. The name defaults to the page's name, and the website to the page's own link (pass \"\" for none). " +
        "It can also show weekly times, like a church's service times or a shop's opening hours (times): days are 0 = Sunday to 6 = Saturday, times are 24-hour \"HH:MM\" in an IANA time zone. " +
        "Everything on it is public. Its details can be changed later (its title is the name). " +
        'It shows as a Save contact button unless layout is "card": then the whole card shows on the page (photo, name, job title, company, a logo, and each way to reach the owner), like a digital business card. ' +
        "swap lets visitors who save the card send their own details back (Swap contacts); it's off by default.",
      inputSchema: {
        name: z.string().max(LIMITS.title).optional().describe("The name on the card; defaults to the page's name."),
        phone: z.string().max(40).optional().describe('A phone number. Without a + it is taken as a US number unless dialCode is given.'),
        dialCode: z.string().max(5).optional().describe('Country code for the phone number, like "+44". Defaults to "+1".'),
        email: z.string().max(254).optional(),
        company: z.string().max(LIMITS.title).optional(),
        jobTitle: z.string().max(LIMITS.title).optional(),
        website: z.string().max(2048).optional().describe('Defaults to the page\'s own link; "" for none.'),
        address: z.string().max(200).optional().describe("A city or full address, on one line. Shown with the weekly times."),
        times: weeklyTimes.optional(),
        layout: z.enum(CONTACT_LAYOUTS).optional().describe('"button" (the default): a Save contact button. "card": the whole card on the page, like a digital business card.'),
        swap: z.boolean().optional().describe("Visitors who save the card can send theirs back (Swap contacts). Off by default."),
        position,
        ...schedule,
      },
      annotations: WRITE,
    },
    run(async (args: { name?: string; phone?: string; dialCode?: string; email?: string; company?: string; jobTitle?: string; website?: string; address?: string; times?: WeeklyTimesArg; layout?: ContactLayout; swap?: boolean; position: svc.Position } & Schedule) => {
      const page = await myPage();
      const { position: where, ...fields } = args;
      const input = blockInputSchema.parse({ type: "contact", ...fields });
      if (input.type !== "contact") throw new ServiceError("invalid_input");
      const updated = await svc.addBlock(db, page.id, input, where);
      const times = input.times ? ` It shows "${input.times.title}" on the page: ${timesSummary(input.times)}.` : "";
      const what = input.layout === "card" ? "Added the contact card, shown in full on the page, with Save contact on it." : "Added a Save contact button.";
      const swap = input.swap ? " Visitors who save it can send theirs back with Swap contacts." : "";
      return done(updated, `${what} Visitors who tap Save contact can add the contact to their phone.${swap}${times} Add a photo from the editor or with update_block imageUrl (a JPEG), and a company logo with logoUrl.`);
    }),
  );

  server.registerTool(
    "update_block",
    {
      title: "Update a block",
      description:
        "Edit a block by id: title/url for links (and giving: gift options on Planning Center and Pushpay giving links), text for headers, url for embeds, title, artist, releaseAt, cover art (imageUrl) and streaming links for music buttons, urls, rowTitle and postsLayout for rows of posts, rowTitle, feedCount and hideShorts for feeds, " +
        "faqs and rowTitle for FAQs, images, addImageUrls and rowTitle for galleries, title, appStore and googlePlay for app buttons, " +
        "title (the name), phone, dialCode, email, company, jobTitle, website, address, times (weekly service times or opening hours; the full set), imageUrl (a JPEG photo), logoUrl (a company logo), layout (\"button\" or \"card\") and swap for contact cards, shopProducts, rowTitle and postsLayout (grid or carousel) for shop products. " +
        "visible=false hides it without deleting. startsAt/endsAt schedule it (null clears); spotlight=true shows it first, highlighted. " +
        'Links can carry an image (imageUrl), shown beside the title, as a big card with the image on top (layout "card"), or as a swipeable card (layout "swipe": swipeable cards next to each other share one swipeable row, like a carousel; one on its own shows as a big card). ' +
        'Links and music buttons can have a looping animation to draw the eye (animation "pulse", "wobble", "glow" or "bounce"; null removes it).' +
        (selling ? UPDATE_BLOCK_PRODUCTS : ""),
      inputSchema: {
        id: z.string().describe("The block's id, as listed with the page."),
        title: z.string().max(LIMITS.title).optional(),
        url: url.optional(),
        text: z.string().max(LIMITS.title).optional(),
        links: z
          .array(z.string().max(2048))
          .max(LIMITS.musicLinks)
          .optional()
          .describe("Music buttons only: every streaming link to show (Spotify, Apple Music, YouTube Music, TIDAL, Amazon Music, Deezer, SoundCloud, Bandcamp…), replacing the current list. Before the release date these show as pre-save links."),
        artist: z.string().max(LIMITS.title).optional().describe("Music buttons only: the artist's name."),
        releaseAt: when("Music buttons only: the release date. Before it the button counts down and takes reminder emails; null makes it a normal music button"),
        urls: z.array(z.string().max(2048)).min(1).max(6).optional().describe("Rows of posts only: every post link, in order, replacing the current list."),
        rowTitle: z.string().max(LIMITS.title).optional().describe('Rows of posts only: the title above the row ("" removes it).'),
        postsLayout: z.enum(POST_LAYOUTS).optional().describe("Rows of posts only: carousel, grid (3 columns of thumbnails) or single (the first post, big)."),
        rules: z
          .array(
            z.object({
              when: z.enum(RULE_KINDS),
              is: z.array(z.string().max(10)).min(1).max(30).describe('Country codes ("gb", "ie"), devices ("ios", "android", "desktop") or language codes ("es", "fr").'),
              url: z.string().max(2048),
              title: z.string().max(LIMITS.title).optional().describe("A different title for these visitors."),
            }),
          )
          .max(MAX_RULES)
          .optional()
          .describe("Links only: send some visitors to a different address by country, device or first language; the first matching rule wins. The full list; [] removes them."),
        feedCount: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional().describe("Feeds only: how many show (YouTube 1 or 3, feeds 3 or 5)."),
        hideShorts: z.boolean().optional().describe("YouTube channel feeds only: true leaves out Shorts."),
        visible: z.boolean().optional(),
        spotlight: z.boolean().optional(),
        imageUrl: z
          .string()
          .max(2048)
          .optional()
          .describe('Links: an https link to a PNG, JPEG, WebP, GIF or HEIC photo (up to 20 MB; big ones are made smaller), such as a logo or cover, to show on the link ("" removes it). Music buttons: new cover art.'),
        layout: z
          .enum(LINK_LAYOUTS)
          .optional()
          .describe(
            'Links with an image: "button" shows the image small beside the title; "card" shows it large on top, with the title under it; "swipe" makes it a square card in a swipeable row with the swipeable cards next to it. ' +
              'Contact cards: "button" is the Save contact button; "card" shows the whole card on the page (a Full card first on a page with the plain header takes the header\'s place).',
          ),
        animation: z.enum(LINK_ANIMATIONS).nullable().optional().describe("Links and music buttons: a short looping animation that draws the eye. null removes it. Visitors who turn off motion don't see it."),
        appStore: url.nullable().optional().describe("App buttons only: the App Store link (null removes it; one store link has to stay)."),
        googlePlay: url.nullable().optional().describe("App buttons only: the Google Play link (null removes it; one store link has to stay)."),
        code: z.string().min(3).max(64).nullable().optional().describe("Links only: lock the link with a code visitors must type to open it (its address stays hidden until then). A new code replaces the old one; null removes the lock. Codes can't be read back."),
        faqs: z
          .array(z.object({ question: z.string().max(LIMITS.faqQuestion), answer: z.string().max(LIMITS.faqAnswer) }))
          .min(1)
          .max(LIMITS.faqItems)
          .optional()
          .describe("FAQs only: every question and answer, in order, replacing the current list."),
        images: z
          .array(z.object({ id: z.string(), alt: z.string().max(LIMITS.altText).optional() }))
          .max(LIMITS.galleryImages)
          .optional()
          .describe(`${selling ? "Galleries and products" : "Galleries only"}: the image ids to keep, as listed with the page, in order, with alt text. Leave one out to delete it.`),
        addImageUrls: z.array(z.string().max(2048)).max(LIMITS.galleryImages).optional().describe(`${selling ? "Galleries and products" : "Galleries only"}: https image links to download and add at the end.`),
        shopProducts: z.array(z.string().max(512)).max(MAX_PICKS).optional().describe("Shop products only: product links or handles to show, in order, replacing the current ones; [] shows the newest."),
        phone: z.string().max(40).nullable().optional().describe("Contact cards only: the phone number (null removes it)."),
        dialCode: z.string().max(5).optional().describe('Contact cards only: country code for a phone number typed without one, like "+44".'),
        email: z.string().max(254).nullable().optional().describe("Contact cards only: the email address (null removes it)."),
        company: z.string().max(LIMITS.title).optional().describe('Contact cards only ("" removes it).'),
        jobTitle: z.string().max(LIMITS.title).optional().describe('Contact cards only ("" removes it).'),
        website: z.string().max(2048).nullable().optional().describe("Contact cards only: the website (null removes it)."),
        address: z.string().max(200).optional().describe('Contact cards only: a city or address ("" removes it).'),
        giving,
        times: weeklyTimes.nullable().optional().describe("Contact cards only: every weekly time, such as service times or opening hours, replacing the current ones. Days are 0 = Sunday to 6 = Saturday; times are 24-hour \"HH:MM\" in an IANA time zone. null or entries [] removes them."),
        swap: z.boolean().optional().describe("Contact cards only: visitors who save the card can send theirs back (Swap contacts)."),
        logoUrl: z.string().max(2048).optional().describe('Contact cards only: an https link to a company logo (PNG, JPEG, WebP, GIF or HEIC), shown on the Full card. "" removes it.'),
        ...schedule,
        ...(selling && productPatchShape(host)),
      },
      annotations: WRITE,
    },
    run(
      async ({
        id,
        links,
        imageUrl,
        faqs,
        images,
        addImageUrls,
        code,
        shopProducts,
        logoUrl,
        giving: gift,
        description,
        price,
        pwyw,
        compareAt,
        quantity,
        question,
        serviceNote,
        shipping,
        slug,
        bump,
        ...patch
      }: {
        id: string;
        giving?: z.infer<typeof giving>;
        title?: string;
        url?: string;
        text?: string;
        artist?: string;
        releaseAt?: string | null;
        links?: string[];
        urls?: string[];
        rowTitle?: string;
        postsLayout?: "carousel" | "grid" | "single";
        rules?: { when: "country" | "device" | "language"; is: string[]; url: string; title?: string }[];
        feedCount?: 1 | 3 | 5;
        hideShorts?: boolean;
        visible?: boolean;
        spotlight?: boolean;
        imageUrl?: string;
        layout?: LinkLayout;
        animation?: LinkAnimation | null;
        code?: string | null;
        appStore?: string | null;
        googlePlay?: string | null;
        faqs?: { question: string; answer: string }[];
        images?: { id: string; alt?: string }[];
        addImageUrls?: string[];
        shopProducts?: string[];
        phone?: string | null;
        dialCode?: string;
        email?: string | null;
        company?: string;
        jobTitle?: string;
        website?: string | null;
        address?: string;
        times?: WeeklyTimesArg | null;
        swap?: boolean;
        logoUrl?: string;
      } & ProductPatchArgs &
        Schedule) => {
        const { page, role } = await myPageAs();
        const parsed = blockPatchSchema.parse({
          ...patch,
          ...productPatch({ description, price, pwyw, compareAt, quantity, question, serviceNote, shipping, slug, bump }),
          ...(code !== undefined && { lockCode: code }),
          ...(shopProducts !== undefined && { shopPicks: shopProducts }),
          ...(links && { links: links.map((u) => ({ url: u })) }),
          ...(faqs && { faqs: faqs.map((f) => ({ q: f.question, a: f.answer })) }),
          ...(images && { images: images.map((i) => ({ id: i.id, alt: i.alt ?? "" })) }),
        });
        if (gift) {
          const link = page.blocks.find((b) => b.id === id);
          if (!link || link.type !== "link") throw new ServiceError("invalid_input", "Gift options are for link blocks. Check the id with get_my_page.");
          parsed.url = withGift(parsed.url ?? link.url, gift);
        }
        if (addImageUrls?.length) {
          const downloaded = await Promise.all(addImageUrls.map((u) => fetchImage(u)));
          for (const img of downloaded) await svc.addGalleryImage(db, env.MEDIA, page.id, id, img.type, img.body);
        }
        // The image goes on first, so the same call can switch the link to a card.
        if (imageUrl === "") await svc.removeBlockImage(db, env.MEDIA, page.id, id);
        else if (imageUrl !== undefined) {
          const image = await fetchImage(imageUrl);
          await svc.setBlockImage(db, env.MEDIA, page.id, id, image.type, image.body);
        }
        // A contact card's company logo, apart from its photo.
        if (logoUrl === "") await svc.removeBlockImage(db, env.MEDIA, page.id, id, "logo");
        else if (logoUrl !== undefined) {
          const logo = await fetchImage(logoUrl);
          await svc.setBlockImage(db, env.MEDIA, page.id, id, logo.type, logo.body, "logo");
        }
        return done(await svc.updateBlock(db, page.id, id, parsed, env.MEDIA, role), "Block updated.");
      },
    ),
  );

  server.registerTool(
    "remove_block",
    {
      title: "Remove a block",
      description: `Delete a block by id.${selling ? " A product that has buyers is hidden instead, so they keep what they bought. Only the page's owner and admins remove products." : ""}`,
      inputSchema: { id: z.string() },
      annotations: DESTRUCTIVE,
    },
    run(async ({ id }: { id: string }) => {
      const { page, role } = await myPageAs();
      const target = page.blocks.find((b) => b.id === id);
      const { page: updated, removal } = await svc.removeBlockSaying(db, page.id, id, env.MEDIA, { role, files: env.FILES });
      // The service decides what happens to a product (deleted, or kept hidden for its buyers or an unpaid checkout).
      if (target?.type !== "product") return done(updated, "Block removed.");
      const { done: words } = removeWords(target.kind, removal.deleted ? null : removal.keptFor);
      return done(updated, /[.!]$/.test(words) ? words : `${words}.`);
    }),
  );

  server.registerTool(
    "reorder_blocks",
    {
      title: "Reorder blocks",
      description: "Set the order of all blocks, top to bottom. Pass every block id exactly once.",
      inputSchema: { ids: z.array(z.string()).max(LIMITS.blocks) },
      annotations: WRITE,
    },
    run(async ({ ids }: { ids: string[] }) => {
      const page = await myPage();
      return done(await svc.reorderBlocks(db, page.id, ids), "Blocks reordered.");
    }),
  );

  server.registerTool(
    "add_social",
    {
      title: "Add a social icon",
      description: "Add a social profile icon (Instagram, TikTok, YouTube, X, and 40 more are detected from the URL). Replaces an existing icon for the same platform.",
      inputSchema: { url },
      annotations: WRITE,
    },
    run(async (args: { url: string }) => {
      const page = await myPage();
      return done(await svc.addSocial(db, page.id, urlSchema.parse(args.url)), "Social icon saved.");
    }),
  );

  server.registerTool(
    "remove_social",
    { title: "Remove a social icon", description: "Delete a social icon by id.", inputSchema: { id: z.string() }, annotations: DESTRUCTIVE },
    run(async ({ id }: { id: string }) => {
      const page = await myPage();
      return done(await svc.removeSocial(db, page.id, id), "Social icon removed.");
    }),
  );

  server.registerTool(
    "set_theme",
    {
      title: "Change the look",
      description:
        `Pick a preset (${PRESET_IDS.join(", ")}) and/or override parts of it. Colors are "#rrggbb". ` +
        "Switching preset resets colors to that preset before applying overrides.",
      inputSchema: {
        preset: z.enum(PRESET_IDS).optional(),
        font: z.enum(FONTS).optional().describe(`Body text and buttons. System fonts: sans, serif, rounded, mono. Web fonts: ${FONTS.slice(4).join(", ")}. Fonts with only one weight (dm-serif-display, pacifico, bebas-neue, archivo-black) suit headingFont better.`),
        headingFont: z.enum(FONTS).nullable().optional().describe("The font for the name and section headers; null uses the body font."),
        headerLayout: z.enum(HEADER_LAYOUTS).optional().describe("classic: the photo over the name; hero: the photo large on top; banner: a wide cover photo (set coverImageUrl) with the photo over its edge."),
        photoShape: z.enum(AVATAR_SHAPES).optional().describe("The profile photo's shape in classic and banner layouts."),
        coverImageUrl: z.string().max(2048).optional().describe('Banner layout: an https link to a wide PNG, JPEG, WebP or HEIC photo (up to 20 MB; big ones are made smaller). "" removes it.'),
        backgroundImageUrl: z.string().max(2048).optional().describe('An https link to a PNG, JPEG, WebP or HEIC photo (up to 20 MB; big ones are made smaller) to show behind the page. "" removes the photo or video background.'),
        backgroundBlur: z.number().int().min(0).max(20).optional().describe("Blur for the photo or video background, 0–20 pixels."),
        backgroundDim: z.number().int().min(0).max(80).optional().describe("How much to darken the photo or video background so text stays readable, 0–80 percent."),
        logoUrl: z.string().max(2048).optional().describe('An https link to a logo (PNG or WebP with transparency is best) shown instead of the name. "" removes it and shows the name again.'),
        textColor: z.string().optional(),
        background: z.array(z.string()).min(1).max(3).optional().describe("One color for solid, 2–3 for a gradient."),
        buttonStyle: z.enum(BUTTON_STYLES).optional().describe("soft is frosted glass (the editor calls it Glass); shadow is a solid button with a hard black offset shadow."),
        buttonShape: z.enum(BUTTON_SHAPES).optional(),
        buttonColor: z.string().optional(),
        buttonTextColor: z.string().optional(),
      },
      annotations: WRITE,
    },
    run(
      async (a: {
        preset?: string;
        font?: string;
        headingFont?: string | null;
        headerLayout?: string;
        photoShape?: string;
        coverImageUrl?: string;
        logoUrl?: string;
        backgroundImageUrl?: string;
        backgroundBlur?: number;
        backgroundDim?: number;
        textColor?: string;
        background?: string[];
        buttonStyle?: string;
        buttonShape?: string;
        buttonColor?: string;
        buttonTextColor?: string;
      }) => {
        // Only the current theme is read first; the whole page is read once, at the end.
        const page = { id: (await myPageRef()).pageId };
        const theme = applyThemePatch(await svc.getTheme(db, page.id), {
          preset: a.preset,
          font: a.font,
          headingFont: a.headingFont,
          header: { layout: a.headerLayout, shape: a.photoShape },
          backdrop: { blur: a.backgroundBlur, dim: a.backgroundDim },
          text: a.textColor,
          ...(a.background && { bg: { kind: a.background.length > 1 ? "gradient" : "solid", colors: a.background } }),
          button: { style: a.buttonStyle, shape: a.buttonShape, color: a.buttonColor, text: a.buttonTextColor },
        });
        await svc.saveTheme(db, page.id, theme);
        for (const [field, url] of [["coverKey", a.coverImageUrl], ["logoKey", a.logoUrl]] as const) {
          if (url === undefined) continue;
          const image = url ? await fetchImage(url) : null;
          await svc.setHeaderImage(db, env.MEDIA, page.id, field, image?.type ?? null, image?.body ?? null);
        }
        if (a.backgroundImageUrl !== undefined) {
          const image = a.backgroundImageUrl ? await fetchImage(a.backgroundImageUrl) : null;
          await svc.setBackdrop(db, env.MEDIA, page.id, image ? { image: { type: image.type, body: image.body } } : null);
        }
        return done(await svc.getPageById(db, page.id), "Theme updated.");
      },
    ),
  );

  server.registerTool(
    "import_from_linktree",
    {
      title: "Import from Linktree",
      description:
        "Copy links, section headers, YouTube embeds, social icons, name, bio and avatar from a public Linktree page. " +
        "By default adds to the bottom of the page; replace=true clears existing links and icons first.",
      inputSchema: {
        source: z.string().min(1).max(300).describe("A linktr.ee URL or Linktree username."),
        replace: z.boolean().default(false),
      },
      annotations: { ...DESTRUCTIVE, openWorldHint: true },
    },
    run(async ({ source, replace }: { source: string; replace: boolean }) => {
      const page = await myPage();
      const result = await importFromLinktree(env, page.id, source, { replace });
      return done(result.page, [`Imported ${result.imported.blocks} blocks and ${result.imported.socials} social icons.`, ...result.imported.notes].join(" "));
    }),
  );

  server.registerTool(
    "start_church_page",
    {
      title: "Start a church page",
      description:
        "Build a church or ministry page in one step from facts the user gives. In this order: a Give link (in the spotlight, unless another block already has it), a Save contact card " +
        "with the address, service times, phone and email, Plan a visit, Watch live, the newest sermon, Events, Groups, Prayer requests, the church's app and an FAQ. " +
        "Every part is optional; only the parts given are added. " +
        "The blocks go on top of anything already on the page. One that can't be added (a site that doesn't answer, a blocked link) is skipped " +
        "with the reason and the rest still go on; the result lists both. Each call adds new blocks, even ones an earlier call already added.",
      inputSchema: {
        address: z.string().max(200).optional().describe("The church's address, on one line."),
        phone: z.string().max(40).optional().describe("The church's phone number. Without a + it is taken as a US number unless dialCode is given."),
        dialCode: z.string().max(5).optional().describe('Country code for the phone number, like "+44". Defaults to "+1".'),
        email: z.string().max(254).optional().describe("The church's email address."),
        website: z.string().max(2048).optional().describe('The church\'s website, for the contact card. Left out, the card links this page; "" for no website.'),
        times: weeklyTimes
          .optional()
          .describe("The church's weekly service times, shown on the contact card with the address."),
        giveUrl: z.string().max(2048).optional().describe('The church\'s online giving page. Becomes a "Give" link in the spotlight.'),
        planVisitUrl: z.string().max(2048).optional().describe('A page for first-time visitors. Becomes "Plan a visit".'),
        liveUrl: z.string().max(2048).optional().describe('Where services stream live. Becomes "Watch live".'),
        sermonsUrl: z
          .string()
          .max(2048)
          .optional()
          .describe("A YouTube channel (youtube.com/@name) or playlist, or a sermon podcast or RSS feed. Shows the newest sermon and updates every hour."),
        eventsUrl: z.string().max(2048).optional().describe('The events or registrations page. Becomes "Events".'),
        groupsUrl: z.string().max(2048).optional().describe('The page for joining a small group. Becomes "Groups".'),
        prayerUrl: z.string().max(2048).optional().describe('A prayer request form. Becomes "Prayer requests".'),
        appUrl: z.string().max(2048).optional().describe("The church's app on the App Store or Google Play."),
        faqs: z
          .array(z.object({ question: z.string().max(LIMITS.faqQuestion), answer: z.string().max(LIMITS.faqAnswer) }))
          .max(LIMITS.faqItems)
          .optional()
          .describe('Questions visitors ask, like "What should I wear?", "Is there something for kids?" or "Where do I park?", with the church\'s own answers. Pairs without an answer are left out.'),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(async (args: ChurchStarterRequest) => {
      const page = await myPage();
      const { page: updated, added, skipped } = await startChurchPage(env, db, userId, page.id, args);
      const lines = [`Added ${added.length} ${added.length === 1 ? "block" : "blocks"}, top to bottom: ${added.join(" · ")}.`];
      if (skipped.length) lines.push(`Skipped ${skipped.length}:`, ...skipped.map((x) => `  - ${x.what}: ${x.reason}`));
      lines.push("Change anything with update_block. To add a skipped item after fixing it, use add_link, add_feed, add_app, add_contact_card or add_faq.");
      return done(updated, lines.join("\n"));
    }),
  );

  server.registerTool(
    "start_business_card",
    {
      title: "Start a business card",
      description:
        "Make the page a digital business card in one step: a contact card shown in full (photo, name, job title, company, and each way to reach the person), first on the page, " +
        "with Swap contacts on, so visitors who save it can send their own details back. On an empty page it also picks the Paper theme. " +
        "On a page with blocks, they stay below in their order and the theme stays; a contact card already on the page is updated instead of a second one added. " +
        "Needs a name and at least one of phone, email or website. Everything on the card is public. " +
        "A photo (a JPEG) and a company logo can be added to the card later.",
      inputSchema: {
        name: z.string().max(LIMITS.title).describe("The name on the card."),
        jobTitle: z.string().max(LIMITS.title).optional(),
        company: z.string().max(LIMITS.title).optional(),
        phone: z.string().max(40).optional().describe("A phone number. Without a + it is taken as a US number unless dialCode is given."),
        dialCode: z.string().max(5).optional().describe('Country code for the phone number, like "+44". Defaults to "+1".'),
        email: z.string().max(254).optional(),
        website: z.string().max(2048).optional().describe("Left out, the card links this page itself."),
      },
      annotations: WRITE,
    },
    run(async (args: CardStarterRequest) => {
      const page = await myPage();
      const { page: updated, added } = await startCardPage(env, db, userId, page.id, args);
      return done(updated, `Done: ${added.join(", ")}. Change anything with update_block; switch the look back with layout "button", or turn swap off with swap false.`);
    }),
  );

  server.registerTool(
    "get_stats",
    {
      title: "Get analytics",
      description:
        "Page views, link clicks (with click-through rate per link), QR code scans and top countries, for the last N days, a from–to range, or all time (stats are kept for the page's whole life). " +
        "Pass link (a link block's id) for one link's clicks per day and countries.",
      inputSchema: {
        days: z.number().int().min(1).max(MAX_RANGE_DAYS).optional().describe("The last N days, today included. Default 30."),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First day, YYYY-MM-DD (UTC). Use with to."),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last day, YYYY-MM-DD (UTC). Default today."),
        allTime: z.boolean().optional().describe("Everything since the page's first visit."),
        link: z.string().max(64).optional().describe("A block id, for that link's own numbers."),
      },
      annotations: READ,
    },
    run(async (args: { days?: number; from?: string; to?: string; allTime?: boolean; link?: string }) => {
      const page = await myPage();
      const range = await rangeFromQuery(db, page.id, { days: String(args.days ?? 30), from: args.from, to: args.to, range: args.allTime ? "all" : undefined });
      if (!range) throw new ServiceError("invalid_input", "Use a from date on or before the to date, within three years.");
      const stats = await getStatsRange(db, page.id, range.from, range.to, args.link);
      return JSON.stringify(
        {
          from: stats.from,
          to: stats.to,
          days: stats.days,
          views: stats.totals.views,
          clicks: stats.totals.clicks,
          qrScans: stats.totals.qrScans,
          clickThroughRate: stats.totals.views ? +(stats.totals.clicks / stats.totals.views).toFixed(3) : 0,
          topLinks: stats.blocks,
          topCountries: stats.countries,
          daily: stats.daily,
          ...(stats.block && { link: stats.block }),
          weeklySummary: await latestSummary(db, page.id),
        },
        null,
        2,
      );
    }),
  );

  server.registerTool(
    "list_connections",
    {
      title: "List newsletter connections",
      description:
        "Where this page's people are sent: Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a webhook. Shows who each one gets (subscribers, and for Mailchimp swaps, contacts and message senders), " +
        "whether the last delivery worked, and how sending everyone so far is going. Keys are never shown.",
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      const page = await adminPage();
      const list = await connectionsWithProgress(env, page.id, userId, origin);
      if (!list.length) return "No connections. The user can add one in the editor under Audience → Send new people to.";
      return JSON.stringify(
        list.map((c) => ({
          id: c.id,
          tool: c.kind,
          sendsTo: c.label,
          sends: c.sends,
          optIn: c.optIn,
          coversPages: c.pages,
          ...(c.addedBy && { addedBy: c.addedBy }),
          lastWorked: c.lastOkAt ? new Date(c.lastOkAt).toISOString() : null,
          lastError: c.lastError,
          sendingEveryoneSoFar: c.backfill && { status: c.backfill.status, done: c.backfill.done, total: c.backfill.total, ...(c.backfill.error && { error: c.backfill.error }) },
        })),
        null,
        2,
      );
    }),
  );

  server.registerTool(
    "list_subscribers",
    {
      title: "List subscribers",
      description:
        "Email addresses of people who subscribed to the user's updates from their page, newest first. Only confirmed addresses opted in; " +
        "pending ones haven't clicked the confirmation email yet. The user sends updates with their own email or newsletter tool. " +
        "When the sign-up box asks for phone numbers, subscribers who added one (and agreed to texts) include it.",
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      const page = await adminPage();
      const rows = await listSubscribers(db, page.id);
      const confirmed = rows.filter((r) => r.status === "confirmed");
      return JSON.stringify(
        {
          subscribing: page.allowSubscribe ? "on" : "off",
          confirmed: confirmed.length,
          pending: rows.length - confirmed.length,
          subscribers: confirmed.slice(0, 500).map((r) => ({
            email: r.email,
            since: new Date(r.confirmedAt ?? r.createdAt).toISOString(),
            source: r.via === "mcp" ? "ai" : "web",
            ...(r.phone && { phone: r.phone, agreedToTextsAt: new Date(r.smsConsentAt!).toISOString() }),
          })),
          csv: `${origin}/api/page/subscribers.csv (download while signed in to ${origin}/edit)`,
        },
        null,
        2,
      );
    }),
  );

  server.registerTool(
    "list_messages",
    {
      title: "List messages",
      description: "The latest messages visitors (or their AI) sent the user through their page, newest first. Each was also emailed to the user.",
      inputSchema: { limit: z.number().int().min(1).max(50).default(20) },
      annotations: READ,
    },
    run(async ({ limit }: { limit: number }) => {
      const page = await adminPage();
      const rows = await listMessages(db, page.id, limit);
      return JSON.stringify(
        {
          messaging: page.allowMessages ? "on" : "off",
          messages: rows.map((m) => ({ from: m.fromName, email: m.fromEmail, message: m.message, sentBy: m.via === "mcp" ? "their AI assistant" : "the web form", at: new Date(m.createdAt).toISOString() })),
        },
        null,
        2,
      );
    }),
  );

  // Contacts: the people the user met (swaps, scans, added by hand or here). Owners and admins only, like messages.
  const contactFields = {
    email: z.string().max(254).optional().describe("Their email address."),
    phone: z.string().max(40).optional().describe("Their phone number. Without a + it is taken as a US number unless dialCode is given."),
    dialCode: z.string().max(5).optional().describe('Country code for the phone number, like "+44". Defaults to "+1".'),
    company: z.string().max(CONTACT_LIMITS.short).optional(),
    jobTitle: z.string().max(CONTACT_LIMITS.short).optional(),
    website: z.string().max(2048).optional().describe("Their website, like acme.co."),
    note: z.string().max(CONTACT_LIMITS.note).optional().describe("Where they met, or what to talk about."),
    tag: z.string().max(CONTACT_LIMITS.short).optional().describe('A label such as an event, like "SXSW". Left out, the tag the user set for today (if any) is used.'),
  };
  type ContactArgs = { [K in keyof typeof contactFields]?: string };
  const contactLine = (c: ContactView) => `${c.name} [${c.id}]`;

  server.registerTool(
    "list_contacts",
    {
      title: "List contacts",
      description:
        "The people the user met, newest first: visitors who swapped contacts on their page, cards and codes they scanned, and people added by hand, from a message or by AI. " +
        "Filter by a search (name, company, email or tag), an exact tag (like an event), or a start date.",
      inputSchema: {
        search: z.string().max(100).optional(),
        tag: z.string().max(CONTACT_LIMITS.short).optional().describe('Only contacts with this tag, like "SXSW".'),
        since: z.string().max(40).optional().describe("Only contacts added on or after this date, YYYY-MM-DD or ISO 8601."),
      },
      annotations: READ,
    },
    run(async ({ search, tag, since }: { search?: string; tag?: string; since?: string }) => {
      const page = await adminPage();
      const from = since ? Date.parse(since) : undefined;
      if (since && !Number.isFinite(from)) throw new ServiceError("invalid_input", "Use a date like 2026-11-30 for since.");
      const rows = await listContacts(db, page.id, { search, tag, since: from });
      const today = await readContactTag(db, page.id);
      return JSON.stringify(
        {
          count: rows.length,
          tagForNewContactsToday: today?.tag ?? null,
          contacts: rows.slice(0, 500).map((c) => ({
            id: c.id,
            name: c.name,
            ...(c.email && { email: c.email }),
            ...(c.phone && { phone: c.phone }),
            ...(c.company && { company: c.company }),
            ...(c.jobTitle && { jobTitle: c.jobTitle }),
            ...(c.website && { website: c.website }),
            ...(c.note && { note: c.note }),
            ...(c.tag && { tag: c.tag }),
            source: SOURCE_LABELS[c.source],
            ...(c.sourceDetail && { from: c.sourceDetail }),
            added: new Date(c.createdAt).toISOString(),
          })),
          export: `${origin}/api/page/contacts.csv and ${origin}/api/page/contacts.vcf (download while signed in to ${origin}/edit)`,
        },
        null,
        2,
      );
    }),
  );

  server.registerTool(
    "add_contact",
    {
      title: "Add a contact",
      description: "Add someone the user met to their Contacts (in the editor under Audience → Contacts). Needs their name and an email or phone number.",
      inputSchema: { name: z.string().max(CONTACT_LIMITS.name), ...contactFields },
      annotations: WRITE,
    },
    run(async (args: ContactArgs & { name: string }) => {
      const page = await adminPage();
      const c = await addContact(env, page.id, args, "mcp");
      return `Added ${contactLine(c)} to Contacts${c.tag ? `, tagged "${c.tag}"` : ""}.`;
    }),
  );

  server.registerTool(
    "update_contact",
    {
      title: "Update a contact",
      description: 'Change a contact\'s details by its contact id. Only the fields given change; "" clears one.',
      inputSchema: { id: z.string().max(64), name: z.string().max(CONTACT_LIMITS.name).optional(), ...contactFields },
      annotations: WRITE,
    },
    run(async ({ id, ...patch }: ContactArgs & { id: string; name?: string }) => {
      const page = await adminPage();
      return `Updated ${contactLine(await updateContact(db, page.id, id, patch))}.`;
    }),
  );

  server.registerTool(
    "remove_contact",
    { title: "Remove a contact", description: "Delete a contact by its contact id.", inputSchema: { id: z.string().max(64) }, annotations: DESTRUCTIVE },
    run(async ({ id }: { id: string }) => {
      const page = await adminPage();
      await removeContact(db, page.id, id);
      return "Contact removed.";
    }),
  );

  if (selling) registerStoreTools(server, { env, db, origin, adminPageAs, run, done, position, schedule, READ, WRITE });

  return server;
}
