/**
 * Cursor paging for lists that grow (sales, subscribers, messages, contacts): newest first, `limit` at a time, and a
 * `next` cursor that picks up after the last row shown. A cursor is the last row's `createdAt.id`, so rows added while
 * someone pages through never shift what comes next, and two rows made in the same millisecond still page by id.
 */
import { and, type AnyColumn, eq, lt, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { ServiceError } from "../errors";

export const pageQuerySchema = z.object({
  cursor: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

/** A page of a list, and the cursor of the one after it (null on the last). */
export type Paged<T> = { data: T[]; next: string | null };

/** The cursor of the page after `row`: where it sits in the newest-first order. */
export const cursorOf = (row: { createdAt: number; id: string }) => `${row.createdAt}.${row.id}`;

/** A cursor read back, or null for none. One that isn't ours is refused, naming the list (`what`: "orders"). */
export function parseCursor(cursor: string | undefined, what: string): { createdAt: number; id: string } | null {
  const m = cursor ? /^(\d{1,15})\.([0-9A-Za-z]{1,40})$/.exec(cursor) : null;
  if (cursor && !m) throw new ServiceError("invalid_input", `That page of ${what} doesn't exist.`);
  return m ? { createdAt: Number(m[1]), id: m[2]! } : null;
}

/** The rows after `after` in newest-first order (by createdAt, then id), or no condition for the first page. */
export const olderThan = (createdAt: AnyColumn, id: AnyColumn, after: { createdAt: number; id: string } | null): SQL | undefined =>
  after ? or(lt(createdAt, after.createdAt), and(eq(createdAt, after.createdAt), lt(id, after.id))) : undefined;

/** Rows read with limit + 1, as a page: the first `limit`, and whether there's more. */
export function pageOf<R extends { createdAt: number; id: string }, T>(rows: R[], limit: number, view: (row: R) => T): Paged<T> {
  const shown = rows.slice(0, limit);
  return { data: shown.map(view), next: rows.length > limit ? cursorOf(shown.at(-1)!) : null };
}
