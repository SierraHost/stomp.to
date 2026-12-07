import { and, eq, isNull } from "drizzle-orm";
import { type Db, getDb, newId } from "../db/client";
import { loginCodes, loginTokens, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { safeNext } from "../../shared/next";
import { assertNotThrowaway } from "../services/throwaway";
import { CAPS, countUsage, usageToday } from "../services/usage";
import { missingTable, randomToken, sameString, sha256Hex, sixDigits } from "./crypto";
import { sendLoginEmail } from "./email";
import { linkOrigin } from "../origin";

const TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_PER_HOUR = 5;
/** Wrong tries a sign-in code survives; after that it's dead (the link in the same email still works). */
export const CODE_TRIES = 5;
/** One answer for every wrong, expired, used or dead code, whatever the address. */
export const WRONG_CODE = "That code isn't right, or it has expired. Check the email, or ask for a new one.";

export { safeNext };

/** Wrong code tries an address gets in a day, across all its codes. Past that, only the link in the email works. */
export const CODE_TRIES_PER_DAY = 20;
export const TOO_MANY_CODES = "Too many wrong codes for this email today. Use the link in the email instead.";
export const TOO_MANY_FROM_HERE = "Too many wrong codes from this network today. Use the link in the email instead.";

/** A code's hash, salted with its link's token hash, so the same six digits never hash alike twice. */
const codeHash = (tokenHash: string, code: string) => sha256Hex(`stomp-login-code:${tokenHash}:${code}`);

/**
 * Starts a sign-in: one email with a link and a six-digit code (both work once, for 15 minutes). The answer is the same
 * for every address, except a throwaway one (services/throwaway.ts), which gets no email. `code` is false only until
 * migration 0010 adds the codes' table; then the email has just the link.
 * In DEV_MODE nothing is emailed: the link and code come back instead.
 */
export async function requestLogin(env: Env, rawEmail: string, next: string | undefined, origin: string): Promise<{ code: boolean; devLink?: string; devCode?: string }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const email = rawEmail.trim().toLowerCase();
  await assertNotThrowaway(email);
  const db = getDb(env.DB);
  const now = Date.now();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  // One statement: requests at once can't all slip under the hourly limit (each would add a code to guess).
  const saved = await env.DB.prepare(
    `INSERT INTO login_tokens (token_hash, email, next, created_at, expires_at)
     SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM login_tokens WHERE email = ? AND created_at > ?) < ?
     RETURNING token_hash`,
  )
    .bind(tokenHash, email, safeNext(next), now, now + TOKEN_TTL_MS, email, now - 60 * 60 * 1000, MAX_PER_HOUR)
    .first();
  if (!saved) throw new ServiceError("rate_limited", "Too many sign-in emails. Try again in an hour.");
  let code: string | null = sixDigits();
  try {
    await db.insert(loginCodes).values({ tokenHash, email, codeHash: await codeHash(tokenHash, code), expiresAt: now + TOKEN_TTL_MS });
  } catch (e) {
    if (!missingTable(e)) throw e;
    code = null;
  }
  const link = `${origin}/auth/verify?token=${token}`;
  if (env.DEV_MODE === "1") return { code: code !== null, devLink: link, ...(code && { devCode: code }) };
  if (!(await sendLoginEmail(env, email, link, code ?? undefined))) console.error("No EMAIL binding or sender address (EMAIL_FROM_LOGIN, EMAIL_FROM or CONTACT_EMAIL); the sign-in link could not be sent.");
  return { code: code !== null };
}

/** Looks up a sign-in link without using it, so the confirm page can show which email it's for. */
export async function peekLogin(env: Env, token: string): Promise<{ email: string } | null> {
  const row = await getDb(env.DB).query.loginTokens.findFirst({ where: eq(loginTokens.tokenHash, await sha256Hex(token)) });
  if (!row || row.usedAt !== null || row.expiresAt < Date.now()) return null;
  return { email: row.email };
}

/**
 * The person with this email, made on their first sign-in. Stored lowercase, always: invites and Agency's checks look
 * people up by address (services/members.ts, agencyAddresses).
 */
export async function findOrCreateUser(db: Db, rawEmail: string, now = Date.now()): Promise<string> {
  const email = rawEmail.trim().toLowerCase();
  let user = await db.query.users.findFirst({ columns: { id: true }, where: eq(users.email, email) });
  if (!user) {
    [user] = await db.insert(users).values({ id: newId(), email, createdAt: now }).onConflictDoNothing().returning({ id: users.id });
    user ??= await db.query.users.findFirst({ columns: { id: true }, where: eq(users.email, email) });
  }
  return user!.id;
}

/** Marks a sign-in as used (once: two tabs at once can't both use it). Null if it's used, expired or unknown. */
async function claim(db: Db, tokenHash: string, now: number): Promise<{ email: string; next: string | null } | null> {
  const row = await db.query.loginTokens.findFirst({ where: eq(loginTokens.tokenHash, tokenHash) });
  if (!row || row.usedAt !== null || row.expiresAt < now) return null;
  const claimed = await db
    .update(loginTokens)
    .set({ usedAt: now })
    .where(and(eq(loginTokens.tokenHash, tokenHash), isNull(loginTokens.usedAt)))
    .returning({ tokenHash: loginTokens.tokenHash });
  return claimed.length ? row : null;
}

export async function consumeLogin(env: Env, token: string): Promise<{ userId: string; next: string }> {
  const db = getDb(env.DB);
  const now = Date.now();
  const row = await claim(db, await sha256Hex(token), now);
  if (!row) throw new ServiceError("invalid_token");
  return { userId: await findOrCreateUser(db, row.email, now), next: safeNext(row.next) };
}

/**
 * Signs in with the code from the email. Every try counts against each of the address's live codes (one statement, so
 * tries at once can't get past CODE_TRIES), and an address gets CODE_TRIES_PER_DAY checks a day in all; the right code
 * uses up its link too. Wrong, expired, used and dead codes all get WRONG_CODE, so the answer says nothing about the
 * address. (Sign-in tokens, and their codes with them, are kept a day after they expire: the daily count reads those.)
 */
export async function consumeLoginCode(env: Env, rawEmail: string, rawCode: string, now = Date.now(), ip?: string): Promise<{ userId: string; next: string }> {
  const email = rawEmail.trim().toLowerCase();
  const code = rawCode.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(code)) throw new ServiceError("invalid_input", WRONG_CODE);
  const db = getDb(env.DB);
  // Wrong codes from one address a day, across every email (so guessing can't move on from address to address).
  const ipKey = ip ? `wrong-codes:${ip}` : null;
  if (ipKey && (await usageToday(db, ipKey)) >= CAPS.wrongCodesPerIp) throw new ServiceError("rate_limited", TOO_MANY_FROM_HERE);
  const wrong = async (): Promise<never> => {
    if (ipKey) await countUsage(db, ipKey);
    throw new ServiceError("invalid_input", WRONG_CODE);
  };
  let live: { token_hash: string; code_hash: string }[] = [];
  try {
    const used = await env.DB.prepare("SELECT COALESCE(SUM(tries), 0) AS n FROM login_codes WHERE email = ? AND expires_at > ?").bind(email, now - 86_400_000).first<{ n: number }>();
    if ((used?.n ?? 0) >= CODE_TRIES_PER_DAY) throw new ServiceError("rate_limited", TOO_MANY_CODES);
    ({ results: live } = await env.DB.prepare(
      `UPDATE login_codes SET tries = tries + 1 WHERE email = ? AND expires_at > ? AND tries < ?
       AND (SELECT COALESCE(SUM(tries), 0) FROM login_codes WHERE email = ? AND expires_at > ?) < ? RETURNING token_hash, code_hash`,
    )
      .bind(email, now, CODE_TRIES, email, now - 86_400_000, CODE_TRIES_PER_DAY)
      .all<{ token_hash: string; code_hash: string }>());
  } catch (e) {
    if (!missingTable(e)) throw e;
  }
  let match: string | null = null;
  // Every live code is checked, matching or not, so how long this takes doesn't depend on which one matched.
  for (const row of live) if (sameString(await codeHash(row.token_hash, code), row.code_hash)) match = row.token_hash;
  if (!match) return wrong();
  const row = await claim(db, match, now);
  // Used up (the right code isn't counted against the address's daily tries).
  await db.delete(loginCodes).where(eq(loginCodes.tokenHash, match));
  if (!row) return wrong();
  return { userId: await findOrCreateUser(db, row.email, now), next: safeNext(row.next) };
}
