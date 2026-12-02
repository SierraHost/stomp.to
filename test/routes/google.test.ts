import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/worker/app";
import { finishGoogle, googleConfigured, googleVouchesFor, setGoogleFetcher } from "../../src/worker/auth/google";
import { call, ORIGIN, signIn } from "../helpers";
import { fakeGoogle, type GoogleAccount } from "../fixtures/google";

afterEach(() => setGoogleFetcher(async () => new Response("no network in tests", { status: 503 })));

const gmail = () => `g${crypto.randomUUID().slice(0, 12)}@gmail.com`;
const account = (over: Partial<GoogleAccount> = {}): GoogleAccount => ({ sub: `1${crypto.getRandomValues(new Uint32Array(2)).join("")}`, email: gmail(), ...over });

/** Starts at /auth/google and follows Google's redirect back to the callback. */
async function viaGoogle(google: Awaited<ReturnType<typeof fakeGoogle>>, opts: { next?: string; state?: string; dropCookie?: boolean; error?: string } = {}) {
  const start = await call(`/auth/google${opts.next ? `?next=${encodeURIComponent(opts.next)}` : ""}`);
  expect(start.status).toBe(302);
  const authorize = start.headers.get("location")!;
  google.start(authorize);
  const cookie = start.headers.get("set-cookie")!;
  const q = new URL(authorize).searchParams;
  const back = new URLSearchParams(opts.error ? { error: opts.error, state: q.get("state")! } : { code: google.code, state: opts.state ?? q.get("state")! });
  const res = await call(`/auth/google/callback?${back}`, { cookie: opts.dropCookie ? undefined : cookie.split(";")[0] });
  return { start, authorize, cookie, res, session: (res.headers.get("set-cookie") ?? "").split(", ").find((c) => c.startsWith("stomp_session="))?.split(";")[0] ?? "" };
}

const emailOf = async (session: string) => ((await (await call("/api/me", { cookie: session })).json()) as { user: { id: string; email: string } }).user;

describe("Continue with Google", () => {
  it("sends the browser to Google with PKCE, state and nonce, remembered in a short cookie", async () => {
    const res = await call("/auth/google?next=/edit/design");
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: `${ORIGIN}/auth/google/callback`,
      response_type: "code",
      scope: "openid email",
      code_challenge_method: "S256",
    });
    for (const p of ["state", "nonce", "code_challenge"]) expect(url.searchParams.get(p)!.length).toBeGreaterThan(20);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^stomp_google=/);
    expect(cookie).toMatch(/Path=\/auth\/google/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Max-Age=600/);
  });

  it("signs in a new person, and goes where they were headed", async () => {
    const who = account();
    const google = await fakeGoogle(who);
    const { res, session } = await viaGoogle(google, { next: "/oauth/authorize?client_id=x" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/oauth/authorize?client_id=x");
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect((await emailOf(session)).email).toBe(who.email);
    // The secret and PKCE verifier went to Google's token endpoint, not the browser.
    expect(google.tokenRequests).toHaveLength(1);
  });

  it("finds the person who already signed in with that email, then by their Google account", async () => {
    const email = gmail();
    const linkUser = await emailOf(await signIn(email));
    const who = account({ email: email.toUpperCase() });
    const first = await viaGoogle(await fakeGoogle(who));
    expect((await emailOf(first.session)).id).toBe(linkUser.id);
    // Google account renamed: still the same person, by Google's stable id.
    const renamed = await viaGoogle(await fakeGoogle({ ...who, email: gmail() }));
    expect((await emailOf(renamed.session)).id).toBe(linkUser.id);
  });

  it("trusts Google Workspace addresses on their own domain", async () => {
    const who = account({ email: `maya@studio${crypto.randomUUID().slice(0, 6)}.example`, hd: undefined });
    who.hd = who.email.split("@")[1];
    const { res, session } = await viaGoogle(await fakeGoogle(who));
    expect(res.headers.get("location")).toBe("/edit");
    expect((await emailOf(session)).email).toBe(who.email);
  });

  const refused = async (google: Awaited<ReturnType<typeof fakeGoogle>>, error = "google", opts: Parameters<typeof viaGoogle>[1] = {}) => {
    const { res, session } = await viaGoogle(google, { next: "/edit/stats", ...opts });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/login?error=${error}&next=${encodeURIComponent("/edit/stats")}`);
    expect(session).toBe("");
  };

  it("refuses a token signed with a key Google didn't publish", async () => {
    const google = await fakeGoogle(account());
    google.forge = true;
    await refused(google);
  });

  it("refuses a token for another app, from another issuer, expired, or for another sign-in", async () => {
    for (const tamper of [
      (c: Record<string, unknown>) => ({ ...c, aud: "someone-else.apps.googleusercontent.com" }),
      (c: Record<string, unknown>) => ({ ...c, iss: "https://evil.example" }),
      (c: Record<string, unknown>) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 600 }),
      (c: Record<string, unknown>) => ({ ...c, nonce: "not-this-one" }),
    ]) {
      const google = await fakeGoogle(account());
      google.tamper = tamper;
      await refused(google);
    }
  });

  it("says why, for each kind of bad token", async () => {
    const why = async (tamper?: (c: Record<string, unknown>) => Record<string, unknown>, forge = false) => {
      const google = await fakeGoogle(account());
      google.tamper = tamper;
      google.forge = forge;
      const start = await call("/auth/google");
      const authorize = start.headers.get("location")!;
      google.start(authorize);
      const cookie = decodeURIComponent(start.headers.get("set-cookie")!.split(";")[0]!.slice("stomp_google=".length));
      return finishGoogle(env, ORIGIN, { code: google.code, state: new URL(authorize).searchParams.get("state")! }, cookie).then(
        () => "signed in",
        (e: Error) => e.message,
      );
    };
    expect(await why()).toBe("signed in");
    expect(await why(undefined, true)).toBe("bad signature");
    expect(await why((c) => ({ ...c, aud: "other" }))).toBe("wrong audience");
    expect(await why((c) => ({ ...c, iss: "https://evil.example" }))).toBe("wrong issuer");
    expect(await why((c) => ({ ...c, exp: 1 }))).toBe("expired");
    expect(await why((c) => ({ ...c, nonce: "x" }))).toBe("wrong nonce");
    expect(await why((c) => ({ ...c, email_verified: false }))).toBe("Google can't vouch for that address");
  });

  it("refuses unverified addresses, and addresses Google can't vouch for", async () => {
    await refused(await fakeGoogle(account({ email_verified: false })), "google_email");
    await refused(await fakeGoogle(account({ email: `old.job${crypto.randomUUID().slice(0, 6)}@company.example` })), "google_email");
    await refused(await fakeGoogle(account({ email: "x@company.example", hd: "other.example" })), "google_email");
  });

  it("refuses a state that doesn't match, a missing cookie, and a cancel on Google's page", async () => {
    await refused(await fakeGoogle(account()), "google", { state: "forged-state" });
    const google = await fakeGoogle(account());
    const { res } = await viaGoogle(google, { dropCookie: true });
    expect(res.headers.get("location")).toBe(`/login?error=google&next=${encodeURIComponent("/edit")}`);
    await refused(await fakeGoogle(account()), "google", { error: "access_denied" });
    expect(google.tokenRequests).toHaveLength(0);
  });

  it("limits callbacks per IP address", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.61" };
    for (let i = 0; i < 10; i++) await call("/auth/google/callback?code=x&state=y", { headers: ip });
    const google = await fakeGoogle(account());
    const start = await call("/auth/google");
    google.start(start.headers.get("location")!);
    const back = new URLSearchParams({ code: google.code, state: new URL(start.headers.get("location")!).searchParams.get("state")! });
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const limited = await call(`/auth/google/callback?${back}`, { cookie, headers: ip });
    expect(limited.headers.get("location")).toBe(`/login?error=google&next=${encodeURIComponent("/edit")}`);
    expect(google.tokenRequests).toHaveLength(0);
  });

  it("vouches only for Gmail and Workspace domains", () => {
    expect(googleVouchesFor({ iss: "", aud: "", sub: "1", exp: 0, email: "a@gmail.com", email_verified: true })).toBe(true);
    expect(googleVouchesFor({ iss: "", aud: "", sub: "1", exp: 0, email: "a@gmail.com", email_verified: false })).toBe(false);
    expect(googleVouchesFor({ iss: "", aud: "", sub: "1", exp: 0, email: "a@acme.example", email_verified: true, hd: "acme.example" })).toBe(true);
    expect(googleVouchesFor({ iss: "", aud: "", sub: "1", exp: 0, email: "a@acme.example", email_verified: true })).toBe(false);
  });

  it("is hidden until its client id and secret are set", async () => {
    expect(googleConfigured({ GOOGLE_CLIENT_ID: "x" })).toBe(false);
    expect(((await (await call("/api/config")).json()) as { google: boolean }).google).toBe(true);
    const app = createApp();
    const off = { ...env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined };
    const config = await app.fetch(new Request(`${ORIGIN}/api/config`), off, createExecutionContext());
    expect(((await config.json()) as { google: boolean }).google).toBe(false);
    const start = await app.fetch(new Request(`${ORIGIN}/auth/google`), off, createExecutionContext());
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toBe(`/login?error=google&next=${encodeURIComponent("/edit")}`);
  });
});
