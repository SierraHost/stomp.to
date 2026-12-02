import { and, desc, eq, gte, sql, sum } from "drizzle-orm";
import { randomToken } from "../auth/crypto";
import { type Db, getDb } from "../db/client";
import { dailyStats, pages, users, weeklySummaries } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { type AiLike, aiOf, SUMMARY_MODEL } from "./ai";
import { newTracker } from "./emailLog";
import { emailHtml, sendMail } from "./mail";
import { ownedPageCount } from "./members";
import { getStats, getStatsRange, isoDay } from "./stats";
import { countContactsSince } from "./contacts";
import { CAPS, takeUsage } from "./usage";
import { hostOf } from "../origin";

export const WEEKLY_CRON = "0 15 * * MON";
/** Email Sending includes 3,000 emails a month; this keeps the Monday summaries well inside it. */
export const MAX_DIGESTS_PER_WEEK = 500;

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The Monday that starts the 7 days a summary covers: the week before `now`'s week. */
export function weekStart(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - sinceMonday - 7);
  return iso(d);
}

export type WeekFacts = {
  name: string;
  handle: string;
  views: number;
  clicks: number;
  previousViews: number;
  previousClicks: number;
  /** The same seven days a year earlier (364 days back, so weekdays line up); 0 when the page is newer. */
  lastYearViews: number;
  lastYearClicks: number;
  topLinks: { label: string; clicks: number }[];
  topCountries: { country: string; views: number }[];
  /** New contacts in the last 7 days (swaps, scans and the rest: services/contacts.ts). */
  contacts: number;
};

export async function weekFacts(db: Db, page: { id: string; handle: string; displayName: string }): Promise<WeekFacts> {
  const yearAgo = (days: number) => isoDay(Date.now() - (364 + days) * 86_400_000);
  const [week, fortnight, lastYear, contacts] = await Promise.all([
    getStats(db, page.id, 7),
    getStats(db, page.id, 14),
    getStatsRange(db, page.id, yearAgo(6), yearAgo(0)),
    countContactsSince(db, page.id, Date.now() - 7 * 86_400_000),
  ]);
  return {
    name: page.displayName || page.handle,
    handle: page.handle,
    views: week.totals.views,
    clicks: week.totals.clicks,
    previousViews: fortnight.totals.views - week.totals.views,
    previousClicks: fortnight.totals.clicks - week.totals.clicks,
    lastYearViews: lastYear.totals.views,
    lastYearClicks: lastYear.totals.clicks,
    topLinks: week.blocks.slice(0, 3).map((b) => ({ label: b.label, clicks: b.clicks })),
    topCountries: week.countries.slice(0, 3),
    contacts,
  };
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** The summary without AI: used when Workers AI is unavailable, over its cap, or returns nothing usable. */
export function plainSummary(f: WeekFacts): string {
  const change =
    f.previousViews > 0 ? ` That's ${f.views >= f.previousViews ? "up" : "down"} from ${plural(f.previousViews, "view")} the week before.` : "";
  const top = f.topLinks[0] ? ` Your top link was "${f.topLinks[0].label}" with ${plural(f.topLinks[0].clicks, "click")}.` : " Nobody clicked a link yet, so try putting your most important link first.";
  const year = f.lastYearViews > 0 ? ` The same week last year it had ${plural(f.lastYearViews, "view")}.` : "";
  const met = f.contacts > 0 ? ` You got ${plural(f.contacts, "new contact")}.` : "";
  return `Your page had ${plural(f.views, "view")} and ${plural(f.clicks, "click")} this week.${change}${year}${top}${met}`;
}

const SUMMARY_SYSTEM = `You write a short weekly note to a creator about their link-in-bio page's stats. Speak to them directly as "you".
Write 2 or 3 plain sentences: the most important change, then one concrete suggestion based only on the data.
No greeting, no sign-off, no emoji, no markdown. Use only the numbers given; never invent any.`;

export async function writeSummary(ai: AiLike | null, db: Db, f: WeekFacts): Promise<string> {
  if (!ai || !(await takeUsage(db, "ai:summary", CAPS.aiSummariesTotal))) return plainSummary(f);
  try {
    const out = (await ai.run(SUMMARY_MODEL, {
      messages: [
        { role: "system", content: SUMMARY_SYSTEM },
        { role: "user", content: JSON.stringify(f) },
      ],
      max_tokens: 160,
      temperature: 0.4,
    })) as { response?: unknown };
    const text = typeof out?.response === "string" ? out.response.replace(/[*_#`]/g, "").replace(/\s+/g, " ").trim() : "";
    return text.length >= 20 ? text.slice(0, 600) : plainSummary(f);
  } catch (e) {
    console.error("Workers AI summary failed", e);
    return plainSummary(f);
  }
}

export async function latestSummary(db: Db, pageId: string): Promise<{ weekStart: string; text: string } | null> {
  const row = await db.query.weeklySummaries.findFirst({ where: eq(weeklySummaries.pageId, pageId), orderBy: desc(weeklySummaries.weekStart) });
  return row ? { weekStart: row.weekStart, text: row.text } : null;
}

const unsubscribeUrl = (origin: string, userId: string, token: string) => `${origin}/digest/off?u=${encodeURIComponent(userId)}&t=${encodeURIComponent(token)}`;

/**
 * Monday job: for each page with views last week whose owner hasn't opted out, writes the summary,
 * stores it (so the editor and the owner's AI can show it) and emails it. Re-running the same week
 * skips pages that already have a summary. Each email opens its page's stats (/stats?page=<handle>), so
 * someone who owns several pages, and gets one email per page each naming its page, lands on the right one.
 * The opt-out covers them all.
 */
export async function runWeeklyDigest(env: Env, now: Date, origin: string): Promise<{ sent: number; stored: number }> {
  const db = getDb(env.DB);
  const ai = aiOf(env);
  const week = weekStart(now);
  const active = await db
    .select({ pageId: dailyStats.pageId, views: sum(dailyStats.views).mapWith(Number) })
    .from(dailyStats)
    .where(and(gte(dailyStats.day, week), eq(dailyStats.blockId, "")))
    .groupBy(dailyStats.pageId)
    .having(sql`sum(${dailyStats.views}) > 0`)
    .orderBy(desc(sum(dailyStats.views)))
    .limit(MAX_DIGESTS_PER_WEEK * 2);

  let sent = 0;
  let stored = 0;
  for (const { pageId } of active) {
    if (sent >= MAX_DIGESTS_PER_WEEK) break;
    const [row] = await db
      .select({ id: pages.id, handle: pages.handle, displayName: pages.displayName, userId: users.id, email: users.email, optOut: users.digestOptOut, token: users.digestToken })
      .from(pages)
      .innerJoin(users, eq(users.id, pages.userId))
      .where(eq(pages.id, pageId));
    if (!row) continue;
    const done = await db.query.weeklySummaries.findFirst({ where: and(eq(weeklySummaries.pageId, pageId), eq(weeklySummaries.weekStart, week)) });
    if (done) continue;

    const facts = await weekFacts(db, row);
    const text = await writeSummary(ai, db, facts);
    await db.insert(weeklySummaries).values({ pageId, weekStart: week, text, createdAt: Date.now() }).onConflictDoNothing();
    stored++;
    if (row.optOut) continue;

    let token = row.token;
    if (!token) {
      token = randomToken();
      await db.update(users).set({ digestToken: token }).where(eq(users.id, row.userId));
    }
    const off = unsubscribeUrl(origin, row.userId, token);
    const several = (await ownedPageCount(db, row.userId)) > 1;
    // Opens and clicks are counted for the email log on /admin (services/emailLog.ts).
    const tracker = newTracker(origin);
    const statsUrl = tracker.link(`/stats?page=${encodeURIComponent(row.handle)}`);
    const statsLines = [
      `Views: ${facts.views.toLocaleString("en-US")} (week before: ${facts.previousViews.toLocaleString("en-US")})`,
      `Clicks: ${facts.clicks.toLocaleString("en-US")} (week before: ${facts.previousClicks.toLocaleString("en-US")})`,
      ...(facts.lastYearViews > 0 ? [`Same week last year: ${facts.lastYearViews.toLocaleString("en-US")} views, ${facts.lastYearClicks.toLocaleString("en-US")} clicks`] : []),
      ...facts.topLinks.map((l, i) => `${i + 1}. ${l.label}: ${l.clicks.toLocaleString("en-US")} clicks`),
    ];
    try {
      const delivered = await sendMail(env, {
        kind: "weekly",
        userId: row.userId,
        trackId: tracker.id,
        from: "team",
        to: row.email,
        subject: `${several ? `Your week on ${hostOf(origin)}/${row.handle}` : "Your stomp.to week"}: ${plural(facts.views, "view")}, ${plural(facts.clicks, "click")}`,
        text: `${text}\n\n${statsLines.join("\n")}\n\nFull stats: ${statsUrl}\n\nStop these Monday emails: ${off}`,
        html: emailHtml({
          title: `Your week on ${hostOf(origin)}/${row.handle}`,
          paragraphs: [text, statsLines.join("\n")],
          button: { label: "See your stats", url: statsUrl },
          footer: `You get this every Monday because you have a stomp.to page. Stop these emails: ${off}`,
          pixel: tracker.pixel,
        }),
        headers: { "List-Unsubscribe": `<${off}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      });
      if (delivered) sent++;
    } catch (e) {
      console.error("Weekly summary email failed", pageId, e);
    }
  }
  return { sent, stored };
}

/** Turns the Monday summary email on or off; the unsubscribe link proves who it is with the user's token. */
export async function setDigest(db: Db, userId: string, on: boolean): Promise<void> {
  await db.update(users).set({ digestOptOut: !on }).where(eq(users.id, userId));
}

export async function unsubscribeDigest(db: Db, userId: string, token: string): Promise<void> {
  const user = await db.query.users.findFirst({ columns: { digestToken: true }, where: eq(users.id, userId) });
  if (!user?.digestToken || !token || user.digestToken !== token) throw new ServiceError("invalid_token");
  await setDigest(db, userId, false);
}
