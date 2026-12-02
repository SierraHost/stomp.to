import { FONT_LIST } from "../../shared/fonts";
import { churchLink } from "../../shared/church";
import { toEmbed } from "../../shared/embeds";
import { type SimpleBlockInput as BlockInput, LIMITS, type LinkAnimation } from "../../shared/schema";
import { normalizeUrl } from "../../shared/urls";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { blockedTextReason } from "../../shared/moderation";
import { ServiceError } from "../errors";
import { type Theme, THEME_PRESETS } from "../../shared/themes";
import { readableOn } from "../render/css";
import { assertTextAllowed } from "./guard";
import { fetchImage, keyFromMediaUrl, storeAvatar, storeImage, TimedOut, withTimeout } from "./media";
import { appendContent, getPageById, type ImportedProfile, type NewBlock, type PageView } from "./pages";

/** A link to import can bring its Linktree image (a URL, copied into our storage on import) and featured layout. */
export type ImportedBlock =
  | BlockInput
  | (Extract<BlockInput, { type: "link" }> & { animation?: LinkAnimation })
  | (Extract<BlockInput, { type: "link" }> & { image: string; layout?: "card" | "swipe"; animation?: LinkAnimation });

/** Linktree's link animations, as the closest of ours. */
const LT_ANIMATIONS: Record<string, LinkAnimation> = { BUZZ: "wobble", WOBBLE: "wobble", POP: "bounce", BOUNCE: "bounce", PULSE: "pulse", SWIPE: "glow", SHINE: "glow", GLOW: "glow" };
/** What the page has that wasn't imported: locked, 18+ or sensitive links; links whose schedule had ended; and items stomp.to can't show (forms, products, contact cards). */
export type LeftOut = { restricted: number; ended: number; unsupported: number };
export type ImportedPage = { displayName: string; bio: string; avatarUrl: string | null; blocks: ImportedBlock[]; socials: string[]; theme: Theme | null; leftOut: LeftOut };

type LtSchedule = { scheduleStart?: number | null; scheduleEnd?: number | null };
type LtLink = LtSchedule & {
  id?: string | number;
  type?: string;
  title?: string | null;
  url?: string | null;
  position?: number;
  /** Linktree sends a grouped link's parent id as a number, though every link's own id is a string. */
  parent?: { id?: string | number; context?: { layoutOption?: string | null } | null } | null;
  rules?: {
    gate?: { passcode?: unknown; password?: unknown; age?: unknown; sensitiveContent?: { domain?: string | null } | null } | null;
  } | null;
  thumbnail?: string | null;
  modifiers?: (LtSchedule & { thumbnailUrl?: string | null; animation?: string | null }) | null;
  layoutOption?: string | null;
};
type LtTheme = {
  luminance?: string;
  background?: { color?: string; colors?: string[]; type?: string } | null;
  buttonStyle?: {
    type?: string;
    backgroundStyle?: { color?: string } | null;
    cornerStyle?: { type?: string } | null;
    textStyle?: { color?: string } | null;
  } | null;
  typeface?: { color?: string; family?: string } | null;
};

/** At most this many link images are copied per import, to keep imports quick. */
const MAX_IMPORTED_IMAGES = 40;
/**
 * How many link images are copied at once. Each is a download, a photo check and a save; downloads past six wait
 * their turn (a Worker keeps six connections open at a time) while the others' checks carry on.
 */
const IMAGES_AT_ONCE = 8;
/** How long Linktree has to send the page. */
const PAGE_TIMEOUT_MS = 10_000;
type LtSocial = { type?: string; url?: string; position?: number };

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/** Accepts a linktr.ee URL, "@user" or "user" and returns the Linktree username. */
export function linktreeHandle(source: string): string {
  let value = source.trim();
  if (/^(https?:\/\/)?(www\.)?(linktr\.ee|linktree\.com)\//i.test(value)) {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    value = url.pathname.split("/").filter(Boolean)[0] ?? "";
  } else if (/[/:]/.test(value)) {
    throw new ServiceError("unsupported_source", "Paste a Linktree link like linktr.ee/yourname, or just your Linktree username.");
  }
  value = value.replace(/^@/, "");
  // Just the domain ("linktr.ee") would import Linktree's own company page.
  if (/^(www\.)?(linktr\.ee|linktree\.com)$/i.test(value)) throw new ServiceError("unsupported_source", "Paste your Linktree link, like linktr.ee/yourname.");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new ServiceError("unsupported_source", "That doesn't look like a Linktree username.");
  return value;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Invisible direction marks (U+200E and friends) that some Linktree titles carry. */
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();

/** Locked (passcode, password), 18+ or sensitive-content links: stomp.to is PG-13 and has no age gate, so they stay behind. */
const isRestricted = (l: LtLink) => {
  const gate = l.rules?.gate;
  return Boolean(gate?.passcode || gate?.password || gate?.age || gate?.sensitiveContent?.domain);
};

type Skip = keyof LeftOut;

/** One Linktree item as a block, or why it stays behind. `now` decides scheduled links. */
function toBlock(link: LtLink, now: number): ImportedBlock | Skip | null {
  const title = plain(link.title);
  if (link.type === "HEADER") return title ? { type: "header", text: clip(title, LIMITS.title) } : null;
  if (isRestricted(link)) return "restricted";
  const start = link.scheduleStart ?? link.modifiers?.scheduleStart ?? null;
  const end = link.scheduleEnd ?? link.modifiers?.scheduleEnd ?? null;
  if (typeof end === "number" && end <= now) return "ended";
  const url = normalizeUrl(link.url ?? "");
  // Forms, products, contact cards, shop previews and other items without a link have no stomp.to block.
  if (!url) return "unsupported";
  const schedule = {
    ...(typeof start === "number" && start > now && { startsAt: new Date(start).toISOString() }),
    ...(typeof end === "number" && { endsAt: new Date(end).toISOString() }),
  };
  // Videos and Spotify songs, albums, shows, episodes and artists become players.
  if ((link.type === "YOUTUBE_VIDEO" || link.type?.startsWith("SPOTIFY_")) && toEmbed(url)) return { type: "embed", url, ...schedule };
  const name = title || churchLink(url)?.title || new URL(url.startsWith("mailto:") ? "https://email" : url).hostname.replace(/^www\./, "");
  const animation = LT_ANIMATIONS[(link.modifiers?.animation ?? "").toUpperCase()];
  const block = { type: "link" as const, title: clip(name, LIMITS.title), url, ...schedule, ...(animation && { animation }) };
  const image = [link.thumbnail, link.modifiers?.thumbnailUrl].find((u): u is string => typeof u === "string" && /^https:\/\//.test(u));
  if (!image) return block;
  // A featured link is a big card; links in a carousel or grid section become swipeable cards, which share one row.
  const section = link.parent?.context?.layoutOption;
  const layout = link.layoutOption === "featured" ? "card" : section === "carousel" || section === "grid" ? "swipe" : undefined;
  return { ...block, image, ...(layout && { layout }) };
}

const HEX = /^#[0-9a-f]{6}$/i;
const color = (value: unknown, fallback: string) => (typeof value === "string" && HEX.test(value) ? value.toLowerCase() : fallback);

/** Linktree's font names, sorted into our four families. */
function fontFamily(name: string): Theme["font"] {
  const n = name.toLowerCase();
  // Fonts we serve ourselves, matched by name first (Linktree uses Google Fonts names).
  const exact = FONT_LIST.find((f) => f.family && f.family.toLowerCase() === n.trim());
  if (exact) return exact.id;
  if (/hepta|roboto slab|zilla|arvo|bitter|rokkitt/.test(n)) return "hepta-slab";
  if (/playfair|bodoni|cormorant|dm serif/.test(n)) return "playfair-display";
  if (/bebas|oswald|anton|league gothic/.test(n)) return "bebas-neue";
  if (/caveat|indie|handlee|patrick hand|kalam/.test(n)) return "caveat";
  if (/pacifico|lobster|dancing|satisfy/.test(n)) return "pacifico";
  if (/space grotesk/.test(n)) return "space-grotesk";
  if (/montserrat/.test(n)) return "montserrat";
  if (/inter\b/.test(n)) return "inter";
  if (/mono|courier|code/.test(n)) return "mono";
  if (/nunito|quicksand|varela|comfortaa|fredoka|baloo|rounded|poppins/.test(n)) return "rounded";
  if (/serif|slab|garamond|playfair|merriweather|lora|times|georgia|bitter|rokkitt|domine|baskerville|cormorant|crimson|libre|caslon|bodoni|spectral|vollkorn|arvo|roboto slab|zilla|old standard/.test(n) && !/sans/.test(n)) return "serif";
  return "sans";
}

/** Maps a Linktree theme onto ours: background, text and button colors, button style and shape, and font. */
export function themeFromLinktree(t: LtTheme | null | undefined): Theme | null {
  const b = t?.buttonStyle;
  if (!t || !b) return null;
  const base = THEME_PRESETS[t.luminance === "DARK" ? "midnight" : "clean"];
  const type = (b.type ?? "").toUpperCase();
  const corner = `${b.cornerStyle?.type ?? ""} ${type}`.toUpperCase();
  const gradient = (t.background?.colors ?? []).filter((c) => HEX.test(c)).map((c) => c.toLowerCase());
  const bg: Theme["bg"] =
    t.background?.type === "GRADIENT" && gradient.length >= 2
      ? { kind: "gradient", colors: gradient.slice(0, 3) }
      : t.background?.color && HEX.test(t.background.color)
        ? { kind: "solid", colors: [t.background.color.toLowerCase()] }
        : base.bg;
  const text = color(t.typeface?.color, base.text);
  const shape = /FULL|CIRCULAR|PILL/.test(corner) ? "pill" : /SQUARE|NONE/.test(corner) ? "square" : "rounded";
  // Linktree's glass is a faint tint with the text over it; an outline in the text's color reads the same way here.
  // Outline and glass buttons show their text on the page's background, so it must read there.
  const page = bg.colors[0] ?? base.bg.colors[0]!;
  if (type.includes("GLASS")) {
    const ink = readableOn(page, color(b.textStyle?.color, text));
    return { preset: base.preset, bg, text, button: { style: "outline", shape, color: ink, text: ink }, font: t.typeface?.family ? fontFamily(t.typeface.family) : base.font };
  }
  const buttonColor = color(b.backgroundStyle?.color, base.button.color);
  return {
    preset: base.preset,
    bg,
    text,
    button: {
      style: type.includes("HARDSHADOW") ? "shadow" : type.includes("OUTLINE") ? "outline" : type.includes("SOFTSHADOW") ? "soft" : "fill",
      shape,
      color: buttonColor,
      // A filled button's text must read on it; outline buttons show their text on the page instead.
      text: readableOn(type.includes("OUTLINE") ? page : buttonColor, color(b.textStyle?.color, base.button.text)),
    },
    font: t.typeface?.family ? fontFamily(t.typeface.family) : base.font,
  };
}

/** Extracts a Linktree page from its server-rendered __NEXT_DATA__ JSON. */
export function parseLinktreeHtml(html: string, now = Date.now()): ImportedPage {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  let pageProps: { account?: Record<string, unknown>; links?: LtLink[]; socialLinks?: LtSocial[]; theme?: LtTheme } | undefined;
  try {
    pageProps = match ? JSON.parse(match[1]!).props?.pageProps : undefined;
  } catch {
    pageProps = undefined;
  }
  const account = pageProps?.account;
  if (!pageProps || !account) throw new ServiceError("import_failed", "We couldn't read that Linktree page.");

  const links = (pageProps.links ?? (account.links as LtLink[] | undefined) ?? []).slice();
  const byPosition = (a: { position?: number }, b: { position?: number }) => (a.position ?? 0) - (b.position ?? 0);
  const parentOf = (l: LtLink) => (l.parent?.id == null ? null : String(l.parent.id));
  const topLevel = links.filter((l) => parentOf(l) === null).sort(byPosition);
  const blocks: ImportedBlock[] = [];
  const leftOut: LeftOut = { restricted: 0, ended: 0, unsupported: 0 };
  const add = (link: LtLink) => {
    const block = toBlock(link, now);
    if (typeof block === "string") leftOut[block]++;
    else if (block) blocks.push(block);
  };
  for (const link of topLevel) {
    if (link.type === "GROUP") {
      const title = plain(link.title);
      if (title) blocks.push({ type: "header", text: clip(title, LIMITS.title) });
      links.filter((l) => parentOf(l) === String(link.id)).sort(byPosition).forEach(add);
    } else {
      add(link);
    }
  }

  const socials = (pageProps.socialLinks ?? (account.socialLinks as LtSocial[] | undefined) ?? [])
    .slice()
    .sort(byPosition)
    .map((s) => normalizeUrl(s.url ?? ""))
    .filter((u): u is string => u !== null);

  const username = typeof account.username === "string" ? account.username : "";
  const title = typeof account.pageTitle === "string" ? plain(account.pageTitle) : "";
  const avatar = typeof account.profilePictureUrl === "string" && /^https:\/\//.test(account.profilePictureUrl) ? account.profilePictureUrl : null;
  return {
    displayName: clip((title || username).replace(/^@/, ""), LIMITS.displayName),
    bio: clip(typeof account.description === "string" ? plain(account.description) : "", LIMITS.bio),
    avatarUrl: avatar,
    blocks,
    socials,
    // account.theme is the full one; pageProps.theme is sometimes Linktree's older format, with no button style.
    theme: themeFromLinktree(account.theme as LtTheme | undefined) ?? themeFromLinktree(pageProps.theme),
    leftOut,
  };
}

async function copyAvatar(env: Env, pageId: string, url: string, fetcher: typeof fetch, timeoutMs?: number): Promise<string | null> {
  try {
    const image = await fetchImage(url, fetcher, { "user-agent": BROWSER_UA }, timeoutMs);
    return await storeAvatar(env, pageId, image.type, image.body);
  } catch {
    return null;
  }
}

/** Copies link images into our storage, several at a time; a link whose image fails is imported without one. */
async function copyLinkImages(env: Env, pageId: string, blocks: ImportedBlock[], fetcher: typeof fetch, timeoutMs?: number): Promise<{ blocks: NewBlock[]; missed: number }> {
  const withoutImage = (b: ImportedBlock): NewBlock => {
    if (!("image" in b)) return b;
    const { image: _image, layout: _layout, ...rest } = b;
    return rest;
  };
  const out: NewBlock[] = blocks.map(withoutImage);
  const all = blocks.flatMap((b, i) => ("image" in b ? [{ i, b }] : []));
  const jobs = all.slice(0, MAX_IMPORTED_IMAGES);
  let missed = all.length - jobs.length;
  // Each copier takes the next image as soon as it's done, so one slow image doesn't hold up the rest.
  let next = 0;
  const copier = async () => {
    while (next < jobs.length) {
      const { i, b } = jobs[next++]!;
      try {
        const image = await fetchImage(b.image, fetcher, { "user-agent": BROWSER_UA }, timeoutMs);
        const imageKey = await storeImage(env.MEDIA, "thumbs", pageId, image.type, image.body);
        out[i] = { ...(withoutImage(b) as Extract<NewBlock, { type: "link" }>), imageKey, ...(b.layout && { layout: b.layout }) };
      } catch {
        // Keep the link without its image.
        missed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMAGES_AT_ONCE, jobs.length) }, copier));
  return { blocks: out, missed };
}

/** Reads a Linktree page. Linktree has PAGE_TIMEOUT_MS (or `timeoutMs`) to send it. */
async function readLinktree(handle: string, fetcher: typeof fetch, timeoutMs = PAGE_TIMEOUT_MS): Promise<ImportedPage> {
  const unreachable = () => new ServiceError("import_failed", "We couldn't reach Linktree. Try again in a minute.");
  const html = await withTimeout(timeoutMs, async (signal) => {
    let res: Response;
    try {
      res = await fetcher(`https://linktr.ee/${handle}`, { headers: { "user-agent": BROWSER_UA, accept: "text/html" }, signal });
    } catch {
      throw unreachable();
    }
    if (res.status === 404) throw new ServiceError("import_failed", `There's no Linktree page at linktr.ee/${handle}.`);
    if (!res.ok) throw new ServiceError("import_failed", "Linktree didn't return that page. Try again in a minute.");
    return res.text();
  }).catch((e: unknown) => {
    throw e instanceof TimedOut ? unreachable() : e;
  });
  return parseLinktreeHtml(html);
}

/**
 * The name and bio to take, checked like any profile text. Words that break the Community Guidelines are left out
 * rather than failing the import; when the AI check refuses, the bio stays out, then the name too (null).
 */
async function checkedProfile(pageId: string, parsed: ImportedPage, before: PageView): Promise<{ displayName: string; bio: string } | null> {
  const clean = (t: string, fallback: string) => (blockedTextReason(t) ? fallback : t);
  const displayName = clean(parsed.displayName || before.displayName, before.displayName);
  const bio = clean(parsed.bio, "");
  for (const profile of bio ? [{ displayName, bio }, { displayName, bio: "" }] : [{ displayName, bio: "" }]) {
    try {
      await assertTextAllowed(pageId, profile.displayName, profile.bio);
      return profile;
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
    }
  }
  return null;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the import left out, in plain words, for the editor's message and the AI's answer. */
function importNotes(left: LeftOut & { overLimit: number; notAllowed: number; images: number }): string[] {
  return [
    left.overLimit > 0 && `${count(left.overLimit, "link didn't", "links didn't")} fit: a page holds ${LIMITS.blocks} blocks.`,
    left.restricted > 0 && `${count(left.restricted, "locked, age-restricted or sensitive link was", "locked, age-restricted or sensitive links were")} left out.`,
    left.ended > 0 && `${count(left.ended, "link that had ended was", "links that had ended were")} left out.`,
    left.unsupported > 0 && `${count(left.unsupported, "Linktree item stomp.to can't show (like a form or a product) was", "Linktree items stomp.to can't show (like forms or products) were")} left out.`,
    left.notAllowed > 0 && `${count(left.notAllowed, "item breaks", "items break")} the Community Guidelines and ${left.notAllowed === 1 ? "was" : "were"} left out.`,
    left.images > 0 && `${count(left.images, "link image", "link images")} couldn't be copied.`,
  ].filter((n): n is string => Boolean(n));
}

/**
 * Imports a Linktree page. Linktree's page and ours are read at the same time; then the link images and the profile
 * photo are copied while the name and bio are checked; then everything is saved in one write and the page read once.
 * `timeoutMs` limits each download (tests make it short).
 */
export async function importFromLinktree(
  env: Env,
  pageId: string,
  source: string,
  options: { replace: boolean; fetcher?: typeof fetch; timeoutMs?: number },
): Promise<{ page: PageView; imported: { blocks: number; socials: number; notes: string[] } }> {
  const fetcher = options.fetcher ?? fetch;
  const handle = linktreeHandle(source);
  const db = getDb(env.DB);
  const [linktree, ours] = await Promise.allSettled([readLinktree(handle, fetcher, options.timeoutMs), getPageById(db, pageId)]);
  // Linktree's answer comes first, as when it was read first.
  if (linktree.status === "rejected") throw linktree.reason;
  if (ours.status === "rejected") throw ours.reason;
  const parsed = linktree.value;
  const before = ours.value;
  // Importing the same Linktree again adds only what's new: links and players already on the page, headers with the
  // same text and the same social links are skipped.
  const have = new Set(
    options.replace
      ? []
      : before.blocks.flatMap((b) => (b.type === "link" || b.type === "embed" ? [`url:${b.url}`] : b.type === "header" ? [`text:${b.text}`] : [])),
  );
  const fresh = parsed.blocks.filter((b) => !have.has(b.type === "header" ? `text:${b.text}` : "url" in b ? `url:${b.url}` : ""));
  const haveSocials = new Set(options.replace ? [] : before.socials.map((s) => s.url));
  const freshSocials = parsed.socials.filter((u) => !haveSocials.has(u));
  // The theme comes over when replacing, or when the page still has the default look; the name and bio when replacing
  // or when they're still the defaults; the profile photo when replacing or when there's none.
  const theme = parsed.theme && (options.replace || JSON.stringify(before.theme) === JSON.stringify(THEME_PRESETS.clean)) ? parsed.theme : null;
  const fillProfile = options.replace || (before.displayName === before.handle && before.bio === "");
  const avatarUrl = parsed.avatarUrl && (options.replace || !before.avatarUrl) ? parsed.avatarUrl : null;

  const [images, avatar, checked] = await Promise.allSettled([
    copyLinkImages(env, pageId, fresh, fetcher, options.timeoutMs),
    avatarUrl ? copyAvatar(env, pageId, avatarUrl, fetcher, options.timeoutMs) : null,
    fillProfile ? checkedProfile(pageId, parsed, before) : null,
  ]);
  const copied = images.status === "fulfilled" ? images.value : { blocks: [], missed: 0 };
  const avatarKey = avatar.status === "fulfilled" ? avatar.value : null;
  const stored = [...copied.blocks.flatMap((b) => (b.type === "link" && b.imageKey ? [b.imageKey] : [])), ...(avatarKey ? [avatarKey] : [])];
  const dropStored = async () => {
    if (stored.length) await env.MEDIA.delete(stored);
  };
  for (const r of [images, avatar, checked]) {
    if (r.status === "rejected") {
      await dropStored();
      throw r.reason;
    }
  }
  const profile: ImportedProfile = { ...(theme && { theme }), ...(checked.status === "fulfilled" && checked.value), ...(avatarKey && { avatarKey }) };

  let result: Awaited<ReturnType<typeof appendContent>>;
  try {
    result = await appendContent(db, pageId, { blocks: copied.blocks, socials: freshSocials }, options.replace, profile);
  } catch (e) {
    await dropStored();
    throw e;
  }
  const { added, page, skipped, overLimit, unused } = result;
  // Files nothing uses now: images of links the page couldn't take (over the limit, or against the guidelines), the
  // replaced links' images, the old profile photo and the contact card's copy of it.
  const kept = new Set(page.blocks.flatMap((b) => (b.type === "link" && b.imageUrl ? [keyFromMediaUrl(b.imageUrl) ?? ""] : [])));
  const gone = [
    ...copied.blocks.flatMap((b) => (b.type === "link" && b.imageKey && !kept.has(b.imageKey) ? [b.imageKey] : [])),
    ...(options.replace ? before.blocks.flatMap((b) => (b.type === "link" && b.imageUrl ? [keyFromMediaUrl(b.imageUrl)].filter((k): k is string => !!k) : [])) : []),
    ...(avatarKey && before.avatarUrl ? [keyFromMediaUrl(before.avatarUrl)].filter((k): k is string => !!k) : []),
    ...unused,
  ];
  if (gone.length) await env.MEDIA.delete(gone);
  const notes = importNotes({ ...parsed.leftOut, overLimit, notAllowed: skipped, images: copied.missed });
  return { page, imported: { ...added, notes } };
}
