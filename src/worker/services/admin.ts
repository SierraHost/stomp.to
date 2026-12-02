import type { Env } from "../env";

/**
 * The operator dashboard at /admin: platform-wide growth and health numbers for stomp.to's own staff (the emails in
 * ADMIN_EMAILS). Read-only, aggregates only: no visitor or subscriber emails leave the database.
 */

/** The ranges the dashboard offers, in days (today included). */
export const ADMIN_RANGES = [7, 30, 90] as const;
export type AdminRange = (typeof ADMIN_RANGES)[number];

export function adminRange(value: string | undefined): AdminRange {
  const n = Number(value);
  return (ADMIN_RANGES as readonly number[]).includes(n) ? (n as AdminRange) : 30;
}

/** Whether this signed-in user may see the dashboard: their email is in ADMIN_EMAILS (comma-separated). */
export async function isStaff(env: Env, userId: string): Promise<boolean> {
  const allowed = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.length) return false;
  const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
  return !!row && allowed.includes(row.email.toLowerCase());
}

/** A number this period and the one before it, of the same length. */
export type Pair = { now: number; before: number };

export type PlatformStats = {
  days: AdminRange;
  /** UTC days, oldest first, "YYYY-MM-DD". */
  dayList: string[];
  generatedAt: number;
  totals: {
    accounts: number;
    pages: number;
    pagesWithBlocks: number;
    blocks: number;
    subscribers: number;
    /** Owners with a live session: signed in during the last 30 days (sessions are deleted when they expire). */
    signedIn30: number;
  };
  range: {
    accounts: Pair;
    pages: Pair;
    /** Pages changed in the editor (page_activity logs every change for 90 days). */
    edited: Pair;
    views: Pair;
    clicks: Pair;
    subscribers: Pair;
    messages: Pair;
    reports: Pair;
    /** Pages that got at least one view. */
    viewedPages: Pair;
  };
  daily: { day: string; pages: number; views: number; clicks: number }[];
  topPages: { handle: string; name: string; views: number; clicks: number }[];
  newestPages: { handle: string; name: string; createdAt: number; blocks: number; views: number }[];
  countries: { country: string; views: number }[];
  health: {
    reports: { handle: string; reason: string; createdAt: number }[];
    /** Subscribers waiting to be sent to a newsletter app, and how many of those already failed once. */
    deliveries: { waiting: number; retrying: number };
    signInRequestsToday: number;
    /** Today's counts of the platform-wide AI caps (usage_counters). */
    aiToday: { key: string; count: number }[];
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const AI_KEYS = ["ai:build", "ai:photo", "ai:guard:text", "ai:guard:image", "ai:guard:listing"];

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function platformStats(env: Env, days: AdminRange, now = Date.now()): Promise<PlatformStats> {
  const todayStart = Date.parse(`${dayOf(now)}T00:00:00Z`);
  const since = todayStart - (days - 1) * DAY_MS;
  const prev = since - days * DAY_MS;
  const sinceDay = dayOf(since);
  const prevDay = dayOf(prev);
  const dayList = Array.from({ length: days }, (_, i) => dayOf(since + i * DAY_MS));

  const db = env.DB;
  /**
   * One count for this period (col >= a) and the one before it (b <= col < a). `from` is a FROM clause with any
   * filters, ending in WHERE or AND, so the column test can follow it.
   */
  const period = (select: string, from: string, col: string, a: number | string, b: number | string) =>
    db
      .prepare(`SELECT (SELECT ${select} FROM ${from} ${col} >= ?1) AS now, (SELECT ${select} FROM ${from} ${col} >= ?2 AND ${col} < ?1) AS before`)
      .bind(a, b);

  // Every query runs in one round trip; results come back in the same order as these names.
  const queries = {
    totals: db.prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS accounts, (SELECT COUNT(*) FROM pages) AS pages,
        (SELECT COUNT(DISTINCT page_id) FROM blocks) AS pagesWithBlocks, (SELECT COUNT(*) FROM blocks) AS blocks,
        (SELECT COUNT(*) FROM subscribers WHERE status = 'confirmed') AS subscribers,
        (SELECT COUNT(DISTINCT user_id) FROM sessions WHERE expires_at > ?) AS signedIn`,
    ).bind(now),
    accounts: period("COUNT(*)", "users WHERE", "created_at", since, prev),
    pages: period("COUNT(*)", "pages WHERE", "created_at", since, prev),
    edited: period("COUNT(DISTINCT page_id)", "page_activity WHERE", "at", since, prev),
    views: period("COALESCE(SUM(views), 0)", "daily_stats WHERE block_id = '' AND", "day", sinceDay, prevDay),
    clicks: period("COALESCE(SUM(clicks), 0)", "daily_stats WHERE", "day", sinceDay, prevDay),
    subscribers: period("COUNT(*)", "subscribers WHERE status = 'confirmed' AND", "confirmed_at", since, prev),
    messages: period("COUNT(*)", "messages WHERE", "created_at", since, prev),
    reports: period("COUNT(*)", "reports WHERE", "created_at", since, prev),
    viewedPages: period("COUNT(DISTINCT page_id)", "daily_stats WHERE block_id = '' AND views > 0 AND", "day", sinceDay, prevDay),
    pagesByDay: db
      .prepare(
        `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM pages WHERE created_at >= ? GROUP BY day`,
      )
      .bind(since),
    statsByDay: db
      .prepare(
        `SELECT day, SUM(CASE WHEN block_id = '' THEN views ELSE 0 END) AS views, SUM(clicks) AS clicks FROM daily_stats WHERE day >= ? GROUP BY day`,
      )
      .bind(sinceDay),
    topPages: db
      .prepare(
        `SELECT p.handle AS handle, p.display_name AS name, SUM(CASE WHEN s.block_id = '' THEN s.views ELSE 0 END) AS views,
          SUM(s.clicks) AS clicks
        FROM daily_stats s JOIN pages p ON p.id = s.page_id WHERE s.day >= ? GROUP BY s.page_id ORDER BY views DESC, clicks DESC LIMIT 10`,
      )
      .bind(sinceDay),
    newestPages: db.prepare(
      `SELECT p.handle AS handle, p.display_name AS name, p.created_at AS createdAt,
        (SELECT COUNT(*) FROM blocks b WHERE b.page_id = p.id) AS blocks,
        (SELECT COALESCE(SUM(s.views), 0) FROM daily_stats s WHERE s.page_id = p.id AND s.block_id = '') AS views
      FROM pages p ORDER BY p.created_at DESC LIMIT 12`,
    ),
    countries: db
      .prepare(
        `SELECT country, SUM(views) AS views FROM daily_stats WHERE block_id = '' AND day >= ? GROUP BY country HAVING SUM(views) > 0
        ORDER BY views DESC LIMIT 10`,
      )
      .bind(sinceDay),
    reportList: db.prepare(`SELECT handle, reason, created_at AS createdAt FROM reports ORDER BY created_at DESC LIMIT 10`),
    jobs: db.prepare(`SELECT COUNT(*) AS waiting, COALESCE(SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END), 0) AS retrying FROM connection_jobs`),
    signIns: db.prepare(`SELECT COUNT(*) AS n FROM login_tokens WHERE created_at >= ?`).bind(todayStart),
    ai: db
      .prepare(`SELECT key, count FROM usage_counters WHERE day = ? AND key IN (${AI_KEYS.map(() => "?").join(", ")})`)
      .bind(dayOf(now), ...AI_KEYS),
  };
  const names = Object.keys(queries) as (keyof typeof queries)[];
  const results = await db.batch<Record<string, unknown>>(Object.values(queries));
  const rows = (name: keyof typeof queries) => (results[names.indexOf(name)]?.results ?? []) as Record<string, unknown>[];
  const one = (name: keyof typeof queries) => rows(name)[0] ?? {};
  const num = (v: unknown) => Number(v ?? 0) || 0;
  const pairOf = (name: keyof typeof queries): Pair => ({ now: num(one(name).now), before: num(one(name).before) });

  const totals = one("totals");
  const pagesByDay = new Map(rows("pagesByDay").map((r) => [String(r.day), num(r.n)]));
  const statsByDay = new Map(rows("statsByDay").map((r) => [String(r.day), { views: num(r.views), clicks: num(r.clicks) }]));
  const ai = new Map(rows("ai").map((r) => [String(r.key), num(r.count)]));
  const jobs = one("jobs");

  return {
    days,
    dayList,
    generatedAt: now,
    totals: {
      accounts: num(totals.accounts),
      pages: num(totals.pages),
      pagesWithBlocks: num(totals.pagesWithBlocks),
      blocks: num(totals.blocks),
      subscribers: num(totals.subscribers),
      signedIn30: num(totals.signedIn),
    },
    range: {
      accounts: pairOf("accounts"),
      pages: pairOf("pages"),
      edited: pairOf("edited"),
      views: pairOf("views"),
      clicks: pairOf("clicks"),
      subscribers: pairOf("subscribers"),
      messages: pairOf("messages"),
      reports: pairOf("reports"),
      viewedPages: pairOf("viewedPages"),
    },
    daily: dayList.map((day) => ({ day, pages: pagesByDay.get(day) ?? 0, ...(statsByDay.get(day) ?? { views: 0, clicks: 0 }) })),
    topPages: rows("topPages").map((r) => ({ handle: String(r.handle), name: String(r.name ?? ""), views: num(r.views), clicks: num(r.clicks) })),
    newestPages: rows("newestPages").map((r) => ({
      handle: String(r.handle),
      name: String(r.name ?? ""),
      createdAt: num(r.createdAt),
      blocks: num(r.blocks),
      views: num(r.views),
    })),
    countries: rows("countries").map((r) => ({ country: String(r.country ?? ""), views: num(r.views) })),
    health: {
      reports: rows("reportList").map((r) => ({ handle: String(r.handle), reason: String(r.reason), createdAt: num(r.createdAt) })),
      deliveries: { waiting: num(jobs.waiting), retrying: num(jobs.retrying) },
      signInRequestsToday: num(one("signIns").n),
      aiToday: AI_KEYS.map((key) => ({ key, count: ai.get(key) ?? 0 })),
    },
  };
}
