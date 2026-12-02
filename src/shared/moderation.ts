/**
 * Content rules shared by the editor and the server: which handles can't be claimed and which words can't appear on a
 * page. The checks live here with small generic defaults: the core's own routes, legal and help pages a site may add,
 * staff and system words, and a few vulgar words for handles. A site adds its own lists (slurs, brands it protects,
 * its marketing routes) with the `moderation` option of createApp and createWorker (src/worker/options.ts), which apply
 * them to that app's requests only (src/worker/moderation.ts). Page text also goes through the AI check
 * (src/worker/services/guard.ts), word list or not.
 */

export type ModerationRules = {
  /** Words refused anywhere in page text (names, bios, link titles, headers), as whole words. Handles can't use them either. */
  words: string[];
  /** Words matched as typed, before long repeats are squashed: for words that repeat a letter on purpose. */
  exactWords: string[];
  /** Phrases refused in page text with or without spaces. */
  phrases: string[];
  /** Handles nobody can claim. Every top-level route of the site belongs here (a test checks). */
  reservedHandles: string[];
  /** Handles that look official, such as a staff word followed by a separator or digit (support.jane, admin_1). */
  officialHandles: RegExp[];
  /** Text that makes a handle offensive or vulgar when it's anywhere in it. Handles are short and public, so the bar is higher. */
  handleSubstrings: string[];
  /** Whole words (split on dots, underscores and digits) that make a handle offensive or vulgar. */
  handleWords: string[];
};

/** The core's own routes and files, and words that would let a page pass for the site's staff or system. */
const CORE_HANDLES = [
  // Routes and files of the core
  "about", "abuse", "account", "accounts", "admin", "api", "app", "apps", "assets", "auth", "authorize", "callback", "connect", "d", "dashboard",
  "digest", "edit", "editor", "embed", "favicon.ico", "favicon.svg", "fonts", "help", "home", "import", "index", "invite", "llms.txt", "login",
  "logout", "mail", "mcp", "media", "oauth", "og.png", "pages_sitemap.xml", "purchases", "report", "robots.txt", "settings", "site.webmanifest",
  "sitemap.xml", "src", "start-emails", "static", "stats", "stripe", "node_modules", "well-known",
  // Pages a site is likely to add about itself: legal, help, pricing and news (a site's links option points at some)
  "terms", "tos", "privacy", "policy", "legal", "cookies", "copyright", "dmca", "gdpr", "guidelines", "community", "guide", "guides", "docs",
  "faq", "features", "pricing", "plans", "blog", "changelog", "news", "press", "careers", "jobs", "feedback",
  // Accounts, admin and support
  "administrator", "admins", "billing", "contact", "customer", "hostmaster", "info", "mailer", "manage", "moderator", "mod", "mods", "noreply",
  "owner", "postmaster", "root", "security", "staff", "support", "sysadmin", "system", "team", "trust", "safety", "webmaster", "verified",
  "verify", "official", "password", "reset", "forgot", "register", "signin", "signout", "signup", "subscribe", "unsubscribe", "user",
  "users", "username", "profile", "profiles", "me", "my", "new", "null", "undefined", "test", "demo", "dev", "beta", "preview", "status",
];

/** The core's rules: what any site built on it gets. */
export const CORE_RULES: ModerationRules = {
  words: [],
  exactWords: [],
  phrases: [],
  reservedHandles: CORE_HANDLES,
  officialHandles: [/^(admin|administrator|moderator|mod|support|help|security|staff|official|verified|sysadmin|root|billing|trust|safety|team)([._0-9]|$)/],
  handleSubstrings: ["fuck", "shit", "cunt"],
  handleWords: ["porn", "slut", "bitch"],
};

type Compiled = {
  rules: ModerationRules;
  reserved: Set<string>;
  words: Set<string>;
  handleWords: Set<string>;
  wordRe: RegExp | null;
  exactRe: RegExp | null;
  phrases: string[];
  exact: string[];
};

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRegex = (words: string[]) => (words.length ? new RegExp(`(^|[^a-z])(${words.map(escape).join("|")})(?=$|[^a-z])`) : null);
/** Phrases are matched with spaces and punctuation taken out. */
const squash = (text: string) => text.replace(/[^a-z]/g, "");

function compile(rules: ModerationRules): Compiled {
  return {
    rules,
    reserved: new Set(rules.reservedHandles),
    words: new Set(rules.words),
    handleWords: new Set(rules.handleWords),
    wordRe: wordRegex(rules.words),
    exactRe: wordRegex(rules.exactWords),
    phrases: rules.phrases.map(squash),
    exact: rules.exactWords,
  };
}

/** The core's rules plus a site's: every list is joined. */
export function withCoreRules(extra: Partial<ModerationRules> = {}): ModerationRules {
  const join = <T>(a: T[], b: T[] = []) => [...new Set([...a, ...b])];
  return {
    words: join(CORE_RULES.words, extra.words),
    exactWords: join(CORE_RULES.exactWords, extra.exactWords),
    phrases: join(CORE_RULES.phrases, extra.phrases),
    reservedHandles: join(CORE_RULES.reservedHandles, extra.reservedHandles),
    officialHandles: join(CORE_RULES.officialHandles, extra.officialHandles),
    handleSubstrings: join(CORE_RULES.handleSubstrings, extra.handleSubstrings),
    handleWords: join(CORE_RULES.handleWords, extra.handleWords),
  };
}

/** A site's rules, compiled once and ready to check against (compileModerationRules). */
export type CompiledRules = Readonly<Compiled>;

/** The core's rules plus `extra`, compiled. */
export const compileModerationRules = (extra: Partial<ModerationRules> = {}): CompiledRules => compile(withCoreRules(extra));

/**
 * The default rules, compiled on first use (so code that never checks anything, like the editor's bundle, leaves them
 * out): the core's, or what setModerationRules installed.
 */
let fallback: Compiled | null = null;

/** The rules of the site serving the current request or cron run, if it has its own (set by src/worker/moderation.ts). */
let scoped: () => CompiledRules | undefined = () => undefined;

const current = (): Compiled => scoped() ?? (fallback ??= compile(CORE_RULES));

/** How the server finds the rules of the app handling the current request (src/worker/moderation.ts). */
export function setRulesLookup(lookup: () => CompiledRules | undefined) {
  scoped = lookup;
}

/**
 * Sets the default rules: the core's plus `extra`. They apply wherever no app with rules of its own is handling the
 * request (a test or script calling a service directly, say). Sites pass their rules to createApp or createWorker instead.
 */
export function setModerationRules(extra: Partial<ModerationRules> = {}) {
  fallback = compile(withCoreRules(extra));
}

/** The rules in force. */
export const moderationRules = (): ModerationRules => current().rules;

/** Lowercase, strip accents, undo common letter swaps (0→o, 1→i, $→s…) and squash long repeats. */
export function normalizeForMatch(text: string, squashRepeats = true): string {
  const out = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[0134578@$!|]/g, (c) => ({ "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", $: "s", "!": "i", "|": "i" })[c]!);
  return squashRepeats ? out.replace(/(.)\1{2,}/g, "$1$1") : out;
}

/** The reason page text can't be used, or null when it's fine. */
export function blockedTextReason(text: string): string | null {
  if (!text) return null;
  const { wordRe, exactRe, phrases } = current();
  const norm = normalizeForMatch(text);
  const squashed = squash(norm);
  if (wordRe?.test(norm) || exactRe?.test(normalizeForMatch(text, false)) || phrases.some((p) => squashed.includes(p))) {
    return "That text breaks our Community Guidelines (no hateful slurs or slogans).";
  }
  return null;
}

/** True when nobody can claim this handle as it's written. */
export const isReservedHandle = (handle: string) => current().reserved.has(handle);

/** Why a well-formed handle can't be claimed, or null when it can. */
export function blockedHandleReason(handle: string): string | null {
  const { reserved, rules, words, handleWords, exact } = current();
  if (reserved.has(handle)) return "That handle is reserved.";
  if (rules.officialHandles.some((re) => re.test(handle))) return "That handle is reserved: it looks like an official account.";
  const norm = normalizeForMatch(handle);
  const letters = squash(norm);
  const asTyped = squash(normalizeForMatch(handle, false));
  if (exact.some((w) => asTyped.includes(w))) return "That handle isn't allowed. Pick something that isn't offensive.";
  const parts = norm.split(/[^a-z]+/).filter(Boolean);
  if (rules.handleSubstrings.some((t) => letters.includes(t)) || parts.some((w) => handleWords.has(w) || words.has(w))) {
    return "That handle isn't allowed. Pick something that isn't offensive.";
  }
  return null;
}
