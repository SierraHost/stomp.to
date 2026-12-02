import { and, desc, eq, gte, lte, min, ne, sql, sum } from "drizzle-orm";
import { platformById } from "../../shared/platforms";
import type { Db } from "../db/client";
import { blocks, dailyStats, socials } from "../db/schema";

const BOT_UA =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|whatsapp|telegram|discord|slack|headless|lighthouse|pingdom|monitor|curl|wget|python|go-http-client|httpclient|axios|node-fetch/i;

export function isBot(userAgent: string | null | undefined): boolean {
  return !userAgent || BOT_UA.test(userAgent);
}

const today = () => new Date().toISOString().slice(0, 10);
const keys = [dailyStats.pageId, dailyStats.day, dailyStats.blockId, dailyStats.country];
/** The stats row id for QR code scans. */
const QR = "qr";

export async function recordView(db: Db, pageId: string, country: string) {
  await db
    .insert(dailyStats)
    .values({ pageId, day: today(), blockId: "", country, views: 1 })
    .onConflictDoUpdate({ target: keys, set: { views: sql`${dailyStats.views} + 1` } });
}

/**
 * A scan of the page's QR code (stomp.to/handle?src=qr). Kept in its own row, so scans can be counted
 * while the visit itself is recorded as a normal view.
 */
export async function recordQrScan(db: Db, pageId: string, country: string) {
  await db
    .insert(dailyStats)
    .values({ pageId, day: today(), blockId: QR, country, views: 1 })
    .onConflictDoUpdate({ target: keys, set: { views: sql`${dailyStats.views} + 1` } });
}

/** Records a click on a block, or on a social icon when the id is "s:{socialId}". Unknown ids are ignored. */
export async function recordClick(db: Db, pageId: string, targetId: string, country: string): Promise<boolean> {
  const isSocial = targetId.startsWith("s:");
  const id = isSocial ? targetId.slice(2) : targetId;
  const owner = isSocial
    ? await db.query.socials.findFirst({ columns: { id: true }, where: and(eq(socials.id, id), eq(socials.pageId, pageId)) })
    : await db.query.blocks.findFirst({ columns: { id: true }, where: and(eq(blocks.id, id), eq(blocks.pageId, pageId)) });
  if (!owner) return false;
  await db
    .insert(dailyStats)
    .values({ pageId, day: today(), blockId: targetId, country, clicks: 1 })
    .onConflictDoUpdate({ target: keys, set: { clicks: sql`${dailyStats.clicks} + 1` } });
  return true;
}

export type Stats = {
  from: string;
  to: string;
  days: number;
  totals: { views: number; clicks: number; qrScans: number };
  daily: { day: string; views: number; clicks: number }[];
  blocks: { id: string; label: string; clicks: number }[];
  countries: { country: string; views: number }[];
  /** One link's own numbers, when asked for. */
  block?: { id: string; label: string; clicks: number; daily: { day: string; clicks: number }[]; countries: { country: string; clicks: number }[] };
};

/** Stats are kept for the page's whole life; one request covers at most about three years. */
export const MAX_RANGE_DAYS = 1100;
const DAY_MS = 86_400_000;
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Checks a from–to range (UTC days, inclusive). */
export function checkRange(from: string, to: string): { from: string; to: string } | null {
  if (!DAY.test(from) || !DAY.test(to) || Number.isNaN(dayMs(from)) || Number.isNaN(dayMs(to))) return null;
  if (from > to) return null;
  if ((dayMs(to) - dayMs(from)) / DAY_MS + 1 > MAX_RANGE_DAYS) return null;
  return { from, to };
}

/** The last `days` days, today included. */
export const lastDays = (days: number) => ({ from: isoDay(Date.now() - (days - 1) * DAY_MS), to: today() });

/** Names for links and social icons, by stats id. */
async function labelsFor(db: Db, pageId: string): Promise<Map<string, string>> {
  const [blockRows, socialRows] = await db.batch([
    db.select({ id: blocks.id, dataJson: blocks.dataJson }).from(blocks).where(eq(blocks.pageId, pageId)),
    db.select({ id: socials.id, platform: socials.platform }).from(socials).where(eq(socials.pageId, pageId)),
  ]);
  const labels = new Map<string, string>();
  for (const b of blockRows) {
    const data = JSON.parse(b.dataJson) as { title?: string; text?: string; url?: string; name?: string };
    labels.set(b.id, data.title || data.name || data.text || data.url || "Block");
  }
  for (const s of socialRows) labels.set(`s:${s.id}`, `${platformById(s.platform).name} icon`);
  return labels;
}

/** The first day the page has any numbers ("All time" starts there), or today. */
export async function firstStatsDay(db: Db, pageId: string): Promise<string> {
  const [row] = await db.select({ day: min(dailyStats.day) }).from(dailyStats).where(eq(dailyStats.pageId, pageId));
  const first = row?.day ?? today();
  // Keep within the longest range one request covers.
  return first < isoDay(Date.now() - (MAX_RANGE_DAYS - 1) * DAY_MS) ? isoDay(Date.now() - (MAX_RANGE_DAYS - 1) * DAY_MS) : first;
}

/** Reads a range from a request: days=N, from/to, or range=all. Null when it doesn't make sense. */
export async function rangeFromQuery(db: Db, pageId: string, q: { days?: string; from?: string; to?: string; range?: string }): Promise<{ from: string; to: string } | null> {
  if (q.range === "all") return { from: await firstStatsDay(db, pageId), to: today() };
  if (q.from || q.to) return checkRange(q.from ?? "", q.to ?? today());
  const days = Number(q.days ?? 7);
  return Number.isInteger(days) && days >= 1 && days <= MAX_RANGE_DAYS ? lastDays(days) : null;
}

export async function getStats(db: Db, pageId: string, days: number): Promise<Stats> {
  const { from, to } = lastDays(days);
  return getStatsRange(db, pageId, from, to);
}

/** Views, clicks, QR scans, top links and countries between two UTC days (inclusive); optionally one link's detail. */
export async function getStatsRange(db: Db, pageId: string, from: string, to: string, blockId?: string): Promise<Stats> {
  const count = Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;
  const dayList = Array.from({ length: count }, (_, i) => isoDay(dayMs(from) + i * DAY_MS));
  const inRange = and(eq(dailyStats.pageId, pageId), gte(dailyStats.day, from), lte(dailyStats.day, to));
  const [perDay, perBlock, perCountry, qr] = await db.batch([
    db
      .select({ day: dailyStats.day, views: sum(dailyStats.views).mapWith(Number), clicks: sum(dailyStats.clicks).mapWith(Number) })
      .from(dailyStats)
      .where(and(inRange, ne(dailyStats.blockId, QR)))
      .groupBy(dailyStats.day),
    db
      .select({ id: dailyStats.blockId, clicks: sum(dailyStats.clicks).mapWith(Number) })
      .from(dailyStats)
      .where(and(inRange, ne(dailyStats.blockId, ""), ne(dailyStats.blockId, QR)))
      .groupBy(dailyStats.blockId)
      .orderBy(desc(sum(dailyStats.clicks))),
    db
      .select({ country: dailyStats.country, views: sum(dailyStats.views).mapWith(Number) })
      .from(dailyStats)
      .where(and(inRange, eq(dailyStats.blockId, "")))
      .groupBy(dailyStats.country)
      .orderBy(desc(sum(dailyStats.views)))
      .limit(10),
    db
      .select({ scans: sum(dailyStats.views).mapWith(Number) })
      .from(dailyStats)
      .where(and(inRange, eq(dailyStats.blockId, QR))),
  ]);
  const labels = await labelsFor(db, pageId);
  const byDay = new Map(perDay.map((d) => [d.day, d]));
  const daily = dayList.map((day) => ({ day, views: byDay.get(day)?.views ?? 0, clicks: byDay.get(day)?.clicks ?? 0 }));
  const stats: Stats = {
    from,
    to,
    days: count,
    totals: { views: daily.reduce((n, d) => n + d.views, 0), clicks: daily.reduce((n, d) => n + d.clicks, 0), qrScans: qr[0]?.scans ?? 0 },
    daily,
    blocks: perBlock.filter((b) => labels.has(b.id)).map((b) => ({ id: b.id, label: labels.get(b.id)!, clicks: b.clicks })),
    countries: perCountry.filter((c) => c.views > 0).map((c) => ({ country: c.country || "Unknown", views: c.views })),
  };
  if (blockId && labels.has(blockId)) {
    const mine = and(inRange, eq(dailyStats.blockId, blockId));
    const [days, countries] = await db.batch([
      db.select({ day: dailyStats.day, clicks: sum(dailyStats.clicks).mapWith(Number) }).from(dailyStats).where(mine).groupBy(dailyStats.day),
      db
        .select({ country: dailyStats.country, clicks: sum(dailyStats.clicks).mapWith(Number) })
        .from(dailyStats)
        .where(mine)
        .groupBy(dailyStats.country)
        .orderBy(desc(sum(dailyStats.clicks)))
        .limit(10),
    ]);
    const clicksByDay = new Map(days.map((d) => [d.day, d.clicks]));
    const blockDaily = dayList.map((day) => ({ day, clicks: clicksByDay.get(day) ?? 0 }));
    stats.block = {
      id: blockId,
      label: labels.get(blockId)!,
      clicks: blockDaily.reduce((n, d) => n + d.clicks, 0),
      daily: blockDaily,
      countries: countries.filter((c) => c.clicks > 0).map((c) => ({ country: c.country || "Unknown", clicks: c.clicks })),
    };
  }
  return stats;
}

const csvCell = (v: string | number) => (typeof v === "number" ? String(v) : /[",\r\n]/.test(v) || /^[=+\-@]/.test(v) ? `"${(/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"` : v);

/**
 * The range as a spreadsheet: one row per day with views, clicks and QR scans, then a column of clicks
 * for each of the 20 most clicked links. UTF-8 with a byte order mark and CRLF, so Excel and Google
 * Sheets open it cleanly; cells that look like formulas are made plain text.
 */
export async function statsCsv(db: Db, pageId: string, from: string, to: string): Promise<string> {
  const stats = await getStatsRange(db, pageId, from, to);
  const top = stats.blocks.slice(0, 20);
  const inRange = and(eq(dailyStats.pageId, pageId), gte(dailyStats.day, from), lte(dailyStats.day, to));
  const [cells, qrDays] = await db.batch([
    db
      .select({ day: dailyStats.day, id: dailyStats.blockId, clicks: sum(dailyStats.clicks).mapWith(Number) })
      .from(dailyStats)
      .where(and(inRange, ne(dailyStats.blockId, ""), ne(dailyStats.blockId, QR)))
      .groupBy(dailyStats.day, dailyStats.blockId),
    db.select({ day: dailyStats.day, scans: sum(dailyStats.views).mapWith(Number) }).from(dailyStats).where(and(inRange, eq(dailyStats.blockId, QR))).groupBy(dailyStats.day),
  ]);
  const clicks = new Map(cells.map((c) => [`${c.day}|${c.id}`, c.clicks]));
  const scans = new Map(qrDays.map((q) => [q.day, q.scans]));
  const header = ["Date", "Page views", "Link clicks", "QR scans", ...top.map((b) => `Clicks: ${b.label}`)];
  const rows = stats.daily.map((d) => [d.day, d.views, d.clicks, scans.get(d.day) ?? 0, ...top.map((b) => clicks.get(`${d.day}|${b.id}`) ?? 0)]);
  return "\ufeff" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
