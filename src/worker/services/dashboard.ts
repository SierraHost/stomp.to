import { eq, inArray } from "drizzle-orm";
import { getDb } from "../db/client";
import { pages, users } from "../db/schema";
import type { Env } from "../env";
import { accessiblePages, type Role, type StaffLinks } from "./members";
import { highestPlan, type Plan, plansOfPages } from "./plans";

/**
 * One row of "All my pages" (GET /api/pages, and the list_pages AI tool): a page this person can manage, who owns it,
 * their role on it (and, when it comes through an Agency staff link, that account's email), its plan, and its numbers.
 * Days are UTC: 7 days is today and the 6 before. On a page that requires a passkey this session or app doesn't have,
 * every number and the last change are null (`locked`); editors don't see subscriber counts.
 */
export type PageRow = {
  pageId: string;
  handle: string;
  name: string;
  owner: string;
  role: Role;
  staffFor: string | null;
  plan: Plan;
  locked: boolean;
  views7: number | null;
  clicks7: number | null;
  views30: number | null;
  clicks30: number | null;
  subscribers: number | null;
  lastChange: { at: number; email: string; action: string } | null;
};

/** D1 takes at most 100 bound parameters a query: ids are read this many at a time. */
const CHUNK = 90;
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
async function orEmpty<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}
const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

type Numbers = { views7: number; clicks7: number; views30: number; clicks30: number };

/** Every page this person can manage, with its numbers: one grouped read per table, in chunks. */
export async function listMyPages(env: Env, userId: string, locked: (pageId: string) => Promise<boolean>, now = Date.now(), links?: StaffLinks): Promise<PageRow[]> {
  const db = getDb(env.DB);
  const list = await accessiblePages(db, userId, links);
  if (!list.length) return [];
  const ids = list.map((p) => p.pageId);
  const from7 = isoDay(now - 6 * DAY_MS);
  const from30 = isoDay(now - 29 * DAY_MS);

  const ownerOf = new Map<string, string>();
  const numbers = new Map<string, Numbers>();
  const subscribers = new Map<string, number>();
  const lastChange = new Map<string, PageRow["lastChange"]>();
  for (const part of chunks(ids)) {
    const [owners, stats, subs, changes] = await Promise.all([
      db.select({ pageId: pages.id, email: users.email }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(inArray(pages.id, part)),
      env.DB.prepare(
        "SELECT page_id AS pageId, " +
          "SUM(CASE WHEN day >= ? THEN views ELSE 0 END) AS views7, SUM(CASE WHEN day >= ? THEN clicks ELSE 0 END) AS clicks7, " +
          "SUM(views) AS views30, SUM(clicks) AS clicks30 " +
          `FROM daily_stats WHERE page_id IN (${marks(part.length)}) AND day >= ? AND block_id != 'qr' GROUP BY page_id`,
      )
        .bind(from7, from7, ...part, from30)
        .all<{ pageId: string } & Numbers>(),
      env.DB.prepare(`SELECT page_id AS pageId, COUNT(*) AS n FROM subscribers WHERE page_id IN (${marks(part.length)}) AND status = 'confirmed' GROUP BY page_id`)
        .bind(...part)
        .all<{ pageId: string; n: number }>(),
      orEmpty(
        () =>
          env.DB.prepare(
            "SELECT a.page_id AS pageId, a.at AS at, a.action AS action, u.email AS email FROM page_activity a JOIN users u ON u.id = a.user_id " +
              `WHERE a.page_id IN (${marks(part.length)}) AND a.at = (SELECT MAX(b.at) FROM page_activity b WHERE b.page_id = a.page_id)`,
          )
            .bind(...part)
            .all<{ pageId: string; at: number; action: string; email: string }>(),
        { results: [] } as unknown as D1Result<{ pageId: string; at: number; action: string; email: string }>,
      ),
    ]);
    for (const o of owners) ownerOf.set(o.pageId, o.email);
    for (const s of stats.results) numbers.set(s.pageId, { views7: Number(s.views7), clicks7: Number(s.clicks7), views30: Number(s.views30), clicks30: Number(s.clicks30) });
    for (const s of subs.results) subscribers.set(s.pageId, Number(s.n));
    for (const c of changes.results) if (!lastChange.has(c.pageId)) lastChange.set(c.pageId, { at: c.at, email: c.email, action: c.action });
  }
  // The emails of the accounts staff links come through.
  const accounts = [...new Set(list.map((p) => p.staffOf).filter((a): a is string => !!a))];
  const accountEmail = new Map<string, string>();
  for (const part of chunks(accounts)) for (const u of await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, part))) accountEmail.set(u.id, u.email);
  const plans = await plansOfPages(env, ids, now);

  const rows: PageRow[] = [];
  for (const p of list) {
    const closed = await locked(p.pageId);
    const n = numbers.get(p.pageId) ?? { views7: 0, clicks7: 0, views30: 0, clicks30: 0 };
    rows.push({
      pageId: p.pageId,
      handle: p.handle,
      name: p.displayName || p.handle,
      owner: ownerOf.get(p.pageId) ?? "",
      role: p.role,
      staffFor: p.staffOf ? (accountEmail.get(p.staffOf) ?? null) : null,
      plan: highestPlan(plans.get(p.pageId) ?? ["free"]),
      locked: closed,
      views7: closed ? null : n.views7,
      clicks7: closed ? null : n.clicks7,
      views30: closed ? null : n.views30,
      clicks30: closed ? null : n.clicks30,
      subscribers: closed || p.role === "editor" ? null : (subscribers.get(p.pageId) ?? 0),
      lastChange: closed ? null : (lastChange.get(p.pageId) ?? null),
    });
  }
  return rows;
}
