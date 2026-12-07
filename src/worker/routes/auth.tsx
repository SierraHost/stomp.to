/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { accountSummary } from "../services/accountPlan";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { GOOGLE_COOKIE, GOOGLE_COOKIE_PATH, GOOGLE_COOKIE_SECONDS, GoogleError, finishGoogle, googleConfigured, googleUser, readGoogleCookie, startGoogle } from "../auth/google";
import { consumeLogin, consumeLoginCode, peekLogin, requestLogin, safeNext } from "../auth/login";
import {
  authenticationOptions,
  CHANGES_LOCKED,
  finishAuthentication,
  finishRegistration,
  isPasskeySession,
  listPasskeys,
  NOT_READY,
  pageRequiresPasskey,
  passkeyChangesLocked,
  passkeysReady,
  registrationOptions,
  relyingParty,
  assertCanRemovePasskey,
  removePasskey,
} from "../auth/passkeys";
import { notifyFirstPasskey, sendPasskeyAddedMail, sendPasskeyRemovedMail } from "../auth/passkeyMail";
import { createSession, currentSession, endSession, requireUser, SESSION_COOKIE, setSessionCookie } from "../auth/session";
import { sha256Hex } from "../auth/crypto";
import { type Db, getDb } from "../db/client";
import { sessions, users } from "../db/schema";
import type { AppEnv } from "../env";
import { ServiceError } from "../errors";
import { allow } from "../limits";
import { isSameOrigin } from "../origin";
import { prettyHtml } from "../render/pretty";
import { setDigest } from "../services/digest";
import { getPageById } from "../services/pages";
import { withoutSales } from "../services/products";
import { assertHuman, turnstileSiteKey } from "../services/turnstile";
import { accessiblePages, ACTIVE_PAGE_COOKIE, activePage } from "../services/members";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

/** `turnstile`: the sign-in page's Turnstile token (services/turnstile.ts), when Turnstile is on. */
const requestSchema = z.object({ email: z.email().max(254), next: z.string().max(2048).optional(), turnstile: z.string().max(4096).optional() });
const codeSchema = z.object({ email: z.email().max(254), code: z.string().max(20) });

/** A passkey ceremony's answer as the browser sends it (@simplewebauthn/server checks the rest). */
const credentialSchema = z
  .object({ id: z.string().min(1).max(1024), rawId: z.string().max(1024), type: z.literal("public-key"), response: z.record(z.string(), z.unknown()) })
  .loose()
  .refine((v) => JSON.stringify(v).length < 32_000, "That passkey answer is too large.");
const passkeySignInSchema = z.object({ challengeId: z.string().max(64), response: credentialSchema, next: z.string().max(2048).optional() });
const passkeyAddSchema = z.object({ challengeId: z.string().max(64), response: credentialSchema });

/** A signed-in person's passkeys, whether this session used one, and whether changes need a passkey sign-in. */
async function passkeyAccount(db: Db, userId: string, sessionId: string) {
  const ready = await passkeysReady(db);
  const [passkeys, passkeySession, locked] = ready ? await Promise.all([listPasskeys(db, userId), isPasskeySession(db, sessionId), passkeyChangesLocked(db, userId)]) : [[], false, false];
  // locked: adding needs a passkey sign-in. Removing always does (passkeySession).
  return { ready, passkeys, passkeySession, locked };
}

/** Adding a passkey: once the tables exist, and with a passkey sign-in when a page needs it (see passkeyChangesLocked). */
async function assertCanChangePasskeys(db: Db, userId: string, sessionId: string) {
  const account = await passkeyAccount(db, userId, sessionId);
  if (!account.ready) throw new ServiceError("not_ready", NOT_READY);
  if (account.locked && !account.passkeySession) throw new ServiceError("passkey_required", CHANGES_LOCKED);
}

/** Sends an email after the answer; a failure is logged, never shown. */
const mailLater = (c: Context<AppEnv>, sending: Promise<unknown>) => c.executionCtx.waitUntil(sending.catch((e: unknown) => console.error("Sign-in email failed", e)));

/** A sign-in that sets a cookie must come from our own pages. */
function assertSameOrigin(req: Request) {
  if (!isSameOrigin(req)) throw new ServiceError("unauthorized", "Cross-site sign-in refused.");
}

/** Where a failed Google sign-in lands: the sign-in page, with what went wrong and where it was going. */
const googleFailed = (reason: "failed" | "email", next: string) => `/login?error=${reason === "email" ? "google_email" : "google"}&next=${encodeURIComponent(next)}`;

/** Within this long of signing in, the editor may offer to add a passkey. */
const FRESH_MS = 10 * 60_000;

function ConfirmPage({ email, token }: { email: string | null; token: string }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <meta name="referrer" content="same-origin" />
        <title>Sign in to stomp.to</title>
        <link rel="icon" href="/favicon.svg" />
        <style>{raw(`body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f4f4f0;color:#0a0a0a;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:20px}
.card{background:#fff;max-width:380px;width:100%;border-radius:24px;padding:32px;text-align:center;box-shadow:0 8px 40px rgb(0 0 0/.06)}
h1{font-size:22px;margin:0 0 8px;letter-spacing:-.01em}p{color:#55554f;margin:0 0 24px;overflow-wrap:anywhere}
button,a.btn{display:block;width:100%;font:inherit;font-weight:700;font-size:16px;padding:14px;border-radius:999px;border:0;background:#0a0a0a;color:#fff;cursor:pointer;text-decoration:none}`)}</style>
      </head>
      <body>
        {email ? (
          <form class="card" method="post" action="/auth/verify">
            <h1>Sign in to stomp.to</h1>
            <p>
              Continue as {raw("<!--email_off-->")}<b>{email}</b>{raw("<!--/email_off-->")}
            </p>
            <input type="hidden" name="token" value={token} />
            <button type="submit" autofocus>
              Continue
            </button>
          </form>
        ) : (
          <div class="card">
            <h1>This link has expired</h1>
            <p>Sign-in links work once, for 15 minutes.</p>
            <a class="btn" href="/login?error=invalid">
              Get a new link
            </a>
          </div>
        )}
      </body>
    </html>
  );
}

export const authRoutes = new Hono<AppEnv>()
  .post("/api/auth/request", async (c) => {
    if (!(await allow(c.env.AUTH_LIMITER, c.req.raw, "login"))) throw new ServiceError("rate_limited", "Too many sign-in attempts. Wait a minute and try again.");
    const { email, next, turnstile } = requestSchema.parse(await c.req.json());
    await assertHuman(c.env, turnstile, c.req.raw, "login");
    const result = await requestLogin(c.env, email, next, new URL(c.req.url).origin);
    return c.json({ ok: true, ...result });
  })
  // The sign-in page's Turnstile site key (public), or null while Turnstile is off.
  .get("/api/auth/turnstile", (c) => {
    c.header("cache-control", "public, max-age=300");
    return c.json({ siteKey: turnstileSiteKey(c.env) });
  })
  // Opening the emailed link only shows a button: email scanners that prefetch links can't use up the token.
  .get("/auth/verify", async (c) => {
    const token = c.req.query("token") ?? "";
    const login = token ? await peekLogin(c.env, token) : null;
    c.header("cache-control", "no-store");
    return c.html(prettyHtml("<!doctype html>" + (<ConfirmPage email={login?.email ?? null} token={token} />)), login ? 200 : 410);
  })
  .post("/auth/verify", async (c) => {
    if (!isSameOrigin(c.req.raw)) return c.text("Cross-site sign-in refused.", 403);
    const form = await c.req.formData();
    try {
      const { userId, next } = await consumeLogin(c.env, String(form.get("token") ?? ""));
      setSessionCookie(c, await createSession(c.env, userId));
      return c.redirect(next, 302);
    } catch (e) {
      if (e instanceof ServiceError && e.code === "invalid_token") return c.redirect("/login?error=invalid", 302);
      throw e;
    }
  })
  // The six-digit code from the same email: for finishing on another device, or in an app's built-in browser.
  .post("/api/auth/code", async (c) => {
    assertSameOrigin(c.req.raw);
    if (!(await allow(c.env.AUTH_LIMITER, c.req.raw, "code"))) throw new ServiceError("rate_limited", "Too many tries. Wait a minute and try again.");
    const { email, code } = codeSchema.parse(await c.req.json());
    const { userId, next } = await consumeLoginCode(c.env, email, code, Date.now(), c.req.header("cf-connecting-ip"));
    setSessionCookie(c, await createSession(c.env, userId));
    return c.json({ ok: true, next });
  })
  // Passkey sign-in: a challenge for the browser (any of this site's passkeys, or only `allow`'s), then its answer.
  .post("/api/auth/passkey/options", async (c) => {
    if (!(await allow(c.env.AUTH_LIMITER, c.req.raw, "passkey"))) throw new ServiceError("rate_limited", "Too many sign-in attempts. Wait a minute and try again.");
    const body = await c.req.text();
    const { allow: ids } = z.object({ allow: z.array(z.string().max(1024)).max(20).optional() }).parse(body.trim() ? JSON.parse(body) : {});
    return c.json(await authenticationOptions(getDb(c.env.DB), relyingParty(c.req.url), ids));
  })
  .post("/api/auth/passkey", async (c) => {
    assertSameOrigin(c.req.raw);
    const input = passkeySignInSchema.parse(await c.req.json());
    const db = getDb(c.env.DB);
    const { userId, passkeyId } = await finishAuthentication(db, relyingParty(c.req.url), { challengeId: input.challengeId, response: input.response as unknown as AuthenticationResponseJSON });
    // Signing in again on a signed-in browser (to confirm it's you) replaces that session.
    const old = getCookie(c, SESSION_COOKIE);
    if (old) await db.delete(sessions).where(eq(sessions.id, await sha256Hex(old)));
    setSessionCookie(c, await createSession(c.env, userId, { passkeyId }));
    return c.json({ ok: true, next: safeNext(input.next) });
  })
  // "Continue with Google" (auth/google.ts). Only while GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set.
  .get("/auth/google", async (c) => {
    const next = safeNext(c.req.query("next"));
    if (!googleConfigured(c.env)) return c.redirect(googleFailed("failed", next), 302);
    if (!(await allow(c.env.AUTH_LIMITER, c.req.raw, "google"))) return c.redirect(googleFailed("failed", next), 302);
    const { url, cookie } = await startGoogle(c.env, new URL(c.req.url).origin, next);
    setCookie(c, GOOGLE_COOKIE, cookie, { path: GOOGLE_COOKIE_PATH, httpOnly: true, sameSite: "Lax", secure: new URL(c.req.url).protocol === "https:", maxAge: GOOGLE_COOKIE_SECONDS });
    c.header("cache-control", "no-store");
    return c.redirect(url, 302);
  })
  .get("/auth/google/callback", async (c) => {
    const cookie = getCookie(c, GOOGLE_COOKIE);
    deleteCookie(c, GOOGLE_COOKIE, { path: GOOGLE_COOKIE_PATH });
    c.header("cache-control", "no-store");
    const next = readGoogleCookie(cookie)?.next ?? "/edit";
    if (!googleConfigured(c.env)) return c.redirect(googleFailed("failed", next), 302);
    if (!(await allow(c.env.AUTH_LIMITER, c.req.raw, "google-callback"))) return c.redirect(googleFailed("failed", next), 302);
    try {
      const account = await finishGoogle(c.env, new URL(c.req.url).origin, c.req.query(), cookie);
      const userId = await googleUser(getDb(c.env.DB), account);
      setSessionCookie(c, await createSession(c.env, userId));
      return c.redirect(account.next, 302);
    } catch (e) {
      if (e instanceof GoogleError) {
        console.warn("Google sign-in refused:", e.message);
        return c.redirect(googleFailed(e.reason, next), 302);
      }
      throw e;
    }
  })
  .post("/api/auth/logout", async (c) => {
    await endSession(c);
    return c.json({ ok: true });
  })
  .get("/api/me", async (c) => {
    const session = await currentSession(c);
    if (!session) throw new ServiceError("unauthorized");
    const db = getDb(c.env.DB);
    const user = await db.query.users.findFirst({ where: eq(users.id, session.userId) });
    if (!user) throw new ServiceError("unauthorized");
    // The page the editor opens: the one picked last (if this person still manages it), else their own.
    const pagesList = await accessiblePages(db, user.id);
    const active = await activePage(db, user.id, getCookie(c, ACTIVE_PAGE_COOKIE));
    const ready = await passkeysReady(db);
    const [passkeySession, passkeyCount] = ready ? await Promise.all([isPasskeySession(db, session.id), listPasskeys(db, user.id).then((l) => l.length)]) : [false, 0];
    // A page that requires passkeys stays closed to sessions that didn't sign in with one: the editor asks for a passkey.
    const requirePasskey = !!active && (await pageRequiresPasskey(db, active.pageId));
    const locked = requirePasskey && !passkeySession;
    const page = active && !locked ? await getPageById(db, active.pageId) : null;
    return c.json({
      user: { id: user.id, email: user.email, digest: !user.digestOptOut },
      // Editors see no sales (like every /api/page answer): product sold counts come out.
      page: active?.role === "editor" ? withoutSales(page) : page,
      role: active?.role ?? "owner",
      pages: pagesList.map((p) => ({ id: p.pageId, handle: p.handle, name: p.displayName || p.handle, role: p.role })),
      hasOwnPage: pagesList.some((p) => p.role === "owner"),
      locked: locked && active ? { pageId: active.pageId, handle: active.handle, name: active.displayName || active.handle } : null,
      requirePasskey,
      signin: { passkey: passkeySession, fresh: Date.now() - session.startedAt < FRESH_MS },
      passkeys: { ready, count: passkeyCount },
      // The account's own plan and staff (Settings → Plan and Staff, and the new-page form).
      account: await accountSummary(c.env, user.id),
    });
  })
  // Passkeys on the account (Settings → Account): list, add (options, then the browser's answer), remove.
  .get("/api/account/passkeys", requireUser, async (c) => c.json(await passkeyAccount(getDb(c.env.DB), c.var.userId, c.var.sessionId)))
  .post("/api/account/passkeys/options", requireUser, async (c) => {
    const db = getDb(c.env.DB);
    await assertCanChangePasskeys(db, c.var.userId, c.var.sessionId);
    const user = await db.query.users.findFirst({ columns: { id: true, email: true }, where: eq(users.id, c.var.userId) });
    if (!user) throw new ServiceError("unauthorized");
    return c.json(await registrationOptions(db, relyingParty(c.req.url), user));
  })
  .post("/api/account/passkeys", requireUser, async (c) => {
    const db = getDb(c.env.DB);
    await assertCanChangePasskeys(db, c.var.userId, c.var.sessionId);
    const input = passkeyAddSchema.parse(await c.req.json());
    const { added, passkeys } = await finishRegistration(db, relyingParty(c.req.url), c.var.userId, { challengeId: input.challengeId, response: input.response as unknown as RegistrationResponseJSON }, c.req.header("user-agent") ?? "");
    const user = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, c.var.userId) });
    const name = passkeys.find((p) => p.id === added)?.name ?? "Passkey";
    const origin = new URL(c.req.url).origin;
    // The person is told; and when it's their first, so are the owners and admins of pages they manage that require one.
    if (user) mailLater(c, sendPasskeyAddedMail(c.env, user.email, name, origin));
    if (passkeys.length === 1) mailLater(c, notifyFirstPasskey(c.env, c.var.userId, origin));
    return c.json({ ...(await passkeyAccount(db, c.var.userId, c.var.sessionId)), added });
  })
  .delete("/api/account/passkeys/:id", requireUser, async (c) => {
    const db = getDb(c.env.DB);
    if (!(await passkeysReady(db))) throw new ServiceError("not_ready", NOT_READY);
    await assertCanRemovePasskey(db, c.var.userId, c.var.sessionId);
    const { removed } = await removePasskey(db, c.var.userId, c.req.param("id"), c.var.sessionId);
    const user = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, c.var.userId) });
    if (user) mailLater(c, sendPasskeyRemovedMail(c.env, user.email, removed, new URL(c.req.url).origin));
    return c.json(await passkeyAccount(db, c.var.userId, c.var.sessionId));
  })
  .put("/api/account/digest", requireUser, async (c) => {
    const { on } = z.object({ on: z.boolean() }).parse(await c.req.json());
    await setDigest(getDb(c.env.DB), c.var.userId, on);
    return c.json({ digest: on });
  });
