import { describe, expect, it } from "vitest";
import { passkeyName } from "../../src/worker/auth/passkeys";
import { sendPasskeyAddedMail, sendPasskeyRemovedMail } from "../../src/worker/auth/passkeyMail";
import { fakeMailer, liveEnv } from "../mail";
import { call, ORIGIN, signIn } from "../helpers";
import { addPasskey, passkeySignIn, softPasskey } from "../fixtures/passkey";

type Account = { ready: boolean; passkeys: { id: string; name: string; createdAt: number; lastUsedAt: number | null }[]; passkeySession: boolean; locked: boolean };
type Me = { user: { email: string }; signin: { passkey: boolean; fresh: boolean }; passkeys: { ready: boolean; count: number } };

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const me = async (cookie: string) => (await (await call("/api/me", { cookie })).json()) as Me;
const account = async (cookie: string) => (await (await call("/api/account/passkeys", { cookie })).json()) as Account;

describe("passkeys", () => {
  it("registers on the account and signs in with Face ID-style verification", async () => {
    const email = `pk${crypto.randomUUID()}@example.com`;
    const cookie = await signIn(email);
    expect(await me(cookie)).toMatchObject({ signin: { passkey: false, fresh: true }, passkeys: { ready: true, count: 0 } });
    const pk = await softPasskey();
    const added = await addPasskey(cookie, pk, { userAgent: IPHONE });
    expect(added.status).toBe(200);
    const body = (await added.json()) as Account & { added: string };
    expect(body.added).toBe(pk.id);
    expect(body.passkeys).toEqual([{ id: pk.id, name: "iPhone", createdAt: expect.any(Number), lastUsedAt: null }]);
    // Adding a passkey doesn't make this an email session into a passkey one.
    expect(body.passkeySession).toBe(false);

    const { res, cookie: pkCookie } = await passkeySignIn(pk, { next: "/edit/settings" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: "/edit/settings" });
    const set = res.headers.get("set-cookie")!;
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(await me(pkCookie)).toMatchObject({ user: { email }, signin: { passkey: true }, passkeys: { count: 1 } });
    expect((await account(pkCookie)).passkeys[0]!.lastUsedAt).toEqual(expect.any(Number));
  });

  it("asks for a discoverable passkey with user verification, on this site, and doesn't make the same one twice", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    const first = await call("/api/account/passkeys/options", { method: "POST", cookie });
    const { options } = (await first.json()) as { options: { rp: { id: string; name: string }; authenticatorSelection: { residentKey: string; userVerification: string }; excludeCredentials: unknown[] } };
    expect(options.rp).toEqual({ id: "stomp.test", name: "stomp.to" });
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(options.excludeCredentials).toEqual([]);
    expect((await addPasskey(cookie, pk)).status).toBe(200);
    const again = (await (await call("/api/account/passkeys/options", { method: "POST", cookie })).json()) as { options: { excludeCredentials: { id: string }[] } };
    expect(again.options.excludeCredentials.map((c) => c.id)).toEqual([pk.id]);
  });

  it("uses each challenge once, and only for the person who asked", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    const { challengeId, options } = (await (await call("/api/account/passkeys/options", { method: "POST", cookie })).json()) as { challengeId: string; options: { challenge: string; rp: { id: string }; user: { id: string } } };
    const response = await pk.register(options, ORIGIN);
    const other = await signIn();
    // Someone else can't use it (or use it up).
    expect((await call("/api/account/passkeys", { method: "POST", cookie: other, json: { challengeId, response } })).status).toBe(400);
    expect((await call("/api/account/passkeys", { method: "POST", cookie, json: { challengeId, response } })).status).toBe(200);
    expect((await call("/api/account/passkeys", { method: "POST", cookie, json: { challengeId, response } })).status).toBe(400);
    const start = (await (await call("/api/auth/passkey/options", { method: "POST" })).json()) as { challengeId: string; options: { challenge: string } };
    const assertion = await pk.assert(start.options, ORIGIN);
    expect((await call("/api/auth/passkey", { method: "POST", json: { challengeId: start.challengeId, response: assertion } })).status).toBe(200);
    expect((await call("/api/auth/passkey", { method: "POST", json: { challengeId: start.challengeId, response: assertion } })).status).toBe(400);
  });

  it("refuses another site's passkey, an unverified user, a bad signature and an unknown passkey", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    await addPasskey(cookie, pk);
    const tryWith = async (make: (o: { challenge: string }) => Promise<unknown>) => {
      const start = (await (await call("/api/auth/passkey/options", { method: "POST" })).json()) as { challengeId: string; options: { challenge: string } };
      return call("/api/auth/passkey", { method: "POST", json: { challengeId: start.challengeId, response: await make(start.options) } });
    };
    expect((await tryWith((o) => pk.assert(o, "https://evil.example"))).status).toBe(400);
    expect((await tryWith((o) => pk.assert(o, ORIGIN, { rpId: "evil.example" }))).status).toBe(400);
    expect((await tryWith((o) => pk.assert(o, ORIGIN, { uv: false }))).status).toBe(400);
    expect((await tryWith((o) => pk.assert(o, ORIGIN, { userHandle: "c29tZW9uZS1lbHNl" }))).status).toBe(400);
    expect((await tryWith(async (o) => ({ ...((await pk.assert(o, ORIGIN)) as object), response: { ...((await pk.assert(o, ORIGIN)) as { response: object }).response, signature: "MEUCIQ" } }))).status).toBe(400);
    const stranger = await softPasskey();
    const unknown = await tryWith((o) => stranger.assert(o, ORIGIN));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: "unknown_passkey", message: expect.stringContaining("isn't saved on stomp.to") });
    expect((await tryWith((o) => pk.assert(o, ORIGIN))).status).toBe(200);
  });

  it("refuses a signature counter that goes backwards (a cloned passkey), and accepts passkeys that don't count", async () => {
    const cookie = await signIn();
    const counting = await softPasskey({ synced: false });
    await addPasskey(cookie, counting);
    expect((await passkeySignIn(counting, { counter: 5 })).res.status).toBe(200);
    expect((await passkeySignIn(counting, { counter: 5 })).res.status).toBe(400);
    expect((await passkeySignIn(counting, { counter: 3 })).res.status).toBe(400);
    expect((await passkeySignIn(counting, { counter: 6 })).res.status).toBe(200);

    const synced = await softPasskey();
    await addPasskey(cookie, synced);
    expect((await passkeySignIn(synced, { counter: 0 })).res.status).toBe(200);
    expect((await passkeySignIn(synced, { counter: 0 })).res.status).toBe(200);
  });

  it("removes a passkey: it stops working, and devices that signed in with it are signed out", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    await addPasskey(cookie, pk);
    const { cookie: elsewhere } = await passkeySignIn(pk);
    const { cookie: here } = await passkeySignIn(pk);
    const removed = await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: here });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as Account).passkeys).toEqual([]);
    expect((await call("/api/me", { cookie: elsewhere })).status).toBe(401);
    // This session stays signed in, but it's no longer a passkey sign-in.
    expect(await me(here)).toMatchObject({ signin: { passkey: false }, passkeys: { count: 0 } });
    expect((await passkeySignIn(pk)).res.status).toBe(400);
    // Someone else's passkey can't be removed.
    const theirs = await softPasskey();
    const them = await signIn();
    await addPasskey(them, theirs);
    const mine = await softPasskey();
    await addPasskey(here, mine);
    const { cookie: withMine } = await passkeySignIn(mine);
    expect((await call(`/api/account/passkeys/${encodeURIComponent(theirs.id)}`, { method: "DELETE", cookie: withMine })).status).toBe(404);
  });

  it("needs a passkey sign-in to remove a passkey", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    await addPasskey(cookie, pk);
    expect((await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie })).status).toBe(403);
    expect((await account(cookie)).passkeys).toHaveLength(1);
  });

  it("lets only one of two sign-ins with the same count through", async () => {
    const cookie = await signIn();
    const pk = await softPasskey({ synced: false });
    await addPasskey(cookie, pk);
    expect((await passkeySignIn(pk, { counter: 4 })).res.status).toBe(200);
    const statuses = await Promise.all([passkeySignIn(pk, { counter: 9 }), passkeySignIn(pk, { counter: 9 })].map((p) => p.then((r) => r.res.status)));
    expect(statuses.sort()).toEqual([200, 400]);
  });

  it("signing in again with a passkey replaces the old session", async () => {
    const cookie = await signIn();
    const pk = await softPasskey();
    await addPasskey(cookie, pk);
    const { cookie: fresh } = await passkeySignIn(pk, { cookie });
    expect((await call("/api/me", { cookie })).status).toBe(401);
    expect((await call("/api/me", { cookie: fresh })).status).toBe(200);
  });

  it("refuses cross-site sign-ins and needs a session to add one", async () => {
    const pk = await softPasskey();
    const start = (await (await call("/api/auth/passkey/options", { method: "POST" })).json()) as { challengeId: string; options: { challenge: string } };
    const res = await call("/api/auth/passkey", { method: "POST", headers: { origin: "https://evil.example" }, json: { challengeId: start.challengeId, response: await pk.assert(start.options, ORIGIN) } });
    expect(res.status).toBe(401);
    expect((await call("/api/account/passkeys/options", { method: "POST" })).status).toBe(401);
    expect((await call("/api/account/passkeys")).status).toBe(401);
  });

  it("emails the person when a passkey is added to their account", async () => {
    const { sent, mailer } = fakeMailer();
    expect(await sendPasskeyAddedMail(liveEnv(mailer), "maya@example.com", "iPhone", ORIGIN)).toBe(true);
    expect(sent[0]).toMatchObject({ to: "maya@example.com", subject: "A passkey was added to your stomp.to account", from: { email: "login@example.com" } });
    expect(sent[0]!.text).toContain("(iPhone)");
    expect(sent[0]!.text).toContain(`${ORIGIN}/edit/settings/account`);
    expect(await sendPasskeyRemovedMail(liveEnv(mailer), "maya@example.com", "iPhone", ORIGIN)).toBe(true);
    expect(sent[1]).toMatchObject({ to: "maya@example.com", subject: "A passkey was removed from your stomp.to account" });
    expect(sent[1]!.text).toContain('"iPhone"');
  });

  it("names passkeys by their password manager, else by device", () => {
    expect(passkeyName("ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4", IPHONE)).toBe("Google Password Manager");
    expect(passkeyName("00000000-0000-0000-0000-000000000000", IPHONE)).toBe("iPhone");
    expect(passkeyName("00000000-0000-0000-0000-000000000000", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")).toBe("Mac");
    expect(passkeyName("00000000-0000-0000-0000-000000000000", "Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBe("Android phone");
    expect(passkeyName("00000000-0000-0000-0000-000000000000", "")).toBe("Passkey");
  });
});
