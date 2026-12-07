import { and, count, eq, sql } from "drizzle-orm";
import { isLive } from "../../shared/blocks";
import { isUpcoming, type MusicLink, musicServiceById } from "../../shared/music";
import { type Db, getDb } from "../db/client";
import { blocks, pages, releaseReminders } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { emailHtml, oneLine, sendMail } from "./mail";
import { matchRelease, type MusicData } from "./music";
import type { BlockView, PageView } from "./pages";
import { CAPS, takeUsage } from "./usage";
import { emailSchema, subscribe, type Via } from "./visitors";
import { linkOrigin } from "../origin";

/**
 * Release-day reminders: a music button with a release date counts down on the page, fans leave their
 * email once, and on release day the hourly job finds the release on streaming services and emails
 * each of them one time. Addresses are deleted as soon as their email goes out.
 */

type MusicBlock = Extract<BlockView, { type: "music" }>;

/** An upcoming release typed in by the owner: no streaming links or cover yet (both can come later). */
export function newRelease(input: { kind: "track" | "album"; title?: string; artist?: string }): MusicData {
  return { kind: input.kind, title: (input.title ?? "").slice(0, 100), artist: (input.artist ?? "").slice(0, 100), coverKey: null, links: [] };
}

/** The generic answer, the same whether or not the address had already asked. */
export const REMINDER_SAVED = "Done. We'll email you once, on release day. Nothing else.";

/** How many emails one hourly run sends at most (a big release finishes over a few runs). */
const SENDS_PER_RUN = 300;
/** Releases with no streaming links yet are searched again every hour for two days. */
const MATCH_TRIES = 48;

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

let releaseFetcher: typeof fetch | undefined;
/** Tests swap the network out. */
export function setReleaseFetcher(f: typeof fetch | undefined) {
  releaseFetcher = f;
}

const who = (page: Pick<PageView, "displayName" | "handle">) => page.displayName || page.handle;

/** An upcoming release on this page that visitors can see right now. */
function upcomingBlock(page: PageView, blockId: string): MusicBlock {
  const b = page.blocks.find((x) => x.id === blockId);
  if (!b || b.type !== "music" || !isLive(b)) throw new ServiceError("not_found", "That release isn't on this page.");
  if (!isUpcoming(b)) throw new ServiceError("invalid_input", `${b.title} is already out. Tap it to listen.`);
  return b;
}

/**
 * Saves a fan's address for one email when the release comes out. No confirmation email: it's a single
 * message they asked for, and it says how it got to them. With alsoSubscribe, the normal double opt-in
 * subscription starts too (that one sends its own confirmation).
 */
export async function remindMe(
  env: Env,
  page: PageView,
  blockId: string,
  rawEmail: string,
  via: Via,
  origin: string,
  opts: { alsoSubscribe?: boolean } = {},
): Promise<{ devLink?: string }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const block = upcomingBlock(page, blockId);
  const email = emailSchema.parse(rawEmail);
  const db = getDb(env.DB);
  if (!(await takeUsage(db, `remind:${page.id}`, CAPS.remindersPerPage))) {
    throw new ServiceError("rate_limited", "This page has had a lot of reminder requests today. Try again tomorrow.");
  }
  try {
    await db.insert(releaseReminders).values({ blockId: block.id, pageId: page.id, email, via, createdAt: Date.now() }).onConflictDoNothing();
  } catch (e) {
    if (missingTable(e)) throw new ServiceError("not_ready", "Reminders are almost ready. Try again in a little while.");
    throw e;
  }
  if (opts.alsoSubscribe && page.allowSubscribe) return subscribe(env, page, email, via, origin);
  return {};
}

/** Reminders waiting to be sent, per music button. Empty (and ready: false) before migration 0007. */
export async function pendingReminders(db: Db, pageId: string): Promise<{ ready: boolean; counts: Record<string, number> }> {
  try {
    const rows = await db
      .select({ blockId: releaseReminders.blockId, n: count() })
      .from(releaseReminders)
      .where(eq(releaseReminders.pageId, pageId))
      .groupBy(releaseReminders.blockId);
    return { ready: true, counts: Object.fromEntries(rows.map((r) => [r.blockId, r.n])) };
  } catch (e) {
    if (missingTable(e)) return { ready: false, counts: {} };
    throw e;
  }
}

function reminderMail(page: { displayName: string; handle: string }, data: { kind: string; title: string; artist: string; links: MusicLink[] }, email: string, origin: string) {
  const name = who(page);
  const url = `${origin}/${page.handle}`;
  const what = data.kind === "album" ? "album" : "song";
  const listen = data.links.map((l) => `${musicServiceById(l.service)?.name ?? "Listen"}: ${l.url}`);
  const footer = `You asked for one reminder on ${url}. This is the only email you'll get about it, and we've deleted your address.`;
  return {
    kind: "release-reminder",
    from: "login" as const,
    to: email,
    subject: oneLine(`Out now: ${data.title} by ${data.artist}`, 200),
    text: [`${data.title} by ${data.artist} is out now.`, "", ...(listen.length ? ["Listen:", ...listen, ""] : []), `Or open ${name}'s page: ${url}`, "", footer].join("\n"),
    html: emailHtml({
      title: `${data.title} is out now`,
      paragraphs: [`The ${what} by ${data.artist} you asked about is out.`, ...(listen.length ? [listen.join("\n")] : [])],
      button: { label: listen.length ? `Listen on ${name}'s page` : `Open ${name}'s page`, url },
      footer,
    }),
  };
}

type BlockData = Record<string, unknown>;

/**
 * The hourly job: for each music button whose release date has passed and isn't finished, adds the
 * streaming links it can find, then emails everyone who asked (and deletes their addresses). A release
 * is finished once every reminder is sent and it has links (or two days of searching found none).
 */
export async function runDueReleases(env: Env, origin: string, now = Date.now()): Promise<{ releases: number; sent: number; matched: number }> {
  const db = getDb(env.DB);
  const nowIso = new Date(now).toISOString();
  const due = await db
    .select({ id: blocks.id, pageId: blocks.pageId, dataJson: blocks.dataJson, handle: pages.handle, displayName: pages.displayName })
    .from(blocks)
    .innerJoin(pages, eq(pages.id, blocks.pageId))
    .where(
      and(
        eq(blocks.type, "music"),
        sql`json_extract(${blocks.dataJson}, '$.releaseAt') <= ${nowIso}`,
        sql`json_extract(${blocks.dataJson}, '$.releaseDone') IS NULL`,
      ),
    )
    .limit(20);
  let budget = SENDS_PER_RUN;
  let sent = 0;
  let matched = 0;
  for (const row of due) {
    const data = JSON.parse(row.dataJson) as BlockData;
    const kind = data.kind === "album" ? "album" : "track";
    let links = Array.isArray(data.links) ? (data.links as MusicLink[]) : [];
    const tries = typeof data.matchTries === "number" ? data.matchTries : 0;
    if (tries < MATCH_TRIES) {
      const found = await matchRelease(
        env,
        row.pageId,
        { kind, title: String(data.title ?? ""), artist: String(data.artist ?? ""), links, coverKey: typeof data.coverKey === "string" ? data.coverKey : null },
        { fetcher: releaseFetcher },
      );
      if (found.added) matched++;
      links = found.links;
      data.links = links;
      if (found.coverKey) data.coverKey = found.coverKey;
      data.matchTries = tries + 1;
    }

    let waiting: { email: string }[] = [];
    try {
      waiting = await db.select({ email: releaseReminders.email }).from(releaseReminders).where(eq(releaseReminders.blockId, row.id)).limit(budget + 1);
    } catch (e) {
      if (!missingTable(e)) throw e;
    }
    const batch = waiting.slice(0, budget);
    for (const r of batch) {
      try {
        await sendMail(env, reminderMail(row, { kind, title: String(data.title ?? ""), artist: String(data.artist ?? ""), links }, r.email, origin));
      } catch (e) {
        // One bad address shouldn't hold up the rest; it's dropped like the others.
        console.warn("release reminder failed", String(e));
      }
      await db.delete(releaseReminders).where(and(eq(releaseReminders.blockId, row.id), eq(releaseReminders.email, r.email)));
    }
    budget -= batch.length;
    sent += batch.length;
    data.remindersSent = (typeof data.remindersSent === "number" ? data.remindersSent : 0) + batch.length;
    const allSent = waiting.length <= batch.length;
    if (allSent && (links.length > 0 || (data.matchTries as number) >= MATCH_TRIES)) data.releaseDone = nowIso;
    await db.update(blocks).set({ dataJson: JSON.stringify(data) }).where(eq(blocks.id, row.id));
    if (budget <= 0) break;
  }
  return { releases: due.length, sent, matched };
}
