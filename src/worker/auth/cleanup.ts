import { lt } from "drizzle-orm";
import type { Db } from "../db/client";
import { loginTokens, passkeyChallenges, sessions } from "../db/schema";
import { orEmpty } from "./crypto";

/**
 * Daily housekeeping: expired sessions and sign-in tokens older than a day (kept a day for rate limiting; their codes
 * go with them), and passkey challenges nobody finished (once migration 0010 has added their table).
 */
export async function cleanupExpired(db: Db) {
  const now = Date.now();
  await db.batch([db.delete(sessions).where(lt(sessions.expiresAt, now)), db.delete(loginTokens).where(lt(loginTokens.expiresAt, now - 86_400_000))]);
  await orEmpty(() => db.delete(passkeyChallenges).where(lt(passkeyChallenges.expiresAt, now)), undefined);
}
