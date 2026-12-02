import { and, eq, gt } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { getDb } from "../db/client";
import { passkeySessions, sessions } from "../db/schema";
import type { AppEnv, Env } from "../env";
import { ServiceError } from "../errors";
import { randomToken, sha256Hex } from "./crypto";

export const SESSION_COOKIE = "stomp_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Starts a 30-day session. `passkeyId` marks it as signed in with that passkey (what "Require passkeys" asks for). */
export async function createSession(env: Env, userId: string, opts: { passkeyId?: string } = {}): Promise<string> {
  const token = randomToken();
  const id = await sha256Hex(token);
  const db = getDb(env.DB);
  await db.insert(sessions).values({ id, userId, expiresAt: Date.now() + SESSION_TTL_MS });
  if (opts.passkeyId) await db.insert(passkeySessions).values({ sessionId: id, passkeyId: opts.passkeyId, createdAt: Date.now() });
  return token;
}

/** A live session: its id (the token's hash), whose it is, and when it started. */
export type Session = { id: string; userId: string; startedAt: number };

export async function sessionForToken(env: Env, token: string | undefined): Promise<Session | null> {
  if (!token || token.length > 200) return null;
  const row = await getDb(env.DB).query.sessions.findFirst({
    where: and(eq(sessions.id, await sha256Hex(token)), gt(sessions.expiresAt, Date.now())),
  });
  return row ? { id: row.id, userId: row.userId, startedAt: row.expiresAt - SESSION_TTL_MS } : null;
}

export async function userIdForSessionToken(env: Env, token: string | undefined): Promise<string | null> {
  return (await sessionForToken(env, token))?.userId ?? null;
}

export function setSessionCookie(c: Context<AppEnv>, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function endSession(c: Context<AppEnv>) {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await getDb(c.env.DB).delete(sessions).where(eq(sessions.id, await sha256Hex(token)));
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

export const currentSession = (c: Context<AppEnv>): Promise<Session | null> => sessionForToken(c.env, getCookie(c, SESSION_COOKIE));

export async function sessionUserId(c: Context<AppEnv>): Promise<string | null> {
  return (await currentSession(c))?.userId ?? null;
}

/** Signed-in requests only: puts the person in c.var.userId and their session's id in c.var.sessionId. */
export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const session = await currentSession(c);
  if (!session) throw new ServiceError("unauthorized");
  c.set("userId", session.userId);
  c.set("sessionId", session.id);
  await next();
});
