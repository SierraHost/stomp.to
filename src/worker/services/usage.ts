import { and, eq, like, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { pages, usageCounters } from "../db/schema";

export const today = () => new Date().toISOString().slice(0, 10);

/**
 * Daily caps. The AI caps keep Workers AI inside its free 10,000 neurons a day, even on Mondays:
 * 150 page drafts at about 35 neurons plus 400 summaries at about 3 is roughly 6,500 (measured 2026-11-21).
 */
export const CAPS = {
  aiBuildsPerUser: 5,
  aiBuildsTotal: 150,
  aiSummariesTotal: 400,
  /**
   * Content checks (services/guard.ts): Llama Guard on text (estimated 7 neurons each) and a vision model on
   * photos (estimated 17). These fit the free allowance left after drafts and summaries; past them the
   * content is accepted and flagged for review. Measure and raise once real numbers are in. Photos allow 2,000: one
   * Linktree import checks up to 41, so 100 ran out after two or three imports. At about 17 neurons each that's at
   * most ~34,000 neurons a day, roughly $11 a month if used up every day.
   */
  aiTextChecksTotal: 300,
  aiImageChecksTotal: 2000,
  /** Product listings against Stripe's prohibited categories (Llama 3.1 8B, a few neurons each). */
  aiListingChecksTotal: 200,
  /** Product file uploads (services/products.ts), per page. */
  productUploadsPerPage: 50,
  /** The same, for every page one person owns together (an account can own up to 25: takePageUsage). */
  productUploadsPerUser: 100,
  /** Free products claimed (services/checkout.ts), per page: each one sends a delivery email. */
  freeClaimsPerPage: 200,
  freeClaimsPerUser: 400,
  /** Free-claim delivery emails to one address, from every page together: past it the order is made, without an email. */
  freeClaimEmailsPerAddress: 5,
  /** A seller sending an order's delivery email again (services/sales.ts), per order. */
  resendsPerOrder: 5,
  /**
   * AI profile photos (FLUX.2 klein 4B at 512×512: about 26 neurons, 31 with a photo to restyle, plus the
   * photo check). 60 a day is under 3,000 neurons, about 3 cents past the free allowance.
   */
  aiPhotosPerPage: 6,
  aiPhotosPerUser: 12,
  aiPhotosTotal: 60,
  /** Starter pages (services/starters.ts): each one reads feeds and app stores and checks every link and line of text. */
  startersPerUser: 10,
  subscribesPerPage: 100,
  /** Release-day reminder requests (services/releases.ts): one email each, on release day. */
  remindersPerPage: 1000,
  messagesPerPage: 20,
  reportsTotal: 200,
  /**
   * Products a report checks again (services/takedowns.ts), per page and in all. Each one spends a text check, a listing
   * check and up to four photo checks, and anyone can send reports: 10 a day keeps them under half of the photo checks.
   */
  reportRechecksPerPage: 5,
  reportRechecksTotal: 10,
  /** Wrong sign-in codes from one IP address (auth/login.ts). High, because phone networks put many people on one IP. */
  wrongCodesPerIp: 100,
  /** "Send everyone so far" runs a Mailchimp connection can start (services/backfill.ts): each one is two batches a chunk. */
  sendAllsPerConnection: 3,
  /** Swap contacts: visitors sending their details to a page's owner. High, because conferences are busy. */
  swapsPerPage: 200,
  /**
   * Emails to the owner about swaps, per page and in all. Email Sending includes 3,000 a month, shared with sign-in
   * codes; past these the swap is still stored, without an email.
   */
  swapEmailsPerPage: 10,
  swapEmailsTotal: 300,
  /**
   * "Also send them your card" after a scan, per sending page (and one a day to any one page: swapback:from:to).
   * Their own cap, so swap-backs never use up the other page's swapsPerPage for its visitors.
   */
  swapBacksPerPage: 30,
  /**
   * Scans that need AI (a card photo, a page read, a code's text), per person and in all. Their own caps, so scanning
   * never uses up the photo checks (aiImageChecksTotal). Reading a vCard, a MECARD or a stomp.to link costs nothing.
   */
  scansPerUser: 40,
  scansTotal: 300,
  /** Scans that open an outside link (one each, however many redirects), per person, with or without AI. */
  scanFetchesPerUser: 200,
  /**
   * Custom domains connected (services/domains.ts), per person: each one makes a custom hostname at Cloudflare, which
   * is billed past the first 100.
   */
  domainConnectsPerUser: 10,
} as const;

/**
 * Counts one use of `key` in `window` (today, unless given) if it is still under `limit`, and gives the new count, or
 * null when the limit is reached. Atomic in D1: the increment only happens while the count is below the limit, so
 * concurrent requests can't overshoot.
 */
export async function takeUsageCount(db: Db, key: string, limit: number, window = today()): Promise<number | null> {
  const rows = await db
    .insert(usageCounters)
    .values({ key, day: window, count: 1 })
    .onConflictDoUpdate({
      target: [usageCounters.key, usageCounters.day],
      set: { count: sql`${usageCounters.count} + 1` },
      setWhere: sql`${usageCounters.count} < ${limit}`,
    })
    .returning({ count: usageCounters.count });
  return rows.length > 0 && limit > 0 ? rows[0]!.count : null;
}

/**
 * Counts one use of `key` today if it is still under `limit`. Atomic in D1: the increment only
 * happens while the count is below the limit, so concurrent requests can't overshoot.
 */
export async function takeUsage(db: Db, key: string, limit: number, window = today()): Promise<boolean> {
  return (await takeUsageCount(db, key, limit, window)) !== null;
}

/**
 * The `day` of a one-minute count, like "m:2026-12-06T10:00" (UTC): per-minute limits (the API's) keep their counts in
 * usage_counters too, apart from the daily ones. pruneMinuteWindows clears the old ones.
 */
export const minuteWindow = (now = Date.now()) => `m:${new Date(now).toISOString().slice(0, 16)}`;

/** Deletes the minute counts before the current minute (the daily job runs it); day counts and locks stay. */
export async function pruneMinuteWindows(db: Db, now = Date.now()): Promise<void> {
  await db.delete(usageCounters).where(and(like(usageCounters.day, "m:%"), lt(usageCounters.day, minuteWindow(now))));
}

/** The insert that counts one more `key` today, uncapped; run it alone or in a batch. */
export const countUsage = (db: Db, key: string) =>
  db
    .insert(usageCounters)
    .values({ key, day: today(), count: 1 })
    .onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: sql`${usageCounters.count} + 1` } });

/**
 * One use of a per-page daily cap (`${name}:${pageId}`), and one of the cap for every page the page's owner has
 * (`${name}:owner:${userId}`), since one account can own up to 25 pages. Both or neither: the keys taken (give each
 * back with refundUsage), or which cap is full.
 */
export async function takePageUsage(db: Db, name: string, pageId: string, perPage: number, perOwner: number): Promise<{ keys: string[] } | { full: "page" | "owner" }> {
  const pageKey = `${name}:${pageId}`;
  if (!(await takeUsage(db, pageKey, perPage))) return { full: "page" };
  const owner = await db.select({ userId: pages.userId }).from(pages).where(eq(pages.id, pageId)).get();
  if (!owner) return { keys: [pageKey] };
  const ownerKey = `${name}:owner:${owner.userId}`;
  if (await takeUsage(db, ownerKey, perOwner)) return { keys: [pageKey, ownerKey] };
  await refundUsage(db, pageKey);
  return { full: "owner" };
}

/** Gives back a use taken by takeUsage, for when the work it paid for failed. */
export async function refundUsage(db: Db, key: string): Promise<void> {
  await db
    .update(usageCounters)
    .set({ count: sql`max(${usageCounters.count} - 1, 0)` })
    .where(and(eq(usageCounters.key, key), eq(usageCounters.day, today())));
}

export async function usageToday(db: Db, key: string): Promise<number> {
  const row = await db.query.usageCounters.findFirst({ where: and(eq(usageCounters.key, key), eq(usageCounters.day, today())) });
  return row?.count ?? 0;
}

/** The `day` of lock rows, so they never mix with a day's counts. */
const LOCK_DAY = "lock";

/**
 * A short lock, so a long job (like a starter page) runs once at a time per key. It's one row in usage_counters
 * whose count is when the lock runs out, so a holder that dies mid-job never holds it for long. Atomic in D1: the
 * row is only taken over once it has run out. Returns the release, or null while someone else holds it.
 */
export async function takeLock(db: Db, key: string, ttlMs: number): Promise<(() => Promise<void>) | null> {
  const now = Date.now();
  const until = now + ttlMs;
  const rows = await db
    .insert(usageCounters)
    .values({ key, day: LOCK_DAY, count: until })
    .onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: until }, setWhere: sql`${usageCounters.count} < ${now}` })
    .returning({ count: usageCounters.count });
  if (!rows.length) return null;
  // Only our own lock is released: if it ran out and someone else took it, theirs stays.
  return async () => {
    await db.delete(usageCounters).where(and(eq(usageCounters.key, key), eq(usageCounters.day, LOCK_DAY), eq(usageCounters.count, until)));
  };
}
