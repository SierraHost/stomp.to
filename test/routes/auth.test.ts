import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { safeNext } from "../../src/worker/auth/login";
import { cleanupExpired } from "../../src/worker/auth/cleanup";
import { getDb } from "../../src/worker/db/client";
import { loginTokens, sessions } from "../../src/worker/db/schema";
import { call, makeUser, ORIGIN, signIn } from "../helpers";

async function requestLink(email: string, next?: string, headers: Record<string, string> = {}) {
  const res = await call("/api/auth/request", { method: "POST", json: { email, next }, headers });
  return { res, body: (await res.json()) as { ok?: boolean; devLink?: string; error?: string } };
}

const tokenOf = (devLink: string) => new URL(devLink).searchParams.get("token")!;

function confirm(token: string, origin = ORIGIN) {
  return call("/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams({ token }).toString(),
  });
}

describe("magic link sign-in", () => {
  it("opening the link shows a confirm page without using the token, and confirming signs in", async () => {
    const { res, body } = await requestLink("New.Person@Example.com");
    expect(res.status).toBe(200);
    expect(body.devLink).toMatch(/^https:\/\/stomp\.test\/auth\/verify\?token=/);

    const link = new URL(body.devLink!);
    const page = await call(link.pathname + link.search);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('method="post"');
    // no-referrer would make browsers send "Origin: null" on the form post and break sign-in.
    expect(html).not.toContain("no-referrer");
    // email_off keeps Cloudflare's email obfuscation from replacing the address with a script.
    expect(html).toContain("<!--email_off--><b>new.person@example.com</b><!--/email_off-->");
    expect(page.headers.get("set-cookie")).toBeNull();
    // A link scanner opening it twice doesn't burn it.
    expect((await call(link.pathname + link.search)).status).toBe(200);

    const verify = await confirm(tokenOf(body.devLink!));
    expect(verify.status).toBe(302);
    expect(verify.headers.get("location")).toBe("/edit");
    const cookie = verify.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^stomp_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    const me = await call("/api/me", { cookie: cookie.split(";")[0] });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { email: "new.person@example.com" }, page: null });
  });

  it("links work once", async () => {
    const { body } = await requestLink("once@example.com");
    await confirm(tokenOf(body.devLink!));
    const again = await confirm(tokenOf(body.devLink!));
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe("/login?error=invalid");
    const link = new URL(body.devLink!);
    expect(await (await call(link.pathname + link.search)).text()).toContain("/login");
  });

  it("refuses cross-site confirmation", async () => {
    const { body } = await requestLink("csrf@example.com");
    expect((await confirm(tokenOf(body.devLink!), "https://evil.example")).status).toBe(403);
  });

  it("only redirects to same-site paths", async () => {
    for (const next of ["https://evil.com", "//evil.com", "/\\evil.com", "/\t/evil.example", "/%09/evil.example"]) {
      const { body } = await requestLink(`next${Math.random()}@example.com`, next);
      const verify = await confirm(tokenOf(body.devLink!));
      expect(new URL(verify.headers.get("location")!, ORIGIN).origin).toBe(ORIGIN);
    }
    const { body } = await requestLink("good@example.com", "/oauth/authorize?client_id=x");
    expect((await confirm(tokenOf(body.devLink!))).headers.get("location")).toBe("/oauth/authorize?client_id=x");
  });

  it("safeNext rejects control characters and other origins", () => {
    expect(safeNext("/\t/evil.example")).toBe("/edit");
    expect(safeNext("/\n/evil.example")).toBe("/edit");
    expect(safeNext("/a\\b")).toBe("/edit");
    expect(safeNext("/edit?handle=x")).toBe("/edit?handle=x");
  });

  it("rate limits to 5 links per email per hour", async () => {
    for (let i = 0; i < 5; i++) expect((await requestLink("busy@example.com")).res.status).toBe(200);
    const sixth = await requestLink("BUSY@example.com");
    expect(sixth.res.status).toBe(429);
    expect(sixth.body.error).toBe("rate_limited");
  });

  it("rate limits sign-in requests per IP", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await requestLink(`ip${i}${Math.random()}@example.com`, undefined, { "cf-connecting-ip": "203.0.113.9" })).res.status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it("rejects bad emails", async () => {
    expect((await requestLink("not-an-email")).res.status).toBe(400);
  });

  it("returns 401 without a session and logs out", async () => {
    expect((await call("/api/me")).status).toBe(401);
    const cookie = await signIn();
    expect((await call("/api/me", { cookie })).status).toBe(200);
    expect((await call("/api/auth/logout", { method: "POST", cookie })).status).toBe(200);
    expect((await call("/api/me", { cookie })).status).toBe(401);
  });
});

describe("cleanupExpired", () => {
  it("deletes expired sessions and old login tokens", async () => {
    const db = getDb(env.DB);
    const userId = await makeUser();
    const old = Date.now() - 3 * 86_400_000;
    await db.insert(sessions).values([
      { id: "expired-session", userId, expiresAt: old },
      { id: "live-session", userId, expiresAt: Date.now() + 86_400_000 },
    ]);
    await db.insert(loginTokens).values({ tokenHash: "old-token", email: "a@b.co", createdAt: old, expiresAt: old });
    await cleanupExpired(db);
    const left = await db.select({ id: sessions.id }).from(sessions);
    expect(left.map((s) => s.id)).toContain("live-session");
    expect(left.map((s) => s.id)).not.toContain("expired-session");
    expect((await db.select({ h: loginTokens.tokenHash }).from(loginTokens)).map((t) => t.h)).not.toContain("old-token");
  });
});
