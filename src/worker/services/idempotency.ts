/**
 * Idempotency-Key on REST API writes, so a client's retry (Zapier retries on timeouts) doesn't add a block twice. A
 * key is claimed for one request, per person and per API key or app (`scope`), for 24 hours: the first request with it
 * runs, and its answer is kept; the same request again gets that answer back; a different request with the same key,
 * or one while the first still runs, is refused. Answers that say to try again (a 5xx, a 429) aren't kept, so a retry
 * runs again, and so does one after a claim that never got its answer (the request died) within RUNNING_MS.
 */
import { and, eq, isNull, lt } from "drizzle-orm";
import { orEmpty, sha256Hex } from "../auth/crypto";
import type { Db } from "../db/client";
import { apiIdempotency } from "../db/schema";

export const IDEMPOTENCY_TTL_MS = 86_400_000;
/** What an Idempotency-Key may be: 1 to 255 visible ASCII characters (UUIDs, Zapier's ids). */
export const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;
/** Longer answers are kept as {"ok":true}: a replay says it worked without storing the whole answer. */
const MAX_KEPT = 1_000_000;
/**
 * How long a claim may wait for its answer. A Worker's request ends well within this, so a claim still without one
 * belongs to a request that died (or couldn't save its answer): it's cleared and claimed again.
 */
export const IDEMPOTENCY_RUNNING_MS = 600_000;

export type Claim =
  | { claimed: true; done: (status: number, body: string) => Promise<void>; release: () => Promise<void> }
  | { claimed: false; replay: { status: number; body: string } }
  | { claimed: false; conflict: "running" | "mismatch" };

/**
 * Claims `key` for `userId`'s request (`fingerprint`: what makes it the same request). Atomic: of two claims at once,
 * one wins and the other is told it's running. A claim older than a day is cleared and claimed again. Throws D1's "no
 * such table" before the migration that adds the table.
 */
export async function claimIdempotency(db: Db, a: { userId: string; scope: string; key: string; fingerprint: string; now?: number }): Promise<Claim> {
  const now = a.now ?? Date.now();
  const id = await sha256Hex(`${a.userId}:${a.scope}:${a.key}`);
  const insert = () =>
    db.insert(apiIdempotency).values({ id, userId: a.userId, fingerprint: a.fingerprint, status: null, body: null, createdAt: now }).onConflictDoNothing().returning({ id: apiIdempotency.id });
  let won = (await insert()).length > 0;
  if (!won) {
    const row = await db.query.apiIdempotency.findFirst({ where: eq(apiIdempotency.id, id) });
    const answered = row && row.status !== null && row.body !== null;
    const live = row && row.createdAt >= now - (answered ? IDEMPOTENCY_TTL_MS : IDEMPOTENCY_RUNNING_MS);
    if (row && live) {
      if (row.fingerprint !== a.fingerprint) return { claimed: false, conflict: "mismatch" };
      if (!answered) return { claimed: false, conflict: "running" };
      return { claimed: false, replay: { status: row.status!, body: row.body! } };
    }
    // Gone since (given back), out of date, or left without an answer: clear the old one and claim it now.
    if (row) await db.delete(apiIdempotency).where(and(eq(apiIdempotency.id, id), eq(apiIdempotency.createdAt, row.createdAt)));
    won = (await insert()).length > 0;
    if (!won) return { claimed: false, conflict: "running" };
  }
  const mine = and(eq(apiIdempotency.id, id), eq(apiIdempotency.createdAt, now), isNull(apiIdempotency.status));
  return {
    claimed: true,
    done: async (status, body) => {
      await db.update(apiIdempotency).set({ status, body: body.length > MAX_KEPT ? '{"ok":true}' : body }).where(mine);
    },
    release: async () => {
      await db.delete(apiIdempotency).where(mine);
    },
  };
}

/** Deletes claims older than a day (the daily job runs it); nothing before the table exists. */
export async function pruneIdempotency(db: Db, now = Date.now()): Promise<void> {
  await orEmpty(async () => {
    await db.delete(apiIdempotency).where(lt(apiIdempotency.createdAt, now - IDEMPOTENCY_TTL_MS));
  }, undefined);
}
