/**
 * "Continue with Google": OpenID Connect's authorization code flow with PKCE, state and nonce.
 *
 * - /auth/google keeps state, nonce, the PKCE verifier and where to go after in a short-lived cookie (httpOnly, Lax,
 *   only on /auth/google) and sends the browser to Google. /auth/google/callback checks the state against it, trades
 *   the code (with the client secret and verifier) for an ID token, and checks the token's RS256 signature against
 *   Google's published keys (WebCrypto), its issuer, audience, expiry, nonce and email_verified.
 * - Only addresses Google speaks for are trusted: Gmail, and Google Workspace domains (the hd claim). For other
 *   addresses Google's "verified" can be years old, so those people sign in with an email link instead.
 * - The person is found by their Google account (user_identities), else by that email, else made (as on a first email
 *   sign-in). Before migration 0010 there's no user_identities table: matching is by email alone.
 * - Network calls go through a swappable fetcher, so tests can play Google's token endpoint and keys.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { userIdentities } from "../db/schema";
import type { Env } from "../env";
import { orEmpty, randomToken, sameString } from "./crypto";
import { findOrCreateUser, safeNext } from "./login";

export const GOOGLE_COOKIE = "stomp_google";
export const GOOGLE_COOKIE_PATH = "/auth/google";
export const GOOGLE_COOKIE_SECONDS = 600;
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
/** Allowed clock difference with Google, in seconds. */
const SKEW_S = 60;

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (input, init) => fetch(input, init);
let keys = new Map<string, CryptoKey>();
let keysUntil = 0;

/** Tests swap in a fake Google. The key cache is emptied with it. */
export function setGoogleFetcher(f: Fetcher) {
  fetcher = f;
  keys = new Map();
  keysUntil = 0;
}

export const googleConfigured = (env: Pick<Env, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

/** Why a Google sign-in didn't work: "failed" (try again) or "email" (Google can't vouch for the address). */
export class GoogleError extends Error {
  constructor(
    readonly reason: "failed" | "email",
    message: string,
  ) {
    super(message);
  }
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const redirectUri = (origin: string) => `${origin}/auth/google/callback`;

/** Where to send the browser, and the cookie that remembers this attempt. */
export async function startGoogle(env: Env, origin: string, next: string | undefined): Promise<{ url: string; cookie: string }> {
  const state = randomToken(24);
  const nonce = randomToken(24);
  const verifier = randomToken(48);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: "openid email",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  // randomToken is base64url, which never has a ".", so the parts split cleanly.
  return { url: `${AUTH_URL}?${q}`, cookie: [state, nonce, verifier, b64url(new TextEncoder().encode(safeNext(next)))].join(".") };
}

/** The attempt a cookie remembers, or null. */
export function readGoogleCookie(cookie: string | undefined): { state: string; nonce: string; verifier: string; next: string } | null {
  const parts = (cookie ?? "").split(".");
  if (parts.length !== 4 || parts.some((p) => !p || p.length > 4096)) return null;
  try {
    return { state: parts[0]!, nonce: parts[1]!, verifier: parts[2]!, next: safeNext(new TextDecoder().decode(fromB64url(parts[3]!))) };
  } catch {
    return null;
  }
}

export type GoogleClaims = { iss: string; aud: string | string[]; sub: string; exp: number; iat?: number; nonce?: string; email?: string; email_verified?: boolean | string; hd?: string; azp?: string };

/** Google's signing key with this id (its keys are cached for as long as Google says, an hour at most). */
async function googleKey(kid: string): Promise<CryptoKey | null> {
  if (Date.now() < keysUntil && keys.has(kid)) return keys.get(kid)!;
  const res = await fetcher(GOOGLE_JWKS_URL);
  if (!res.ok) return null;
  const { keys: list } = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const fresh = new Map<string, CryptoKey>();
  for (const jwk of list ?? []) {
    if (jwk.kty !== "RSA" || !jwk.kid || !jwk.n || !jwk.e) continue;
    fresh.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
  keys = fresh;
  keysUntil = Date.now() + Math.min(maxAge, 3600) * 1000;
  return keys.get(kid) ?? null;
}

const fail = (why: string) => new GoogleError("failed", why);

/** Checks an ID token from Google for this app and attempt. Returns its claims. */
export async function verifyIdToken(env: Env, idToken: string, nonce: string, now = Date.now()): Promise<GoogleClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw fail("malformed ID token");
  let header: { alg?: string; kid?: string };
  let claims: GoogleClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0]!))) as typeof header;
    claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1]!))) as GoogleClaims;
  } catch {
    throw fail("malformed ID token");
  }
  if (header.alg !== "RS256" || !header.kid) throw fail("unexpected signing algorithm");
  const key = await googleKey(header.kid);
  if (!key) throw fail("unknown signing key");
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(parts[2]!), signed))) throw fail("bad signature");
  if (!GOOGLE_ISSUERS.includes(claims.iss)) throw fail("wrong issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.GOOGLE_CLIENT_ID!) || (aud.length > 1 && claims.azp !== env.GOOGLE_CLIENT_ID)) throw fail("wrong audience");
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S < now / 1000) throw fail("expired");
  if (typeof claims.iat === "number" && claims.iat - SKEW_S > now / 1000) throw fail("issued in the future");
  if (typeof claims.nonce !== "string" || !sameString(claims.nonce, nonce)) throw fail("wrong nonce");
  if (typeof claims.sub !== "string" || !claims.sub) throw fail("no subject");
  return claims;
}

/** True when Google is the authority for the address: Gmail, or a Google Workspace domain's own address. */
export function googleVouchesFor(claims: GoogleClaims): boolean {
  const email = claims.email?.toLowerCase() ?? "";
  if (!(claims.email_verified === true || claims.email_verified === "true") || !email.includes("@")) return false;
  if (email.endsWith("@gmail.com") || email.endsWith("@googlemail.com")) return true;
  return typeof claims.hd === "string" && !!claims.hd && email.endsWith(`@${claims.hd.toLowerCase()}`);
}

/** Finishes a sign-in from Google's redirect. Returns the Google account, its address, and where to go next. */
export async function finishGoogle(env: Env, origin: string, query: { code?: string; state?: string; error?: string }, cookie: string | undefined): Promise<{ subject: string; email: string; next: string }> {
  const attempt = readGoogleCookie(cookie);
  if (!attempt) throw fail("no attempt cookie");
  if (query.error || !query.code || !query.state || !sameString(query.state, attempt.state)) throw fail("state mismatch or error");
  const res = await fetcher(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      code: query.code,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri(origin),
      grant_type: "authorization_code",
      code_verifier: attempt.verifier,
    }).toString(),
  });
  if (!res.ok) throw fail(`token endpoint answered ${res.status}`);
  const { id_token } = (await res.json()) as { id_token?: string };
  if (typeof id_token !== "string") throw fail("no ID token");
  const claims = await verifyIdToken(env, id_token, attempt.nonce);
  if (!googleVouchesFor(claims)) throw new GoogleError("email", "Google can't vouch for that address");
  return { subject: claims.sub, email: claims.email!.toLowerCase(), next: attempt.next };
}

/** The person to sign in: the one this Google account signed in as before, else the one with its email, else a new one. */
export async function googleUser(db: Db, account: { subject: string; email: string }, now = Date.now()): Promise<string> {
  const where = and(eq(userIdentities.provider, "google"), eq(userIdentities.subject, account.subject));
  const known = await orEmpty(() => db.query.userIdentities.findFirst({ columns: { userId: true }, where }), undefined);
  if (known) {
    await db.update(userIdentities).set({ lastUsedAt: now, email: account.email }).where(where);
    return known.userId;
  }
  const userId = await findOrCreateUser(db, account.email, now);
  await orEmpty(
    () => db.insert(userIdentities).values({ provider: "google", subject: account.subject, userId, email: account.email, createdAt: now, lastUsedAt: now }).onConflictDoNothing(),
    undefined,
  );
  return userId;
}
