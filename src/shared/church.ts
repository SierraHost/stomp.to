import { detectPlatform, GENERIC_ICONS, type Icon } from "./platforms";
import { bareHost, normalizeUrl } from "./urls";

/**
 * Links from church platforms: Planning Center (Church Center), Pushpay, Tithe.ly, Subsplash, Breeze, Realm
 * and YouVersion. A pasted one gets a plain default title ("Give", "Join a group") and an icon for what it
 * does. Platform names are plain text, never logos, and nothing here says or implies we partner with them.
 * URL patterns come from each platform's own public links (giving forms, group sign-ups, event pages) as they appear on
 * churches' sites; test/shared/church.test.ts has an example of each.
 */

export type ChurchKind = "give" | "groups" | "events" | "forms" | "app" | "bible" | "sermons" | "church";
export type ChurchLink = { platform: string; kind: ChurchKind; title: string };

const TITLE: Record<ChurchKind, string> = {
  give: "Give",
  groups: "Join a group",
  events: "Events",
  forms: "Sign up",
  app: "Get our app",
  bible: "Read the Bible",
  sermons: "Sermons",
  church: "Get connected",
};

export const CHURCH_ICONS: Record<ChurchKind, Icon> = {
  give: GENERIC_ICONS.heart,
  groups: GENERIC_ICONS.people,
  events: GENERIC_ICONS.calendar,
  forms: GENERIC_ICONS.form,
  app: GENERIC_ICONS.phone,
  bible: GENERIC_ICONS.book,
  sermons: GENERIC_ICONS.mic,
  church: GENERIC_ICONS.church,
};

/** Extra words a visitor (or their AI) might search for, so "donate" finds a link titled "Give". */
export const CHURCH_WORDS: Record<ChurchKind, string> = {
  give: "give giving donate donation tithe offering",
  groups: "group groups small group community",
  events: "event events calendar register registration",
  forms: "form sign up signup",
  app: "app",
  bible: "bible scripture verse reading plan",
  sermons: "sermon sermons message podcast watch listen",
  church: "church",
};

const PC = "Planning Center";
const make = (platform: string, kind: ChurchKind, title = TITLE[kind]): ChurchLink => ({ platform, kind, title });

function parse(raw: string): URL | null {
  const value = normalizeUrl(raw);
  if (!value || value.startsWith("mailto:")) return null;
  return new URL(value);
}

const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};
const pathParts = (u: URL) => u.pathname.split("/").filter(Boolean).map(decode);

/** The subdomain of `domain` in `host` ("grace" for grace.churchcenter.com), or null. */
const subOf = (host: string, domain: string) => (host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : null);
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

// churchcenter.com hosts that belong to Planning Center itself, not a church.
const CHURCH_CENTER_SYSTEM = new Set(["js", "api"]);

/** Path words that say what a page is, on platforms with no fixed URL scheme we could confirm. */
const WORDS: [RegExp, ChurchKind, string?][] = [
  [/^(give|giving|donate|donation|donations|tithe|tithes|tithing)$/, "give"],
  [/^(register|registration|registrations)$/, "events", "Register"],
  [/^(event|events|calendar)$/, "events"],
  [/^(form|forms)$/, "forms"],
  [/^(group|groups)$/, "groups"],
  [/^(media|sermon|sermons|podcast|podcasts)$/, "sermons"],
  [/^app$/, "app"],
];

function byWords(platform: string, parts: string[]): ChurchLink | null {
  for (const part of parts) for (const [re, kind, title] of WORDS) if (re.test(part)) return make(platform, kind, title);
  return null;
}

function planningCenter(parts: string[]): ChurchLink {
  const [first, second] = parts;
  if (first === "giving") return make(PC, "give");
  if (first === "groups") return make(PC, "groups", parts.length >= 3 ? "Join the group" : TITLE.groups);
  if (first === "registrations") return make(PC, "events", second === "events" && parts.length >= 3 ? "Register" : TITLE.events);
  if (first === "calendar") return make(PC, "events");
  if (first === "people" && second === "forms") return make(PC, "forms");
  if (first === "episodes") return make(PC, "sermons", parts.length >= 2 ? "Sermon" : TITLE.sermons);
  if (first === "channels") return make(PC, "sermons");
  return make(PC, "church");
}

function youVersion(parts: string[]): ChurchLink {
  // bible.com pages can start with a language: /es/bible/…, /en-GB/reading-plans/…
  const rest = /^[a-z]{2}(-[a-z0-9]{2,4})?$/i.test(parts[0] ?? "") ? parts.slice(1) : parts;
  const first = rest[0] ?? "";
  if (first === "app" || first === "download") return make("YouVersion", "app", "Get the Bible App");
  if (first === "reading-plans" || first === "plans" || first === "reading-plans-collection") return make("YouVersion", "bible", "Reading plan");
  if (first === "events") return make("YouVersion", "events");
  if (first === "verse-of-the-day") return make("YouVersion", "bible", "Verse of the day");
  return make("YouVersion", "bible");
}

/** Subsplash's own site sections (subsplash.com/blog/…), which aren't a church's pages. */
const SUBSPLASH_OWN = new Set(["blog", "pricing", "about", "products", "features", "resources", "support", "careers", "contact", "solutions", "platform", "company", "partners", "webinars", "legal", "privacy", "terms", "demo", "customers", "news", "press", "integrations"]);

/**
 * Which church platform a link is on, what it's for, and a short default title. Null for every other link,
 * and for the platforms' own marketing pages.
 */
export function churchLink(rawUrl: string): ChurchLink | null {
  const url = parse(rawUrl);
  if (!url) return null;
  const host = bareHost(url);
  const parts = pathParts(url).map((p) => p.toLowerCase());

  const center = subOf(host, "churchcenter.com");
  if (center && !CHURCH_CENTER_SYSTEM.has(center)) return planningCenter(parts);
  if (host === "pushpay.com") return parts[0] === "g" && parts[1] ? make("Pushpay", "give") : null;
  if (host === "give.tithe.ly" || (host === "tithe.ly" && /^give/.test(parts[0] ?? ""))) return make("Tithe.ly", "give");
  // Subsplash share links open the church's app when it's installed.
  if (under(host, "subspla.sh")) return make("Subsplash", "app", "Open in our app");
  if (host === "podcasts.subsplash.com") return make("Subsplash", "sermons");
  // The first part is the church's own name, which could be any word, except Subsplash's own pages.
  if (host === "subsplash.com") return SUBSPLASH_OWN.has(parts[0] ?? "") ? null : byWords("Subsplash", parts.slice(1));
  const breeze = subOf(host, "breezechms.com");
  if (breeze && breeze !== "app") return byWords("Breeze", parts) ?? make("Breeze", "church");
  if (host === "onrealm.org" && parts.length) return byWords("Realm", parts.slice(1)) ?? make("Realm", "church");
  if (under(host, "bible.com") || under(host, "youversion.com")) return youVersion(parts);
  return null;
}

/** The icon a link button shows: its platform's, a church link's (by what it does), or none for a plain website. */
export function linkIcon(rawUrl: string): Icon | null {
  const platform = detectPlatform(rawUrl);
  if (platform.id !== "website") return platform.icon;
  const church = churchLink(rawUrl);
  return church ? CHURCH_ICONS[church.kind] : null;
}

// --- Gift options -------------------------------------------------------------------------------------------

/**
 * What a giving link can carry. Planning Center: /giving/to/{fund}, ?default_amount= and ?recurring=true [7].
 * Pushpay: ?fnd= (fund name or key), ?a= (amount) and ?r= (Weekly, Fortnightly, Monthly, …) [20].
 * "recurring" means the platform picks how often; "monthly" means turning it on asks for monthly gifts.
 * Other platforms document no such options, so they get none.
 */
export type GivingFields = { platform: string; fund: boolean; amount: boolean; recurring: "recurring" | "monthly" | null };
/** A giving link's current options. `frequency` is Pushpay's own word for how often (like "Monthly"). */
export type Giving = { fund: string; amount: number | null; recurring: boolean; frequency: string | null };
/** Changes to make: a key left out stays as it is; "" or null clears a fund or amount. */
export type GivingPatch = { fund?: string | null; amount?: number | null; recurring?: boolean };

export const MAX_GIFT = 1_000_000;

type Giver = { fields: GivingFields; read: (u: URL) => Giving; write: (u: URL, patch: GivingPatch) => void };

const cleanAmount = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 && n <= MAX_GIFT ? Math.round(n * 100) / 100 : null);
const amountParam = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const readAmount = (value: string | null) => (value === null || value.trim() === "" ? null : cleanAmount(Number(value)));

function setAmount(u: URL, key: string, n: number | null | undefined) {
  const amount = cleanAmount(n);
  if (amount === null) u.searchParams.delete(key);
  else u.searchParams.set(key, amountParam(amount));
}

/** A Church Center fund as its link shows it: "New Building" becomes new-building. */
export const fundSlug = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

const planningCenterGiving: Giver = {
  fields: { platform: PC, fund: true, amount: true, recurring: "recurring" },
  read: (u) => ({
    fund: pathParts(u)[2] ?? "",
    amount: readAmount(u.searchParams.get("default_amount")),
    recurring: u.searchParams.get("recurring") === "true",
    frequency: null,
  }),
  write: (u, patch) => {
    if (patch.fund !== undefined) {
      const slug = fundSlug(patch.fund ?? "");
      u.pathname = slug ? `/giving/to/${encodeURIComponent(slug)}` : "/giving";
    }
    if (patch.amount !== undefined) setAmount(u, "default_amount", patch.amount);
    if (patch.recurring === true) u.searchParams.set("recurring", "true");
    if (patch.recurring === false) u.searchParams.delete("recurring");
  },
};

const pushpayRecurs = (r: string | null) => !!r && r.trim() !== "" && r.trim().toLowerCase() !== "no";

const pushpayGiving: Giver = {
  fields: { platform: "Pushpay", fund: true, amount: true, recurring: "monthly" },
  read: (u) => {
    const r = u.searchParams.get("r");
    return { fund: u.searchParams.get("fnd") ?? "", amount: readAmount(u.searchParams.get("a")), recurring: pushpayRecurs(r), frequency: pushpayRecurs(r) ? r : null };
  },
  write: (u, patch) => {
    if (patch.fund !== undefined) {
      const fund = (patch.fund ?? "").trim();
      if (fund) u.searchParams.set("fnd", fund);
      else u.searchParams.delete("fnd");
    }
    if (patch.amount !== undefined) setAmount(u, "a", patch.amount);
    // Turning it on keeps a frequency the link already has (say, Weekly); otherwise it asks for monthly.
    if (patch.recurring === true && !pushpayRecurs(u.searchParams.get("r"))) u.searchParams.set("r", "Monthly");
    if (patch.recurring === false) u.searchParams.delete("r");
  },
};

function giverFor(url: URL): Giver | null {
  const host = bareHost(url);
  const parts = pathParts(url);
  const center = subOf(host, "churchcenter.com");
  if (center && !CHURCH_CENTER_SYSTEM.has(center)) {
    const isGiving = parts[0]?.toLowerCase() === "giving" && (parts.length === 1 || (parts.length === 3 && parts[1]?.toLowerCase() === "to"));
    return isGiving ? planningCenterGiving : null;
  }
  if (host === "pushpay.com" && parts.length === 2 && parts[0]?.toLowerCase() === "g") return pushpayGiving;
  return null;
}

/** Which gift options a link supports, or null when it has none. */
export function givingOptions(rawUrl: string): GivingFields | null {
  const url = parse(rawUrl);
  return url ? (giverFor(url)?.fields ?? null) : null;
}

/** A giving link's current fund, amount and recurring setting, or null for links without gift options. */
export function readGiving(rawUrl: string): Giving | null {
  const url = parse(rawUrl);
  const giver = url && giverFor(url);
  return giver ? giver.read(url) : null;
}

/** The link with these gift options written in. Links without gift options come back unchanged. */
export function withGiving(rawUrl: string, patch: GivingPatch): string {
  const url = parse(rawUrl);
  const giver = url && giverFor(url);
  if (!giver) return rawUrl;
  giver.write(url, patch);
  return url.toString();
}

/** An amount as typed ("25", "$25.50", "1,000"): a number, null when empty, or "bad". */
export function parseGiftAmount(text: string): number | null | "bad" {
  const value = text.trim().replace(/^\$/, "").replace(/,/g, "").trim();
  if (!value) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return "bad";
  return cleanAmount(Number(value)) ?? "bad";
}
