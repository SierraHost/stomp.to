/**
 * OAuth grants a person disconnected in Settings → Connected apps. The provider's revokeGrant deletes the grant and its
 * tokens from its KV storage, but KV can take about a minute to agree everywhere, and a token made just before or during
 * Disconnect may be missed; until then a token could keep working, and a refresh reading a stale copy could even write
 * the grant back. So a disconnected grant is also written here, in D1, first: a token of a grant listed here is refused
 * on /mcp and /api/v1, and its refresh token and codes at /oauth/token (worker.ts), at once. Since nothing can refresh
 * it after that, the grant ends at most CONNECTION_IDLE_SECONDS after its last refresh before Disconnect, and its last
 * access token an hour later: rows are kept longer than that, and never while the provider still holds the grant.
 */
import { and, eq, lt } from "drizzle-orm";
import { orEmpty } from "../auth/crypto";
import type { Db } from "../db/client";
import { revokedGrants } from "../db/schema";

/** How long an app's connection lasts unused: each refresh keeps its grant this long again (worker.ts). */
export const CONNECTION_IDLE_SECONDS = 30 * 86_400;
/** How long an access token lives (the provider's default). */
export const ACCESS_TOKEN_SECONDS = 3_600;
/** Longer than a disconnected grant can last (its idle time, then its last access token), with a day to spare. */
export const REVOKED_KEEP_MS = (CONNECTION_IDLE_SECONDS + ACCESS_TOKEN_SECONDS) * 1000 + 86_400_000;

/**
 * The grant id in an access token. The provider's tokens are "{userId}:{grantId}:{secret}"; anything else has none.
 * Only for refusing: a token is trusted only after the provider has checked it.
 */
export function grantIdOfToken(token: string): string | null {
  const parts = token.split(":");
  return parts.length === 3 && parts[1] ? parts[1] : null;
}

/** Notes grants as disconnected, before they're revoked at the provider. Throws before the table exists. */
export async function recordRevokedGrants(db: Db, userId: string, grantIds: string[], now = Date.now()): Promise<void> {
  if (!grantIds.length) return;
  await db
    .insert(revokedGrants)
    .values(grantIds.map((grantId) => ({ grantId, userId, revokedAt: now })))
    .onConflictDoNothing();
}

/** True when this grant was disconnected. False before the table exists (nothing was recorded then). */
export async function grantRevoked(db: Db, grantId: string): Promise<boolean> {
  return orEmpty(async () => (await db.select({ id: revokedGrants.grantId }).from(revokedGrants).where(eq(revokedGrants.grantId, grantId)).limit(1)).length > 0, false);
}

/**
 * Deletes rows past REVOKED_KEEP_MS (the daily job runs it). With the provider's storage (`kv`), a row whose grant is
 * still there stays: a grant written back by a refresh that raced Disconnect stays refused until it's gone.
 */
export async function pruneRevokedGrants(db: Db, now = Date.now(), kv?: KVNamespace): Promise<{ removed: number; kept: number }> {
  return orEmpty(
    async () => {
      const old = await db
        .select({ grantId: revokedGrants.grantId, userId: revokedGrants.userId })
        .from(revokedGrants)
        .where(lt(revokedGrants.revokedAt, now - REVOKED_KEEP_MS))
        .limit(500);
      let removed = 0;
      for (const row of old) {
        if (kv && (await kv.get(`grant:${row.userId}:${row.grantId}`)) !== null) continue;
        await db.delete(revokedGrants).where(and(eq(revokedGrants.grantId, row.grantId), lt(revokedGrants.revokedAt, now - REVOKED_KEEP_MS)));
        removed++;
      }
      return { removed, kept: old.length - removed };
    },
    { removed: 0, kept: 0 },
  );
}
