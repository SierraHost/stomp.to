import { and, asc, count, desc, eq, inArray, isNotNull, lte, ne, sql } from "drizzle-orm";
import { AUDIENCE_KINDS, type AudienceKind, type BackfillView, type ConnectionView } from "../../shared/connections";
import { type Db, getDb, newId } from "../db/client";
import { connectionBackfills, connections, contacts, messages, pages, subscribers } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { hostOf } from "../origin";
import { accountOf, type ConnectionActor, connectionOnPage, contactKindsReady, listConnections, mailchimpFetch, nameFieldsOf, open, optInOf, pagesCoveredBy, reason, sendsOf } from "./connections";
import { batchOps, mergePeople, pageTag } from "./mailchimp";
import { CAPS, refundUsage, takeLock, takeUsage } from "./usage";

/**
 * "Send everyone so far": sends the people a Mailchimp connection would have sent, had it been there from the start,
 * through Mailchimp's batch API. One run at a time per connection, CAPS.sendAllsPerConnection runs a day.
 *
 * A run sends only who was there when it started (anyone after goes the live way, services/connections.ts), in chunks
 * of BACKFILL_CHUNK rows: subscribers first, then swaps, contacts and message senders. Each chunk is two batches, one that
 * adds members and one that tags them, as Mailchimp doesn't run a batch in order. Someone already in the audience keeps
 * their status and fields and only gains tags, and a run never changes anyone's status.
 *
 * A run moves forward each time the editor's list of connections loads (at most every RECHECK_MS) and on the hourly cron
 * (runBackfills). It gives up after MAX_TRIES failed calls in a row, or when Mailchimp hasn't finished a batch in a day.
 */
export const BACKFILL_CHUNK = 5_000;
const RECHECK_MS = 15_000;
const MAX_TRIES = 5;
const BATCH_TIMEOUT_MS = 24 * 3_600_000;
/** Pages read in one query: D1 binds up to 100 values in a statement. */
const PAGE_GROUP = 50;

let chunkSize = BACKFILL_CHUNK;
/** Tests make chunks small, to see a run cross them. null puts it back. */
export function setBackfillChunkForTests(n: number | null) {
  chunkSize = n ?? BACKFILL_CHUNK;
}

type Run = typeof connectionBackfills.$inferSelect;
type ConnectionRow = typeof connections.$inferSelect;
/** Where a run is: the kind (an index into its sends), then the page and row it's past. Rows go by page id, then id. */
type Cursor = { k: number; page: string; after: string };
type Person = { id: string; pageId: string; what: AudienceKind; email: string; name: string | null };

const START: Cursor = { k: 0, page: "", after: "" };
const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
const duplicate = (e: unknown) => /UNIQUE constraint failed/i.test(`${String(e)} ${String((e as { cause?: unknown })?.cause ?? "")}`);
const n = (x: number) => x.toLocaleString("en-US");

export const backfillView = (r: Run): BackfillView => ({
  status: r.status,
  done: r.done,
  total: r.total,
  added: r.added,
  existing: r.existing,
  refused: r.refused,
  error: r.error,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
});

// --- Who a run sends -----------------------------------------------------------------------------

const groupsOf = (ids: string[]) => Array.from({ length: Math.ceil(ids.length / PAGE_GROUP) }, (_, i) => ids.slice(i * PAGE_GROUP, (i + 1) * PAGE_GROUP));

/** One kind's people on these pages from before `startedAt`, after `from`, by page id then id. Only people with an email. */
async function readKind(db: Db, what: AudienceKind, pageIds: string[], startedAt: number, from: { page: string; after: string }, limit: number): Promise<Person[]> {
  const out: Person[] = [];
  for (const group of groupsOf(pageIds)) {
    if (out.length >= limit) break;
    if (group.at(-1)! < from.page) continue;
    const left = limit - out.length;
    if (what === "subscribers") {
      const rows = await db
        .select({ id: subscribers.id, pageId: subscribers.pageId, email: subscribers.email })
        .from(subscribers)
        .where(and(inArray(subscribers.pageId, group), eq(subscribers.status, "confirmed"), lte(subscribers.confirmedAt, startedAt), sql`(${subscribers.pageId}, ${subscribers.id}) > (${from.page}, ${from.after})`))
        .orderBy(asc(subscribers.pageId), asc(subscribers.id))
        .limit(left);
      out.push(...rows.map((r) => ({ ...r, what, name: null })));
    } else if (what === "messages") {
      const rows = await db
        .select({ id: messages.id, pageId: messages.pageId, email: messages.fromEmail, name: messages.fromName })
        .from(messages)
        .where(and(inArray(messages.pageId, group), lte(messages.createdAt, startedAt), sql`(${messages.pageId}, ${messages.id}) > (${from.page}, ${from.after})`))
        .orderBy(asc(messages.pageId), asc(messages.id))
        .limit(left);
      out.push(...rows.map((r) => ({ ...r, what })));
    } else {
      const rows = await db
        .select({ id: contacts.id, pageId: contacts.pageId, email: contacts.email, name: contacts.name })
        .from(contacts)
        .where(and(inArray(contacts.pageId, group), contactsOf(what), lte(contacts.createdAt, startedAt), sql`(${contacts.pageId}, ${contacts.id}) > (${from.page}, ${from.after})`))
        .orderBy(asc(contacts.pageId), asc(contacts.id))
        .limit(left);
      out.push(...rows.map((r) => ({ ...r, email: r.email ?? "", what })));
    }
  }
  return out;
}

/** Swaps are contacts from a swap; contacts are the rest (scanned, added by hand, from a message or by AI). With an email. */
const contactsOf = (what: "swaps" | "contacts") =>
  and(isNotNull(contacts.email), ne(contacts.email, ""), what === "swaps" ? eq(contacts.source, "swap") : inArray(contacts.source, ["scan", "manual", "message", "mcp"]));

/** How many rows a run will send: every kind it sends, on every page, from before `startedAt`. */
async function countAll(db: Db, sends: AudienceKind[], pageIds: string[], startedAt: number): Promise<number> {
  let total = 0;
  for (const what of sends) {
    for (const group of groupsOf(pageIds)) {
      const where =
        what === "subscribers"
          ? db.select({ n: count() }).from(subscribers).where(and(inArray(subscribers.pageId, group), eq(subscribers.status, "confirmed"), lte(subscribers.confirmedAt, startedAt)))
          : what === "messages"
            ? db.select({ n: count() }).from(messages).where(and(inArray(messages.pageId, group), lte(messages.createdAt, startedAt)))
            : db.select({ n: count() }).from(contacts).where(and(inArray(contacts.pageId, group), contactsOf(what), lte(contacts.createdAt, startedAt)));
      total += (await where)[0]?.n ?? 0;
    }
  }
  return total;
}

/**
 * Up to `limit` rows from `cursor`, and where the next chunk starts. `sends` are the run's kinds as it started (the
 * cursor counts in them); a kind not in `now`, the connection's kinds today, is passed over.
 */
async function readChunk(db: Db, sends: AudienceKind[], now: ReadonlySet<AudienceKind>, pageIds: string[], startedAt: number, cursor: Cursor, limit: number): Promise<{ rows: Person[]; next: Cursor }> {
  const rows: Person[] = [];
  let at = cursor;
  while (at.k < sends.length && rows.length < limit) {
    if (!now.has(sends[at.k]!)) {
      at = { k: at.k + 1, page: "", after: "" };
      continue;
    }
    const want = limit - rows.length;
    const got = await readKind(db, sends[at.k]!, pageIds, startedAt, at, want);
    rows.push(...got);
    if (got.length < want) at = { k: at.k + 1, page: "", after: "" };
    else at = { k: at.k, page: got.at(-1)!.pageId, after: got.at(-1)!.id };
  }
  return { rows, next: at };
}

/**
 * The pages a run still sends from: those it started with that the connection still covers. One covering several
 * pages stops at once on a page its maker can no longer admin.
 */
async function pagesStillSent(db: Db, run: Run, accountWide: boolean): Promise<string[]> {
  const started = JSON.parse(run.pagesJson) as string[];
  if (!accountWide) return started;
  const now = new Set(await pagesCoveredBy(db, run.connectionId));
  return started.filter((id) => now.has(id));
}

/** Each page's tag for a kind, "stomp.to/maya" or "stomp.to/maya swap" (pageTag), for one covering several pages. */
async function pageTags(db: Db, pageIds: string[], origin: string): Promise<(pageId: string, what: AudienceKind) => string> {
  const host = hostOf(origin);
  const handles = new Map<string, string>();
  for (let i = 0; i < pageIds.length; i += 90) {
    for (const p of await db.select({ id: pages.id, handle: pages.handle }).from(pages).where(inArray(pages.id, pageIds.slice(i, i + 90)))) handles.set(p.id, p.handle);
  }
  return (pageId, what) => pageTag(`${host}/${handles.get(pageId) ?? ""}`, what);
}

/** The kinds a run sends, in the order it sends them. */
const sendsOfRun = (run: Run) => AUDIENCE_KINDS.filter((k) => run.sends.split(",").includes(k));

// --- Starting and moving a run -------------------------------------------------------------------

async function runningRun(db: Db, connectionId: string): Promise<Run | undefined> {
  return db.query.connectionBackfills.findFirst({ where: and(eq(connectionBackfills.connectionId, connectionId), eq(connectionBackfills.status, "running")) });
}

const alreadySending = (r: Run | undefined) => new ServiceError("conflict", r ? `Already sending: ${n(r.done)} of ${n(r.total)} so far.` : "Already sending everyone so far.");

/**
 * Starts sending everyone so far through a Mailchimp connection, and takes its first step. Refused, in this order: not
 * Mailchimp; migration 0017 not applied; a run already going; three runs today; nobody to send.
 */
export async function startBackfill(env: Env, pageId: string, connectionId: string, actor: ConnectionActor, origin: string): Promise<BackfillView> {
  const db = getDb(env.DB);
  const conn = await connectionOnPage(db, pageId, connectionId);
  if (conn.kind !== "mailchimp") throw new ServiceError("invalid_input", "Only Mailchimp connections can send everyone so far.");
  const account = await accountOf(db, connectionId);
  if (account && account.userId !== actor.userId) throw new ServiceError("unauthorized", "Only the person who added this connection can change it.");
  if (!(await contactKindsReady(env))) throw new ServiceError("not_ready", "Sending everyone so far is almost ready. Try again in a little while.");
  const going = await runningRun(db, connectionId);
  if (going) throw alreadySending(going);
  const capKey = `sendall:${connectionId}`;
  if (!(await takeUsage(db, capKey, CAPS.sendAllsPerConnection))) {
    throw new ServiceError("rate_limited", `Send everyone so far can run ${CAPS.sendAllsPerConnection} times a day for each connection. Try again tomorrow.`);
  }
  const now = Date.now();
  const sends = sendsOf(JSON.parse(conn.settingsJson) as Record<string, string>);
  const pageIds = account ? await pagesCoveredBy(db, connectionId) : [pageId];
  const total = await countAll(db, sends, pageIds, now);
  if (!total) {
    await refundUsage(db, capKey);
    throw new ServiceError("invalid_input", "There's no one to send yet.");
  }
  const id = newId();
  try {
    await db.insert(connectionBackfills).values({
      id,
      connectionId,
      status: "running",
      phase: "add",
      pagesJson: JSON.stringify(pageIds.toSorted()),
      sends: sends.join(","),
      optIn: optInOf(JSON.parse(conn.settingsJson) as Record<string, string>),
      cursorJson: JSON.stringify(START),
      total,
      startedBy: actor.userId,
      startedAt: now,
      checkedAt: now,
    });
  } catch (e) {
    if (!duplicate(e)) throw e;
    // Started a moment ago, from another tab: that run is the one.
    await refundUsage(db, capKey);
    throw alreadySending(await runningRun(db, connectionId));
  }
  await advanceBackfill(env, id, origin);
  const run = await db.query.connectionBackfills.findFirst({ where: eq(connectionBackfills.id, id) });
  return backfillView(run!);
}

/**
 * One step of a run, under a short lock so two steps never send the same chunk: check the batch that's out; when it's
 * done, send the next (the chunk's tags after its members, or the next chunk); with nothing left, it's done.
 */
export async function advanceBackfill(env: Env, backfillId: string, origin: string): Promise<void> {
  const db = getDb(env.DB);
  const release = await takeLock(db, `backfill:${backfillId}`, 60_000);
  if (!release) return;
  try {
    await step(env, db, backfillId, origin);
  } finally {
    await release();
  }
}

async function step(env: Env, db: Db, backfillId: string, origin: string): Promise<void> {
  let run = await db.query.connectionBackfills.findFirst({ where: eq(connectionBackfills.id, backfillId) });
  if (!run || run.status !== "running") return;
  const conn: ConnectionRow | undefined = await db.query.connections.findFirst({ where: eq(connections.id, run.connectionId) });
  if (!conn) return;
  const settings = JSON.parse(conn.settingsJson) as Record<string, string>;
  const apiKey = (await open(env, conn.secretEnc)).apiKey!;
  const now = Date.now();
  const id = run.id;
  const save = async (set: Partial<Run>) => {
    await db
      .update(connectionBackfills)
      .set(set)
      .where(and(eq(connectionBackfills.id, id), eq(connectionBackfills.status, "running")));
    run = { ...run!, ...set };
  };
  const failure = async (error: string) => {
    const tries = run!.tries + 1;
    await save({ tries, error: error.slice(0, 400), checkedAt: now, ...(tries >= MAX_TRIES && { status: "failed" as const, finishedAt: now }) });
  };
  /** The chunk's two batches are done: count it and move on. `tagErrors` are people Mailchimp didn't take at all. */
  const chunkDone = (r: Run, tagErrors: number): Partial<Run> => ({
    added: r.added + Math.max(0, r.chunkOps - r.chunkErrors),
    existing: r.existing + Math.max(0, r.chunkErrors - tagErrors),
    refused: r.refused + Math.min(tagErrors, r.chunkErrors),
    done: r.done + r.chunkRows,
    cursorJson: r.nextCursorJson ?? r.cursorJson,
    nextCursorJson: null,
    phase: "add",
    batchId: null,
    batchAt: null,
    chunkRows: 0,
    chunkOps: 0,
    chunkErrors: 0,
  });
  try {
    for (let moves = 0; moves < 4; moves++) {
      if (run.batchId) {
        const res = await mailchimpFetch(apiKey, `/batches/${encodeURIComponent(run.batchId)}`);
        if (!res.ok) return failure(await reason(res, "Mailchimp"));
        const batch = (await res.json()) as { status?: string; errored_operations?: number };
        if (batch.status !== "finished") {
          if (now - (run.batchAt ?? now) > BATCH_TIMEOUT_MS) return save({ status: "failed", error: "Mailchimp didn't finish. Try again.", finishedAt: now, checkedAt: now });
          return save({ checkedAt: now, tries: 0 });
        }
        const errored = batch.errored_operations ?? 0;
        await save(run.phase === "add" ? { chunkErrors: errored, phase: "tag", batchId: null, batchAt: null, tries: 0, error: null, checkedAt: now } : { ...chunkDone(run, errored), tries: 0, error: null, checkedAt: now });
        continue;
      }
      // The kinds it started with that the connection still sends: one the owner unticks stops at once.
      const sends = sendsOfRun(run);
      const stillSent = new Set(sendsOf(settings));
      const accountWide = !!(await accountOf(db, run.connectionId));
      const pageIds = await pagesStillSent(db, run, accountWide);
      const { rows, next } = await readChunk(db, sends, stillSent, pageIds, run.startedAt, JSON.parse(run.cursorJson) as Cursor, chunkSize);
      if (!rows.length) {
        if (run.phase === "add") return save({ status: "done", finishedAt: now, checkedAt: now, tries: 0, error: null });
        // The chunk's people went (deleted) between its two batches: there's no one left to tag.
        await save({ ...chunkDone(run, 0), checkedAt: now });
        continue;
      }
      const pageTag = accountWide ? await pageTags(db, [...new Set(rows.map((r) => r.pageId))], origin) : null;
      // Whether Mailchimp asks people first stays as it was when the run started.
      const people = mergePeople(rows, { optIn: run.optIn, nameFields: nameFieldsOf(settings), pageTag });
      const operations = await batchOps(settings.listId!, people, run.phase);
      const res = await mailchimpFetch(apiKey, "/batches", { method: "POST", body: JSON.stringify({ operations }) });
      if (!res.ok) return failure(await reason(res, "Mailchimp"));
      const batch = (await res.json()) as { id?: string };
      if (!batch.id) return failure("Mailchimp didn't say which batch it started.");
      return save({
        batchId: batch.id,
        batchAt: now,
        checkedAt: now,
        tries: 0,
        error: null,
        ...(run.phase === "add" && { chunkRows: rows.length, chunkOps: operations.length, nextCursorJson: JSON.stringify(next) }),
      });
    }
  } catch (e) {
    if (e instanceof ServiceError) return failure(e.message);
    throw e;
  }
}

/** Moves every running run one step (the hourly cron), however recently it was checked: at most 50 a run. */
export async function runBackfills(env: Env, origin: string): Promise<{ advanced: number }> {
  const db = getDb(env.DB);
  let running: { id: string }[];
  try {
    running = await db.select({ id: connectionBackfills.id }).from(connectionBackfills).where(eq(connectionBackfills.status, "running")).orderBy(asc(connectionBackfills.checkedAt)).limit(50);
  } catch (e) {
    if (missingTable(e)) return { advanced: 0 };
    throw e;
  }
  let advanced = 0;
  for (const r of running) {
    try {
      await advanceBackfill(env, r.id, origin);
      advanced++;
    } catch (e) {
      console.error(`Send everyone so far: run ${r.id} didn't move: ${String((e as { cause?: unknown })?.cause ?? e).slice(0, 300)}`);
    }
  }
  return { advanced };
}

/** Each connection's latest run, by connection id. Before migration 0017 there are none. */
async function latestRuns(db: Db, ids: string[]): Promise<Map<string, Run>> {
  const out = new Map<string, Run>();
  try {
    await Promise.all(
      ids.map(async (id) => {
        const run = await db.query.connectionBackfills.findFirst({ where: eq(connectionBackfills.connectionId, id), orderBy: desc(connectionBackfills.startedAt) });
        if (run) out.set(id, run);
      }),
    );
  } catch (e) {
    if (!missingTable(e)) throw e;
  }
  return out;
}

/**
 * The page's connections with how sending everyone so far is going on each. A run not checked in the last RECHECK_MS
 * takes a step after the answer (later.ts), so an open editor moves it along.
 */
export async function connectionsWithProgress(env: Env, pageId: string, viewerId: string, origin: string): Promise<ConnectionView[]> {
  const db = getDb(env.DB);
  const list = await listConnections(db, pageId, viewerId);
  const runs = await latestRuns(
    db,
    list.filter((c) => c.kind === "mailchimp").map((c) => c.id),
  );
  const due = [...runs.values()].filter((r) => r.status === "running" && (r.checkedAt ?? 0) < Date.now() - RECHECK_MS);
  if (due.length) {
    await later("Moving send everyone so far along", async () => {
      for (const r of due) {
        try {
          await advanceBackfill(env, r.id, origin);
        } catch (e) {
          console.error(`Send everyone so far: run ${r.id} didn't move: ${String((e as { cause?: unknown })?.cause ?? e).slice(0, 300)}`);
        }
      }
    });
  }
  return list.map((c) => {
    const run = runs.get(c.id);
    return run ? { ...c, backfill: backfillView(run) } : c;
  });
}

/** Starts sending everyone so far, and answers with the connection as the editor shows it (with the run). */
export async function sendEveryoneSoFar(env: Env, pageId: string, connectionId: string, actor: ConnectionActor, origin: string): Promise<ConnectionView> {
  const backfill = await startBackfill(env, pageId, connectionId, actor, origin);
  const conn = (await listConnections(getDb(env.DB), pageId, actor.userId)).find((c) => c.id === connectionId);
  if (!conn) throw new ServiceError("not_found", "That connection doesn't exist.");
  return { ...conn, backfill };
}
