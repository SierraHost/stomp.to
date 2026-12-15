import { and, asc, count, eq, max, min, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { EMBED_SOURCES, toEmbed } from "../../shared/embeds";
import { isUpcoming, type MusicLink, sortMusicLinks } from "../../shared/music";
import type { AppData } from "./apps";
import type { MusicData } from "./music";
import { APP_STORE_NAMES, appStoreUrl, detectAppStore } from "../../shared/apps";
import { normalizeHandle, validateHandle } from "../../shared/handles";
import { detectPlatform } from "../../shared/platforms";
import { type BlockInput, type BlockPatch, type ContactLayout, LIMITS, POST_LAYOUTS, type PostLayout, type SettingsPatch, LINK_ANIMATIONS, type LinkAnimation, type LinkLayout, type ProfileUpdate } from "../../shared/schema";
import { type ImageSize, resolveTheme, THEME_PRESETS, type Theme, withBackdrop, withHeaderImage } from "../../shared/themes";
import { type Db, getDb, newId } from "../db/client";
import { blocks, pages, socials } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { isLive } from "../../shared/blocks";
import { blockedTextReason } from "../../shared/moderation";
import { assertTextAllowed, flagForReview } from "./guard";
import { mediaUrl, storeImage, storeSizedImage, storeVideo } from "./media";
import { syncPostThumbs } from "./postThumbs";
import type { LinkRule } from "../../shared/personalize";
import { channelIdOf, type FeedData, feedImageKeys, refreshFeed } from "./feeds";
import type { BookData } from "./books";
import { applyKitPatch, fullKit, type KitPatch } from "../../shared/kit";
import { FEED_COUNTS, type FeedKind } from "../../shared/feeds";
import { assertLinkAllowed, checkLink } from "./safety";
import { checkWordsTogether, refusalOf } from "./bulkChecks";
import type { ContactCard } from "../../shared/contact";
import { applyContactPatch, type ContactInput, contactLook, newContact, newContactLook, readContact, touchesContact } from "./contactCards";
import { pageUrlOf } from "../origin";
import { repickShop, type ShopData, shopImageKeys, type ShopItemView, shopItemViews, type ShopLayout } from "./shops";
import { applySettingsPatch, hashSecret, readSettings, type SettingsView, toSettingsView, writeSettings } from "./settings";
import { settingsAndDomain } from "./pageDomain";
import { assertAccountRoom, canAdmin, logActivity, MAX_OWNED_PAGES, MORE_PAGES_SOON, ownedPageCount, ownsOneOnly, pagesCount, type Role } from "./members";
import { staffAccountsOf } from "./staff";
import {
  allFiles, applyProductPatch, deleteUnheldFiles, isTakenDown, keptFor, type KeptFor, newProductData, PRODUCT_CHANGED, type ProductContext, type ProductFields, productContext, productFields, productShown, TAKEN_DOWN_LOCKED, touchesProduct,
} from "./products";
import { storeRead } from "./store";

export type SocialView = { id: string; platform: string; url: string };
/** startsAt/endsAt (ISO, UTC) limit when visitors see a block; one live spotlight block shows first, highlighted. */
type BlockBase = { id: string; visible: boolean; startsAt: string | null; endsAt: string | null; spotlight: boolean; animation: LinkAnimation | null };
export type BlockView = BlockBase &
  (
    | { type: "link"; title: string; url: string; imageUrl: string | null; layout: LinkLayout; locked: boolean; rules: LinkRule[] }
    | { type: "header"; text: string }
    | { type: "embed"; url: string }
    | {
        type: "music";
        kind: "track" | "album";
        title: string;
        artist: string;
        coverUrl: string | null;
        links: MusicLink[];
        /** ISO, UTC. Before it the button counts down and takes reminders (see services/releases.ts). */
        releaseAt: string | null;
        /** Reminder emails already sent for this release. */
        remindersSent: number;
      }
    | { type: "app"; title: string; iconUrl: string | null; appStore: string | null; googlePlay: string | null }
    | { type: "posts"; title: string; urls: string[]; layout: PostLayout; thumbs: (string | null)[] }
    | { type: "faq"; title: string; items: FaqItem[] }
    | { type: "gallery"; title: string; images: GalleryImage[] }
    | { type: "book"; title: string; author: string; isbn: string; coverUrl: string | null; stores: { store: string; url: string }[] }
    /** channel: a YouTube channel's feed, which can leave out Shorts (hideShorts). */
    | { type: "feed"; kind: FeedKind; source: string; name: string; title: string; count: number; items: FeedItemView[]; checkedAt: number; failing: boolean; channel: boolean; hideShorts: boolean }
    /** Products from a Shopify store; picks are product handles ([] shows the newest), failing after 3 missed reads. */
    | { type: "shop"; title: string; store: string; name: string; layout: ShopLayout; picks: string[]; items: ShopItemView[]; failing: boolean }
    /**
     * A contact card: the "Save contact" button, or the whole card on the page (layout "card"). photoUrl is the card's
     * own small JPEG for the contact file; without one the file takes the profile photo, unless photoOff (the owner
     * turned the photo off; savedPhotoUrl in shared/contact.ts). logoUrl: a company logo shown on the card. swap:
     * visitors can send theirs back.
     */
    | { type: "contact"; card: ContactCard; photoUrl: string | null; photoOff: boolean; layout: ContactLayout; swap: boolean; logoUrl: string | null }
    /** Something to sell (services/products.ts). Shown only in the editor, and only while the store is on. */
    | ({ type: "product"; images: GalleryImage[] } & ProductFields)
  );
/** A feed item ready to show: imageUrl is a thumbs/ file (see mediaUrl) and videoId is set for YouTube uploads. */
export type FeedItemView = { title: string; url: string; date: number | null; imageUrl: string | null; videoId: string | null };
export type FaqItem = { q: string; a: string };
/** w and h: the photo's size in pixels, when it was read at upload (older photos have none). */
export type StoredImageInput = { key: string; alt: string; w?: number; h?: number };
/**
 * id is the image's file name, stable across edits; url is a gallery/ file (see mediaUrl). w and h are its size in
 * pixels, so the page keeps its space while it loads; photos uploaded before sizes were kept have none.
 */
export type GalleryImage = { id: string; url: string; alt: string; w?: number; h?: number };
/** A block ready to store: music buttons arrive already looked up (see services/music.ts). */
export type NewBlock =
  | Exclude<BlockInput, { type: "music" | "link" | "gallery" | "app" | "feed" | "book" | "shop" }>
  /** Books arrive already looked up (see services/books.ts). */
  | ({ type: "book"; startsAt?: string | null; endsAt?: string | null; spotlight?: boolean } & BookData)
  /** Shop blocks arrive already read (see services/shops.ts). */
  | ({ type: "shop"; startsAt?: string | null; endsAt?: string | null } & ShopData)
  /** Feeds arrive already read (see services/feeds.ts). */
  | ({ type: "feed"; startsAt?: string | null; endsAt?: string | null } & FeedData)
  | ({ type: "app"; startsAt?: string | null; endsAt?: string | null } & AppData)
  /** Galleries can arrive with images already stored under gallery/<pageId>/ (the AI editor downloads them first). */
  | (Extract<BlockInput, { type: "gallery" }> & { images?: StoredImageInput[] })
  /** Importers may attach an image they already stored under thumbs/<pageId>/. */
  | (Extract<BlockInput, { type: "link" }> & { imageKey?: string; layout?: LinkLayout; animation?: LinkAnimation })
  | ({ type: "music"; startsAt?: string | null; endsAt?: string | null; spotlight?: boolean; releaseAt?: string | null } & MusicData);
export type PageView = {
  id: string;
  handle: string;
  displayName: string;
  bio: string;
  /** Link from mediaUrl ("https://media.stomp.to/…" with MEDIA_URL, "/media/…" without), or null. */
  avatarUrl: string | null;
  theme: Theme;
  showBadge: boolean;
  /** Visitors and their AI may subscribe by email (double opt-in). */
  allowSubscribe: boolean;
  /** Visitors and their AI may send the owner a message. */
  allowMessages: boolean;
  socials: SocialView[];
  blocks: BlockView[];
  /** Redirect, passcode, search and sharing, UTM tags. */
  settings: SettingsView;
  updatedAt: number;
  /**
   * The page's own live domain (services/domains.ts), its grace days included: "www.example.org", or null. Pages built
   * by hand (examples, previews) may leave it out.
   */
  domain?: string | null;
};

type PageRow = typeof pages.$inferSelect;
type BlockRow = typeof blocks.$inferSelect;

type BlockData = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const SPOTLIGHT_TYPES = new Set(["link", "music", "book", "product"]);
const ANIMATION_TYPES = new Set(["link", "music", "book"]);

/** Codes are compared as salted SHA-256 hashes; the code itself is never stored. Case and spaces at the ends don't matter. */
async function hashCode(salt: string, code: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${code.trim().toLowerCase()}`));
  return [...new Uint8Array(bytes)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Checks a visitor's code for a locked link. Returns the link's address when the code is right, and null
 * when it's wrong or the link isn't locked, live and visible.
 */
export async function unlockLink(db: Db, pageId: string, blockId: string, code: string): Promise<string | null> {
  const row = await db.query.blocks.findFirst({ where: and(eq(blocks.id, blockId), eq(blocks.pageId, pageId)) });
  if (!row || row.type !== "link" || !row.visible) return null;
  const data = JSON.parse(row.dataJson) as BlockData;
  if (!str(data.lockHash) || !str(data.lockSalt)) return null;
  const view = toBlockView(row);
  if (!isLive(view)) return null;
  return (await hashCode(str(data.lockSalt), code)) === str(data.lockHash) ? str(data.url) : null;
}

const NO_PRODUCTS: ProductContext = { canSell: false, sold: new Map(), products: new Map() };

function toBlockView(row: BlockRow, products: ProductContext = NO_PRODUCTS): BlockView {
  const data = JSON.parse(row.dataJson) as BlockData;
  const base: BlockBase = {
    id: row.id,
    visible: row.visible,
    startsAt: str(data.startsAt) || null,
    endsAt: str(data.endsAt) || null,
    spotlight: data.spotlight === true && SPOTLIGHT_TYPES.has(row.type),
    animation: ANIMATION_TYPES.has(row.type) && LINK_ANIMATIONS.includes(data.animation as LinkAnimation) ? (data.animation as LinkAnimation) : null,
  };
  if (row.type === "product") return { ...base, type: "product", images: galleryImages(data).map(galleryImageView), ...productFields(row.id, data, products) };
  if (row.type === "link") {
    const imageUrl = str(data.imageKey) ? mediaUrl(str(data.imageKey)) : null;
    const rules = Array.isArray(data.rules) ? (data.rules as LinkRule[]).filter((r) => r && typeof r.url === "string" && Array.isArray(r.is)) : [];
    return { ...base, type: "link", title: str(data.title), url: str(data.url), imageUrl, layout: imageUrl && (data.layout === "card" || data.layout === "swipe") ? data.layout : "button", locked: !!str(data.lockHash), rules };
  }
  if (row.type === "header") return { ...base, type: "header", text: str(data.text) };
  if (row.type === "music") {
    return {
      ...base,
      type: "music",
      kind: data.kind === "album" ? "album" : "track",
      title: str(data.title),
      artist: str(data.artist),
      coverUrl: str(data.coverKey) ? mediaUrl(str(data.coverKey)) : null,
      links: Array.isArray(data.links) ? (data.links as MusicLink[]) : [],
      releaseAt: str(data.releaseAt) || null,
      remindersSent: typeof data.remindersSent === "number" ? data.remindersSent : 0,
    };
  }
  if (row.type === "app") {
    return { ...base, type: "app", title: str(data.title), iconUrl: str(data.iconKey) ? mediaUrl(str(data.iconKey)) : null, appStore: str(data.appStore) || null, googlePlay: str(data.googlePlay) || null };
  }
  if (row.type === "faq") {
    const items = Array.isArray(data.items) ? (data.items as FaqItem[]).filter((i) => i && typeof i.q === "string" && typeof i.a === "string") : [];
    return { ...base, type: "faq", title: str(data.title), items: items.map((i) => ({ q: i.q, a: i.a })) };
  }
  if (row.type === "gallery") {
    return { ...base, type: "gallery", title: str(data.title), images: galleryImages(data).map(galleryImageView) };
  }
  if (row.type === "book") {
    const stores = Array.isArray(data.stores) ? (data.stores as { store?: unknown; url?: unknown }[]).filter((s) => typeof s.store === "string" && typeof s.url === "string").map((s) => ({ store: s.store as string, url: s.url as string })) : [];
    return { ...base, type: "book", title: str(data.title), author: str(data.author), isbn: str(data.isbn), coverUrl: str(data.coverKey) ? mediaUrl(str(data.coverKey)) : null, stores };
  }
  if (row.type === "feed") {
    const d = data as Partial<FeedData>;
    const items = (Array.isArray(d.items) ? d.items : []).map((i) => ({ title: str(i.title), url: str(i.url), date: typeof i.date === "number" ? i.date : null, imageUrl: i.imageKey ? mediaUrl(i.imageKey) : null, videoId: i.videoId ?? null }));
    return { ...base, type: "feed", kind: d.kind === "youtube" ? "youtube" : "rss", source: str(d.source), name: str(d.name), title: str(d.title), count: typeof d.count === "number" ? d.count : 3, items, checkedAt: typeof d.fetchedAt === "number" ? d.fetchedAt : 0, failing: (d.failures ?? 0) >= 3, channel: d.kind === "youtube" && channelIdOf(str(d.feedUrl)) !== null, hideShorts: !!d.hideShorts };
  }
  if (row.type === "shop") {
    const d = data as Partial<ShopData>;
    return { ...base, type: "shop", title: str(d.title), store: str(d.origin), name: str(d.name), layout: d.layout === "carousel" ? "carousel" : "grid", picks: Array.isArray(d.picks) ? d.picks : [], items: shopItemViews(d), failing: (d.failures ?? 0) >= 3 };
  }
  if (row.type === "contact") {
    const logoUrl = str(data.logoKey) ? mediaUrl(str(data.logoKey)) : null;
    return { ...base, type: "contact", card: readContact(data), photoUrl: str(data.photoKey) ? mediaUrl(str(data.photoKey)) : null, photoOff: data.photoOff === true, ...contactLook(data), logoUrl };
  }
  if (row.type === "posts") {
    const urls = Array.isArray(data.urls) ? (data.urls as unknown[]).filter((u): u is string => typeof u === "string") : [];
    const thumbs = postThumbs(data);
    const layout = (POST_LAYOUTS as readonly string[]).includes(str(data.layout)) ? (str(data.layout) as PostLayout) : "carousel";
    return { ...base, type: "posts", title: str(data.title), urls, layout, thumbs: urls.map((u) => (thumbs[u] ? mediaUrl(thumbs[u]) : null)) };
  }
  return { ...base, type: "embed", url: str(data.url) };
}

type StoredImage = { key: string; alt: string; w?: number; h?: number };
/** A stored width and height, when both are whole numbers of pixels. */
const storedSize = (i: { w?: unknown; h?: unknown }): ImageSize | null => {
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;
  return ok(i.w) && ok(i.h) ? { w: i.w, h: i.h } : null;
};
const withSize = (size: ImageSize | null) => (size ? { w: size.w, h: size.h } : {});
const galleryImages = (data: BlockData): StoredImage[] =>
  Array.isArray(data.images)
    ? (data.images as StoredImage[]).filter((i) => i && typeof i.key === "string" && i.key.startsWith("gallery/")).map((i) => ({ key: i.key, alt: str(i.alt), ...withSize(storedSize(i)) }))
    : [];
const galleryImageView = (i: StoredImage): GalleryImage => ({ id: imageId(i.key), url: mediaUrl(i.key), alt: i.alt, ...withSize(storedSize(i)) });
const imageId = (key: string) => key.split("/").pop()!;

function blockData(input: NewBlock): BlockData {
  const common: BlockData = {
    ...(input.startsAt && { startsAt: input.startsAt }),
    ...(input.endsAt && { endsAt: input.endsAt }),
    ...("spotlight" in input && input.spotlight && { spotlight: true }),
  };
  if (input.type === "link") {
    const image = input.imageKey?.startsWith("thumbs/") ? { imageKey: input.imageKey, ...((input.layout === "card" || input.layout === "swipe") && { layout: input.layout }) } : {};
    const animation = input.animation && LINK_ANIMATIONS.includes(input.animation) ? { animation: input.animation } : {};
    return { title: input.title, url: input.url, ...image, ...animation, ...common };
  }
  if (input.type === "header") return { text: input.text, ...common };
  if (input.type === "posts") return { title: input.title, urls: input.urls, layout: input.layout, ...common };
  if (input.type === "feed") {
    const { type: _type, startsAt: _s, endsAt: _e, ...feed } = input;
    return { ...feed, ...common };
  }
  if (input.type === "shop") {
    const { type: _type, startsAt: _s, endsAt: _e, ...shop } = input;
    return { ...shop, ...common };
  }
  if (input.type === "book") {
    const { type: _type, startsAt: _s, endsAt: _e, spotlight: _sp, ...book } = input;
    return { ...book, ...common };
  }
  if (input.type === "faq") return { title: input.title, items: input.items, ...common };
  if (input.type === "gallery") return { title: input.title, images: (input.images ?? []).filter((i) => i.key.startsWith("gallery/")).map((i) => ({ key: i.key, alt: i.alt, ...withSize(storedSize(i)) })), ...common };
  if (input.type === "app") return { title: input.title, iconKey: input.iconKey, appStore: input.appStore, googlePlay: input.googlePlay, ...common };
  if (input.type === "contact") throw new Error("Contact cards are built in addBlock.");
  if (input.type === "product") throw new Error("Products are built in addBlock.");
  if (input.type === "music") {
    return { kind: input.kind, title: input.title, artist: input.artist, coverKey: input.coverKey, links: sortMusicLinks(input.links), ...(input.releaseAt && { releaseAt: input.releaseAt }), ...common };
  }
  return { url: input.url, ...common };
}

/**
 * Blocks the editor lists. Products show only while the store is on; a retired product (removed after it sold) is
 * kept for its buyers but never shown again.
 */
const editorShows = (row: Pick<BlockRow, "type" | "dataJson">) => row.type !== "product" || productShown(JSON.parse(row.dataJson) as BlockData);

/** Blocks that count toward a page's 100: every one but retired products. */
const countsTowardLimit = sql`ifnull(json_extract(${blocks.dataJson}, '$.retired'), 0) = 0`;

/**
 * The statement that takes the spotlight off every other block on the page (only one block can have it). It edits
 * their data in SQL, so it never writes back an old copy of a block someone is changing. With `keepData`, only if
 * keepId now holds that data: an edit that lost its race leaves the spotlight where it was.
 */
function clearSpotlight(db: Db, pageId: string, keepId: string, keepData?: string) {
  return db
    .update(blocks)
    .set({ dataJson: sql`json_remove(${blocks.dataJson}, '$.spotlight')` })
    .where(
      and(
        eq(blocks.pageId, pageId),
        ne(blocks.id, keepId),
        sql`json_extract(${blocks.dataJson}, '$.spotlight') = 1`,
        ...(keepData === undefined ? [] : [sql`exists (select 1 from blocks as kept where kept.id = ${keepId} and kept.data_json = ${keepData})`]),
      ),
    );
}

/** The reads a page is built from. They go to the database together, in one batch. */
const pageRow = (db: Db, pageId: string) => db.select().from(pages).where(eq(pages.id, pageId)).limit(1);
const socialRowsOf = (db: Db, pageId: string) => db.select().from(socials).where(eq(socials.pageId, pageId)).orderBy(asc(socials.position));
const blockRowsOf = (db: Db, pageId: string) => db.select().from(blocks).where(eq(blocks.pageId, pageId)).orderBy(asc(blocks.position));

/** A link saved as a plain website before stomp.to knew its platform (App Store, say) shows that platform's icon now. */
const toSocialView = (s: typeof socials.$inferSelect): SocialView => ({ id: s.id, platform: s.platform === "website" ? detectPlatform(s.url).id : s.platform, url: s.url });

async function view(db: Db, page: PageRow): Promise<PageView> {
  const [[socialRows, blockRows], { settings, domain }] = await Promise.all([db.batch([socialRowsOf(db, page.id), blockRowsOf(db, page.id)]), settingsAndDomain(db, page.id)]);
  return build(db, page, socialRows, blockRows, settings, domain);
}

/**
 * The page from its rows. Callers read the settings beside their batch, not in it: that table may not exist yet (see
 * readSettings), and one failed read fails a whole batch. A page with products takes one more read, for their sales.
 */
async function build(db: Db, page: PageRow, socialRows: (typeof socials.$inferSelect)[], blockRows: BlockRow[], settings: Awaited<ReturnType<typeof readSettings>>, domain: string | null): Promise<PageView> {
  const shownRows = blockRows.filter(editorShows);
  const products = await productContext(db, page.id, shownRows);
  return {
    id: page.id,
    handle: page.handle,
    displayName: page.displayName,
    bio: page.bio,
    avatarUrl: page.avatarKey ? mediaUrl(page.avatarKey) : null,
    theme: resolveTheme(JSON.parse(page.themeJson)),
    showBadge: page.showBadge,
    allowSubscribe: page.allowSubscribe,
    allowMessages: page.allowMessages,
    socials: socialRows.map(toSocialView),
    blocks: shownRows.map((r) => toBlockView(r, products)),
    settings: toSettingsView(settings.stored, settings.ready),
    updatedAt: page.updatedAt,
    domain,
  };
}

/** Changes page-wide settings (redirect, passcode, search and sharing, UTM tags). */
export async function updateSettings(db: Db, pageId: string, patch: SettingsPatch): Promise<PageView> {
  const { stored, ready } = await readSettings(db, pageId);
  if (!ready) throw new ServiceError("not_ready", "This setting is almost ready. Try again in a little while.");
  // The redirect's lookup and the AI check on the words run together.
  await Promise.all([patch.redirect && assertLinkAllowed(patch.redirect.url), (patch.seoTitle || patch.seoDescription) && assertTextAllowed(pageId, patch.seoTitle, patch.seoDescription)]);
  await writeSettings(db, pageId, await applySettingsPatch(stored, patch));
  await touch(db, pageId);
  return getPageById(db, pageId);
}

/** Changes the media kit. Its words are checked like any text; the contact link like any link. */
export async function updateKit(db: Db, pageId: string, patch: KitPatch): Promise<PageView> {
  const { stored, ready } = await readSettings(db, pageId);
  if (!ready) throw new ServiceError("not_ready", "The media kit is almost ready. Try again in a little while.");
  // The contact link's lookup and the AI check on the words run together.
  await Promise.all([
    assertTextAllowed(pageId, patch.headline, patch.about, ...(patch.stats ?? []).flatMap((s) => [s.label, s.value]), ...(patch.partners ?? []), ...(patch.rates ?? []).flatMap((r) => [r.item, r.price])),
    patch.contact && /^https:/i.test(patch.contact) && assertLinkAllowed(patch.contact),
  ]);
  await writeSettings(db, pageId, { ...stored, kit: applyKitPatch(fullKit(stored.kit), patch) });
  await touch(db, pageId);
  return getPageById(db, pageId);
}

/** The share image (search and social previews). A null body removes it. */
export async function setShareImage(db: Db, media: R2Bucket, pageId: string, type: string | null, body: ArrayBuffer | null): Promise<PageView> {
  const { stored, ready } = await readSettings(db, pageId);
  if (!ready) throw new ServiceError("not_ready", "This setting is almost ready. Try again in a little while.");
  const old = stored.seo?.imageKey;
  const key = type && body ? await storeImage(media, "covers", pageId, type, body) : null;
  const seo = { ...stored.seo, imageKey: key ?? undefined };
  await writeSettings(db, pageId, { ...stored, seo });
  if (old) await media.delete(old);
  await touch(db, pageId);
  return getPageById(db, pageId);
}

/** True when the passcode opens this private page. */
export async function checkPagePasscode(db: Db, pageId: string, code: string): Promise<boolean> {
  const { stored } = await readSettings(db, pageId);
  return !!stored.lock && (await hashSecret(stored.lock.salt, code)) === stored.lock.hash;
}

export async function getPageById(db: Db, pageId: string): Promise<PageView> {
  // One trip: the page, its social icons and its blocks in one batch, its settings beside it.
  const [[[page], socialRows, blockRows], { settings, domain }] = await Promise.all([
    db.batch([pageRow(db, pageId), socialRowsOf(db, pageId), blockRowsOf(db, pageId)]),
    settingsAndDomain(db, pageId),
  ]);
  if (!page) throw new ServiceError("not_found");
  return build(db, page, socialRows, blockRows, settings, domain);
}

/**
 * Saves a change to the page's own row and reads the page back in the same batch, so the save and the read are one
 * trip. The settings read runs beside it: no change here touches them.
 */
async function saveAndRead(db: Db, pageId: string, change: SQLiteUpdateSetSource<typeof pages>): Promise<PageView> {
  const [[, [page], socialRows, blockRows], { settings, domain }] = await Promise.all([
    db.batch([db.update(pages).set(change).where(eq(pages.id, pageId)), pageRow(db, pageId), socialRowsOf(db, pageId), blockRowsOf(db, pageId)]),
    settingsAndDomain(db, pageId),
  ]);
  if (!page) throw new ServiceError("not_found");
  return build(db, page, socialRows, blockRows, settings, domain);
}

type Write = BatchItem<"sqlite">;

/**
 * Runs `writes` and reads the page back after them in the same batch (the settings and domain beside it), so saving and reading
 * are one trip. Gives each write's result, and the page, built only when asked for (a write that lost its race
 * doesn't need it). A failed settings read fails only the page, so a caller can still tell the writes landed.
 */
async function writeAndRead(db: Db, pageId: string, writes: [Write, ...Write[]]): Promise<{ results: unknown[]; page: () => Promise<PageView> }> {
  const [results, settings] = await Promise.all([
    db.batch([...writes, pageRow(db, pageId), socialRowsOf(db, pageId), blockRowsOf(db, pageId)] as [Write, ...Write[]]),
    settingsAndDomain(db, pageId).then(
      ({ settings: read, domain }) => ({ read, domain }),
      (failed: unknown) => ({ failed }),
    ),
  ]);
  const [[page], socialRows, blockRows] = results.slice(writes.length) as [PageRow[], (typeof socials.$inferSelect)[], BlockRow[]];
  return {
    results: results.slice(0, writes.length),
    page: async () => {
      if ("failed" in settings) throw settings.failed;
      if (!page) throw new ServiceError("not_found");
      return build(db, page, socialRows, blockRows, settings.read, settings.domain);
    },
  };
}

/** The page's theme alone, as getPageById shows it: for changes that start from the current theme. */
export async function getTheme(db: Db, pageId: string): Promise<Theme> {
  const page = await db.query.pages.findFirst({ columns: { themeJson: true }, where: eq(pages.id, pageId) });
  if (!page) throw new ServiceError("not_found");
  return resolveTheme(JSON.parse(page.themeJson));
}

/** setTheme without reading the page back, for callers that read it once at the end. */
export async function saveTheme(db: Db, pageId: string, theme: Theme): Promise<void> {
  await db.update(pages).set({ themeJson: JSON.stringify(theme), updatedAt: Date.now() }).where(eq(pages.id, pageId));
}

/** How many blocks the editor lists (PageView.blocks), without building the page: for the limit check before a slow lookup. */
export async function editorBlockCount(db: Db, pageId: string): Promise<number> {
  const [page, rows] = await db.batch([
    db.select({ id: pages.id }).from(pages).where(eq(pages.id, pageId)).limit(1),
    db.select({ type: blocks.type, dataJson: blocks.dataJson }).from(blocks).where(eq(blocks.pageId, pageId)),
  ]);
  if (!page.length) throw new ServiceError("not_found");
  return rows.filter(editorShows).length;
}

/** The page's id and social icons (as PageView has them), without the rest: for the verified badge's choices. */
export async function getPageSocials(db: Db, pageId: string): Promise<Pick<PageView, "id" | "socials">> {
  const [page, rows] = await db.batch([db.select({ id: pages.id }).from(pages).where(eq(pages.id, pageId)).limit(1), socialRowsOf(db, pageId)]);
  if (!page.length) throw new ServiceError("not_found");
  return { id: pageId, socials: rows.map(toSocialView) };
}

export async function getPageByHandle(db: Db, handle: string): Promise<PageView | null> {
  const page = await db.query.pages.findFirst({ where: eq(pages.handle, normalizeHandle(handle)) });
  return page ? view(db, page) : null;
}

export async function isHandleAvailable(db: Db, raw: string): Promise<{ available: boolean; reason?: string }> {
  const handle = normalizeHandle(raw);
  const check = validateHandle(handle);
  if (!check.ok) return { available: false, reason: check.reason };
  const taken = await db.query.pages.findFirst({ columns: { id: true }, where: eq(pages.handle, handle) });
  return taken ? { available: false, reason: "That handle is already taken." } : { available: true };
}

/**
 * A new page from the editor or an AI app, owned by the person making it, if their account has room for another page
 * of its own (members.ts, assertAccountRoom: the free plan's pagesOwned, or Agency's client cap). Agency staff can
 * make one for an account they're staff for (`forAccount`): that account owns it, and its room is what's checked.
 */
export async function newPage(env: Env, actorId: string, rawHandle: string, opts: { forAccount?: string } = {}): Promise<PageView> {
  const check = validateHandle(normalizeHandle(rawHandle));
  if (!check.ok) throw new ServiceError("handle_invalid", check.reason);
  const db = getDb(env.DB);
  const owner = opts.forAccount && opts.forAccount !== actorId ? opts.forAccount : actorId;
  if (owner !== actorId && !(await staffAccountsOf(db, actorId)).some((a) => a.accountId === owner)) {
    throw new ServiceError("unauthorized", "You can only make pages for an account whose staff you're on.");
  }
  await assertAccountRoom(env, owner, "own");
  const page = await createPage(db, owner, rawHandle, Number.POSITIVE_INFINITY);
  if (owner !== actorId) await logActivity(db, page.id, actorId, "made this page for a client");
  return page;
}

/**
 * A new page for this person, who owns it. One account can own up to `maxOwned` pages (one until migration 0009);
 * newPage checks the account's room instead, and passes no number.
 */
export async function createPage(db: Db, userId: string, rawHandle: string, maxOwned = MAX_OWNED_PAGES): Promise<PageView> {
  const handle = normalizeHandle(rawHandle);
  const check = validateHandle(handle);
  if (!check.ok) throw new ServiceError("handle_invalid", check.reason);
  if ((await ownedPageCount(db, userId)) >= maxOwned) throw new ServiceError("limit_reached", `An account can own up to ${pagesCount(maxOwned)}.`);
  if (await db.query.pages.findFirst({ columns: { id: true }, where: eq(pages.handle, handle) })) {
    throw new ServiceError("handle_taken");
  }
  const now = Date.now();
  const id = newId();
  try {
    await db.insert(pages).values({
      id,
      userId,
      handle,
      displayName: handle,
      themeJson: JSON.stringify(THEME_PRESETS.clean),
      createdAt: now,
      updatedAt: now,
    });
  } catch (e) {
    // Before migration 0009, pages.user_id is still unique: one page per account.
    if (ownsOneOnly(e)) throw new ServiceError("not_ready", MORE_PAGES_SOON);
    // A concurrent claim can still win the unique index race.
    if (/UNIQUE/.test(`${String(e)} ${String((e as { cause?: unknown })?.cause ?? "")}`)) throw new ServiceError("handle_taken");
    throw e;
  }
  return getPageById(db, id);
}

const touch = (db: Db, pageId: string) => db.update(pages).set({ updatedAt: Date.now() }).where(eq(pages.id, pageId));


/** Refuses malicious links and adult sites (stomp.to is PG-13). */
async function vetLink(_db: Db, _pageId: string, url: string) {
  await assertLinkAllowed(url);
}

export async function updateProfile(db: Db, pageId: string, patch: ProfileUpdate): Promise<PageView> {
  await assertTextAllowed(pageId, patch.displayName, patch.bio);
  return saveAndRead(db, pageId, { ...patch, updatedAt: Date.now() });
}

/**
 * updateProfile, with the "Made with stomp.to" badge, without reading the page back: for callers that read it once
 * at the end. It always marks the page changed, like updateProfile with nothing in it.
 */
export async function saveProfile(db: Db, pageId: string, patch: ProfileUpdate & { showBadge?: boolean }): Promise<void> {
  await assertTextAllowed(pageId, patch.displayName, patch.bio);
  await db.update(pages).set({ ...patch, updatedAt: Date.now() }).where(eq(pages.id, pageId));
}

export async function setTheme(db: Db, pageId: string, theme: Theme): Promise<PageView> {
  return saveAndRead(db, pageId, { themeJson: JSON.stringify(theme), updatedAt: Date.now() });
}

/** Uploads (or with a null body removes) the banner's cover photo or the logo shown instead of the name. */
export async function setHeaderImage(db: Db, media: R2Bucket, pageId: string, field: "coverKey" | "logoKey", type: string | null, body: ArrayBuffer | null): Promise<PageView> {
  const theme = await getTheme(db, pageId);
  const old = theme.header?.[field];
  // The logo's size is kept so the page holds its space while it loads (the cover's box is already fixed).
  const stored = type && body ? await storeSizedImage(media, "covers", pageId, type, body) : null;
  const updated = await setTheme(db, pageId, withHeaderImage(theme, field, stored?.key ?? null, stored?.size));
  if (old) await media.delete(old);
  return updated;
}

/**
 * Sets the photo or video background (null removes it and its files). A video comes with its still
 * frame, which is checked like every photo; videos also go to the review queue, since their other
 * frames can't be checked here.
 */
export async function setBackdrop(
  db: Db,
  media: R2Bucket,
  pageId: string,
  upload: { image: { type: string; body: ArrayBuffer }; video?: { type: string; body: ArrayBuffer } } | null,
): Promise<PageView> {
  const theme = await getTheme(db, pageId);
  const old = theme.backdrop;
  let files: { kind: "image" | "video"; imageKey: string; videoKey?: string } | null = null;
  if (upload) {
    const imageKey = await storeImage(media, "covers", pageId, upload.image.type, upload.image.body);
    files = upload.video ? { kind: "video", imageKey, videoKey: await storeVideo(media, pageId, upload.video.type, upload.video.body) } : { kind: "image", imageKey };
    if (upload.video) await later("Flagging a video background", () => flagForReview(db, pageId, "A video background was added: its frames past the first aren't checked automatically."));
  }
  const updated = await setTheme(db, pageId, withBackdrop(theme, files));
  const stale = [old?.imageKey, old?.videoKey].filter((k): k is string => !!k);
  if (stale.length) await media.delete(stale);
  return updated;
}

export async function setShowBadge(db: Db, pageId: string, showBadge: boolean): Promise<PageView> {
  await db.update(pages).set({ showBadge, updatedAt: Date.now() }).where(eq(pages.id, pageId));
  return getPageById(db, pageId);
}

/** The page's contact card, read to take its photo off when the profile photo changes (see contactPhotoOff). */
const contactCardOf = (db: Db, pageId: string) =>
  db
    .select({ id: blocks.id, dataJson: blocks.dataJson })
    .from(blocks)
    .where(and(eq(blocks.pageId, pageId), eq(blocks.type, "contact")))
    .limit(1);

/**
 * A contact card's photo is a copy of the profile photo, so a new or removed profile photo takes it off the card; the
 * saved contact then carries the new profile photo itself (savedPhotoUrl in shared/contact.ts). Gives the statement that does it, to run with the
 * profile photo's own save, and the file to delete after it; null when the card has no photo. Only the photo comes
 * off, in SQL, and only if it's still the one read, so a logo landing on the card at the same moment stays.
 */
function contactPhotoOff(db: Db, card: { id: string; dataJson: string } | undefined) {
  const key = card ? str((JSON.parse(card.dataJson) as BlockData).photoKey) : "";
  if (!card || !key) return null;
  return {
    statement: db
      .update(blocks)
      .set({ dataJson: sql`json_remove(${blocks.dataJson}, '$.photoKey')` })
      .where(and(eq(blocks.id, card.id), sql`json_extract(${blocks.dataJson}, '$.photoKey') = ${key}`)),
    // Copies live under thumbs/; anything else isn't the card's own file.
    file: key.startsWith("thumbs/") ? key : null,
  };
}

/**
 * Sets the profile photo (null removes it), with an optional short video that plays in its place.
 * Everything else under the page's avatars (old photos, unused AI photos) and an old video is deleted, and the contact
 * card's copy of the old photo comes off. One trip reads the page and its card; one saves both.
 */
export async function setAvatar(db: Db, media: R2Bucket, pageId: string, avatarKey: string | null, videoKey: string | null = null): Promise<PageView> {
  const [[page], [card]] = await db.batch([pageRow(db, pageId), contactCardOf(db, pageId)]);
  if (!page) throw new ServiceError("not_found");
  const theme = resolveTheme(JSON.parse(page.themeJson));
  const oldVideo = theme.header?.videoKey ?? null;
  const save = db
    .update(pages)
    .set({ avatarKey, ...(oldVideo !== videoKey && { themeJson: JSON.stringify(withHeaderImage(theme, "videoKey", videoKey)) }), updatedAt: Date.now() })
    .where(eq(pages.id, pageId));
  const photoOff = contactPhotoOff(db, card);
  const [saved, listed] = await Promise.all([writeAndRead(db, pageId, photoOff ? [save, photoOff.statement] : [save]), media.list({ prefix: `avatars/${pageId}/` })]);
  const stale = listed.objects.map((o) => o.key).filter((k) => k !== avatarKey);
  if (oldVideo && oldVideo !== videoKey) stale.push(oldVideo);
  if (photoOff?.file) stale.push(photoOff.file);
  const [updated] = await Promise.all([saved.page(), stale.length ? media.delete(stale) : null]);
  return updated;
}

/** Makes one of the page's AI photos (made by makeAiPhoto) the profile photo. */
export async function useAvatarCandidate(db: Db, media: R2Bucket, pageId: string, key: string): Promise<PageView> {
  const own = key.startsWith(`avatars/${pageId}/`) && /^[\w/-]+\.(png|jpg|webp|gif)$/.test(key);
  if (!own || !(await media.head(key))) throw new ServiceError("not_found", "That photo is gone. Make a new one.");
  return setAvatar(db, media, pageId, key);
}

/**
 * A short looping video as the profile photo. Its first frame (made in the editor) is the photo, so
 * everywhere that shows a still still works; the frame is checked like any photo, and the video goes to
 * the review queue since its other frames can't be checked here.
 */
export async function setAvatarVideo(db: Db, media: R2Bucket, pageId: string, frame: { type: string; body: ArrayBuffer }, video: { type: string; body: ArrayBuffer }): Promise<PageView> {
  const videoKey = await storeVideo(media, pageId, video.type, video.body);
  let avatarKey: string;
  try {
    avatarKey = await storeImage(media, "avatars", pageId, frame.type, frame.body);
  } catch (e) {
    await media.delete(videoKey);
    throw e;
  }
  await later("Flagging a video profile photo", () => flagForReview(db, pageId, "A video profile photo was added: its frames past the first aren't checked automatically."));
  return setAvatar(db, media, pageId, avatarKey, videoKey);
}

export type Position = "top" | "bottom";

/** A row of posts' thumbnails: post link → R2 key under thumbs/. */
const postThumbs = (data: BlockData): Record<string, string> =>
  data.thumbs && typeof data.thumbs === "object" ? Object.fromEntries(Object.entries(data.thumbs as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")) : {};

/**
 * Adds a block. Pass the media bucket so a row of posts in the grid layout gets its thumbnails. Products are for the
 * owner and admins (pass `role`), and only while selling is on.
 */
export async function addBlock(db: Db, pageId: string, input: NewBlock, position: Position = "top", media?: R2Bucket, role?: Role): Promise<PageView> {
  return (await addBlockWithId(db, pageId, input, position, media, role)).page;
}

/** addBlock, also returning the new block's id (for callers that place or report exactly the blocks they added). */
export async function addBlockWithId(db: Db, pageId: string, input: NewBlock, position: Position = "top", media?: R2Bucket, role?: Role): Promise<{ page: PageView; id: string }> {
  const product = input.type === "product" ? await newProductData(db, pageId, input, role) : null;
  const [stats] = await db
    .select({ n: count(sql`case when ${countsTowardLimit} then 1 end`), lo: min(blocks.position), hi: max(blocks.position) })
    .from(blocks)
    .where(eq(blocks.pageId, pageId));
  if ((stats?.n ?? 0) >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
  if (input.startsAt && input.endsAt && input.endsAt <= input.startsAt) throw new ServiceError("invalid_input", "The end has to be after the start.");
  // The link's lookup and the AI check on its title run together.
  if (input.type === "link") await Promise.all([assertTextAllowed(pageId, input.title), vetLink(db, pageId, input.url)]);
  else if (input.type === "header") await assertTextAllowed(pageId, input.text);
  else if (input.type === "posts" || input.type === "gallery") await assertTextAllowed(pageId, input.title);
  else if (input.type === "faq") await assertTextAllowed(pageId, input.title, ...input.items.flatMap((i) => [i.q, i.a]));
  else if (input.type === "music" && input.links.length === 0) {
    // An upcoming release, typed in by the owner rather than read from a streaming service.
    await assertTextAllowed(pageId, input.title, input.artist);
    if (!isUpcoming({ releaseAt: input.releaseAt ?? null })) throw new ServiceError("invalid_input", "Pick a release date that's still ahead, or paste a link to the song or album.");
  }
  const pos = position === "top" ? (stats?.lo ?? 1) - 1 : (stats?.hi ?? -1) + 1;
  const id = newId();
  const unspot = "spotlight" in input && input.spotlight ? [clearSpotlight(db, pageId, id)] : [];
  const data =
    product ??
    (input.type === "contact"
      ? { ...(await contactData(db, pageId, input)), ...newContactLook(input), ...(input.startsAt && { startsAt: input.startsAt }), ...(input.endsAt && { endsAt: input.endsAt }) }
      : blockData(input));
  if (input.type === "posts" && media) data.thumbs = (await syncPostThumbs(media, pageId, input.urls, input.layout, {})).thumbs;
  await db.batch([
    db.insert(blocks).values({ id, pageId, type: input.type, position: pos, dataJson: JSON.stringify(data) }),
    ...unspot,
    touch(db, pageId),
  ]);
  return { page: await getPageById(db, pageId), id };
}

/** A new contact card's data: one per page, filled in from the page's name and link. */
async function contactData(db: Db, pageId: string, input: ContactInput): Promise<ContactCard> {
  const existing = await db.query.blocks.findFirst({ where: and(eq(blocks.pageId, pageId), eq(blocks.type, "contact")) });
  if (existing) throw new ServiceError("invalid_input", "Your page already has a contact card.");
  const page = await db.query.pages.findFirst({ where: eq(pages.id, pageId) });
  if (!page) throw new ServiceError("not_found", "That page doesn't exist.");
  return newContact(pageId, input, { displayName: page.displayName, pageUrl: pageUrlOf(page.handle) });
}

/**
 * What a block holds now, field by field. An edit skips the checks on a value only when the same field already holds
 * it: a value checked as words in one field (a title) is never let into a field checked as a link (the URL), and the
 * other way round.
 */
function storedFields(dataJson: string) {
  const d = JSON.parse(dataJson) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  const items = list(d.items);
  const rules = list(d.rules);
  return {
    title: str(d.title),
    text: str(d.text),
    artist: str(d.artist),
    url: str(d.url),
    questions: new Set(items.map((i) => str(i.q))),
    answers: new Set(items.map((i) => str(i.a))),
    alts: new Set(list(d.images).map((i) => str(i.alt))),
    ruleTitles: new Set(rules.map((r) => str(r.title))),
    ruleUrls: new Set(rules.map((r) => str(r.url))),
  };
}

/** A value to check: the new one, unless its field already holds it. */
const fresh = (now: string | undefined, held: Set<string | undefined> | string | undefined) =>
  now === undefined || (held instanceof Set ? held.has(now) : held === now) ? undefined : now;

/** A block the editor can change: on this page, and listed in the editor (see editorShows). */
async function ownedBlock(db: Db, pageId: string, blockId: string): Promise<BlockRow> {
  const row = await db.query.blocks.findFirst({ where: and(eq(blocks.id, blockId), eq(blocks.pageId, pageId)) });
  if (!row || !editorShows(row)) throw new ServiceError("not_found", "That block doesn't exist on your page.");
  return row;
}

/**
 * Edits a block. Pass the media bucket when a gallery's images may be removed, so their files are deleted. On a
 * product, `role` decides what may change: the owner and admins change everything, anyone else (editors, and
 * callers that don't pass a role) only the title, description, images, question and placement.
 */
export async function updateBlock(db: Db, pageId: string, blockId: string, patch: BlockPatch, media?: R2Bucket, role?: Role): Promise<PageView> {
  let row = await ownedBlock(db, pageId, blockId);
  if (row.type !== "product" && touchesProduct(patch)) throw new ServiceError("invalid_input", "Only products have prices, descriptions and selling details.");
  if (patch.rules !== undefined && row.type !== "link") throw new ServiceError("invalid_input", "Only links can be personalized.");
  // Checks that depend only on the patch run once, all together, and only on words and links the edit adds: what's
  // on the block already passed them (an FAQ, gallery or rules edit sends the whole list). A product's words are
  // checked with the rest of its listing (applyProductPatch), at most once for the same words. A contact card checks
  // its own words, name included, in one go with only what changed (applyContactPatch).
  const was = storedFields(row.dataJson);
  const links = new Set(
    [
      ...(patch.url !== undefined && row.type === "link" ? [fresh(patch.url, was.url)] : []),
      ...(patch.rules ?? []).map((r) => fresh(r.url, new Set([was.url, ...was.ruleUrls]))),
    ].filter((u): u is string => u !== undefined),
  );
  await Promise.all([
    assertTextAllowed(
      pageId,
      // A header keeps its words in `text`; other blocks in `title`, which is also where a row title goes.
      fresh(row.type === "product" || row.type === "contact" ? undefined : patch.title, row.type === "header" ? was.text : was.title),
      fresh(patch.artist, was.artist),
      fresh(patch.text, was.text),
      fresh(patch.rowTitle, was.title),
      ...(patch.faqs ?? []).flatMap((i) => [fresh(i.q, was.questions), fresh(i.a, was.answers)]),
      ...(patch.images ?? []).map((i) => fresh(i.alt, was.alts)),
      ...(patch.rules ?? []).map((r) => fresh(r.title, was.ruleTitles)),
    ),
    ...[...links].map((url) => vetLink(db, pageId, url)),
  ]);
  const checked = new Set<string>();
  for (let attempt = 1; ; attempt++) {
    const { data, removedImages } = await patchedData(db, pageId, row, patch, media, role, checked);
    const json = JSON.stringify(data);
    // A product is written only if nobody changed it since it was read (an upload or a removed file landing
    // meanwhile must not be undone); otherwise the edit is applied again, once, to what's there now.
    const [written] = await db.batch([
      db
        .update(blocks)
        .set({ dataJson: json, ...(patch.visible !== undefined && { visible: patch.visible }) })
        .where(row.type === "product" ? and(eq(blocks.id, blockId), eq(blocks.dataJson, row.dataJson)) : eq(blocks.id, blockId)),
      ...(patch.spotlight === true ? [clearSpotlight(db, pageId, blockId, json)] : []),
      touch(db, pageId),
    ]);
    if (written.meta.changes) {
      if (media) await Promise.all(removedImages.map((key) => media.delete(key)));
      return getPageById(db, pageId);
    }
    if (attempt === 2) throw new ServiceError("conflict", PRODUCT_CHANGED);
    row = await ownedBlock(db, pageId, blockId);
  }
}

/** The block's data with the patch applied (nothing is written), and the images it no longer uses. */
async function patchedData(
  db: Db,
  pageId: string,
  row: BlockRow,
  patch: BlockPatch,
  media: R2Bucket | undefined,
  role: Role | undefined,
  checked: Set<string>,
): Promise<{ data: BlockData; removedImages: string[] }> {
  const data = JSON.parse(row.dataJson) as BlockData;
  let removedImages: string[] = [];
  if (row.type === "product") await applyProductPatch(db, pageId, row.id, data, patch, role, checked);
  if (row.type === "product") {
    // Its own fields (the title too) were applied above; its images are handled with a gallery's below.
    if (patch.url !== undefined || patch.text !== undefined) throw new ServiceError("invalid_input", "Products don't have a link or text to change.");
  } else if (row.type === "link") {
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.url !== undefined) data.url = patch.url;
    if (patch.rules !== undefined) {
      if (patch.rules.length) data.rules = patch.rules.map((r) => ({ when: r.when, is: r.is, url: r.url, ...(r.title && { title: r.title }) }));
      else delete data.rules;
    }
  } else if (row.type === "header") {
    if (patch.text !== undefined) data.text = patch.text;
    else if (patch.title !== undefined) data.text = patch.title;
  } else if (row.type === "music") {
    if (patch.url !== undefined) throw new ServiceError("invalid_input", "To change the song, add a new music button and remove this one.");
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.artist !== undefined) data.artist = patch.artist;
    if (patch.releaseAt !== undefined) {
      if (patch.releaseAt === null) delete data.releaseAt;
      else data.releaseAt = patch.releaseAt;
      // A new date starts the release-day work (matching, reminder emails) again.
      delete data.releaseDone;
      delete data.matchTries;
    }
    if (patch.links !== undefined) data.links = sortMusicLinks(patch.links);
    // Only the changes that could leave a released button with nowhere to listen are refused; hiding or
    // renaming one that's out but not found on any service yet still works.
    const upcoming = isUpcoming({ releaseAt: str(data.releaseAt) || null });
    if ((patch.links !== undefined || patch.releaseAt !== undefined) && !upcoming && !(Array.isArray(data.links) && data.links.length)) {
      throw new ServiceError("invalid_input", "A music button needs at least one streaming link once it's out. Add a link, or keep a release date ahead.");
    }
  } else if (row.type === "posts") {
    if (patch.urls !== undefined) data.urls = patch.urls;
    if (patch.postsLayout !== undefined) data.layout = patch.postsLayout;
    if (media && (patch.urls !== undefined || patch.postsLayout !== undefined)) {
      const synced = await syncPostThumbs(media, pageId, data.urls as string[], str(data.layout), postThumbs(data));
      data.thumbs = synced.thumbs;
      removedImages = synced.removed;
    }
    if (patch.rowTitle !== undefined) data.title = patch.rowTitle;
    else if (patch.title !== undefined) data.title = patch.title;
  } else if (row.type === "book") {
    if (patch.url !== undefined) throw new ServiceError("invalid_input", "To change the book, add a new book button and remove this one.");
    if (patch.title !== undefined) data.title = patch.title;
  } else if (row.type === "feed") {
    if (patch.rowTitle !== undefined) data.title = patch.rowTitle;
    else if (patch.title !== undefined) data.title = patch.title;
    if (patch.hideShorts !== undefined) {
      const feed = data as Partial<FeedData>;
      if (feed.kind !== "youtube" || channelIdOf(String(feed.feedUrl ?? "")) === null) throw new ServiceError("invalid_input", "Only a YouTube channel's videos can leave out Shorts.");
      if (patch.hideShorts) data.hideShorts = true;
      else delete data.hideShorts;
    }
    if (patch.feedCount !== undefined) {
      const kind = (data as Partial<FeedData>).kind === "youtube" ? "youtube" : "rss";
      if (!(FEED_COUNTS[kind] as readonly number[]).includes(patch.feedCount)) throw new ServiceError("invalid_input", kind === "youtube" ? "Show 1 or 3 videos." : "Show 3 or 5 posts.");
      data.count = patch.feedCount;
    }
    if (patch.feedCount !== undefined || patch.hideShorts !== undefined) {
      // Read it again so the change shows now, not at the next hourly refresh.
      if (media) {
        // Turning Shorts on or off is checked now, so a channel with only Shorts says so instead of saving.
        const fresh = await refreshFeed(media, pageId, data as FeedData, { strict: patch.hideShorts !== undefined });
        Object.assign(data, fresh.data);
        removedImages = fresh.removed;
      }
    }
  } else if (row.type === "contact") {
    await applyContactPatch(pageId, data, patch);
  } else if (row.type === "shop") {
    if (patch.rowTitle !== undefined) data.title = patch.rowTitle;
    else if (patch.title !== undefined) data.title = patch.title;
    if (patch.postsLayout !== undefined) {
      if (patch.postsLayout === "single") throw new ServiceError("invalid_input", "Shop products show as a grid or a carousel.");
      data.layout = patch.postsLayout;
    }
    if (patch.shopPicks !== undefined) {
      if (!media) throw new ServiceError("invalid_input", "Change the products from the editor.");
      const fresh = await repickShop(media, pageId, data as ShopData, patch.shopPicks, db);
      Object.assign(data, fresh.data);
      removedImages = fresh.removed;
    }
  } else if (row.type === "faq" || row.type === "gallery") {
    if (patch.rowTitle !== undefined) data.title = patch.rowTitle;
    else if (patch.title !== undefined) data.title = patch.title;
    if (patch.faqs !== undefined && row.type === "faq") data.items = patch.faqs;
  } else if (patch.url !== undefined) {
    if (!toEmbed(patch.url)) throw new ServiceError("invalid_input", `Paste a ${EMBED_SOURCES} link.`);
    data.url = patch.url;
  }
  // Galleries and products: the images to keep, in order, with alt text. Leaving one out deletes it.
  if (patch.images !== undefined && (row.type === "gallery" || row.type === "product")) {
    const current = galleryImages(data);
    const byId = new Map(current.map((i) => [imageId(i.key), i]));
    if (patch.images.some((i) => !byId.has(i.id)) || new Set(patch.images.map((i) => i.id)).size !== patch.images.length) {
      throw new ServiceError("invalid_input", row.type === "product" ? "That image isn't on this product." : "That image isn't in this gallery.");
    }
    data.images = patch.images.map((i) => ({ ...byId.get(i.id)!, alt: i.alt }));
    const kept = new Set(patch.images.map((i) => i.id));
    removedImages = current.filter((i) => !kept.has(imageId(i.key))).map((i) => i.key);
  }
  if (patch.links !== undefined && row.type !== "music") throw new ServiceError("invalid_input", "Only music buttons have streaming links.");
  if (touchesContact(patch) && row.type !== "contact") throw new ServiceError("invalid_input", "Only contact cards have phone numbers and contact details.");
  if (patch.urls !== undefined && row.type !== "posts") throw new ServiceError("invalid_input", "Only rows of posts take a list of post links.");
  if (patch.postsLayout !== undefined && row.type !== "posts" && row.type !== "shop") throw new ServiceError("invalid_input", "Only rows of posts and shop products have a layout.");
  if (patch.shopPicks !== undefined && row.type !== "shop") throw new ServiceError("invalid_input", "Only shop blocks have products to pick.");
  if (patch.feedCount !== undefined && row.type !== "feed") throw new ServiceError("invalid_input", "Only feeds have a number of items.");
  if (patch.hideShorts !== undefined && row.type !== "feed") throw new ServiceError("invalid_input", "Only a YouTube channel's videos can leave out Shorts.");
  if (patch.faqs !== undefined && row.type !== "faq") throw new ServiceError("invalid_input", "Only FAQs have questions and answers.");
  if (patch.images !== undefined && row.type !== "gallery" && row.type !== "product") throw new ServiceError("invalid_input", "Only galleries and products have a list of images.");

  for (const key of ["startsAt", "endsAt"] as const) {
    if (patch[key] === null) delete data[key];
    else if (patch[key] !== undefined) data[key] = patch[key];
  }
  if (typeof data.startsAt === "string" && typeof data.endsAt === "string" && data.endsAt <= data.startsAt) {
    throw new ServiceError("invalid_input", "The end has to be after the start.");
  }
  // A contact card's look was applied with its other fields (applyContactPatch).
  if (patch.layout !== undefined && row.type !== "contact") {
    if (row.type !== "link") throw new ServiceError("invalid_input", "Only links can be shown as a card.");
    const card = patch.layout === "card" || patch.layout === "swipe";
    if (card && !str(data.imageKey)) throw new ServiceError("invalid_input", "Add an image to the link first; the card shows it.");
    if (card) data.layout = patch.layout;
    else delete data.layout;
  }
  for (const store of ["appStore", "googlePlay"] as const) {
    if (patch[store] === undefined) continue;
    if (row.type !== "app") throw new ServiceError("invalid_input", "Only App buttons have store links.");
    const found = patch[store] ? detectAppStore(patch[store]) : null;
    if (found && found.store !== store) throw new ServiceError("invalid_input", `That's a ${APP_STORE_NAMES[found.store]} link.`);
    if (found) data[store] = appStoreUrl(found.store, found.id);
    else delete data[store];
  }
  if (row.type === "app" && !str(data.appStore) && !str(data.googlePlay)) throw new ServiceError("invalid_input", "Keep at least one store link.");
  if (patch.lockCode !== undefined) {
    if (row.type !== "link") throw new ServiceError("invalid_input", "Only links can be locked with a code.");
    if (patch.lockCode === null) {
      delete data.lockSalt;
      delete data.lockHash;
    } else {
      const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
      data.lockSalt = salt;
      data.lockHash = await hashCode(salt, patch.lockCode);
    }
  }
  if (patch.animation !== undefined) {
    if (!ANIMATION_TYPES.has(row.type)) throw new ServiceError("invalid_input", "Only links, music and book buttons can have an animation.");
    if (patch.animation === null) delete data.animation;
    else data.animation = patch.animation;
  }
  if (patch.spotlight === true) {
    if (!SPOTLIGHT_TYPES.has(row.type)) throw new ServiceError("invalid_input", "Only links, music and book buttons and products can be in the spotlight.");
    data.spotlight = true;
  } else if (patch.spotlight === false) delete data.spotlight;
  return { data, removedImages };
}

/**
 * Deletes a block. Pass the media bucket to also delete a music button's cover or a link's image. Products are for
 * the owner and admins (pass `role`, and the FILES bucket for their files). Buyers keep what they paid for: a product
 * that was ever ordered (as itself or as an order bump), or whose files an order holds, is retired instead (hidden
 * everywhere, its files and images kept).
 */
export async function removeBlock(db: Db, pageId: string, blockId: string, media?: R2Bucket, opts: { role?: Role; files?: R2Bucket } = {}): Promise<PageView> {
  return (await removeBlockSaying(db, pageId, blockId, media, opts)).page;
}

/** What removing a block did: deleted it, or (a product) kept it hidden for its buyers or for an unpaid checkout. */
export type Removal = { deleted: true } | { deleted: false; keptFor: KeptFor };

/** What removing a product would do now, for the editor's confirm: kept for its buyers, for an unpaid checkout, or deleted (null). */
export async function productRemoval(db: Db, pageId: string, blockId: string, role: Role | undefined): Promise<{ keptFor: KeptFor | null }> {
  if (!role || !canAdmin(role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can remove products.");
  const row = await ownedBlock(db, pageId, blockId);
  if (row.type !== "product") throw new ServiceError("invalid_input", "Only products are kept for their buyers.");
  return { keptFor: await keptFor(db, row.id, allFiles(JSON.parse(row.dataJson) as BlockData)) };
}

/** removeBlock, also saying what it did (for callers that tell the person, like the AI tools). */
export async function removeBlockSaying(db: Db, pageId: string, blockId: string, media?: R2Bucket, opts: { role?: Role; files?: R2Bucket } = {}): Promise<{ page: PageView; removal: Removal }> {
  const row = await ownedBlock(db, pageId, blockId);
  if (row.type === "product") return removeProduct(db, pageId, row, media, opts);
  const data = JSON.parse(row.dataJson) as BlockData;
  await db.batch([db.delete(blocks).where(eq(blocks.id, blockId)), touch(db, pageId)]);
  const coverKey = str(data.coverKey) || str(data.iconKey);
  if (media && coverKey.startsWith("covers/")) await media.delete(coverKey);
  if (media && str(data.imageKey).startsWith("thumbs/")) await media.delete(str(data.imageKey));
  if (media && str(data.photoKey).startsWith("thumbs/")) await media.delete(str(data.photoKey));
  if (media && str(data.logoKey).startsWith("thumbs/")) await media.delete(str(data.logoKey));
  if (media) await Promise.all([...galleryImages(data).map((i) => i.key), ...Object.values(postThumbs(data)), ...(row.type === "feed" ? feedImageKeys(data as Partial<FeedData>) : []), ...(row.type === "shop" ? shopImageKeys(data as Partial<ShopData>) : [])].map((k) => media.delete(k)));
  return { page: await getPageById(db, pageId), removal: { deleted: true } };
}

/**
 * Retires or deletes a product (see removeBlock). Like every product write, it only lands if nobody changed the
 * product since it was read (so a file that just arrived is retired or deleted with the rest); otherwise once more.
 */
async function removeProduct(db: Db, pageId: string, row: BlockRow, media: R2Bucket | undefined, opts: { role?: Role; files?: R2Bucket }): Promise<{ page: PageView; removal: Removal }> {
  if (!opts.role || !canAdmin(opts.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can remove products.");
  if (!opts.files) throw new Error("removeBlock needs the FILES bucket to remove a product.");
  for (let attempt = 1; ; attempt++) {
    const data = JSON.parse(row.dataJson) as BlockData;
    const unchanged = and(eq(blocks.id, row.id), eq(blocks.dataJson, row.dataJson));
    const kept = await keptFor(db, row.id, allFiles(data));
    if (kept) {
      data.retired = true;
      delete data.spotlight;
      const [written] = await db.batch([db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(unchanged), touch(db, pageId)]);
      if (written.meta.changes) return { page: await getPageById(db, pageId), removal: { deleted: false, keptFor: kept } };
    } else {
      // Only while still nobody ordered it: a buyer's checkout landing since keptFor looked keeps it (retired) instead.
      // (checkout.ts likewise opens no order for a product that's gone.) Before migration 0008 there are no orders.
      const guarded = and(unchanged, sql`NOT EXISTS (SELECT 1 FROM orders WHERE block_id = ${row.id} OR bump_block_id = ${row.id})`);
      const [deleted] =
        (await storeRead(() => db.batch([db.delete(blocks).where(guarded), touch(db, pageId)]), null)) ?? (await db.batch([db.delete(blocks).where(unchanged), touch(db, pageId)]));
      if (deleted.meta.changes) {
        await deleteUnheldFiles(db, opts.files, allFiles(data));
        if (media) await Promise.all(galleryImages(data).map((i) => media.delete(i.key)));
        return { page: await getPageById(db, pageId), removal: { deleted: true } };
      }
    }
    if (attempt === 2) throw new ServiceError("conflict", PRODUCT_CHANGED);
    row = await ownedBlock(db, pageId, row.id);
  }
}

/**
 * Which of a block's images: its picture (a link's image, a music button's cover, a contact card's photo), or a
 * contact card's company logo.
 */
export type ImageSlot = "image" | "logo";
const ONLY_CONTACT_LOGOS = "Only contact cards have a logo.";

/**
 * Puts an image on a link (shown beside its title, or on top as a card) and deletes the image it replaces. A contact
 * card takes a JPEG photo, or (slot "logo") a logo of any photo type, checked like every upload.
 */
export async function setBlockImage(db: Db, media: R2Bucket, pageId: string, blockId: string, contentType: string, body: ArrayBuffer, slot: ImageSlot = "image"): Promise<PageView> {
  const row = await ownedBlock(db, pageId, blockId);
  if (slot === "logo") {
    if (row.type !== "contact") throw new ServiceError("invalid_input", ONLY_CONTACT_LOGOS);
    return swapContactImage(db, media, pageId, blockId, "logoKey", await storeImage(media, "thumbs", pageId, contentType, body));
  }
  if (row.type === "contact") {
    if (contentType.split(";")[0]!.trim().toLowerCase() !== "image/jpeg") throw new ServiceError("invalid_input", "The contact photo has to be a JPEG.");
    return swapContactImage(db, media, pageId, blockId, "photoKey", await storeImage(media, "thumbs", pageId, contentType, body));
  }
  if (row.type === "music") {
    // A music button's cover art (upcoming releases start without one).
    const key = await storeImage(media, "covers", pageId, contentType, body);
    const data = JSON.parse(row.dataJson) as BlockData;
    const old = str(data.coverKey);
    data.coverKey = key;
    await db.batch([db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(eq(blocks.id, row.id)), touch(db, pageId)]);
    if (old.startsWith("covers/")) await media.delete(old);
    return getPageById(db, pageId);
  }
  if (row.type !== "link") throw new ServiceError("invalid_input", "Only links and music buttons can have an image.");
  const key = await storeImage(media, "thumbs", pageId, contentType, body);
  return swapBlockImage(db, media, pageId, row, key);
}

/** Takes a link's image off (a card goes back to a normal button), or a contact card's photo or logo, and deletes the file. */
export async function removeBlockImage(db: Db, media: R2Bucket, pageId: string, blockId: string, slot: ImageSlot = "image"): Promise<PageView> {
  const row = await ownedBlock(db, pageId, blockId);
  if (slot === "logo") {
    if (row.type !== "contact") throw new ServiceError("invalid_input", ONLY_CONTACT_LOGOS);
    return swapContactImage(db, media, pageId, blockId, "logoKey", null);
  }
  if (row.type === "product") throw new ServiceError("invalid_input", "A product's photos are its images: leave one out of them to remove it.");
  return row.type === "contact" ? swapContactImage(db, media, pageId, blockId, "photoKey", null) : swapBlockImage(db, media, pageId, row, null);
}

/**
 * Sets or clears a contact card's photo or logo and deletes the one it replaces. The card is read again just before
 * writing, and written only if nothing changed since, so a photo and a logo sent together (the business card starter
 * sends both) both land: once more if something did, then give up (the new file is deleted).
 */
async function swapContactImage(db: Db, media: R2Bucket, pageId: string, blockId: string, field: "photoKey" | "logoKey", key: string | null): Promise<PageView> {
  for (let attempt = 1; ; attempt++) {
    const row = await ownedBlock(db, pageId, blockId).catch(async (e: unknown) => {
      if (key) await media.delete(key);
      throw e;
    });
    const data = JSON.parse(row.dataJson) as BlockData;
    const old = str(data[field]);
    if (key) data[field] = key;
    else delete data[field];
    // The owner putting a photo on or taking it off: off stays off, even when the profile photo changes.
    if (field === "photoKey" && key) delete data.photoOff;
    else if (field === "photoKey") data.photoOff = true;
    const [written] = await db.batch([
      db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(and(eq(blocks.id, row.id), eq(blocks.dataJson, row.dataJson))),
      touch(db, pageId),
    ]);
    if (written.meta.changes) {
      if (old.startsWith("thumbs/") && old !== key) await media.delete(old);
      return getPageById(db, pageId);
    }
    if (attempt === 2) {
      if (key) await media.delete(key);
      throw new ServiceError("conflict", "This contact card just changed. Try again.");
    }
  }
}

/** An image to add to a gallery (or a product's images): the upload, and its alt text. */
export type GalleryUpload = { contentType: string; body: ArrayBuffer; alt?: string };

/** Uploads an image to the end of a gallery, or of a product's images. */
export async function addGalleryImage(db: Db, media: R2Bucket, pageId: string, blockId: string, contentType: string, body: ArrayBuffer, alt = ""): Promise<PageView> {
  return addGalleryImages(db, media, pageId, blockId, [{ contentType, body, alt }]);
}

/**
 * Uploads images to the end of a gallery, or of a product's images, in the order given. Their checks run side by side
 * and the ones that pass go in with one write. It ends as adding them one at a time would: at the first image that
 * can't go in, the ones before it are added and its error is thrown.
 */
export async function addGalleryImages(db: Db, media: R2Bucket, pageId: string, blockId: string, uploads: GalleryUpload[]): Promise<PageView> {
  const row = await ownedBlock(db, pageId, blockId);
  if (row.type !== "gallery" && row.type !== "product") throw new ServiceError("invalid_input", "Only galleries and products take gallery images.");
  const product = row.type === "product";
  const most = product ? LIMITS.productImages : LIMITS.galleryImages;
  const full = () => new ServiceError("limit_reached", product ? `A product has up to ${most} images.` : `A gallery holds up to ${most} images.`);
  const data = JSON.parse(row.dataJson) as BlockData;
  const room = most - galleryImages(data).length;
  // Each image gets the checks it would get on its own, in the same order.
  const checked = await Promise.allSettled(
    uploads.map(async (u, i) => {
      await assertTextAllowed(pageId, u.alt);
      if (product && isTakenDown(data)) throw new ServiceError("invalid_input", TAKEN_DOWN_LOCKED);
      if (i >= room) throw full();
      const { key, size } = await storeSizedImage(media, "gallery", pageId, u.contentType, u.body);
      return { key, alt: (u.alt ?? "").trim().slice(0, LIMITS.altText), ...withSize(size) };
    }),
  );
  const failedAt = checked.findIndex((r) => r.status === "rejected");
  const passed = checked.slice(0, failedAt < 0 ? checked.length : failedAt).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  // Images after the first one that failed aren't added, so their files go.
  const unused = checked.slice(passed.length).flatMap((r) => (r.status === "fulfilled" ? [r.value.key] : []));
  let error: unknown = failedAt < 0 ? null : (checked[failedAt] as PromiseRejectedResult).reason;
  let saved: (() => Promise<PageView>) | undefined;
  if (passed.length) {
    try {
      // Read again just before writing, and write only if nothing changed since, so two uploads at once (or an
      // upload and an edit) both land: once more if something did, then give up.
      for (let attempt = 1; ; attempt++) {
        const current = await ownedBlock(db, pageId, blockId);
        const fresh = JSON.parse(current.dataJson) as BlockData;
        if (product && isTakenDown(fresh)) throw new ServiceError("invalid_input", TAKEN_DOWN_LOCKED);
        const have = galleryImages(fresh);
        // The images that still fit go in; the first that doesn't is refused, as on its own.
        const fits = passed.slice(0, Math.max(0, most - have.length));
        if (!fits.length) throw full();
        fresh.images = [...have, ...fits];
        const write = await writeAndRead(db, pageId, [
          db.update(blocks).set({ dataJson: JSON.stringify(fresh) }).where(and(eq(blocks.id, blockId), eq(blocks.dataJson, current.dataJson))),
          touch(db, pageId),
        ]);
        if ((write.results[0] as D1Result).meta.changes) {
          if (fits.length < passed.length) {
            unused.push(...passed.slice(fits.length).map((p) => p.key));
            error = full();
          }
          saved = write.page;
          break;
        }
        if (attempt === 2) throw new ServiceError("conflict", product ? PRODUCT_CHANGED : "This gallery just changed. Try again.");
      }
    } catch (e) {
      // Nothing was added, so every stored file goes.
      await media.delete([...passed.map((p) => p.key), ...unused]);
      throw e;
    }
  }
  const [updated] = await Promise.all([!error && saved ? saved() : null, unused.length ? media.delete(unused) : null]);
  if (error) throw error;
  return updated ?? getPageById(db, pageId);
}

async function swapBlockImage(db: Db, media: R2Bucket, pageId: string, row: BlockRow, key: string | null): Promise<PageView> {
  const data = JSON.parse(row.dataJson) as BlockData;
  const old = str(data.imageKey);
  if (key) data.imageKey = key;
  else {
    delete data.imageKey;
    delete data.layout;
  }
  await db.batch([db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(eq(blocks.id, row.id)), touch(db, pageId)]);
  if (old.startsWith("thumbs/") && old !== key) await media.delete(old);
  return getPageById(db, pageId);
}

function assertPermutation(current: string[], ids: string[]) {
  const set = new Set(ids);
  if (ids.length !== current.length || set.size !== ids.length || !current.every((id) => set.has(id))) {
    throw new ServiceError("invalid_order");
  }
}

/** Puts the editor's blocks in this order. Blocks the editor doesn't list (see editorShows) go after them. */
export async function reorderBlocks(db: Db, pageId: string, ids: string[]): Promise<PageView> {
  const rows = await db.select({ id: blocks.id, type: blocks.type, dataJson: blocks.dataJson }).from(blocks).where(eq(blocks.pageId, pageId)).orderBy(asc(blocks.position));
  assertPermutation(
    rows.filter(editorShows).map((r) => r.id),
    ids,
  );
  const order = [...ids, ...rows.filter((r) => !editorShows(r)).map((r) => r.id)];
  if (order.length > 0) {
    const [first, ...rest] = order.map((id, i) => db.update(blocks).set({ position: i }).where(eq(blocks.id, id)));
    await db.batch([first!, ...rest, touch(db, pageId)]);
  }
  return getPageById(db, pageId);
}

/** Adds a social link; a second link for the same platform (except websites) replaces the first. */
export async function addSocial(db: Db, pageId: string, url: string): Promise<PageView> {
  await vetLink(db, pageId, url);
  const platform = detectPlatform(url).id;
  const existing = await db.select().from(socials).where(eq(socials.pageId, pageId));
  const same = platform === "website" ? undefined : existing.find((s) => s.platform === platform);
  if (same) {
    await db.batch([db.update(socials).set({ url }).where(eq(socials.id, same.id)), touch(db, pageId)]);
  } else {
    if (existing.length >= LIMITS.socials) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.socials} social links.`);
    const pos = Math.max(-1, ...existing.map((s) => s.position)) + 1;
    await db.batch([db.insert(socials).values({ id: newId(), pageId, platform, url, position: pos }), touch(db, pageId)]);
  }
  return getPageById(db, pageId);
}

export async function removeSocial(db: Db, pageId: string, socialId: string): Promise<PageView> {
  const row = await db.query.socials.findFirst({ where: and(eq(socials.id, socialId), eq(socials.pageId, pageId)) });
  if (!row) throw new ServiceError("not_found", "That social link doesn't exist on your page.");
  await db.batch([db.delete(socials).where(eq(socials.id, socialId)), touch(db, pageId)]);
  return getPageById(db, pageId);
}

export async function reorderSocials(db: Db, pageId: string, ids: string[]): Promise<PageView> {
  const rows = await db.select({ id: socials.id }).from(socials).where(eq(socials.pageId, pageId));
  assertPermutation(
    rows.map((r) => r.id),
    ids,
  );
  if (ids.length > 0) {
    const [first, ...rest] = ids.map((id, i) => db.update(socials).set({ position: i }).where(eq(socials.id, id)));
    await db.batch([first!, ...rest, touch(db, pageId)]);
  }
  return getPageById(db, pageId);
}

/** What an import changes on the page itself, saved with its blocks and socials in the same write. */
export type ImportedProfile = { displayName?: string; bio?: string; theme?: Theme; avatarKey?: string };

/**
 * Adds many blocks (in order, at the bottom) and socials at once, used by importers.
 * With replace=true the page's existing blocks and socials are removed first, except products (they have files,
 * and maybe buyers). Limits still apply; extra items are dropped. Returns how many of each were added.
 * `profile` (name, bio, theme, profile photo) is saved in the same write; a new profile photo takes the contact card's
 * copy of the old one off, as setAvatar does, and `unused` lists the files the caller should delete.
 */
export async function appendContent(
  db: Db,
  pageId: string,
  input: { blocks: NewBlock[]; socials: string[] },
  replace: boolean,
  profile: ImportedProfile = {},
): Promise<{ page: PageView; added: { blocks: number; socials: number }; skipped: number; overLimit: number; unused: string[] }> {
  // Community Guidelines first: drop items with slurs, malicious links or adult links (stomp.to is PG-13).
  const linkOf = (b: NewBlock) => (b.type === "link" ? b.url : null);
  const verdicts = await Promise.all([...input.blocks.map((b) => linkOf(b)), ...input.socials].map((u) => (u ? checkLink(u) : Promise.resolve("ok" as const))));
  const blockVerdicts = verdicts.slice(0, input.blocks.length);
  const socialVerdicts = verdicts.slice(input.blocks.length);
  const textOf = (b: NewBlock) =>
    b.type === "link" || b.type === "music" || b.type === "posts" || b.type === "gallery"
      ? b.title
      : b.type === "header"
        ? b.text
        : b.type === "faq"
          ? [b.title, ...b.items.flatMap((i) => [i.q, i.a])].join(" ")
          : "";
  const keptBlocks = input.blocks.filter((b, i) => blockVerdicts[i] === "ok" && !blockedTextReason(textOf(b)));
  const keptSocials = input.socials.filter((_, i) => socialVerdicts[i] === "ok");
  const skipped = input.blocks.length - keptBlocks.length + input.socials.length - keptSocials.length;
  input = { blocks: keptBlocks, socials: keptSocials };

  // With replace, the deletes run in the same atomic batch as the inserts, so a failure never leaves an empty page.
  // One trip reads what's there: the blocks' count, the socials and the contact card.
  const [[blockStats], socialRows, [card]] = await db.batch([
    db
      .select({ n: count(sql`case when ${countsTowardLimit} then 1 end`), hi: max(blocks.position) })
      .from(blocks)
      .where(replace ? and(eq(blocks.pageId, pageId), eq(blocks.type, "product")) : eq(blocks.pageId, pageId)),
    db.select().from(socials).where(eq(socials.pageId, pageId)),
    contactCardOf(db, pageId),
  ]);
  const room = LIMITS.blocks - (blockStats?.n ?? 0);
  const newBlocks = input.blocks.slice(0, Math.max(0, room));
  const start = (blockStats?.hi ?? -1) + 1;
  const rows = newBlocks.map((b, i) => ({ id: newId(), pageId, type: b.type, position: start + i, dataJson: JSON.stringify(blockData(b)) }));

  const existingSocials = replace ? [] : socialRows;
  const socialOps: { update?: { id: string; url: string }; insert?: typeof socials.$inferInsert }[] = [];
  let socialCount = existingSocials.length;
  let pos = Math.max(-1, ...existingSocials.map((s) => s.position)) + 1;
  const seen = new Map(existingSocials.filter((s) => s.platform !== "website").map((s) => [s.platform, s.id]));
  for (const url of input.socials) {
    const platform = detectPlatform(url).id;
    const sameId = platform === "website" ? undefined : seen.get(platform);
    if (sameId) {
      socialOps.push({ update: { id: sameId, url } });
    } else if (socialCount < LIMITS.socials) {
      const id = newId();
      socialOps.push({ insert: { id, pageId, platform, url, position: pos++ } });
      if (platform !== "website") seen.set(platform, id);
      socialCount++;
    }
  }

  // D1 caps bound parameters at 100 per statement: 16 block rows × 6 columns stays under it.
  const statements = [];
  if (replace) statements.push(db.delete(blocks).where(and(eq(blocks.pageId, pageId), ne(blocks.type, "product"))), db.delete(socials).where(eq(socials.pageId, pageId)));
  for (let i = 0; i < rows.length; i += 16) statements.push(db.insert(blocks).values(rows.slice(i, i + 16)));
  for (const op of socialOps) {
    if (op.update) statements.push(db.update(socials).set({ url: op.update.url }).where(eq(socials.id, op.update.id)));
    if (op.insert) statements.push(db.insert(socials).values(op.insert));
  }
  // With replace the contact card is gone, photo and all.
  const photoOff = profile.avatarKey && !replace ? contactPhotoOff(db, card) : null;
  if (photoOff) statements.push(photoOff.statement);
  const { theme, ...fields } = profile;
  const saved = await writeAndRead(db, pageId, [db.update(pages).set({ ...fields, ...(theme && { themeJson: JSON.stringify(theme) }), updatedAt: Date.now() }).where(eq(pages.id, pageId)), ...statements]);
  // overLimit: blocks that passed the checks but didn't fit under the page's block limit.
  return {
    page: await saved.page(),
    added: { blocks: rows.length, socials: socialOps.length },
    skipped,
    overLimit: input.blocks.length - newBlocks.length,
    unused: photoOff?.file ? [photoOff.file] : [],
  };
}

/**
 * A block a bulk add can put on the page. Products, rows of posts and music buttons need more than these checks, so
 * they go through addBlock.
 */
export type BulkBlock = Exclude<NewBlock, { type: "product" | "posts" | "music" }>;

/** What a bulk add says about each thing it was given: added, or the reason addBlock or addSocial gives for leaving it out. */
export type BulkOutcome = { ok: true } | { ok: false; error: ServiceError };

export type BulkAdd = {
  /** One per block given, in order. */
  blocks: BulkOutcome[];
  /** One per social link given, in order. */
  socials: BulkOutcome[];
  /** Writes everything that passed in one batch, then reads the page once. */
  write(): Promise<PageView>;
  /**
   * Writes the blocks one at a time, in order, calling `onAdded` with each one's place in the blocks given, then the
   * rest. For callers that say exactly what went on the page when something breaks partway (the church starter).
   */
  writeOneAtATime(onAdded: (index: number) => void): Promise<PageView>;
};

/** The words addBlock checks on each kind of block. A contact card checks its own (newContact), with its website. */
function wordsOf(b: BulkBlock): (string | undefined)[] {
  if (b.type === "link") return [b.title];
  if (b.type === "header") return [b.text];
  if (b.type === "gallery") return [b.title];
  if (b.type === "faq") return [b.title, ...b.items.flatMap((i) => [i.q, i.a])];
  return [];
}

const blocksFull = () => new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);

/**
 * Adds many blocks and social links at once (an AI draft, the starters) with the checks, limits and reasons addBlock
 * and addSocial give one at a time: something that fails is left out with its reason, and the rest still go on. It's
 * quicker: one read first, the words of everything in one AI check (one of the day's checks, not one each), the links
 * looked up side by side, and one read of the page at the end. Nothing is written until `write` or `writeOneAtATime`,
 * so the caller can look at the outcomes first.
 *
 * Blocks go below the ones already there (`bottom`) or above them (`top`), in the order given. `profile` and `theme`
 * change the page in the same write. The profile's words are checked with the rest; if they're refused, this throws
 * and nothing is added, as updateProfile refuses them.
 */
export async function prepareBulk(
  db: Db,
  pageId: string,
  input: { blocks?: BulkBlock[]; socials?: string[]; position?: Position; profile?: ProfileUpdate; theme?: Theme },
): Promise<BulkAdd> {
  const given = input.blocks ?? [];
  const urls = input.socials ?? [];
  // One read for what the checks need: room for blocks, a contact card already there, the page's name and link, its social links.
  const [[stats], [hadCard], [page], existingSocials] = await db.batch([
    db
      .select({ n: count(sql`case when ${countsTowardLimit} then 1 end`), lo: min(blocks.position), hi: max(blocks.position) })
      .from(blocks)
      .where(eq(blocks.pageId, pageId)),
    db.select({ id: blocks.id }).from(blocks).where(and(eq(blocks.pageId, pageId), eq(blocks.type, "contact"))).limit(1),
    db.select({ displayName: pages.displayName, handle: pages.handle }).from(pages).where(eq(pages.id, pageId)),
    db.select().from(socials).where(eq(socials.pageId, pageId)),
  ]);
  if (!page) throw new ServiceError("not_found");

  // Blocks never checked had no room left.
  const outcomes: BulkOutcome[] = given.map(() => ({ ok: false, error: blocksFull() }));
  const cards = new Map<number, ContactCard>();
  let room = LIMITS.blocks - (stats?.n ?? 0);
  let hasCard = !!hadCard;
  // The page's name when it's the name of a contact card added here: the card checks its own name, so the name waits
  // for that answer instead of being checked twice.
  const cardNames = new Set(given.flatMap((b) => (b.type === "contact" && b.name?.trim() ? [b.name.trim()] : [])));
  const profileWords = [input.profile?.displayName, input.profile?.bio].filter((w): w is string => !!w);
  const waiting = profileWords.filter((w) => cardNames.has(w));
  let socialErrors: (ServiceError | null)[] = [];
  let next = 0;
  for (let round = 0; round === 0 || (next < given.length && room > 0); round++) {
    // Only as many blocks as there's room for. One that's refused leaves room for the next, checked in another round.
    const batch: number[] = [];
    for (; next < given.length && batch.length < room; next++) batch.push(next);
    const first = round === 0;
    const [words, links, newCards] = await Promise.all([
      checkWordsTogether(pageId, [first ? profileWords.filter((w) => !waiting.includes(w)) : [], ...batch.map((i) => wordsOf(given[i]!))]),
      Promise.all(
        [...(first ? urls : []), ...batch.map((i) => given[i]!).map((b) => (b.type === "link" ? b.url : null))].map((url) => (url ? refusalOf(assertLinkAllowed(url)) : null)),
      ),
      Promise.all(
        batch.map(async (i) => {
          const b = given[i]!;
          if (b.type !== "contact" || hasCard) return null;
          try {
            return await newContact(pageId, b, { displayName: page.displayName, pageUrl: pageUrlOf(page.handle) });
          } catch (e) {
            if (e instanceof ServiceError) return e;
            throw e;
          }
        }),
      ),
    ]);
    if (first && words[0]) throw words[0];
    if (first) socialErrors = links.slice(0, urls.length);
    const blockLinks = links.slice(first ? urls.length : 0);
    batch.forEach((i, n) => {
      const b = given[i]!;
      const card = newCards[n];
      const badDates = b.startsAt && b.endsAt && b.endsAt <= b.startsAt ? new ServiceError("invalid_input", "The end has to be after the start.") : null;
      // In addBlock's order: the words, the link, the dates; for a contact card, the dates, then one card per page, then the card's own checks.
      const error =
        b.type === "contact"
          ? (badDates ?? (hasCard ? new ServiceError("invalid_input", "Your page already has a contact card.") : card instanceof ServiceError ? card : null))
          : (words[n + 1] ?? blockLinks[n] ?? badDates);
      if (error) {
        outcomes[i] = { ok: false, error };
        return;
      }
      outcomes[i] = { ok: true };
      room--;
      if (b.type === "contact" && card && !(card instanceof ServiceError)) {
        hasCard = true;
        cards.set(i, card);
      }
    });
  }
  // The name a card was to check, when that card didn't go on: checked on its own now.
  const unchecked = waiting.filter((w) => ![...cards.values()].some((c) => c.name === w));
  if (unchecked.length) await assertTextAllowed(pageId, ...unchecked);

  // Social links in order, as addSocial adds them: a second link for a platform replaces the first.
  const socialOutcomes: BulkOutcome[] = [];
  const socialInserts: (typeof socials.$inferInsert)[] = [];
  const socialUpdates: { id: string; url: string }[] = [];
  const seen = new Map<string, { id: string; row?: typeof socials.$inferInsert }>(existingSocials.filter((s) => s.platform !== "website").map((s) => [s.platform, { id: s.id }]));
  let socialCount = existingSocials.length;
  let socialPos = Math.max(-1, ...existingSocials.map((s) => s.position)) + 1;
  urls.forEach((url, i) => {
    const refused = socialErrors[i];
    if (refused) return socialOutcomes.push({ ok: false, error: refused });
    const platform = detectPlatform(url).id;
    const same = platform === "website" ? undefined : seen.get(platform);
    if (same?.row) same.row.url = url;
    else if (same) socialUpdates.push({ id: same.id, url });
    else if (socialCount >= LIMITS.socials) return socialOutcomes.push({ ok: false, error: new ServiceError("limit_reached", `A page can have at most ${LIMITS.socials} social links.`) });
    else {
      const row = { id: newId(), pageId, platform, url, position: socialPos++ };
      socialInserts.push(row);
      if (platform !== "website") seen.set(platform, { id: row.id, row });
      socialCount++;
    }
    socialOutcomes.push({ ok: true });
  });

  // The blocks that passed, placed in the order given.
  const kept = given.flatMap((_, i) => (outcomes[i]!.ok ? [i] : []));
  const start = input.position === "top" ? (stats?.lo ?? 1) - kept.length : (stats?.hi ?? -1) + 1;
  const rows = kept.map((i, n) => {
    const b = given[i]!;
    const card = cards.get(i);
    const data = b.type === "contact" && card ? { ...card, ...newContactLook(b), ...(b.startsAt && { startsAt: b.startsAt }), ...(b.endsAt && { endsAt: b.endsAt }) } : blockData(b);
    return { index: i, spotlight: "spotlight" in b && !!b.spotlight, row: { id: newId(), pageId, type: b.type, position: start + n, dataJson: JSON.stringify(data) } };
  });
  // Only one block has the spotlight: the last one given that asks for it, as when they're added one at a time.
  const spotlit = rows.filter((r) => r.spotlight).at(-1)?.row.id;
  const pageChange = input.profile || input.theme ? { ...input.profile, ...(input.theme && { themeJson: JSON.stringify(input.theme) }) } : null;
  const pageUpdate = () => db.update(pages).set({ ...pageChange, updatedAt: Date.now() }).where(eq(pages.id, pageId));
  const socialWrites = () => [...socialInserts.map((row) => db.insert(socials).values(row)), ...socialUpdates.map((u) => db.update(socials).set({ url: u.url }).where(eq(socials.id, u.id)))];

  return {
    blocks: outcomes,
    socials: socialOutcomes,
    async write() {
      const statements = [];
      // D1 caps bound parameters at 100 per statement: 16 block rows × 6 columns stays under it.
      for (let i = 0; i < rows.length; i += 16) statements.push(db.insert(blocks).values(rows.slice(i, i + 16).map((r) => r.row)));
      if (spotlit) statements.push(clearSpotlight(db, pageId, spotlit));
      statements.push(...socialWrites());
      // Nothing to write leaves the page as it was, its last-changed time too.
      if (statements.length || pageChange) {
        const [first, ...rest] = [...statements, pageUpdate()];
        await db.batch([first!, ...rest]);
      }
      return getPageById(db, pageId);
    },
    async writeOneAtATime(onAdded) {
      for (const { index, spotlight, row } of rows) {
        await db.batch([db.insert(blocks).values(row), ...(spotlight ? [clearSpotlight(db, pageId, row.id)] : []), touch(db, pageId)]);
        onAdded(index);
      }
      const rest = socialWrites();
      if (rest.length || pageChange) await db.batch([pageUpdate(), ...rest]);
      return getPageById(db, pageId);
    },
  };
}
