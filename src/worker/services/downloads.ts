/**
 * Buyers' downloads: /d/<order's token>/<file id>, served from the private FILES bucket only while the order is paid
 * (and, once its seller's page is gone, inside its 12 months), and never for a product taken down for breaking the rules. Buyers get the newest version of each file, and keep a
 * file the seller removed. Each download is logged (time, address, browser; kept 180 days as dispute evidence), and an
 * order's links stop for the rest of the UTC day after 30 downloads, to slow sharing. Audio and video play in parts
 * (Range); only a request from the first byte counts as a download.
 *
 * Also the store's daily sweep: old download logs, and files nobody can download any more.
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../db/client";
import { blocks, orderFiles } from "../db/schema";
import type { Env } from "../env";
import { orderByToken, type OrderRow, takenDownFile } from "./checkout";
import { readFiles, TAKEN_DOWN } from "./products";
import { storeRead } from "./store";

/** Downloads of one order in a UTC day; the next is refused until the day ends. */
export const DOWNLOADS_PER_DAY = 30;
/** How long a download's log line is kept (dispute evidence). */
export const DOWNLOAD_LOG_DAYS = 180;

const DAY = 86_400_000;

export const REFUNDED = "This purchase was refunded, so its downloads have stopped.";
export const PAUSED = "This purchase is under review, so its downloads are paused.";
export const ENDED = "These downloads have ended.";
export const BUSY = "This link has been used a lot today. It works again tomorrow.";

type DownloadEnv = Pick<Env, "DB" | "FILES">;

/** What a download link points at: nothing, a stopped order (and why), or a file to send. */
export type Download =
  | { kind: "missing" }
  | { kind: "stopped"; message: string }
  | { kind: "file"; order: OrderRow; key: string; name: string; type: string; size: number };

/** Why an order's links don't work (it isn't paid, or its 12 months after the page closed are over). */
function stopped(order: OrderRow): string {
  if (order.status === "refunded" || order.status === "lost") return REFUNDED;
  if (order.status === "disputed") return PAUSED;
  return ENDED;
}

/**
 * The versions of an order's file to try, newest first: the product's current version of it (matched by the file's id,
 * or by a key it had), if the product still has the file; then the version the order kept when it was paid.
 */
async function versions(env: DownloadEnv, order: OrderRow, file: { fileId: string; fileKey: string; name: string }): Promise<{ key: string; name: string }[]> {
  const kept = { key: file.fileKey, name: file.name };
  const ids = [order.blockId, order.bumpBlockId].filter((id): id is string => !!id);
  const rows = ids.length ? await getDb(env.DB).select({ dataJson: blocks.dataJson }).from(blocks).where(inArray(blocks.id, ids)) : [];
  for (const row of rows) {
    const now = readFiles(JSON.parse(row.dataJson) as Record<string, unknown>).find(
      (f) => (file.fileId && f.id === file.fileId) || f.key === file.fileKey || f.previousKeys.includes(file.fileKey),
    );
    if (now && now.key !== file.fileKey) return [{ key: now.key, name: now.name }, kept];
  }
  return [kept];
}

/** Looks up a download link: the order by its token, then the file, in its newest version that's in FILES. */
export async function findDownload(env: DownloadEnv, token: string, fileId: string, now = Date.now()): Promise<Download> {
  const db = getDb(env.DB);
  const order = token ? await orderByToken(db, token) : undefined;
  if (!order) return { kind: "missing" };
  if (order.status !== "paid" || (order.keepUntil !== null && order.keepUntil <= now)) return { kind: "stopped", message: stopped(order) };
  const file = fileId ? await db.select().from(orderFiles).where(and(eq(orderFiles.orderId, order.id), eq(orderFiles.fileId, fileId))).get() : undefined;
  if (!file) return { kind: "missing" };
  // A product taken down for breaking the rules loses its downloads at once (services/takedowns.ts).
  if (takenDownFile(order, file.fileKey)) return { kind: "stopped", message: TAKEN_DOWN };
  for (const v of await versions(env, order, file)) {
    const object = await env.FILES.head(v.key);
    if (object) return { kind: "file", order, key: v.key, name: v.name, type: object.httpMetadata?.contentType || "application/octet-stream", size: object.size };
  }
  return { kind: "missing" };
}

/** Audio and video play in a browser in parts (Range requests); other files are sent whole. */
export const playsInParts = (type: string) => type.startsWith("audio/") || type.startsWith("video/");

export type ByteRange = { offset: number; length: number };

/**
 * A single Range header's bytes of a `size`-byte file: null to send it whole (no header, several ranges, or one that
 * can't be read), "unsatisfiable" when it starts past the end (416).
 */
export function parseRange(header: string | null | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (!m[1] && !m[2])) return null;
  const [start, end] = [m[1] ? Number(m[1]) : null, m[2] ? Number(m[2]) : null];
  if ((start !== null && !Number.isSafeInteger(start)) || (end !== null && !Number.isSafeInteger(end))) return null;
  if (start === null) {
    // The last `end` bytes.
    if (!end || !size) return "unsatisfiable";
    const length = Math.min(end, size);
    return { offset: size - length, length };
  }
  if (start >= size) return "unsatisfiable";
  if (end !== null && end < start) return null;
  return { offset: start, length: Math.min(end ?? size - 1, size - 1) - start + 1 };
}

const dayStart = (now: number) => now - (now % DAY);

/**
 * Logs a download, unless the order already had DOWNLOADS_PER_DAY today (UTC): then nothing is logged and it's false.
 * One statement, so downloads at the same moment can't pass the limit together.
 */
export async function logDownload(env: Pick<Env, "DB">, orderId: string, key: string, who: { ip: string; userAgent: string }, now = Date.now()): Promise<boolean> {
  const res = await env.DB.prepare(
    "INSERT INTO downloads (order_id, file_key, at, ip, user_agent) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM downloads WHERE order_id = ? AND at >= ?) < ?",
  )
    .bind(orderId, key, now, who.ip.slice(0, 64), who.userAgent.slice(0, 300), orderId, dayStart(now), DOWNLOADS_PER_DAY)
    .run();
  return res.meta.changes > 0;
}

/** True while the order has downloads left today: the rest of a file that's playing doesn't count, but stops with the link. */
export async function underDailyLimit(env: Pick<Env, "DB">, orderId: string, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM downloads WHERE order_id = ? AND at >= ?").bind(orderId, dayStart(now)).first<{ n: number }>();
  return (row?.n ?? 0) < DOWNLOADS_PER_DAY;
}

/** A file's keys that nobody can download any more: every order holding it is past its 12 months, and its product is gone. */
const UNHELD_KEYS = `
  SELECT DISTINCT f.file_key AS file_key FROM orders o JOIN order_files f ON f.order_id = o.id
  WHERE o.keep_until IS NOT NULL AND o.keep_until <= ?1
    AND NOT EXISTS (
      SELECT 1 FROM order_files g JOIN orders p ON p.id = g.order_id
      WHERE g.file_key = f.file_key
        AND (p.keep_until IS NULL OR p.keep_until > ?1 OR EXISTS (SELECT 1 FROM blocks b WHERE b.id = p.block_id OR b.id = p.bump_block_id))
    )
  LIMIT 999`;

/**
 * The store's daily sweep: download logs older than 180 days, and FILES objects no order can download any more (with
 * their order_files lines; the orders stay as the record of the sale). Batches stay under R2's 1000 keys a call.
 */
export async function sweepStore(env: DownloadEnv, now = Date.now()): Promise<{ logs: number; files: number }> {
  const logs = await storeRead(() => env.DB.prepare("DELETE FROM downloads WHERE at < ?").bind(now - DOWNLOAD_LOG_DAYS * DAY).run(), null);
  let files = 0;
  for (let round = 0; round < 10; round++) {
    const rows = await storeRead(async () => (await env.DB.prepare(UNHELD_KEYS).bind(now).all<{ file_key: string }>()).results, []);
    const keys = rows.map((r) => r.file_key);
    if (!keys.length) break;
    await env.FILES.delete(keys);
    // D1 takes at most 100 bound values per statement.
    const chunks = Array.from({ length: Math.ceil(keys.length / 90) }, (_, i) => keys.slice(i * 90, i * 90 + 90));
    await env.DB.batch(chunks.map((chunk) => env.DB.prepare(`DELETE FROM order_files WHERE file_key IN (${chunk.map(() => "?").join(", ")})`).bind(...chunk)));
    files += keys.length;
    if (keys.length < 999) break;
  }
  return { logs: logs?.meta.changes ?? 0, files };
}
